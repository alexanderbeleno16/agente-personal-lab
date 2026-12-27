import { icon } from './ui/icons.js'
import { createMcpFields, importMcp } from './mcp-editor.js'
import { loginUrlFor } from './core/api.js'

const $ = id => document.getElementById(id)
const make = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props)
const field = (title, input) => {
  const label = make('label')
  label.append(make('span', title), input)
  return { label }
}
const link = (title, href, className = '') => {
  const a = make('a', title, { href, className })
  a.dataset.moduleLink = ''
  return a
}
const detailLink = name => `/mcp?server=${encodeURIComponent(name)}`
const installedLink = id => `/mcp?installation=${encodeURIComponent(id)}`
const external = (title, href) => make('a', title, { href, target: '_blank', rel: 'noopener noreferrer' })
const action = (title, run, className = 'settings-button') => {
  const button = make('button', title, { type: 'button', className })
  button.addEventListener('click', run)
  return button
}
const iconAction = (name, label, run) => {
  const button = action('', run, 'icon-button library-icon-button')
  button.append(icon(name))
  button.setAttribute('aria-label', label)
  button.title = label
  return button
}
const categories = [
  ['development', 'Desarrollo', 'code'], ['productivity', 'Productividad', 'list'],
  ['research', 'Investigación', 'search'], ['data', 'Bases de datos', 'database'],
  ['files', 'Archivos y almacenamiento', 'folder'], ['automation', 'Automatización', 'globe'],
  ['communication', 'Comunicación', 'message'], ['design', 'Diseño', 'lightbulb'],
  ['infrastructure', 'Infraestructura', 'settings'], ['ai', 'Inteligencia artificial', 'bot'],
  ['other', 'Otros', 'plug'],
]
const labels = { configured: 'Configurado', disabled: 'Deshabilitado', disconnected: 'Desconectado', connecting: 'Conectando', connected: 'Conectado', error: 'Error' }
const transportLabel = type => ({ 'streamable-http': 'Streamable HTTP', http: 'Streamable HTTP', stdio: 'STDIO', sse: 'SSE heredado' })[type] ?? type
const timestamp = value => value ? new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : 'Aún no disponible'
const dialog = $('mcp-edit-dialog')
let config
let installations = new Map()
let viewVersion = 0
let listingVersion = 0
let searchTimer
let refreshTimer
let manageVersion = 0
let category = ''
let order = ''
let page = 1
let activeTab = 'explore'
let grouped = new Map()
let browsing = false

async function api(path, payload, signal) {
  const response = await fetch(path, payload ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal,
  } : { cache: 'no-store', signal })
  if (response.status === 401) location.assign(loginUrlFor(location))
  if (!response.ok) {
    const message = response.headers.get('content-type')?.includes('text/plain') ? (await response.text()).slice(0, 250) : ''
    const error = new Error(message || `No se pudo completar la solicitud (${response.status}).`)
    error.status = response.status
    error.retryAfter = response.status === 503 ? Number(response.headers.get('retry-after')) : 0
    throw error
  }
  return response.status === 204 ? undefined : response.json()
}

async function loadInstallations() {
  const result = await api('/api/mcp-config')
  config = result.config
  installations = new Map(Object.entries(config.endpoints).map(([id, url]) => [id, {
    name: id, description: '', transport: 'http', enabled: true, url, headers: {}, legacy: true,
  }]))
  for (const [id, server] of Object.entries(config.mcpServers ?? {})) installations.set(id, server)
}

function visual(entry, registryName = entry.name) {
  const mark = make('span', '', { className: 'library-mark' })
  mark.append(icon(categories.find(([key]) => key === entry.category)?.[2] ?? (entry.transport === 'stdio' ? 'code' : 'plug')))
  if (entry.hasIcon) {
    const image = make('img', '', { alt: '', loading: 'lazy', decoding: 'async' })
    image.addEventListener('load', () => {
      if (image.naturalWidth > 1 || image.naturalHeight > 1) mark.classList.add('has-image')
      else image.remove()
    }, { once: true })
    image.addEventListener('error', () => image.remove(), { once: true })
    image.src = `/api/catalog/icon?name=${encodeURIComponent(registryName)}`
    mark.append(image)
  }
  return mark
}

