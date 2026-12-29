import { loginUrlFor } from './core/api.js';
import { confirmDialog } from './ui/focus.js';
import { ggufAuxiliaryRole } from './gguf-role.js';

const STORE = '/api/model-store';
const TAB_TITLE = { mine: 'En el servidor', downloads: 'Descargas', storage: 'Almacenamiento' };
const STATES = {
  downloading: 'Descargando', queued: 'En cola', paused: 'En pausa', failed: 'Fallida',
  cancelled: 'Cancelada', completed: 'Completada',
};
const SUCCESS = { cancel: 'Descarga cancelada.', resume: 'Reanudación solicitada.', load: 'Modelo cargado.',
  unload: 'Modelo descargado de la memoria.', delete: 'Archivo eliminado.', quota: 'Límite actualizado.' };
const number = new Intl.NumberFormat('es', { maximumFractionDigits: 1 });
const make = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);
const note = (text = '', props = {}) => make('p', text, { className: 'settings-description', ...props });
const button = (text, props = {}) => make('button', text, { className: 'settings-button', type: 'button', ...props });
const badge = (text, active = false) => make('span', text, { className: `model-badge${active ? '' : ' model-badge--plain'}` });

export function formatModelBytes(value) {
  if (value == null) return 'Tamaño desconocido';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${number.format(value)} ${units[unit]}`;
}

// Shared by provider administration and the model store; authentication behavior is the same.
export async function requestModelAdmin(path, payload, signal) {
  let response;
  try {
    response = await fetch(path, payload ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    } : { cache: 'no-store', signal });
  } catch {
    throw new Error('Sin conexión con el servidor.');
  }
  if (response.status === 401) {
    location.assign(loginUrlFor(location));
    throw Object.assign(new Error('La sesión ha caducado.'), { status: 401 });
  }
  if (!response.ok) {
    let message = '';
    try { message = (await response.text()).trim().slice(0, 250); } catch { /* respuesta ilegible */ }
    throw Object.assign(new Error(message || `No se pudo completar la solicitud (${response.status}).`), { status: response.status });
  }
  return response.status === 204 ? undefined : response.json();
}

const AUXILIARY_INSTALL_ERROR = 'Este archivo GGUF auxiliar requiere el modelo base y no se instala por separado. Elegí los pesos del modelo base.';

export function ggufAuxiliaryLabel(file) {
  const role = ggufAuxiliaryRole(file.path);
  if (role === 'mtp') return 'MTP auxiliar · requiere el modelo base';
  if (role === 'mmproj') return 'mmproj auxiliar · requiere el modelo base';
  return file.format === 'gguf' && file.kind === 'auxiliary' ? 'GGUF auxiliar · requiere el modelo base' : null;
}

async function requestStore(payload, signal) {
  try { return await requestModelAdmin(STORE, payload, signal); }
  catch (error) {
    let code = error.message;
    try { code = JSON.parse(code)?.error; } catch { /* El servidor puede responder en texto. */ }
    if (code === 'auxiliary-model') throw Object.assign(new Error(AUXILIARY_INSTALL_ERROR), { status: error.status });
    throw error;
  }
}

const readStore = signal => requestStore(undefined, signal);
async function changeStore(payload) {
  const result = await requestStore(payload);
  if (result?.ok !== true) throw new Error('El servidor no confirmó la operación.');
}

function routeLink(text, href) {
  const link = make('a', text, { href, className: 'library-back' });
  link.dataset.moduleLink = '';
  return link;
}

function setMessage(node, message, error = false) {
  if (node.textContent !== message) node.textContent = message;
  node.dataset.kind = error ? 'error' : '';
}

function statusNode(text = '') {
  const node = note(text, { className: 'settings-description models-status model-store-status' });
  node.setAttribute('role', 'status');
  return node;
}

function storageView(submit) {
  const facts = make('dl', '', { className: 'model-library-facts' });
  const labels = {
    total: 'Espacio total', available: 'Espacio disponible', used: 'Espacio utilizado por modelos',
    partial: 'Descargas parciales', limit: 'Límite actual',
  };
  const values = Object.fromEntries(Object.entries(labels).map(([key, name]) => {
    const fact = make('div');
    const value = make('dd');
    fact.append(make('dt', name), value);
    facts.append(fact);
    return [key, value];
  }));
  const form = make('form', '', { className: 'model-store-form', noValidate: true });
  const input = make('input', '', { type: 'text', inputMode: 'numeric' });
  input.setAttribute('aria-describedby', 'model-store-quota-hint');
  const label = make('label', 'Límite de almacenamiento (bytes)');
  label.append(input);
  const save = button('Guardar límite', { type: 'submit', className: 'settings-button settings-primary' });
  form.append(label, save, note('Dejá el campo vacío para quitar el límite. 1 GiB equivale a 1073741824 bytes.', { id: 'model-store-quota-hint' }));
  let dirty = false;
  input.addEventListener('input', () => { dirty = true; });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const raw = input.value.trim();
    const limit = raw === '' ? null : /^\d+$/u.test(raw) ? Number(raw) : NaN;
    return submit({ action: 'quota', limit }, () => { dirty = false; });
  });
  return {
    facts, form, save,
    update(storage) {
      for (const [key, value] of Object.entries(values)) {
        const text = key === 'limit' && storage.limit == null ? 'Sin límite' : formatModelBytes(storage[key]);
        if (value.textContent !== text) value.textContent = text;
      }
      if (!dirty) input.value = storage.limit == null ? '' : String(storage.limit);
    },
  };
}

export function openModelManagement({ host, tab, signal }) {
  if (signal?.aborted) return;
  const title = make('h2', TAB_TITLE[tab], { tabIndex: -1 });
  const refreshButton = button('Actualizar');
  const header = make('div', '', { className: 'settings-bar model-store-heading' });
  header.append(title, refreshButton);
  const availability = statusNode('Consultando el servidor…');
  const feedback = statusNode();
  const summary = statusNode();
  const content = make('div', '', { className: 'model-library-section', hidden: true });
  host.replaceChildren(header, availability, feedback, content);

  let snapshot;
  let timer;
  let fetching;
  let mutating = false;
  let offline = false;
  let unauthorized = false;
  let lastRows;
  const downloadValues = [];
  const rowActions = new Map();
  const list = make('ul', '', { className: 'models-list model-store-list', ariaLabel: TAB_TITLE[tab] });
  const empty = note(tab === 'downloads' ? 'Todavía no hay descargas.' : 'Todavía no hay modelos instalados en el servidor.');
  const storage = tab === 'storage' ? storageView(mutate) : null;
  if (storage) content.append(storage.facts, storage.form);
  else content.append(summary, empty, list, routeLink('Explorar Hugging Face', '/models?tab=explore'));

  function action(label, actionName, item, { disabled = false, danger = false } = {}) {
    const node = button(label, { disabled, className: danger ? 'settings-button models-danger' : 'settings-button' });
    const key = `${actionName}:${item.id}`;
    node.setAttribute('aria-label', `${label}: ${item.name}`);
    node.dataset.storeAction = key;
    rowActions.set(key, node);
    node.addEventListener('click', () => mutate({ action: actionName, id: item.id }, undefined, danger ? item.name : null));
    return node;
  }

  function modelRow(model, runtime) {
    const active = runtime.activeId === model.id;
    const row = make('li', '', { className: 'model-row' });
    const heading = make('div', '', { className: 'model-row-head' });
    heading.append(make('strong', model.name));
    if (active) heading.append(badge('En memoria', true));
    const controls = make('div', '', { className: 'model-library-actions' });
    if (runtime.enabled) controls.append(action(active ? 'Descargar de memoria' : 'Cargar', active ? 'unload' : 'load', model, { disabled: runtime.busy }));
    if (model.deletable && !active) controls.append(action('Eliminar', 'delete', model, { danger: true }));
    row.append(heading, note([formatModelBytes(model.bytes), model.quantization, model.repoId].filter(Boolean).join(' · ')));
    if (controls.children.length) row.append(controls);
    return row;
  }

  function downloadRow(download) {
    const row = make('li', '', { className: 'model-row' });
    const heading = make('div', '', { className: 'model-row-head' });
    heading.append(make('strong', download.name), badge(STATES[download.state] ?? download.state, download.state === 'completed'));
    const progress = make('progress');
    progress.setAttribute('aria-label', `Progreso de ${download.name}`);
    const stats = note();
    downloadValues.push({ progress, stats });
    row.append(heading, progress, stats);
    const controls = make('div', '', { className: 'model-library-actions' });
    if (download.error) row.append(note(download.error, { className: 'settings-description model-store-error' }));
    if (download.state === 'downloading' || download.state === 'queued') controls.append(action('Cancelar', 'cancel', download));
    if (download.resumable && ['paused', 'failed', 'cancelled'].includes(download.state)) controls.append(action('Reanudar', 'resume', download));
    if (controls.children.length) row.append(controls);
    return row;
  }

  function render() {
    content.hidden = !snapshot?.enabled;
    if (!snapshot?.enabled) return;
    if (storage) { storage.update(snapshot.storage); return; }
    const { models, downloads, runtime } = snapshot;
    if (tab === 'mine') setMessage(summary, !runtime.enabled ? 'El motor local no está habilitado.'
      : runtime.busy ? 'Motor local ocupado.' : 'El servidor carga un modelo local a la vez.');
    const rows = tab === 'mine' ? models : downloads;
    // Transfer counters update without replacing DOM controls/focus on each poll.
    const state = JSON.stringify(tab === 'mine' ? [models, runtime] : downloads.map(({ received, total, speed, ...row }) => row));
    if (state !== lastRows) {
      const active = document.activeElement;
      const restore = active?.dataset?.storeAction && list.contains(active);
      lastRows = state;
      rowActions.clear();
      downloadValues.length = 0;
      list.replaceChildren(...(tab === 'mine' ? models.map(model => modelRow(model, runtime)) : downloads.map(downloadRow)));
      if (restore) {
        const target = rowActions.get(active.dataset.storeAction);
        (target && !target.disabled ? target : title).focus({ preventScroll: true });
      }
    }
    empty.hidden = rows.length !== 0;
    if (tab === 'downloads') downloads.forEach(({ received, total, speed }, index) => {
      const { progress, stats } = downloadValues[index];
      if (total > 0) {
        progress.max = total;
        progress.value = received;
      } else progress.removeAttribute('value');
      const text = `${formatModelBytes(received)} de ${total > 0 ? formatModelBytes(total) : 'tamaño desconocido'} · ${formatModelBytes(speed)}/s`;
      if (stats.textContent !== text) stats.textContent = text;
    });
  }

  function schedule() {
    clearTimeout(timer);
    if (signal?.aborted || mutating || unauthorized) return;
    const active = snapshot?.runtime.busy || snapshot?.downloads.some(item => item.state === 'downloading' || item.state === 'queued');
    timer = setTimeout(() => void refresh(), active ? 2000 : 5000);
  }

  function refresh() {
    if (signal?.aborted || unauthorized) return;
    if (fetching) return fetching;
    clearTimeout(timer);
    fetching = (async () => {
      try {
        const result = await readStore(signal);
        if (signal?.aborted) return;
        snapshot = result;
        offline = false;
        render();
        setMessage(availability, snapshot.enabled ? '' : 'La gestión de modelos no está habilitada en el servidor.');
      } catch (error) {
        if (signal?.aborted) return;
        offline = true;
        unauthorized = error.status === 401 || error.status === 403;
        setMessage(availability, `${snapshot ? 'Datos sin actualizar. ' : ''}${error.message}`, true);
      } finally {
        fetching = null;
        refreshButton.disabled = unauthorized;
        schedule();
      }
    })();
    return fetching;
  }

  async function mutate(payload, accepted, deleteName = null) {
    if (signal?.aborted || mutating || !snapshot?.enabled) return;
    if (offline) { setMessage(feedback, 'Actualizá los datos antes de realizar cambios.', true); return; }
    if (payload.action === 'quota' && payload.limit !== null && !Number.isSafeInteger(payload.limit)) {
      setMessage(feedback, 'El límite debe ser un número entero de bytes válido.', true);
      return;
    }
    mutating = true;
    clearTimeout(timer);
    if (storage) storage.save.disabled = true;
    try {
      await fetching;
      if (signal?.aborted || !snapshot.enabled || offline) return;
      if (deleteName && !await confirmDialog({
        title: 'Eliminar modelo del servidor', body: `Se eliminará el archivo de ${deleteName}. No se eliminarán conversaciones ni configuraciones.`,
        confirmLabel: 'Eliminar archivo', danger: true,
      })) return;
      if (signal?.aborted) return;
      setMessage(feedback, 'Procesando…');
      await changeStore(payload);
      if (signal?.aborted) return;
      accepted?.();
      setMessage(feedback, SUCCESS[payload.action]);
      await refresh();
    } catch (error) {
      if (!signal?.aborted) setMessage(feedback, error.message, true);
    } finally {
      mutating = false;
      if (storage) storage.save.disabled = false;
      schedule();
    }
  }

  refreshButton.addEventListener('click', () => { if (!mutating) return refresh(); });
  signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return refresh();
}

function pinnedFiles(model, page) {
  return model && page && /^[a-f0-9]{40}$/iu.test(model.revision ?? '') &&
    page.repoId === model.id && page.revision === model.revision ? page.files : [];
}

function fileLabel(file) {
  return [file.path, file.quantization, formatModelBytes(file.bytes)].filter(Boolean).join(' · ');
}

function ggufMemoryGuidance(bytes) {
  return `RAM orientativa: pesos ≈ ${formatModelBytes(bytes)} (tamaño del archivo), más memoria para el contexto y el motor. El adicional depende del modelo y del contexto; el tamaño no garantiza que el modelo entre en memoria ni que sea compatible.`;
}

export function createServerInstall(signal) {
  const element = make('div', '', { className: 'model-store-install' });
  const form = make('form', '', { className: 'model-store-form', hidden: true });
  const label = make('label', 'Archivo GGUF y cuantización');
  const select = make('select', '', { required: true });
  label.append(select);
  const submit = button('Instalar en el servidor', { type: 'submit', className: 'settings-button settings-primary', disabled: true });
  const hint = note('Se descarga en el servidor (Moto G54), no en este navegador. La descarga puede continuar si cerrás esta página. Revisá la licencia del repositorio.');
  const memory = note('', { hidden: true });
  const status = statusNode();
  const retry = button('Reintentar consulta', { hidden: true });
  const downloads = routeLink('Ver descargas', '/models?tab=downloads');
  downloads.hidden = true;
  form.append(label, submit, hint, memory);
  element.append(form, status, retry, downloads);

  let selection;
  let loading = false;
  let working = false;
  let checking = false;
  let enabled;
  function controls() {
    element.hidden = !selection;
    form.hidden = enabled !== true;
    select.disabled = loading || working;
    const file = selection?.files.find(file => file.path === select.value);
    memory.hidden = !file;
    memory.textContent = file ? ggufMemoryGuidance(file.bytes) : '';
    submit.disabled = loading || working || !file || enabled !== true;
  }

  async function refresh(message) {
    if (checking || signal?.aborted) return;
    checking = true;
    retry.hidden = true;
    setMessage(status, message || 'Consultando el servidor…');
    try {
      const data = await readStore(signal);
      if (signal?.aborted) return;
      enabled = data.enabled;
      setMessage(status, enabled ? message : 'La gestión de modelos no está habilitada en el servidor.');
    } catch (error) {
      if (signal?.aborted) return;
      enabled = undefined;
      setMessage(status, message ? `${message} No se pudo actualizar: ${error.message}` : error.message, true);
      retry.hidden = error.status === 401 || error.status === 403;
    } finally {
      checking = false;
      controls();
    }
  }

  select.addEventListener('change', controls);
  retry.addEventListener('click', () => refresh(''));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const path = select.value;
    if (signal?.aborted || working || loading || !enabled || !selection?.files.some(file => file.path === path)) return;
    const { repoId, revision } = selection;
    working = true;
    controls();
    try {
      setMessage(status, 'Solicitando la descarga…');
      await changeStore({ action: 'start', repoId, revision, path });
      if (signal?.aborted) return;
      downloads.hidden = false;
      if (selection?.repoId === repoId && selection.revision === revision && select.value === path) select.value = '';
      await refresh('La descarga se solicitó al servidor.');
    } catch (error) {
      if (!signal?.aborted) setMessage(status, error.message, true);
    } finally {
      working = false;
      controls();
    }
  });

  return {
    element,
    update(model, page, pending) {
      const files = pinnedFiles(model, page).filter(file => file.format === 'gguf' && file.kind === 'weights' &&
        !ggufAuxiliaryLabel(file) && file.bytes > 0 && (file.shard?.count ?? 1) === 1 && (file.lfsSha256 || file.gitOid));
      loading = pending;
      const changed = selection?.repoId !== model.id || selection?.revision !== model.revision;
      if (files.length) {
        const previous = changed ? '' : select.value;
        selection = { repoId: model.id, revision: model.revision, files };
        select.replaceChildren(make('option', 'Elegí un archivo GGUF', { value: '' }),
          ...files.map(file => make('option', fileLabel(file), { value: file.path })));
        select.value = files.some(file => file.path === previous) ? previous : '';
        if (enabled === undefined && !checking && retry.hidden) void refresh('');
      } else selection = null;
      controls();
    },
  };
}

let browserInstall;
// Register only when the browser integration has attached its event handler.
export function enableBrowserModelInstall(validateSource, readAvailability) {
  const registration = { validateSource, readAvailability };
  browserInstall = registration;
  return () => { if (browserInstall === registration) browserInstall = undefined; };
}

export function createBrowserInstall(model, page, signal) {
  const registration = browserInstall;
  if (!globalThis.isSecureContext || !registration || !page || signal?.aborted) return null;
  const { validateSource, readAvailability } = registration;
  const element = make('div', '', { className: 'model-store-install' });
  const eligible = [];
  for (const file of page.files) {
    if (ggufAuxiliaryLabel(file)) continue; // Already labeled in the catalog's file list.
    const label = fileLabel(file);
    let source;
    try { source = validateSource(model, page, file); } catch (error) {
      if (error.code === 'sharded-model' || error.code === 'model-too-large') {
        element.append(note(`${label} · No instalable en este navegador. ${error.message}`));
      }
      continue;
    }
    const install = button('Instalar en este navegador', { disabled: Boolean(readAvailability) });
    install.setAttribute('aria-label', `Instalar en este navegador: ${label}`);
    const availability = note(readAvailability ? 'Comprobando el espacio disponible…' : '');
    availability.setAttribute('role', 'status');
    eligible.push({ source, install, availability });
    install.addEventListener('click', () => {
      if (!install.disabled && globalThis.isSecureContext && !signal?.aborted && browserInstall === registration) {
        const { repoId, revision, path, bytes: size } = source;
        document.dispatchEvent(new CustomEvent('personal-ai:browser-install', { detail: { repoId, revision, path, size, source } }));
      }
    });
    const row = make('div', '', { className: 'model-library-actions' });
    row.append(note(label), install);
    element.append(row, note(ggufMemoryGuidance(source.bytes)), availability);
  }
  if (readAvailability && eligible.length) void Promise.resolve().then(readAvailability).then(caps => {
    if (signal?.aborted || browserInstall !== registration) return;
    for (const { source, install, availability } of eligible) {
      const space = caps?.availableBytes;
      const tooLittle = Number.isFinite(space) && space < source.bytes;
      install.disabled = tooLittle;
      availability.textContent = tooLittle
        ? `No hay espacio suficiente para la descarga: disponible aprox. ${formatModelBytes(space)}. Liberá espacio y actualizá la ficha.` : '';
    }
  }, () => {
    if (signal?.aborted || browserInstall !== registration) return;
    for (const { install, availability } of eligible) {
      install.disabled = false;
      availability.textContent = 'No se pudo estimar el espacio disponible antes de descargar.';
    }
  });
  return element.children.length ? element : null;
}
