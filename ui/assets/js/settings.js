const $ = (id) => document.getElementById(id)
const make = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props)
const button = (text, action) => {
  const node = make('button', text, { type: 'button', className: 'remove' })
  node.addEventListener('click', action)
  return node
}
function field(text, control) {
  const label = make('label')
  const caption = make('span', text)
  label.append(caption, control)
  return { label, caption }
}
const identifier = (value) => make('input', '', {
  value, required: true, maxLength: 24, pattern: '[a-z][a-z0-9_]{0,23}',
  title: 'Empieza con una letra minúscula. Usa solo minúsculas, números o guiones bajos.',
  autocapitalize: 'none', spellcheck: false,
})
const empty = (text) => make('p', text, { className: 'empty' })
const servers = []
const agents = []
const main = { tools: new Map(), list: $('main-tools') }
const targets = () => [main, ...agents]
const assigned = (tools, id) => Object.hasOwn(tools, id) ? tools[id] : []
let loaded = false
let saving = false

function status(text, kind = '') {
  $('status').textContent = text
  $('status').className = kind
}

function renderLists() {
  $('servers').replaceChildren(...(servers.length ? servers.map(server => server.row) : [empty('No hay servidores MCP. Añade uno para poder asignar sus herramientas.')] ))
  $('subagents').replaceChildren(...(agents.length ? agents.map(agent => agent.card) : [empty('No hay subagentes configurados.')] ))
  for (const target of targets()) {
    target.list.replaceChildren(...(servers.length ? servers.map(server => target.tools.get(server).label) : [empty('Añade un servidor MCP para asignar herramientas.')] ))
  }
  $('add-server').disabled = servers.length >= 8
  $('add-agent').disabled = agents.length >= 8
}

function assignment(target, server, names = []) {
  const input = make('input', '', { value: names.join(', '), placeholder: 'Ej.: buscar, leer', spellcheck: false, autocapitalize: 'none' })
  input.setAttribute('aria-describedby', 'assignment-help')
  const label = field(`Herramientas de ${server.id.value || 'servidor sin identificar'}`, input)
  target.tools.set(server, { ...label, input })
}

function addServer(name = '', address = '') {
  const id = identifier(name)
  const url = make('input', '', { type: 'url', value: address, required: true, maxLength: 512, placeholder: 'https://servidor.example/mcp', spellcheck: false })
  const row = make('div', '', { className: 'row' })
  const server = { id, url, row }
  const remove = button('Eliminar servidor', () => {
    const index = servers.indexOf(server)
    servers.splice(index, 1)
    for (const target of targets()) target.tools.delete(server)
    renderLists()
    ;(servers[index]?.id ?? $('add-server')).focus()
  })
  id.addEventListener('input', () => {
    for (const target of targets()) {
      target.tools.get(server).caption.textContent = `Herramientas de ${id.value || 'servidor sin identificar'}`
    }
  })
  row.append(field('Identificador', id).label, field('URL del servidor', url).label, remove)
  servers.push(server)
  return server
}

function addAgent(config = { name: '', description: '', prompt: '', tools: {} }) {
  const name = identifier(config.name)
  const description = make('input', '', { value: config.description, required: true, maxLength: 500 })
  const prompt = make('textarea', '', { value: config.prompt, required: true, maxLength: 8000, rows: 3 })
  const card = make('fieldset', '', { className: 'subagent' })
  const legend = make('legend', config.name || 'Nuevo subagente')
  const list = make('div', '', { className: 'stack' })
  const agent = { name, description, prompt, card, list, tools: new Map() }
  for (const server of servers) assignment(agent, server, assigned(config.tools, server.id.value))
  name.addEventListener('input', () => { legend.textContent = name.value || 'Nuevo subagente' })
  card.append(legend, field('Identificador del subagente', name).label, field('Descripción', description).label,
    field('Instrucciones', prompt).label, list, button('Eliminar subagente', () => {
      const index = agents.indexOf(agent)
      agents.splice(index, 1)
      renderLists()
      ;(agents[index]?.name ?? $('add-agent')).focus()
    }))
  agents.push(agent)
  return agent
}