function row(entry, id) {
  const item = make('article', '', { className: 'library-row' })
  const rowLink = link('', id ? installedLink(id) : detailLink(entry.name), 'library-row-link')
  const copy = make('span', '', { className: 'library-row-copy' })
  copy.append(make('strong', entry.title ?? entry.name), make('span', entry.description || (id ? transportLabel(entry.transport) : '')))
  rowLink.append(visual(entry, entry.source || entry.name), copy)
  item.append(rowLink)
  const installed = id ?? [...installations].find(([, value]) => value.source === entry.name)?.[0]
  if (installed) {
    const menu = make('details', '', { className: 'library-menu' })
    const summary = make('summary', '', { className: 'icon-button library-icon-button', title: 'Administrar' })
    summary.append(icon('more'))
    summary.setAttribute('aria-label', `Administrar ${entry.title ?? entry.name}`)
    menu.append(summary, link('Administrar servidor', installedLink(installed)))
    if (id && entry.source?.includes('/')) menu.append(link('Ver ficha', detailLink(entry.source)))
    item.append(menu)
  } else if (entry.status === 'active' && entry.transports.some(type => type === 'streamable-http' || type === 'stdio')) {
    item.append(iconAction('plus', `Añadir ${entry.title}`, () => void addFromCatalog(entry.name)))
  }
  return item
}

function filters() {
  const controls = [
    ['all', 'Todas', () => { category = ''; order = '' }, !category && !order],
    ['new', 'Publicados', () => { category = ''; order = 'new' }, order === 'new'],
    ['updated', 'Actualizados', () => { category = ''; order = 'updated' }, order === 'updated'],
    ...categories.map(([key, label]) => [key, label, () => { category = key; order = '' }, category === key]),
  ]
  $('mcp-categories').replaceChildren(...controls.map(([, label, select, current]) => {
    const button = action(label, () => { select(); filters(); void listCatalog(true) }, 'library-chip')
    button.setAttribute('aria-pressed', String(current))
    return button
  }))
}

function appendEntry(entry) {
  if (!grouped.has(entry.category)) {
    const section = make('section', '', { className: 'library-group' })
    const grid = make('div', '', { className: 'library-grid' })
    section.append(make('h2', entry.categoryLabel), grid)
    grouped.set(entry.category, grid)
    $('mcp-items').append(section)
  }
  grouped.get(entry.category).append(row(entry))
}

const visible = () => browsing && !$('mcp-library').hidden && !$('settings-content').hidden
function retryIfBusy(error, retry) {
  if (error.retryAfter > 0) refreshTimer = setTimeout(() => {
    if (location.pathname === '/mcp' && !$('mcp-library').hidden && !$('settings-content').hidden) retry()
  }, error.retryAfter * 1000)
}

async function listCatalog(reset) {
  const version = ++listingVersion
  clearTimeout(refreshTimer)
  $('mcp-more').disabled = true
  const status = $('mcp-catalog-status')
  if (reset) {
    grouped = new Map()
    page = 1
    $('mcp-more').hidden = true
    $('mcp-items').replaceChildren()
    status.textContent = 'Cargando integraciones…'
  }
  try {
    const params = new URLSearchParams({ q: $('mcp-search').value, category, order, page: String(page) })
    const data = await api(`/api/catalog?${params}`)
    if (version !== listingVersion || activeTab !== 'explore' || !visible()) return
    status.textContent = ''
    for (const entry of data.entries) appendEntry(entry)
    $('mcp-more').hidden = !data.more
    $('mcp-more').disabled = false
    if (data.entries.length) return
    if (data.status.syncing) {
      status.textContent = 'Sincronizando el catálogo oficial…'
      refreshTimer = setTimeout(() => { if (visible() && activeTab === 'explore') void listCatalog(true) }, 2500)
    } else if (data.status.error && !data.status.lastSync) {
      status.replaceChildren(data.status.error, ' ', action('Reintentar', () => void refreshCatalog('refresh')))
    } else if (!data.status.lastSync) {
      status.replaceChildren('La biblioteca aún no tiene datos. ', action('Actualizar catálogo', () => void refreshCatalog('refresh')))
    } else status.textContent = 'No hay integraciones que coincidan con la búsqueda.'
  } catch (error) {
    if (version === listingVersion && visible()) {
      const retry = () => { void listCatalog(reset) }
      status.replaceChildren(error.message, ' ', action('Reintentar', retry))
      retryIfBusy(error, retry)
    }
  }
}

