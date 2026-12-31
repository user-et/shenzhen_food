/**
 * Refresh database/source/sheet-data.json from a public Tencent Docs sheet.
 *
 * Thin CLI wrapper over `../lib/sheet-fetch-web.mjs` adding atomic file writes
 * and partial-failure preservation (`*.partial.json`) for interactive runs.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseSheetPayload, stripJsonp } from './sheet-codec.mjs'
import {
  buildApiUrl,
  decodeEntities,
  DEFAULT_DOC_ID,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  mergeCookies,
  parseTabList,
  toPlainRows,
  validateTabResponse,
} from '../lib/sheet-fetch-web.mjs'
import { DEFAULT_SOURCE } from './_sqlite.mjs'

export { buildApiUrl, decodeEntities, mergeCookies, parseTabList, toPlainRows, validateTabResponse }

function writeJsonAtomic(target, payload) {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(payload, null, 2))
    renameSync(temporary, target)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

export async function fetchSheet(options = {}) {
  const docId = options.docId || DEFAULT_DOC_ID
  const output = resolve(options.output || DEFAULT_SOURCE)
  const userCookie = options.cookie ?? process.env.TENCENT_DOCS_COOKIE ?? ''
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const delayMs = options.delayMs ?? 120
  const fetchImpl = options.fetchImpl ?? fetch
  const logger = options.logger ?? console
  const pageUrl = `https://docs.qq.com/sheet/${docId}`

  const response = await fetchImpl(pageUrl, {
    headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'text/html', ...(userCookie ? { Cookie: mergeCookies(userCookie) } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`文档页面请求失败：HTTP ${response.status}`)
  const html = await response.text()
  const anonCookies = (response.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).join('; ')
  const combinedCookie = mergeCookies(anonCookies, userCookie)
  const tabs = parseTabList(html)
  if (!tabs) throw new Error('没有在页面里找到子表列表（文档可能需要登录或结构已变化）')

  logger.log(`文档：${pageUrl}\n子表：${tabs.length} 个`)
  const sheets = []
  let title = '深圳焚诀'
  let failures = 0

  for (const tab of tabs) {
    try {
      const tabResponse = await fetchImpl(buildApiUrl(docId, tab.id), {
        headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: '*/*', Referer: `${pageUrl}?tab=${tab.id}`, ...(combinedCookie ? { Cookie: combinedCookie } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!tabResponse.ok) throw new Error(`HTTP ${tabResponse.status}`)
      const text = await tabResponse.text()
      if (!text.includes('clientVarsCallback')) throw new Error('返回内容不是 opendoc JSONP')
      const parsed = parseSheetPayload(stripJsonp(text))
      validateTabResponse(parsed, tab.id)
      if (parsed.title) title = parsed.title
      const rows = toPlainRows(parsed)
      sheets.push({ id: tab.id, name: tab.name, hidden: Boolean(tab.hidden), padSub: parsed.padSub, maxR: parsed.maxR, maxC: parsed.maxC, cells: parsed.grid.size, rows })
      logger.log(`  ok  ${tab.name}  cells=${parsed.grid.size} rows=${rows.length} cols=${parsed.maxC + 1}`)
    } catch (error) {
      failures += 1
      sheets.push({ id: tab.id, name: tab.name, hidden: Boolean(tab.hidden), error: error.message })
      logger.error(`  fail ${tab.name}: ${error.message}`)
    }
    if (delayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs))
  }

  const payload = { title, docId, exportedAt: new Date().toISOString(), tabs, sheets }
  mkdirSync(dirname(output), { recursive: true })
  if (failures > 0) {
    const partial = `${output.replace(/\.json$/i, '')}.partial.json`
    writeJsonAtomic(partial, payload)
    logger.error(`有 ${failures} 个子表未取到；已保留现有快照，部分结果写到 ${partial}`)
    return { ok: false, failures, output: partial, payload }
  }
  writeJsonAtomic(output, payload)
  logger.log(`已写入 ${output}`)
  return { ok: true, failures: 0, output, payload }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = await fetchSheet({ docId: process.argv[2] || DEFAULT_DOC_ID, output: process.argv[3] || DEFAULT_SOURCE })
  if (!result.ok) process.exitCode = 1
}