$('add-server').addEventListener('click', () => {
  if (!loaded || saving || servers.length >= 8) return
  const server = addServer()
  for (const target of targets()) assignment(target, server)
  renderLists()
  server.id.focus()
})
$('add-agent').addEventListener('click', () => {
  if (!loaded || saving || agents.length >= 8) return
  const agent = addAgent()
  renderLists()
  agent.name.focus()
})

function unique(inputs, message) {
  const names = new Set()
  for (const input of inputs) {
    if (names.has(input.value)) { input.focus(); throw new Error(message) }
    names.add(input.value)
  }
}

function toolsFor(target, reservedNames = []) {
  const used = new Set(reservedNames)
  const entries = []
  for (const [server, { input }] of target.tools) {
    if (!input.value.trim()) continue
    const names = input.value.split(',').map(name => name.trim())
    if (names.length > 32 || names.some(name => !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) ||
        new Set(names).size !== names.length || names.some(name => used.has(name))) {
      input.focus()
      throw new Error('Introduce hasta 32 nombres válidos por servidor, sin nombres repetidos dentro del mismo agente ni conflictos con los identificadores de subagentes en el principal.')
    }
    for (const name of names) used.add(name)
    entries.push([server.id.value, names])
  }
  return Object.fromEntries(entries)
}

function payload() {
  unique(servers.map(server => server.id), 'Los identificadores de servidor deben ser únicos.')
  unique(agents.map(agent => agent.name), 'Los identificadores de subagente deben ser únicos.')
  return {
    prompt: $('prompt').value,
    endpoints: Object.fromEntries(servers.map(({ id, url }) => [id.value, url.value])),
    tools: toolsFor(main, agents.map(agent => agent.name.value)),
    subagents: agents.map(agent => ({ name: agent.name.value, description: agent.description.value, prompt: agent.prompt.value, tools: toolsFor(agent) })),
  }
}

$('settings').addEventListener('submit', async (event) => {
  event.preventDefault()
  if (!loaded || saving) return
  let config
  try { config = payload() }
  catch (error) { status(error.message, 'error'); return }
  saving = $('editor').disabled = $('save').disabled = true
  status('Guardando ajustes…')
  try {
    const response = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(config) })
    if (response.status === 401) {
      location.assign('/auth/login?next=%2Fsettings')
      throw new Error('La sesión ha caducado.')
    }
    if (!response.ok) {
      const detail = {
        'MCP URLs must use an explicitly trusted HTTPS origin, without userinfo, query or fragment': 'Revisa las URL HTTPS y los orígenes autorizados.',
        'Invalid settings shape, name or length': 'Revisa los campos obligatorios y la longitud de los valores.',
        'Settings are too large': 'Reduce el tamaño de las instrucciones o las asignaciones.',
      }[await response.text()]
      throw new Error(detail || `El servidor rechazó los ajustes (HTTP ${response.status}).`)
    }
    status('Ajustes guardados.', 'success')
  } catch (error) {
    status(`No se pudieron guardar los ajustes. ${error instanceof TypeError ? 'Comprueba la conexión e inténtalo de nuevo.' : error.message}`, 'error')
  } finally {
    saving = $('editor').disabled = $('save').disabled = false
  }
})

try {
  $('save').disabled = true
  const response = await fetch('/api/settings')
  if (response.status === 401) {
    location.assign('/auth/login?next=%2Fsettings')
    throw new Error('Sesión caducada')
  }
  if (!response.ok) throw new Error()
  const { config, trustedOrigins } = await response.json()
  $('prompt').value = config.prompt
  $('origins').textContent = trustedOrigins.join(', ') || 'No hay orígenes autorizados. Consulta la configuración MCP_TRUSTED_ORIGINS del servidor.'
  for (const [name, address] of Object.entries(config.endpoints)) {
    const server = addServer(name, address)
    assignment(main, server, assigned(config.tools, name))
  }
  for (const agent of config.subagents) addAgent(agent)
  renderLists()
  loaded = true
  $('editor').disabled = $('save').disabled = false
  status('')
} catch {
  status('No se pudieron cargar los ajustes. Recarga la página para volver a intentarlo.', 'error')
}