function installedList() {
  ++listingVersion
  $('mcp-more').hidden = true
  const query = $('mcp-search').value.trim().toLowerCase()
  const entries = [...installations].filter(([id, entry]) => `${id} ${entry.name} ${entry.description}`.toLowerCase().includes(query))
  const grid = make('div', '', { className: 'library-grid' })
  for (const [id, entry] of entries) {
    const item = row(entry, id)
    grid.append(item)
    if (entry.source?.includes('/')) void api(`/api/catalog?name=${encodeURIComponent(entry.source)}`).then(data => {
      if (data.hasIcon && item.isConnected) item.querySelector('.library-mark').replaceWith(visual(data))
    }).catch(() => {})
  }
  $('mcp-items').replaceChildren(grid)
  $('mcp-catalog-status').textContent = entries.length ? '' : 'No hay servidores instalados que coincidan.'
}

function returnLink(href = '/mcp') {
  const back = link('Biblioteca', href, 'library-back')
  back.prepend(icon('arrowLeft'))
  return back
}

function section(title, ...children) {
  const element = make('section', '', { className: 'library-detail-section' })
  element.append(make('h2', title), ...children)
  return element
}

function facts(pairs) {
  const list = make('dl', '', { className: 'settings-facts' })
  for (const [title, value] of pairs) {
    if (!value) continue
    const dd = make('dd')
    dd.append(value)
    const row = make('div')
    row.append(make('dt', title), dd)
    list.append(row)
  }
  return list
}

function hero(entry, buttons) {
  const head = make('div', '', { className: 'library-hero' })
  const content = make('div')
  const controls = make('div', '', { className: 'library-controls' })
  controls.append(...buttons)
  content.append(make('h1', entry.title ?? entry.name))
  if (entry.description) content.append(make('p', entry.description, { className: 'settings-description' }))
  content.append(controls)
  head.append(visual(entry, entry.source || entry.name), content)
  return head
}

