/**
 * Web Standard cryptographic helpers compatible with both Cloudflare Workers/Pages
 * and Node 22.13+/24 without importing node:crypto.
 */

const ENCODER = new TextEncoder()
const GUEST_ID_RE = /^[A-Za-z0-9_-]{32,64}$/
const GUEST_SIG_RE = /^[A-Za-z0-9_-]{43}$/
const hmacKeyCache = new Map()
const verifiedGuestCache = new Map()
const MAX_VERIFIED_SECRETS = 8
const MAX_VERIFIED_TOKENS_PER_SECRET = 512

function getVerifiedGuestEntry(secret, cookieValue) {
  const bucket = verifiedGuestCache.get(secret)
  if (!bucket) return null
  return bucket.get(cookieValue) ?? null
}

function setVerifiedGuestEntry(secret, cookieValue, entry) {
  let bucket = verifiedGuestCache.get(secret)
  if (!bucket) {
    if (verifiedGuestCache.size >= MAX_VERIFIED_SECRETS) {
      verifiedGuestCache.delete(verifiedGuestCache.keys().next().value)
    }
    bucket = new Map()
    verifiedGuestCache.set(secret, bucket)
  }
  if (bucket.size >= MAX_VERIFIED_TOKENS_PER_SECRET && !bucket.has(cookieValue)) {
    bucket.delete(bucket.keys().next().value)
  }
  bucket.set(cookieValue, entry)
}

function bytesToHex(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

function bytesToBase64Url(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlToBytes(text) {
  const padded = String(text).replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - (String(text).length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function importHmacKey(secret) {
  const keyText = String(secret)
  const cached = hmacKeyCache.get(keyText)
  if (cached) return cached
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    ENCODER.encode(keyText),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
  if (hmacKeyCache.size >= 16) {
    hmacKeyCache.delete(hmacKeyCache.keys().next().value)
  }
  hmacKeyCache.set(keyText, key)
  return key
}

/**
 * Compute lowercase hexadecimal SHA-256 digest of a UTF-8 string.
 * Bit-for-bit identical to node:crypto createHash('sha256').update(value).digest('hex').
 * @param {string} value
 * @returns {Promise<string>}
 */
export async function sha256Hex(value) {
  const data = ENCODER.encode(String(value))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data)
  return bytesToHex(new Uint8Array(digest))
}

/**
 * Generate cryptographically random base64url string from byteLength random bytes.
 * @param {number} byteLength
 * @returns {string}
 */
export function randomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

export function newInviteCode() {
  return `szms-${randomBase64Url(24)}`
}

export function newSessionToken() {
  return randomBase64Url(32)
}

export function newId(prefix) {
  return `${prefix}-${globalThis.crypto.randomUUID()}`
}

/**
 * Mint an HMAC-SHA256 signed guest identity token (`v1.<rawId>.<hmac>`).
 * Only the SHA-256 hash of `rawId` is ever persisted to the database.
 * @param {string} secret
 */
export async function mintSignedGuestToken(secret) {
  const rawId = randomBase64Url(32)
  const payload = `v1.${rawId}`
  const key = await importHmacKey(secret)
  const sig = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, ENCODER.encode(payload)))
  const cookieValue = `${payload}.${bytesToBase64Url(sig)}`
  const guestHash = await sha256Hex(rawId)
  setVerifiedGuestEntry(String(secret), cookieValue, { rawId, guestHash })
  return { cookieValue, rawId, guestHash }
}

/**
 * Verify an HMAC-SHA256 signed guest cookie value using Web Crypto constant-time verify.
 * Forged, unsigned, or tampered values strictly return `{ valid: false }`.
 * Only cryptographically verified valid tokens are memoized (bounded plain-data cache).
 * @param {string} cookieValue
 * @param {string} secret
 */
export async function verifySignedGuestToken(cookieValue, secret) {
  if (typeof cookieValue !== 'string' || !cookieValue || !secret) {
    return { valid: false, rawId: null, guestHash: null }
  }
  const secretKey = String(secret)
  const cached = getVerifiedGuestEntry(secretKey, cookieValue)
  if (cached) {
    return { valid: true, rawId: cached.rawId, guestHash: cached.guestHash }
  }
  const parts = cookieValue.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return { valid: false, rawId: null, guestHash: null }
  }
  const [, rawId, sigText] = parts
  if (!GUEST_ID_RE.test(rawId) || !GUEST_SIG_RE.test(sigText)) {
    return { valid: false, rawId: null, guestHash: null }
  }
  let sigBytes
  try {
    sigBytes = base64UrlToBytes(sigText)
  } catch {
    return { valid: false, rawId: null, guestHash: null }
  }
  if (sigBytes.byteLength !== 32) {
    return { valid: false, rawId: null, guestHash: null }
  }
  // Reject non-canonical base64url strings whose trailing unused 2 padding bits were mutated.
  if (bytesToBase64Url(sigBytes) !== sigText) {
    return { valid: false, rawId: null, guestHash: null }
  }
  const key = await importHmacKey(secretKey)
  const ok = await globalThis.crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes,
    ENCODER.encode(`v1.${rawId}`),
  )
  if (!ok) return { valid: false, rawId: null, guestHash: null }
  const guestHash = await sha256Hex(rawId)
  setVerifiedGuestEntry(secretKey, cookieValue, { rawId, guestHash })
  return {
    valid: true,
    rawId,
    guestHash,
  }
}
