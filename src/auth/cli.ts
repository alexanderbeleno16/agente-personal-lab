// Herramientas locales: alta del administrador inicial, restablecimiento de contraseña y respaldo.
// Nunca acepta contraseñas por argumentos, variables, archivos ni las muestra por pantalla.
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { backup, DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { loadAuthConfig, type AuthConfig } from './config.ts'
import { validatePassword } from './password.ts'
import { AuthService } from './service.ts'
import { normalizeDisplayName, normalizeUsername } from './users.ts'

const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

class PromptError extends Error {}

function createPrompter() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new PromptError('This command requires an interactive terminal (TTY).')
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 0 })
  let muted = false
  let closed = false
  let pendingReject: ((error: Error) => void) | undefined
  const target = rl as unknown as { _writeToOutput: (text: string) => void }
  target._writeToOutput = (text: string) => {
    if (!muted) process.stdout.write(text)
  }
  rl.on('SIGINT', () => {
    rl.close()
    process.stdout.write('\n')
    process.exit(130)
  })
  rl.on('close', () => {
    closed = true
    pendingReject?.(new PromptError('Input closed before an answer was provided.'))
  })

  const ask = (prompt: string, hidden = false) => new Promise<string>((resolveAnswer, reject) => {
    if (closed) return reject(new PromptError('Input closed before an answer was provided.'))
    pendingReject = reject
    if (hidden) {
      process.stdout.write(prompt)
      muted = true
    }
    rl.question(hidden ? '' : prompt, (answer) => {
      pendingReject = undefined
      if (hidden) {
        muted = false
        process.stdout.write('\n')
      }
      resolveAnswer(answer)
    })
  })

  return {
    ask,
    async close() {
      if (!closed) rl.close()
    },
  }
}

async function askNewPassword(prompter: ReturnType<typeof createPrompter>, label: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const password = await prompter.ask(label, true)
    try { validatePassword(password) }
    catch (error) {
      console.error((error as Error).message)
      continue
    }
    const confirmation = await prompter.ask('Repeat password: ', true)
    if (password !== confirmation) {
      console.error('Passwords do not match.')
      continue
    }
    return password
  }
  throw new PromptError('Too many invalid password attempts.')
}

async function runInit(prompter: ReturnType<typeof createPrompter>, service: AuthService) {
  if (service.userCount() !== 0) {
    throw new PromptError('An account already exists. Use `pnpm auth:reset` to recover access.')
  }
  const rawUsername = (await prompter.ask('Username (3-32 chars, lowercase letters, digits, . _ -): ')).trim()
  const username = normalizeUsername(rawUsername)
  if (!username) throw new PromptError('Invalid username. Use 3-32 characters starting with a letter: a-z, 0-9, ., _, -')
  const rawDisplay = (await prompter.ask('Display name: ')).trim()
  const displayName = normalizeDisplayName(rawDisplay)
  if (!displayName) throw new PromptError('Invalid display name. Use 1-64 printable characters.')
  const password = await askNewPassword(prompter, `Password for ${username} (hidden, min 12 chars): `)
  await service.createInitialAdmin(username, displayName, password)
  console.log(`Administrator "${username}" created.`)
}

async function runReset(prompter: ReturnType<typeof createPrompter>, service: AuthService) {
  if (service.userCount() === 0) throw new PromptError('No account exists. Run `pnpm auth:init` first.')
  const rawUsername = (await prompter.ask('Username to reset: ')).trim()
  const username = normalizeUsername(rawUsername)
  if (!username || !service.hasUser(username)) throw new PromptError('User not found.')
  const password = await askNewPassword(prompter, `New password for ${username} (hidden, min 12 chars): `)
  await service.resetPassword(username, password)
  console.log(`Password reset for "${username}". All existing sessions were revoked.`)
}

async function runBackup(config: AuthConfig, destinationArg: string | undefined) {
  if (!destinationArg) throw new PromptError('Usage: pnpm auth:backup <destination-file>')
  if (!existsSync(config.dbPath)) throw new PromptError('No database exists to back up.')
  const destination = resolve(destinationArg)
  const rel = relative(PROJECT_ROOT, destination)
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    throw new PromptError('Backup destination must be outside the project and public directories.')
  }
  if (destination === resolve(config.dbPath)) throw new PromptError('Backup destination must differ from the database path.')
  if (existsSync(destination)) throw new PromptError('Backup destination already exists; choose a new file.')
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
  const temporary = `${destination}.${randomUUID()}.tmp`
  const db = new DatabaseSync(config.dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    await backup(db, temporary)
  } finally {
    db.close()
  }
  try {
    chmodSync(temporary, 0o600)
    if (existsSync(destination)) throw new PromptError('Backup destination already exists; choose a new file.')
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
  console.log(`Backup created: ${destination}`)
}

async function main() {
  const command = process.argv[2]
  if (command !== 'init' && command !== 'reset' && command !== 'backup') {
    console.error('Usage: pnpm auth:init | pnpm auth:reset | pnpm auth:backup <destination-file>')
    process.exitCode = 1
    return
  }
  if (command === 'backup' ? process.argv.length > 4 : process.argv.length > 3) {
    console.error('Unexpected arguments. Passwords are never accepted on the command line.')
    process.exitCode = 1
    return
  }
  if (command !== 'backup' && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    console.error('This command requires an interactive terminal (TTY).')
    process.exitCode = 1
    return
  }
  if (existsSync('.env')) process.loadEnvFile('.env')

  let prompter: ReturnType<typeof createPrompter> | undefined
  let service: AuthService | undefined
  try {
    const config = loadAuthConfig()
    if (command === 'backup') {
      await runBackup(config, process.argv[3])
      return
    }
    service = AuthService.open(config)
    prompter = createPrompter()
    if (command === 'init') await runInit(prompter, service)
    else await runReset(prompter, service)
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Command failed')
    process.exitCode = 1
  } finally {
    await prompter?.close()
    service?.close()
  }
}

await main()