async function registryDetail(name, version) {
  const host = $('mcp-detail')
  const entry = await api(`/api/catalog?name=${encodeURIComponent(name)}`)
  if (version !== viewVersion) return
  const installed = [...installations].find(([, value]) => value.source === name)
  const add = installed
    ? link('Administrar', installedLink(installed[0]), 'settings-button library-link-button')
    : action('Añadir', () => openRegistryInstall(entry), 'settings-button library-primary')
  if (!installed && entry.status !== 'active') add.disabled = true
  const versions = make('ul', '', { className: 'library-versions' })
  const seenVersions = new Set()
  const addVersions = rows => {
    for (const row of rows) {
      if (seenVersions.has(row.version)) continue
      seenVersions.add(row.version)
      versions.append(make('li', `${row.version}${row.status === 'active' ? '' : row.status === 'deprecated' ? ' · Deprecada' : ' · Retirada'}`))
    }
  }
  addVersions(entry.versions)
  let cursor = ''
  const versionStatus = make('p', '', { className: 'settings-description' })
  versionStatus.setAttribute('role', 'status')
  const history = action('Consultar historial', async () => {
    history.disabled = true
    versionStatus.textContent = ''
    try {
      const data = await api(`/api/catalog?${new URLSearchParams({ name, versions: '1', cursor })}`)
      if (seenVersions.size >= 200) { versions.replaceChildren(); seenVersions.clear() }
      addVersions(data.versions)
      cursor = data.next
      if (cursor) history.textContent = 'Consultar más versiones'
      else history.hidden = true
    } catch (error) { versionStatus.textContent = error.message }
    finally { history.disabled = false }
  })
  const requirements = make('div', '', { className: 'settings-stack' })
  for (const remote of entry.remotes) {
    requirements.append(make('p', [transportLabel(remote.type), remote.url].filter(Boolean).join(' · ')))
    for (const item of [...remote.headers, ...(remote.variables ?? [])]) {
      requirements.append(make('p', `${item.name}${item.required ? ' (obligatorio)' : ''}${item.secret ? ' · Credencial' : ''}${item.description ? ` — ${item.description}` : ''}`))
    }
  }
  for (const pkg of entry.packages) {
    requirements.append(make('p', [pkg.registryType, pkg.identifier, pkg.version, pkg.runtimeHint].filter(Boolean).join(' · ')))
    for (const item of [...pkg.environment, ...pkg.arguments, ...pkg.runtimeArguments]) {
      requirements.append(make('p', `${item.name}${item.required ? ' (obligatorio)' : ''}${item.description ? ` — ${item.description}` : ''}`))
    }
  }
  host.replaceChildren(returnLink(), hero(entry, [add]),
    ...(requirements.childElementCount ? [section('Conexión y requisitos', requirements)] : []),
    section('Información', facts([
      ['Identificador', entry.name], ['Publicador', entry.publisher], ['Categoría', entry.categoryLabel],
      ['Versión', entry.version], ['Transportes', entry.transports.map(transportLabel).join(', ')],
      ['Licencia', entry.license], ['Publicación', timestamp(entry.published)], ['Actualización', timestamp(entry.updated)],
      ['Estado', entry.status === 'active' ? '' : entry.status === 'deleted' ? 'Retirada' : 'Deprecada'],
      ['Documentación', entry.website ? external('Sitio oficial', entry.website) : ''],
      ['Repositorio', entry.repository ? external('Ver código', entry.repository) : ''],
    ])), section('Versiones en el registro', versions, history, versionStatus))
}

