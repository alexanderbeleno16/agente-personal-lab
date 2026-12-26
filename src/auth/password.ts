// Hashing de contraseñas con scrypt asíncrono, salt individual y formato versionado.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

export const PASSWORD_MIN_LENGTH = 12
export const PASSWORD_MAX_LENGTH = 128
export const PASSWORD_MAX_BYTES = 256

// Parámetros fijados en código (no por entorno) para evitar debilitar hashes por accidente.
const SCRYPT_N = 32768
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_MAXMEM = 64 * 1024 * 1024
const KEY_LENGTH = 32
const SALT_LENGTH = 16
const PREFIX = `scrypt$v=1$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$`
const HASH_PATTERN = new RegExp(`^scrypt\\$v=1\\$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}\\$([A-Za-z0-9_-]{22})\\$([A-Za-z0-9_-]{43})$`)

// Hash sintético para verificar contraseñas cuando el usuario no existe o está inactivo.
export const DUMMY_HASH = `${PREFIX}${'A'.repeat(22)}$${'A'.repeat(43)}`

const MAX_CONCURRENCY = 1
const MAX_QUEUE = 2

export class PasswordBusyError extends Error {
  constructor() {
    super('Password verification is busy')
  }
}

let active = 0
const waiting: Array<() => void> = []

async function withScryptSlot<T>(task: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENCY) {
    if (waiting.length >= MAX_QUEUE) throw new PasswordBusyError()
    await new Promise<void>((resolve) => waiting.push(resolve))
  }
  active++
  try {
    return await task()
  } finally {
    active--
    waiting.shift()?.()
  }
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM }, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export function validatePassword(password: string) {
  if (typeof password !== 'string') throw new Error('Password is required')
  const characters = Array.from(password).length
  if (characters < PASSWORD_MIN_LENGTH) throw new Error(`Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  if (characters > PASSWORD_MAX_LENGTH || Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
    throw new Error(`Password must be at most ${PASSWORD_MAX_LENGTH} characters and ${PASSWORD_MAX_BYTES} bytes`)
  }
}

export async function hashPassword(password: string): Promise<string> {
  validatePassword(password)
  const salt = randomBytes(SALT_LENGTH)
  const key = await withScryptSlot(() => derive(password, salt))
  return `${PREFIX}${salt.toString('base64url')}$${key.toString('base64url')}`
}

function parseHash(stored: string) {
  if (typeof stored !== 'string') return null
  const match = HASH_PATTERN.exec(stored)
  if (!match) return null
  const salt = Buffer.from(match[1], 'base64url')
  const hash = Buffer.from(match[2], 'base64url')
  if (salt.length !== SALT_LENGTH || hash.length !== KEY_LENGTH) return null
  return { salt, hash }
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored)
  if (!parsed) return false
  const tooLong = Buffer.byteLength(password, 'utf8') > 1024
  // Aun con entradas fuera de política se ejecuta scrypt para no filtrar por tiempo.
  const candidate = await withScryptSlot(() => derive(tooLong ? '' : password, parsed.salt))
  if (tooLong) return false
  return candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash)
}
