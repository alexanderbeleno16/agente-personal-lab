// Apertura segura de SQLite, permisos restrictivos, PRAGMAs y migraciones transaccionales.
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { LATEST_SCHEMA_VERSION, MIGRATIONS } from './migrations.ts'

function ensurePrivateDirectory(dbPath: string) {
  const dir = dirname(dbPath)
  const existed = existsSync(dir)
  if (!existed) mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!statSync(dir).isDirectory()) throw new Error('Database directory is not a directory')
  // Solo ajustamos el directorio propio de datos; nunca tocamos permisos de /tmp u otros del sistema.
  if (!existed || dir.endsWith('strands-sdk')) chmodSync(dir, 0o700)
  return dir
}

function tightenFileModes(dbPath: string) {
  for (const suffix of ['', '-wal', '-shm']) {
    const path = `${dbPath}${suffix}`
    if (existsSync(path)) chmodSync(path, 0o600)
  }
}

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* la transacción ya pudo haberse deshecho */ }
    throw error
  }
}

export function migrate(db: DatabaseSync, now: () => number = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    applied_at INTEGER NOT NULL
  )`)
  const current = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version: number }
  if (current.version > LATEST_SCHEMA_VERSION) throw new Error('Database schema is newer than this application')
  const applied = new Set((db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((row) => row.version))
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue
    transaction(db, () => {
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, now())
    })
  }
  return currentToVersion(db)
}

function currentToVersion(db: DatabaseSync) {
  return (db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version: number }).version
}

export function openAuthDb(dbPath: string, now: () => number = Date.now): DatabaseSync {
  ensurePrivateDirectory(dbPath)
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true })
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    tightenFileModes(dbPath)
    migrate(db, now)
    tightenFileModes(dbPath)
    return db
  } catch (error) {
    try { db.close() } catch { /* nada más que cerrar */ }
    throw error
  }
}