async function installedDetail(id, version) {
  const host = $('mcp-detail')
  const entry = installations.get(id)
  if (!entry) throw new Error('El servidor ya no está instalado.')
  let missing = false
  const [runtime, registry] = await Promise.all([
    api('/api/mcp'),
    entry.source?.includes('/') ? api(`/api/catalog?name=${encodeURIComponent(entry.source)}`).catch(error => {
      missing = error.status === 404
      return null
    }) : null,
  ])
  if (version !== viewVersion) return
  const state = runtime[id]
  const feedback = make('p', state?.error ?? '', { className: 'settings-description' })
  feedback.setAttribute('role', 'status')
  const buttons = [action('Ajustes', () => editServer(entry, { id, existing: true }))]
  function connection(label, operation) {
    buttons.push(action(label, async event => {
      const startsConnection = ['test', 'connect', 'reconnect'].includes(operation)
      const requiresConfirmation = entry.transport === 'stdio' && startsConnection
      if (requiresConfirmation && !globalThis.confirm('¿Ejecutar el proceso STDIO aprobado por el anfitrión?')) return
      const button = event.currentTarget
      let cancelled = false
      const cancel = action('Cancelar conexión', async () => {
        cancel.disabled = true
        try {
          await api('/api/mcp', { id, action: 'disconnect' })
          cancelled = true
          if (version === viewVersion) await installedDetail(id, version)
        } catch (error) { feedback.textContent = error.message }
        finally { cancel.disabled = false }
      })
      if (startsConnection) button.after(cancel)
      button.disabled = true
      feedback.textContent = 'Procesando…'
      try {
        await api('/api/mcp', { id, action: operation, revision: state?.revision, confirmed: requiresConfirmation })
        if (version !== viewVersion || cancelled) return
        await installedDetail(id, version)
        if (operation === 'test' && version === viewVersion) host.querySelector('[role="status"]').textContent = 'La prueba de conexión respondió.'
      } catch (error) {
        if (!cancelled) feedback.textContent = error.message
      } finally { button.disabled = false; cancel.remove() }
    }))
  }
  if (entry.enabled) {
    if (state?.state === 'connected') {
      connection('Desconectar', 'disconnect')
      connection('Reconectar', 'reconnect')
      connection('Descubrir herramientas', 'discover')
    } else if (state?.state === 'connecting') connection('Cancelar conexión', 'disconnect')
    else {
      connection('Conectar', 'connect')
      connection('Probar', 'test')
    }
  }
  buttons.push(action(entry.enabled ? 'Deshabilitar' : 'Habilitar', async () => {
    try {
      await api('/api/mcp-config', { id, action: 'enable', enabled: !entry.enabled })
      if (version === viewVersion) await openLibrary()
    } catch (error) { feedback.textContent = error.message }
  }))
  buttons.push(action('Eliminar', async () => {
    if (!globalThis.confirm(`¿Eliminar ${entry.name} y sus asignaciones?`)) return
    try {
      await api('/api/mcp-config', { id, action: 'remove' })
      if (version === viewVersion) follow('/mcp?tab=installed')
    } catch (error) { feedback.textContent = error.message }
  }, 'settings-button library-remove'))
  const tools = make('div', '', { className: 'settings-stack' })
  for (const tool of state?.tools ?? []) {
    const block = make('article', '', { className: 'library-tool' })
    block.append(make('h3', tool.name), make('p', tool.description || 'Sin descripción.', { className: 'settings-description' }))
    if (tool.inputSchema) block.append(action('Ver esquema', () => openDialog(tool.name, make('pre', JSON.stringify(tool.inputSchema, null, 2)))))
    const permissions = make('div', '', { className: 'library-controls' })
    for (const [target, assignments] of [['', config.tools], ...config.subagents.map(agent => [agent.name, agent.tools])]) {
      const checkbox = make('input', '', { type: 'checkbox', checked: (assignments[id] ?? []).includes(tool.name), disabled: !tool.inputSchema })
      checkbox.addEventListener('change', async () => {
        const allowed = checkbox.checked
        checkbox.disabled = true
        try {
          await api('/api/mcp-config', { id, action: 'permission', target, tool: tool.name, allowed })
          const result = new Set(assignments[id] ?? [])
          if (allowed) result.add(tool.name)
          else result.delete(tool.name)
          assignments[id] = [...result]
        } catch (error) {
          checkbox.checked = !allowed
          feedback.textContent = error.message
        } finally { checkbox.disabled = false }
      })
      const label = field(target || 'Orquestador', checkbox).label
      label.className = 'mcp-checkbox'
      permissions.append(label)
    }
    block.append(permissions)
    tools.append(block)
  }
  if (!tools.childElementCount) tools.append(make('p', 'Aún no hay herramientas descubiertas.', { className: 'settings-description' }))
  host.replaceChildren(returnLink('/mcp?tab=installed'), hero({ ...entry, ...(registry ? { hasIcon: registry.hasIcon, category: registry.category } : {}) }, buttons),
    make('p', labels[state?.state] || 'Configurado', { className: 'settings-description' }), feedback,
    ...(registry?.status === 'deleted' || missing ? [make('p', registry?.status === 'deleted'
      ? 'El registro retiró esta integración. Se conserva tu instalación.'
      : 'No hay una ficha disponible en la caché. Se conserva tu instalación.', { className: 'settings-description' })] : []),
    section('Herramientas descubiertas', tools),
    section('Configuración', facts([
      ['Identificador', id], ['Transporte', transportLabel(entry.transport)], ['Versión configurada', entry.sourceVersion],
      ['Ficha', registry ? link(registry.title, detailLink(registry.name)) : ''],
    ])))
}

