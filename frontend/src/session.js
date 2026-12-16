import { api } from './api.js'

let currentUser = null
let currentLoaded = false
let pending = null
const listeners = new Set()

const ROLE_LABELS = {
  member: '成员',
  reviewer: '审核员',
  admin: '管理员',
}

export function roleLabel(role) {
  return ROLE_LABELS[role] ?? '成员'
}

export function getUser() {
  return currentUser
}

export function hasLoadedSession() {
  return currentLoaded
}

export function onSessionChange(listener) {
  listeners.add(listener)
  listener(currentUser)
  return () => listeners.delete(listener)
}

function setUser(user) {
  currentUser = user ?? null
  currentLoaded = true
  for (const listener of listeners) {
    try { listener(currentUser) } catch (error) {
      console.error('[szms] session listener failed:', error)
    }
  }
}

export async function refreshSession() {
  if (pending) return pending
  pending = (async () => {
    try {
      const result = await api.me()
      setUser(result.user ?? null)
      return currentUser
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      setUser(null)
      return null
    } finally {
      pending = null
    }
  })()
  return pending
}

export async function loginWithInvite(code) {
  const result = await api.login(code)
  setUser(result.user ?? null)
  return currentUser
}

export async function logout() {
  await api.logout()
  setUser(null)
}
