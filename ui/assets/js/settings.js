const $ = id => document.getElementById(id)
const panels = { general: 'general', principal: 'principal', subagents: 'agents', tools: 'tools' }
const form = $('settings')
let active = ''
let generation = 0
let read
let dirty = false
let saving = false
let saved

function make(tag, content = '', props = {}) {
  return Object.assign(document.createElement(tag), { textContent: content }, props)
}

function field(title, input) {
  const label = make('label')
  label.append(make('span', title), input)
  return label
}

function assignments(container, installed, selected) {
  const fields = installed.map(id => {
    const input = make('input', '', { value: (selected[id] ?? []).join(', '), placeholder: 'Nombres separados por comas' })
    container.append(field(id, input))
    return [id, input]
  })
  if (!fields.length) container.append(make('p', 'Aún no hay servidores MCP instalados.', { className: 'settings-description' }))
  return () => Object.fromEntries(fields.flatMap(([id, input]) => {
    const names = input.value.split(',').map(name => name.trim()).filter(Boolean)
    return names.length ? [[id, names]] : []
  }))
}

function showAgents(config, installed) {
  const container = $('subagents')
  container.replaceChildren()
  const cards = []
  function updateAdd() { $('add-agent').disabled = cards.length >= 8 }
  function add(agent = { name: '', description: '', prompt: '', tools: {} }) {
    if (cards.length >= 8) return
    const card = make('fieldset', '', { className: 'subagent' })
    const name = make('input', '', { value: agent.name, required: true, maxLength: 24, pattern: '[a-z][a-z0-9_]{0,23}' })
    const description = make('input', '', { value: agent.description, required: true, maxLength: 500 })
    const prompt = make('textarea', '', { value: agent.prompt, required: true, maxLength: 8000, rows: 4 })
    const list = make('div', '', { className: 'settings-stack' })
    const tools = assignments(list, installed, agent.tools)
    const remove = make('button', 'Eliminar subagente', { type: 'button', className: 'settings-button' })
    const item = { value: () => ({ name: name.value, description: description.value, prompt: prompt.value, tools: tools() }) }
    remove.addEventListener('click', () => { cards.splice(cards.indexOf(item), 1); card.remove(); updateAdd(); changed() })
    card.append(make('legend', agent.name || 'Nuevo subagente'), field('Identificador', name), field('Descripción', description),
      field('Instrucciones', prompt), list, remove)
    container.append(card)
    cards.push(item)
    updateAdd()
  }
  config.subagents.forEach(add)
  updateAdd()
  $('add-agent').onclick = () => { add(); changed() }
  return () => cards.map(card => card.value())
}

function changed() {
  dirty = true
  $('save').hidden = false
  $('save').disabled = saving || !read
}

async function load(view) {
  const version = ++generation
  read = undefined
  dirty = false
  $('save').hidden = $('save').disabled = $('settings-retry').hidden = $('editor').disabled = true
  $('status').textContent = 'Cargando…'
  try {
    const response = await fetch('/api/settings', { cache: 'no-store' })
    if (response.status === 401) location.assign(`/auth/login?next=${encodeURIComponent(location.pathname)}`)
    if (!response.ok) throw new Error()
    const { config } = await response.json()
    if (generation !== version) return
    const installed = [...Object.keys(config.endpoints), ...Object.keys(config.mcpServers ?? {})]
    if (view === 'principal') {
      $('prompt').value = config.prompt
      read = () => ['prompt', $('prompt').value]
    } else if (view === 'subagents') {
      const agents = showAgents(config, installed)
      read = () => ['subagents', agents()]
    } else if (view === 'tools') {
      const list = $('main-tools')
      list.replaceChildren()
      const tools = assignments(list, installed, config.tools)
      read = () => ['tools', tools()]
    }
    saved = read ? JSON.stringify(read()[1]) : undefined
    $('editor').disabled = false
    $('status').textContent = ''
  } catch {
    if (generation !== version) return
    $('settings-retry').hidden = false
    $('status').textContent = 'No se pudo cargar esta sección.'
  }
}

form.addEventListener('input', () => { if (read) changed() })
form.addEventListener('submit', async event => {
  event.preventDefault()
  if (!read || !dirty || saving) return
  const visible = $(panels[active])
  const invalid = visible.querySelector(':is(input,textarea):invalid')
  if (invalid) { invalid.reportValidity(); return }
  const [section, value] = read()
  if (JSON.stringify(value) === saved) { $('save').hidden = true; dirty = false; return }
  const version = generation
  saving = true
  $('save').disabled = true
  try {
    const response = await fetch('/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ section, value }),
    })
    if (response.status === 401) location.assign(`/auth/login?next=${encodeURIComponent(location.pathname)}`)
    if (!response.ok) throw new Error(await response.text())
    if (generation !== version) return
    saved = JSON.stringify(value)
    dirty = false
    $('save').hidden = true
    $('status').textContent = 'Cambios guardados.'
  } catch (error) {
    if (generation === version) $('status').textContent = error.message || 'No se pudo guardar.'
  } finally {
    saving = false
    if (generation === version) $('save').disabled = !dirty
  }
})

$('settings-retry').addEventListener('click', () => { void load(active) })

export function openSettings(view, signal) {
  const catalog = view === 'mcp'
  const models = view === 'models'
  $('mcp-library').hidden = !catalog
  $('models-view').hidden = !models
  if (!catalog && $('mcp-edit-dialog').open) $('mcp-edit-dialog').close()
  if (!models) {
    for (const id of ['provider-dialog', 'model-dialog']) {
      const dialog = $(id)
      if (dialog?.open) dialog.close()
    }
  }
  form.hidden = catalog || models
  const previous = active
  active = view
  if (catalog) {
    generation++
    void import('./mcp-library.js').then(module => { if (active === 'mcp') module.openLibrary() }).catch(() => {
      $('mcp-catalog-status').textContent = 'No se pudo abrir la biblioteca.'
    })
    return
  }
  if (models) {
    generation++
    void import('./models.js').then(module => { if (active === 'models' && !signal?.aborted) return module.openModels(signal) }).catch(() => {
      const status = $('models-status')
      status.hidden = false
      status.textContent = 'No se pudo abrir la sección de modelos.'
    })
    return
  }
  for (const [key, id] of Object.entries(panels)) $(id).hidden = key !== view
  if (previous !== view && view !== 'general') void load(view)
  else if (view === 'general') {
    generation++
    read = undefined
    $('editor').disabled = false
    $('save').hidden = $('settings-retry').hidden = true
    $('status').textContent = ''
  }
}