function follow(url) {
  const anchor = link('', url)
  $('mcp-library').append(anchor)
  anchor.click()
  anchor.remove()
}

function openDialog(title, ...content) {
  $('mcp-edit-title').textContent = title
  $('mcp-edit-status').textContent = ''
  $('mcp-edit-content').replaceChildren(...content)
  if (!dialog.open) dialog.showModal()
}

function editServer(entry, { id = '', existing = false, next, packageInfo, remoteInfo } = {}) {
  const { legacy, ...clean } = entry
  const form = make('form', '', { className: 'settings-stack' })
  const identifier = make('input', '', { value: id, required: true, maxLength: 24, pattern: '[a-z][a-z0-9_]{0,23}' })
  const fields = createMcpFields(make, field, clean, () => {})
  const save = make('button', existing ? 'Guardar cambios' : 'Añadir servidor', { type: 'submit', className: 'settings-button settings-primary' })
  if (packageInfo) {
    const specs = [...packageInfo.runtimeArguments, ...packageInfo.arguments, ...packageInfo.environment]
    const hints = specs.map(item => `${item.name}${item.required ? ' (obligatorio)' : ''}${item.secret ? ' · Credencial' : ''}`)
    form.append(make('p', [packageInfo.identifier, packageInfo.version, packageInfo.runtimeHint].filter(Boolean).join(' · ')))
    if (hints.length) form.append(make('p', hints.join(', '), { className: 'settings-description' }))
  }
  if (remoteInfo?.headers.length) {
    form.append(make('p', `Cabeceras: ${remoteInfo.headers.map(item =>
      `${item.name}${item.required ? ' (obligatoria)' : ''}`).join(', ')}`, { className: 'settings-description' }))
  }
  form.append(field('Identificador', identifier).label, fields.editor, save)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (save.disabled) return
    save.disabled = true
    try {
      await api('/api/mcp-config', {
        id: existing ? id : identifier.value, ...(existing ? { newId: identifier.value } : {}),
        action: existing ? 'edit' : 'add', config: fields.read(),
      })
      if (next) next()
      else {
        dialog.close()
        follow(installedLink(identifier.value))
      }
    } catch (error) { $('mcp-edit-status').textContent = error.message }
    finally { save.disabled = false }
  })
  openDialog(existing ? 'Editar servidor' : 'Añadir servidor', form)
}

function custom() {
  openDialog('Añadir servidor',
    action('Configurar URL o comando', () => editServer({ name: '', description: '', enabled: false, transport: 'http', url: '', headers: {} })),
    action('Importar JSON', importDialog))
}

function importDialog() {
  const input = make('textarea', '', { maxLength: 64_000, rows: 6, spellcheck: false, autocomplete: 'off' })
  const next = action('Revisar servidores', () => {
    try {
      const candidates = importMcp(input.value)
      const selected = new Set()
      const rows = candidates.map(([id, entry]) => {
        const duplicate = installations.has(id)
        const box = make('input', '', { type: 'checkbox', disabled: duplicate, checked: !duplicate })
        if (!duplicate) selected.add(id)
        box.addEventListener('change', () => { if (box.checked) selected.add(id); else selected.delete(id) })
        const label = field(`${id} · ${duplicate ? 'Identificador en uso' : transportLabel(entry.transport)}`, box).label
        label.className = 'mcp-checkbox'
        return label
      })
      openDialog('Seleccionar servidores', ...rows, action('Configurar selección', () => {
        const queue = candidates.filter(([id]) => selected.has(id))
        if (!queue.length || queue.length + installations.size > 8) {
          $('mcp-edit-status').textContent = 'Selecciona servidores sin exceder el límite de ocho.'
          return
        }
        function review() {
          const current = queue.shift()
          if (current) editServer(current[1], { id: current[0], next: review })
          else { dialog.close(); follow('/mcp?tab=installed') }
        }
        review()
      }))
    } catch (error) { $('mcp-edit-status').textContent = error.message }
  })
  openDialog('Importar configuración JSON', field('Configuración MCP', input).label,
    make('p', 'Usa referencias MCP_SECRET_… en lugar de credenciales.', { className: 'settings-description' }), next)
}

