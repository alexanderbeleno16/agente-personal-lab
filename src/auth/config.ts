// Ajustes de autenticación: se leen después de cargar .env y fallan de forma segura.
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type AuthConfig = {
  dbPath: string
  sessionTtlMs: number
  rememberTtlMs: number
  maxActiveSessions: number
  cookieSecure: boolean
  loginMaxAttempts: number
  loginWindowMs: number
  loginLockMs: number
  loginMaxIpAttempts: number
}

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const DEFAULT_DB_PATH = join(homedir(), '.local', 'share', 'strands-sdk', 'app.sqlite3')

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max = Number.MAX_SAFE_INTEGER) {
  const raw = env[name]?.trim()
  if (!raw) return fallback
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} is out of range`)
  return value
}

function booleanValue(env: NodeJS.ProcessEnv, name: string, fallback: boolean) {
  const raw = env[name]?.trim().toLowerCase()
  if (!raw) return fallback
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`${name} must be true or false`)
}

function databasePath(env: NodeJS.ProcessEnv) {
  const raw = env.STRANDS_DB_PATH?.trim()
  const path = raw ? resolve(raw) : DEFAULT_DB_PATH
  if (!isAbsolute(path)) throw new Error('STRANDS_DB_PATH must be absolute')
  const rel = relative(PROJECT_ROOT, path)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new Error('STRANDS_DB_PATH must be outside the project and public directories')
  }
  return path
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  return {
    dbPath: databasePath(env),
    sessionTtlMs: positiveInt(env, 'AUTH_SESSION_TTL_SECONDS', 86_400) * 1000,
    rememberTtlMs: positiveInt(env, 'AUTH_REMEMBER_TTL_SECONDS', 2_592_000) * 1000,
    maxActiveSessions: positiveInt(env, 'AUTH_MAX_ACTIVE_SESSIONS', 10, 1000),
    cookieSecure: booleanValue(env, 'AUTH_COOKIE_SECURE', true),
    loginMaxAttempts: positiveInt(env, 'AUTH_LOGIN_MAX_ATTEMPTS', 5, 1000),
    loginWindowMs: positiveInt(env, 'AUTH_LOGIN_WINDOW_SECONDS', 900, 86_400) * 1000,
    loginLockMs: positiveInt(env, 'AUTH_LOGIN_LOCK_SECONDS', 900, 86_400) * 1000,
    loginMaxIpAttempts: positiveInt(env, 'AUTH_LOGIN_MAX_IP_ATTEMPTS', 20, 10_000),
  }
}
