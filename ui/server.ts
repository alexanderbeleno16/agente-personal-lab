// Visor: un chat con la entrenadora que exportas en src/agent.ts. Se reinicia al guardar.
import { fork, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync, watch } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { auth } from '@modelcontextprotocol/client'

import { COROS_MCP_URL, CorosAuth } from '../src/coros.ts'

// Mismo puerto que la redirect_uri de COROS: el login vuelve a /callback de este servidor
const PORT = Number(new URL(new CorosAuth().redirectUrl).port)
// Cada página carga un fichero: / el que escribes, /solution el resuelto
const AGENTS: Record<string, string> = { '/': 'src/agent.ts', '/solution': 'src/agent.solution.ts' }
const MIME: Record<string, string> = { html: 'text/html; charset=utf-8', woff2: 'font/woff2', png: 'image/png' }

type Evento = { type: string; [key: string]: unknown }

const clients = new Set<ServerResponse>()
let page = '/'
let log: Evento[] = []
let child: ChildProcess | undefined

const send = (res: ServerResponse, evento: Evento) => res.write(`data: ${JSON.stringify(evento)}\n\n`)

const emit = (evento: Evento) => {
  log.push(evento)
  for (const res of clients) send(res, evento)
}

const conectado = () => Boolean(new CorosAuth().tokens())

// Arranca el proceso con los agentes. Cada reinicio es una conversación nueva.
function run() {
  child?.kill()
  child = undefined
  log = []
  emit({ type: 'reset', coros: conectado() })

  if (!existsSync(AGENTS[page])) return emit({ type: 'ready', ok: false, steps: {} })

  const proc = fork('ui/runner.ts', [AGENTS[page]], {
    execArgv: ['--env-file=.env'],
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
  })
  child = proc

  proc.on('message', (evento: Evento) => child === proc && emit(evento))
  proc.stderr?.setEncoding('utf8').on('data', (text: string) => child === proc && emit({ type: 'crash', text }))
}

let timer: NodeJS.Timeout
watch('src', { recursive: true }, () => {
  clearTimeout(timer)
  timer = setTimeout(run, 200)
})

// Login de COROS: /login manda al navegador a autorizar y /callback guarda los tokens
async function login(code: string | null) {
  const provider = new CorosAuth()
  let destino = page
  provider.onRedirect = (url) => (destino = url.href)

  await auth(provider, { serverUrl: COROS_MCP_URL, ...(code && { authorizationCode: code }) })
  if (destino === page) run()
  return destino
}

async function body(req: IncomingMessage) {
  let text = ''
  for await (const chunk of req) text += chunk
  return JSON.parse(text)
}

createServer(async (req, res) => {
  const { pathname: path, searchParams } = new URL(req.url ?? '/', `http://localhost:${PORT}`)

  if (path === '/login' || path === '/callback') {
    try {
      return res.writeHead(302, { location: await login(searchParams.get('code')) }).end()
    } catch (error) {
      return res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(String(error))
    }
  }

  if (path === '/logout') {
    rmSync('.coros-auth.json', { force: true })
    run()
    return res.writeHead(302, { location: page }).end()
  }

  // `pnpm reset` ya ha borrado la memoria: solo falta empezar de cero
  if (path === '/reset' && req.method === 'POST') {
    run()
    return res.end()
  }

  if (path === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    for (const evento of log) send(res, evento)
    clients.add(res)
    req.on('close', () => clients.delete(res))
    return
  }

  // La página avisa de qué fichero quiere; solo reiniciamos si cambia
  if (path === '/page' && req.method === 'POST') {
    const nueva = searchParams.get('path') ?? '/'
    if (AGENTS[nueva] && nueva !== page) {
      page = nueva
      run()
    }
    return res.end()
  }

  if (path === '/ask' && req.method === 'POST') {
    const { prompt } = await body(req)
    if (child?.connected) {
      emit({ type: 'ask', prompt })
      child.send({ prompt })
    }
    return res.end()
  }

  const file = AGENTS[path] ? 'index.html' : /^\/(fonts|img)\/[\w.-]+$/.test(path) ? path.slice(1) : ''
  const url = new URL(file, import.meta.url)
  if (!file || !existsSync(url)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': MIME[file.split('.').pop() ?? ''] })
  res.end(readFileSync(url))
}).listen(PORT, () => {
  console.log(`http://localhost:${PORT}`)
  run()
})

process.on('exit', () => child?.kill())
process.on('SIGINT', () => process.exit())
