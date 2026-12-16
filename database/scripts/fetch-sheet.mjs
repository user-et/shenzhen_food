/**
 * Refresh database/source/sheet-data.json from a public Tencent Docs sheet.
 *
 * Usage:
 *   node database/scripts/fetch-sheet.mjs [docId] [outputPath]
 *
 * Public sheets may be readable anonymously. Some documents ignore the `tab`
 * parameter for anonymous readers; each tab response is checked against the
 * requested tab id so a wrong tab is never silently saved as another one.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseSheetPayload, stripJsonp } from './sheet-codec.mjs'

const DEFAULT_DOC_ID = 'DR1h3c3drWVZIUkN3'
const DEFAULT_OUTPUT = resolve(dirname(fileURLToPath(import.meta.url)), '../source/sheet-data.json')
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

const docId = process.argv[2] || DEFAULT_DOC_ID
const output = resolve(process.argv[3] || DEFAULT_OUTPUT)
const pageUrl = `https://docs.qq.com/sheet/${docId}`

function decodeEntities(value) {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
}

function parseTabList(html) {
  const match = html.match(/id="footerDomStr"[^>]*>([\s\S]*?)<\/div>/)
  if (!match) return null
  return JSON.parse(decodeEntities(match[1]))
}

function buildApiUrl(tabId, endRow = 2000) {
  const query = new URLSearchParams({
    tab: tabId,
    u: '',
    noEscape: '1',
    enableSmartsheetSplit: '1',
    startrow: '0',
    endrow: String(endRow),
    needSheetState: '1',
    sliceStates: '1',
    block_end_col: '60',
    block_end_row: String(endRow),
    block_start_col: '0',
    block_start_row: '0',
    id: docId,
    normal: '1',
    outformat: '1',
    wb: '1',
    nowb: '0',
    callback: 'clientVarsCallback',
    xsrf: '',
    t: String(Date.now()),
  })
  return `https://docs.qq.com/dop-api/opendoc?${query}`
}

function toPlainRows(parsed) {
  const rows = []
  for (let r = 0; r <= parsed.maxR; r++) {
    const row = []
    for (let c = 0; c <= parsed.maxC; c++) {
      const cell = parsed.grid.get(`${r},${c}`)
      row.push(cell ? { v: cell.value, ...(cell.link ? { l: cell.link } : {}) } : null)
    }
    rows.push(row)
  }
  return rows
}

async function main() {
  const response = await fetch(pageUrl, { headers: { 'User-Agent': UA, Accept: 'text/html' } })
  if (!response.ok) throw new Error(`文档页面请求失败：HTTP ${response.status}`)
  const html = await response.text()
  const cookies = (response.headers.getSetCookie?.() ?? []).map((cookie) => cookie.split(';')[0]).join('; ')
  const tabs = parseTabList(html)
  if (!tabs) throw new Error('没有在页面里找到子表列表（文档可能需要登录或结构已变化）')

  console.log(`文档：${pageUrl}`)
  console.log(`子表：${tabs.length} 个`)

  const sheets = []
  let title = '深圳焚诀'
  let failures = 0

  for (const tab of tabs) {
    try {
      const tabResponse = await fetch(buildApiUrl(tab.id), {
        headers: {
          'User-Agent': UA,
          Accept: '*/*',
          Referer: `${pageUrl}?tab=${tab.id}`,
          ...(cookies || process.env.TENCENT_DOCS_COOKIE
            ? { Cookie: [cookies, process.env.TENCENT_DOCS_COOKIE].filter(Boolean).join('; ') }
            : {}),
        },
      })
      if (!tabResponse.ok) throw new Error(`HTTP ${tabResponse.status}`)
      const text = await tabResponse.text()
      if (!text.includes('clientVarsCallback')) throw new Error('返回内容不是 opendoc JSONP')
      const parsed = parseSheetPayload(stripJsonp(text))
      if (parsed.padSub && parsed.padSub !== tab.id) {
        throw new Error(`匿名读取返回了 ${parsed.padSub}，而不是请求的 ${tab.id}（可能需要登录 Cookie）`)
      }
      if (parsed.title) title = parsed.title
      const rows = toPlainRows(parsed)
      sheets.push({
        id: tab.id,
        name: tab.name,
        hidden: Boolean(tab.hidden),
        padSub: parsed.padSub,
        maxR: parsed.maxR,
        maxC: parsed.maxC,
        cells: parsed.grid.size,
        rows,
      })
      console.log(`  ok  ${tab.name}  cells=${parsed.grid.size} rows=${rows.length} cols=${parsed.maxC + 1}`)
    } catch (error) {
      failures += 1
      sheets.push({ id: tab.id, name: tab.name, hidden: Boolean(tab.hidden), error: error.message })
      console.error(`  fail ${tab.name}: ${error.message}`)
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 120))
  }

  const payload = {
    title,
    docId,
    exportedAt: new Date().toISOString(),
    tabs,
    sheets,
  }
  mkdirSync(dirname(output), { recursive: true })
  const writeJson = (target) => {
    const temporary = `${target}.tmp`
    writeFileSync(temporary, JSON.stringify(payload, null, 2))
    renameSync(temporary, target)
  }
  if (failures > 0) {
    const partial = `${output.replace(/\.json$/i, '')}.partial.json`
    writeJson(partial)
    console.error(`有 ${failures} 个子表未取到；已保留现有快照，部分结果写到 ${partial}`)
    process.exitCode = 1
    return
  }
  writeJson(output)
  console.log(`已写入 ${output}`)
}

await main()
