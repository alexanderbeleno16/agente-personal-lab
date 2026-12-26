// Sesiones persistentes: token opaco de 256 bits y solo su SHA-256 en SQLite.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import { transaction } from './db.ts'
import type { Role } from './users.ts'

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

export type SessionUser = {
  id: string
  username: string
  displayName: string
  role: Role
  isActive: boolean
}

export type ActiveSession = {
  sessionId: string
  user: SessionUser
  createdAt: number
  expiresAt: number
}

export function hashSessionToken(token: string) {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function isValidTokenFormat(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token)
}

export function deleteExpiredSessions(db: DatabaseSync, now: number) {
  return db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now).changes
}

export function revokeSessionByToken(db: DatabaseSync, token: string) {
  if (!isValidTokenFormat(token)) return 0
  return db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashSessionToken(token)).changes
}

export function revokeAllUserSessions(db: DatabaseSync, userId: string) {
  return db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes
}

export function createSession(db: DatabaseSync, userId: string, ttlMs: number, now: number, maxActiveSessions: number) {
  const token = randomBytes(32).toString('base64url')
  const tokenHash = hashSessionToken(token)
  const expiresAt = now + ttlMs
  const sessionId = randomUUID()
  transaction(db, () => {
    deleteExpiredSessions(db, now)
    const active = db.prepare('SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at ASC, id ASC').all(userId) as Array<{ id: string }>
    const excess = active.length - maxActiveSessions + 1
    for (let i = 0; i < excess; i++) db.prepare('DELETE FROM sessions WHERE id = ?').run(active[i].id)
    db.prepare(`INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, NULL)`).run(sessionId, userId, tokenHash, now, expiresAt)
  })
  return { token, sessionId, expiresAt }
}

type SessionRow = {
  session_id: string
  created_at: number
  expires_at: number
  user_id: string
  username: string
  display_name: string
  role: Role
  is_active: number
}

export function findSessionByToken(db: DatabaseSync, token: string, now: number): ActiveSession | null {
  if (!isValidTokenFormat(token)) return null
  const row = db.prepare(`SELECT s.id AS session_id, s.created_at, s.expires_at,
      u.id AS user_id, u.username, u.display_name, u.role, u.is_active
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?`).get(hashSessionToken(token)) as SessionRow | undefined
  if (!row) return null
  if (row.expires_at <= now || row.is_active !== 1) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id)
    return null
  }
  return {
    sessionId: row.session_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    user: { id: row.user_id, username: row.username, displayName: row.display_name, role: row.role, isActive: row.is_active === 1 },
  }
}

export function isSessionActive(db: DatabaseSync, sessionId: string, now: number) {
  const row = db.prepare(`SELECT s.expires_at, u.is_active FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`).get(sessionId) as
    | { expires_at: number; is_active: number }
    | undefined
  if (!row) return false
  if (row.expires_at <= now || row.is_active !== 1) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
    return false
  }
  return true
}
