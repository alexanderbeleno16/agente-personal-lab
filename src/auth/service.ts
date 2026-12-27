// Casos de uso de autenticación: altas, login, sesión, cierre y restablecimiento.
import type { DatabaseSync } from 'node:sqlite'

import type { AuthConfig } from './config.ts'
import { openAuthDb } from './db.ts'
import { PasswordBusyError, DUMMY_HASH, hashPassword, verifyPassword } from './password.ts'
import { LoginRateLimiter } from './rate-limit.ts'
import { createSession, deleteExpiredSessions, findSessionByToken, isSessionActive, revokeSessionByToken, type ActiveSession, type SessionUser } from './sessions.ts'
import { countUsers, createInitialAdmin, findUserByUsername, recordLastLogin, updateUserPassword } from './users.ts'
import { ConversationStore } from '../conversations.ts'
import { ProviderStore } from '../providers.ts'

export type LoginResult =
  | { ok: true; token: string; expiresAt: number; remember: boolean; maxAgeSeconds?: number; user: SessionUser }
  | { ok: false; reason: 'invalid' | 'rate-limited' | 'busy'; retryAfter?: number }

const publicUser = (user: SessionUser): SessionUser => ({
  id: user.id,
  username: user.username,
  displayName: user.displayName,
  role: user.role,
  isActive: user.isActive,
})

export class AuthService {
  private db: DatabaseSync
  readonly config: AuthConfig
  private now: () => number
  private limiter: LoginRateLimiter

  constructor(db: DatabaseSync, config: AuthConfig, now: () => number) {
    this.db = db
    this.config = config
    this.now = now
    this.limiter = new LoginRateLimiter({
      maxAttempts: config.loginMaxAttempts,
      windowMs: config.loginWindowMs,
      lockMs: config.loginLockMs,
      maxIpAttempts: config.loginMaxIpAttempts,
    })
  }

  static open(config: AuthConfig, now: () => number = Date.now): AuthService {
    const db = openAuthDb(config.dbPath, now)
    try {
      deleteExpiredSessions(db, now())
      new ProviderStore(db, now).importLegacyEnv()
      return new AuthService(db, config, now)
    } catch (error) {
      try { db.close() } catch { /* sin efectos adicionales */ }
      throw error
    }
  }

  close() {
    this.db.close()
  }

  conversations(now = Date.now) {
    return new ConversationStore(this.db, now)
  }

  providers(now = Date.now) {
    return new ProviderStore(this.db, now)
  }

  assertSingleAdminReady() {
    const row = this.db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN role = 'admin' AND is_active = 1 THEN 1 ELSE 0 END) AS admins FROM users`).get() as { total: number; admins: number | null }
    if (row.total !== 1 || row.admins !== 1) throw new Error('Authentication is not initialized with a single active administrator')
  }

  cleanupExpired() {
    return deleteExpiredSessions(this.db, this.now())
  }

  userCount() {
    return countUsers(this.db)
  }

  hasUser(username: string) {
    return findUserByUsername(this.db, username.trim().toLowerCase()) !== null
  }

  async createInitialAdmin(username: string, displayName: string, password: string) {
    const passwordHash = await hashPassword(password)
    return createInitialAdmin(this.db, { username, displayName, passwordHash, now: this.now() })
  }

  async resetPassword(username: string, newPassword: string) {
    const user = findUserByUsername(this.db, username.trim().toLowerCase())
    if (!user) throw new Error('User not found')
    const passwordHash = await hashPassword(newPassword)
    updateUserPassword(this.db, user.id, passwordHash, this.now())
    return user
  }

  async login(input: { username: unknown; password: unknown; remember: boolean; ip: string; existingToken?: string | null }): Promise<LoginResult> {
    const rawUsername = typeof input.username === 'string' ? input.username : ''
    const password = typeof input.password === 'string' ? input.password : ''
    const usernameKey = rawUsername.trim().toLowerCase().slice(0, 64)
    const now = this.now()
    const limited = this.limiter.check(input.ip, usernameKey, now)
    if (limited.limited) return { ok: false, reason: 'rate-limited', retryAfter: limited.retryAfter }

    const normalized = usernameKey
    const user = normalized ? findUserByUsername(this.db, normalized) : null
    const storedHash = user?.isActive ? user.passwordHash : DUMMY_HASH
    let valid = false
    try {
      valid = await verifyPassword(password, storedHash)
    } catch (error) {
      if (error instanceof PasswordBusyError) return { ok: false, reason: 'busy', retryAfter: 1 }
      throw error
    }
    if (!user || !user.isActive || !valid) {
      this.limiter.fail(input.ip, usernameKey, now)
      return { ok: false, reason: 'invalid' }
    }

    this.limiter.succeed(input.ip, usernameKey)
    if (input.existingToken) revokeSessionByToken(this.db, input.existingToken)
    const remember = input.remember === true
    const ttl = remember ? this.config.rememberTtlMs : this.config.sessionTtlMs
    const current = this.now()
    const session = createSession(this.db, user.id, ttl, current, this.config.maxActiveSessions)
    recordLastLogin(this.db, user.id, current)
    return {
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      remember,
      ...(remember ? { maxAgeSeconds: Math.max(1, Math.floor(ttl / 1000)) } : {}),
      user: publicUser({ id: user.id, username: user.username, displayName: user.displayName, role: user.role, isActive: user.isActive }),
    }
  }

  getSession(token: string | null | undefined): ActiveSession | null {
    if (!token) return null
    return findSessionByToken(this.db, token, this.now())
  }

  logout(token: string | null | undefined): ActiveSession | null {
    if (!token) return null
    const session = findSessionByToken(this.db, token, this.now())
    revokeSessionByToken(this.db, token)
    return session
  }

  isSessionActive(sessionId: string) {
    return isSessionActive(this.db, sessionId, this.now())
  }
}