async function addFromCatalog(name) {
  openDialog('Añadir integración', make('p', 'Consultando opciones…'))
  try {
    const data = await api(`/api/catalog?name=${encodeURIComponent(name)}`)
    if (dialog.open) openRegistryInstall(data)
  } catch (error) { if (dialog.open) $('mcp-edit-status').textContent = error.message }
}

function openRegistryInstall(entry) {
  if (entry.status !== 'active') { openDialog('Integración no disponible', make('p', 'Esta versión no está activa en el registro.')); return }
  const base = {
    name: entry.title.slice(0, 80), description: entry.description.slice(0, 400), enabled: false,
    source: entry.name, sourceVersion: entry.version,
  }
  const id = entry.name.split('/').at(-1).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '').slice(0, 24)
  const options = []
  for (const remote of entry.remotes.filter(item => item.type === 'streamable-http')) {
    const url = remote.url && !/%7b|%7d|[{}]/i.test(remote.url) && !remote.variables?.length ? remote.url : ''
    options.push(action(`Streamable HTTP${remote.url ? ` · ${remote.url}` : ''}`, () =>
      editServer({ ...base, transport: 'http', url, headers: {} }, { id, remoteInfo: remote })))
    if (!url) options.push(make('p', 'Completa la URL del servicio según su documentación.', { className: 'settings-description' }))
    if (remote.headers.length) options.push(make('p', `Cabeceras declaradas: ${remote.headers.map(header => header.name).join(', ')}`, { className: 'settings-description' }))
  }
  for (const pkg of entry.packages.filter(item => item.transport === 'stdio')) {
    options.push(action(`STDIO · ${pkg.identifier}${pkg.version ? ` ${pkg.version}` : ''}`, () =>
      editServer({ ...base, transport: 'stdio', command: '', args: [], env: {} }, { id, packageInfo: pkg })))
    options.push(make('p', `Registro: ${pkg.registryType || 'no indicado'}. Usa un ejecutable instalado y aprobado por el anfitrión.`, { className: 'settings-description' }))
  }
  openDialog(`Añadir ${entry.title}`, ...(options.length ? options : [make('p', 'El registro no publica una opción compatible.')]))
}

async function refreshCatalog(operation) {
  try {
    await api('/api/catalog', { action: operation })
    if (visible()) void listCatalog(true)
    else if (location.pathname === '/mcp') void openLibrary()
  } catch (error) { $('mcp-catalog-status').textContent = error.message }
}

