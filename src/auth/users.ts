// Repositorio de usuarios con consultas siempre parametrizadas.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import { transaction } from './db.ts'

export type Role = 'admin' | 'user'

export type User = {
  id: string
  username: string
  displayName: string
  passwordHash: string
  role: Role
  isActive: boolean
  createdAt: number
  updatedAt: number
  lastLoginAt: number | null
}

type UserRow = {
  id: string
  username: string
  display_name: string
  password_hash: string
  role: Role
  is_active: number
  created_at: number
  updated_at: number
  last_login_at: number | null
}

const USERNAME_PATTERN = /^[a-z][a-z0-9._-]{2,31}$/

export function normalizeUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (!USERNAME_PATTERN.test(normalized)) return null
  return normalized
}

export function normalizeDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const displayName = value.trim()
  if (displayName.length < 1 || Array.from(displayName).length > 64 || /[\u0000-\u001f\u007f]/.test(displayName)) return null
  return displayName
}

function toUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    role: row.role,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
  }
}

export function countUsers(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count
}

export function findUserByUsername(db: DatabaseSync, username: string): User | null {
  const row = db.prepare(`SELECT id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at
    FROM users WHERE username = ?`).get(username) as UserRow | undefined
  return row ? toUser(row) : null
}

export function findUserById(db: DatabaseSync, id: string): User | null {
  const row = db.prepare(`SELECT id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at
    FROM users WHERE id = ?`).get(id) as UserRow | undefined
  return row ? toUser(row) : null
}

type NewUser = { username: string; displayName: string; passwordHash: string; role?: Role; now: number }

function insertUser(db: DatabaseSync, input: NewUser): User {
  const id = randomUUID()
  db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)`).run(id, input.username, input.displayName, input.passwordHash, input.role ?? 'admin', input.now, input.now)
  return findUserById(db, id)!
}

export const ADMIN_USERNAME_PATTERN = USERNAME_PATTERN

export function createInitialAdmin(db: DatabaseSync, input: { username: string; displayName: string; passwordHash: string; now: number }): User {
  const username = normalizeUsername(input.username)
  const displayName = normalizeDisplayName(input.displayName)
  if (!username || !displayName) throw new Error('Invalid username or display name')
  return transaction(db, () => {
    if (countUsers(db) !== 0) throw new Error('An account already exists; use auth:reset to recover access')
    return insertUser(db, { username, displayName, passwordHash: input.passwordHash, role: 'admin', now: input.now })
  })
}

export function recordLastLogin(db: DatabaseSync, userId: string, now: number) {
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now, userId)
}

export function updateUserPassword(db: DatabaseSync, userId: string, passwordHash: string, now: number) {
  transaction(db, () => {
    const result = db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, now, userId)
    if (result.changes !== 1) throw new Error('User not found')
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
  })
}