async function manageCatalog(version, message = '') {
  clearTimeout(refreshTimer)
  const request = ++manageVersion
  const status = await api('/api/catalog?status=1')
  if (version !== viewVersion || request !== manageVersion) return
  const interval = make('input', '', { type: 'number', min: 5, max: 1440, step: 1, value: String(status.interval) })
  const feedback = make('p', message || status.error, { className: 'settings-description' })
  feedback.setAttribute('role', 'status')
  const commands = make('div', '', { className: 'library-controls' })
  const command = (label, payload, success) => action(label, async event => {
    const button = event.currentTarget
    button.disabled = true
    try {
      await api('/api/catalog', payload())
      await manageCatalog(version, success)
    } catch (error) { feedback.textContent = error.message }
    finally { button.disabled = false }
  })
  commands.append(
    command('Actualizar', () => ({ action: 'refresh' }), 'Actualización solicitada.'),
    command('Reconstruir', () => ({ action: 'rebuild' }), 'Reconciliación completa solicitada.'),
    action('Limpiar caché', async event => {
      if (!globalThis.confirm('¿Vaciar la caché de la biblioteca y liberar espacio? Se detendrá la sincronización en curso. Las instalaciones no cambian.')) return
      clearTimeout(refreshTimer)
      manageVersion++
      const button = event.currentTarget
      button.disabled = true
      feedback.textContent = 'Vaciando la caché y liberando espacio…'
      try { await api('/api/catalog', { action: 'clear', confirmed: true }); await manageCatalog(version, 'Caché limpiada.') }
      catch (error) { feedback.textContent = error.message }
      finally { button.disabled = false }
    }),
  )
  $('mcp-manage').replaceChildren(returnLink(), make('h1', 'Gestionar catálogo'), facts([
    ['Fuente', external('MCP Registry oficial', 'https://registry.modelcontextprotocol.io/')],
    ['Última sincronización', timestamp(status.lastSync)], ['Integraciones disponibles', String(status.count)],
    ['Estado', ({ downloading: 'Descargando páginas', publishing: 'Publicando cambios', clearing: 'Liberando espacio' })[status.phase] ??
      (status.syncing ? 'Sincronizando' : status.error ? 'Error de sincronización' : 'En espera')],
    ['Páginas preparadas', status.pages ? String(status.pages) : ''],
    ['Tamaño de la caché', `${((status.cacheBytes ?? status.bytes) / 1024 / 1024).toFixed(2)} MiB`],
    ['Espacio en disco (SQLite)', `${(status.bytes / 1024 / 1024).toFixed(2)} MiB`],
  ]), commands, section('Actualización automática', field('Intervalo en minutos', interval).label,
    command('Guardar intervalo', () => ({ action: 'interval', minutes: Number(interval.value) }), 'Intervalo guardado.')), feedback)
  if (status.syncing || status.phase === 'clearing') refreshTimer = setTimeout(() => {
    if (version === viewVersion && location.pathname === '/mcp' && !$('mcp-manage').hidden) void manageCatalog(version).catch(error => { feedback.textContent = error.message })
  }, 3000)
}

export async function openLibrary() {
  const version = ++viewVersion
  ++listingVersion
  clearTimeout(refreshTimer)
  clearTimeout(searchTimer)
  const query = new URLSearchParams(location.search)
  const detail = query.has('server') || query.has('installation')
  const manage = !detail && query.has('manage')
  browsing = !detail && !manage
  $('mcp-browse').hidden = !browsing
  $('mcp-detail').hidden = !detail
  $('mcp-manage').hidden = !manage
  const loading = detail ? $('mcp-detail') : manage ? $('mcp-manage') : $('mcp-catalog-status')
  loading.textContent = 'Cargando…'
  $('settings-content').scrollTop = 0
  activeTab = query.get('tab') === 'installed' ? 'installed' : 'explore'
  for (const tab of ['explore', 'installed']) {
    if (tab === activeTab) $(`mcp-${tab}`).setAttribute('aria-current', 'page')
    else $(`mcp-${tab}`).removeAttribute('aria-current')
  }
  $('mcp-categories').hidden = activeTab !== 'explore'
  try {
    if (manage) { await manageCatalog(version); return }
    await loadInstallations()
    if (version !== viewVersion) return
    if (query.has('server')) await registryDetail(query.get('server'), version)
    else if (query.has('installation')) await installedDetail(query.get('installation'), version)
    else if (activeTab === 'installed') installedList()
    else { filters(); await listCatalog(true) }
  } catch (error) {
    if (version === viewVersion) {
      const retry = () => { void openLibrary() }
      loading.replaceChildren(...(browsing ? [] : [returnLink()]), make('p', error.message), action('Reintentar', retry))
      retryIfBusy(error, retry)
    }
  }
}

$('mcp-add').addEventListener('click', custom)
$('mcp-close').addEventListener('click', () => dialog.close())
document.addEventListener('click', event => {
  for (const menu of document.querySelectorAll('.library-menu[open]')) {
    if (!menu.contains(event.target) || event.target.closest('a')) menu.open = false
  }
})
$('mcp-search').addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => { if (activeTab === 'installed') installedList(); else void listCatalog(true) }, 180)
})
$('mcp-more').addEventListener('click', () => { page++; void listCatalog(false) })
