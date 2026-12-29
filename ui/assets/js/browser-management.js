import { browserEngine, browserModelSource, probeBrowserEngine } from './browser-engine.js';
import { enableBrowserModelInstall, formatModelBytes, ggufAuxiliaryLabel } from './model-management.js';
import { BROWSER_AUXILIARY_MESSAGE } from './browser-chat.js';
import { confirmDialog } from './ui/focus.js';

const reasons = {
  'insecure-context': 'Abrí la app por HTTPS de confianza o desde localhost en este dispositivo. El acceso por HTTP a una IP de la red no es seguro.',
  'wasm-unavailable': 'Este navegador no admite las funciones de WebAssembly necesarias.',
  'worker-unavailable': 'Este navegador no admite trabajadores de Web para ejecutar el modelo.',
  'storage-unavailable': 'El almacenamiento privado escribible o los bloqueos del navegador no están disponibles.',
  'browser-api-unavailable': 'Este navegador no admite descargas en flujo con cancelación.',
};
const errors = {
  'invalid-source': 'Elegí un archivo GGUF válido de una versión fija del catálogo público.',
  'invalid-download': 'Hugging Face no devolvió el archivo GGUF completo esperado.',
  quota: 'No hay espacio suficiente en el almacenamiento de este navegador.',
  'storage-cleanup-failed': 'No se pudo limpiar la descarga incompleta. Volvé a descargar el archivo para reemplazarla.',
  'model-loaded': 'Liberá la memoria del modelo antes de eliminarlo.',
};
const errorText = (error, fallback) => ['sharded-model', 'model-too-large'].includes(error?.code) ? error.message
  : error?.code === 'auxiliary-model' ? BROWSER_AUXILIARY_MESSAGE
    : errors[error?.code] ?? reasons[error?.code] ?? fallback;
const installEvent = 'personal-ai:browser-install';

function mount(host, doc) {
  const make = (tag, textContent = '', props = {}) => Object.assign(doc.createElement(tag), { textContent, ...props });
  const note = text => make('p', text, { className: 'settings-description' });
  const status = (text = '') => {
    const node = make('p', text, { className: 'settings-description models-status', tabIndex: -1 });
    node.setAttribute('role', 'status');
    return node;
  };
  const message = (node, text, error = false) => {
    node.dataset.kind = error ? 'error' : '';
    node.textContent = text;
  };
  const button = (text, click, className = 'settings-button') => {
    const node = make('button', text, { type: 'button', className });
    node.addEventListener('click', click);
    return node;
  };
  const refreshButton = button('Actualizar', () => { if (!busy) void refresh(); });
  const persistButton = button('Solicitar almacenamiento persistente', requestPersistence);
  const title = make('h2', 'En este navegador', { tabIndex: -1 });
  const header = make('div', '', { className: 'settings-bar model-store-heading' });
  header.append(title, refreshButton);
  const capability = status('Comprobando las capacidades del navegador…');
  const feedback = status();
  const persistence = note('');
  const facts = make('dl', '', { className: 'model-library-facts' });
  const storage = {};
  for (const [key, label] of [
    ['quota', 'Cuota estimada del sitio'], ['usage', 'Usado por el sitio'],
    ['availableBytes', 'Disponible'], ['models', 'Usado por modelos descargados'],
  ]) {
    const item = make('div');
    storage[key] = make('dd');
    item.append(make('dt', label), storage[key]);
    facts.append(item);
  }
  const actions = make('div', '', { className: 'models-actions' });
  actions.append(persistButton);
  const list = make('ul', '', { className: 'models-list model-store-list' });
  list.setAttribute('aria-label', 'Modelos descargados en este navegador');
  const empty = note('Todavía no hay modelos descargados en este navegador.');
  const content = make('div', '', { className: 'model-library-section', hidden: true });
  content.append(facts, persistence, actions, empty, list);
  host.replaceChildren(header, capability, feedback, content);
  host.classList?.add('model-store-panel');
  host.hidden = false;

  // Keep transfer actions visible outside Mis modelos, including the catalog that starts them.
  const transfers = make('section', '', { className: 'model-store-panel', hidden: true });
  transfers.setAttribute('aria-label', 'Descarga en este navegador');
  const transferStatus = status();
  const transferBody = make('div', '', { className: 'model-row', hidden: true });
  transfers.append(transferStatus, transferBody);
  (host.closest('.models-view') ?? host).append(transfers);

  let caps, models, reading, busy, rowButtons = [];
  function controls() {
    refreshButton.disabled = Boolean(reading || busy);
    persistButton.hidden = !caps?.canRequestPersistence || caps.persisted === true;
    persistButton.disabled = Boolean(reading || busy);
    for (const action of rowButtons) action.disabled = Boolean(reading || busy);
  }

  function renderModels() {
    const loadedId = browserEngine.loadedModel?.id;
    rowButtons = [];
    list.replaceChildren(...(models ?? []).map(model => {
      const row = make('li', '', { className: 'model-row' });
      const heading = make('div', '', { className: 'model-row-head' });
      heading.append(make('strong', model.path));
      const loaded = loadedId === model.id;
      if (loaded) heading.append(make('span', 'En memoria', { className: 'model-badge' }));
      const action = loaded
        ? button('Liberar memoria', () => release(model))
        : button('Eliminar', () => remove(model), 'settings-button models-danger');
      action.setAttribute('aria-label', `${action.textContent}: ${model.path}`);
      rowButtons.push(action);
      const actions = make('div', '', { className: 'models-actions' });
      actions.append(action);
      row.append(heading, note(`${model.repoId} · ${formatModelBytes(model.bytes)}`));
      const auxiliary = ggufAuxiliaryLabel(model);
      if (auxiliary) row.append(note(`${auxiliary}. No disponible para generar.`));
      row.append(actions);
      return row;
    }));
    empty.hidden = models?.length !== 0;
    storage.models.textContent = models ? formatModelBytes(models.reduce((sum, model) => sum + model.bytes, 0)) : 'No disponible';
  }

  function refresh() {
    if (reading) return reading;
    reading = (async () => {
      let listError = false;
      try {
        caps = await probeBrowserEngine();
        models = caps.available ? await browserEngine.list() : undefined;
      } catch {
        models = undefined;
        listError = true;
      }
      content.hidden = !caps?.available;
      if (!caps?.available) {
        message(capability, reasons[caps?.reason] ?? 'No se pudo comprobar la compatibilidad del navegador.', true);
      } else {
        message(capability, 'Motor local: WebAssembly en CPU (1 hilo). Los modelos se guardan en este navegador, no en el servidor.');
        for (const key of ['quota', 'usage', 'availableBytes']) {
          storage[key].textContent = caps[key] == null ? 'No disponible' : formatModelBytes(caps[key]);
        }
        persistence.textContent = caps.persisted === true ? 'Almacenamiento persistente activo.'
          : 'Almacenamiento sin persistencia confirmada: el navegador puede liberar este espacio.';
        renderModels();
      }
      if (listError) message(feedback, 'No se pudo consultar la lista de modelos descargados.', true);
    })().finally(() => { reading = null; controls(); });
    controls();
    return reading;
  }

  async function act(action, onError, onFinally = () => {}) {
    if (busy) return;
    busy = true;
    controls();
    try {
      await reading;
      return await action();
    } catch (error) {
      onError(error);
    } finally {
      onFinally();
      busy = false;
      controls();
    }
  }

  function requestPersistence() {
    return act(async () => {
      if (!caps?.canRequestPersistence || caps.persisted === true) return;
      const granted = await browserEngine.requestPersistence();
      message(feedback, granted ? 'El navegador concedió la persistencia.' : 'El navegador no concedió la persistencia. Podés seguir usando el almacenamiento disponible.');
      await refresh();
    }, error => message(feedback, errorText(error, 'No se pudo solicitar almacenamiento persistente.'), true));
  }

  function release(model) {
    return act(() => {
      if (browserEngine.loadedModel?.id === model.id) {
        browserEngine.unload();
        message(feedback, 'Memoria liberada. El archivo sigue descargado.');
      }
      renderModels();
      title.focus({ preventScroll: true });
    }, error => message(feedback, errorText(error, 'No se pudo liberar la memoria.'), true));
  }

  function remove(model) {
    return act(async () => {
      if (!await confirmDialog({ title: 'Eliminar modelo de este navegador', body: `Se eliminará ${model.path}. No se eliminarán conversaciones ni configuraciones.`, confirmLabel: 'Eliminar archivo', danger: true })) return;
      const removed = await browserEngine.remove(model.id);
      await refresh();
      message(feedback, removed ? 'Archivo eliminado de este navegador.' : 'El archivo ya no está en este navegador.');
      title.focus({ preventScroll: true });
    }, error => message(feedback, errorText(error, 'No se pudo eliminar el archivo.'), true));
  }

  function startDownload({ detail } = {}) {
    let cancel;
    const show = (text, error = false) => {
      transfers.hidden = false;
      message(transferStatus, text, error);
    };
    return act(async () => {
      if (!caps?.available) {
        show(`No se inició la descarga. ${reasons[caps?.reason] ?? 'El motor no está disponible.'}`, true);
        return;
      }
      const source = detail?.source;
      if (!source?.id || source.repoId !== detail.repoId || source.revision !== detail.revision ||
          source.path !== detail.path || source.bytes !== detail.size) {
        show(errors['invalid-source'], true);
        return;
      }
      const controller = new AbortController();
      const progress = make('progress');
      progress.setAttribute('aria-label', `Progreso de ${source.path}`);
      const stats = note('Esperando el inicio de la transferencia…');
      cancel = button('Cancelar descarga', () => {
        controller.abort();
        cancel.disabled = true;
        show('Cancelando descarga…');
      });
      const actions = make('div', '', { className: 'models-actions' });
      actions.append(cancel);
      transferBody.replaceChildren(make('strong', source.path), progress, stats,
        note('Mantené esta página abierta. La descarga no continúa en segundo plano ni se reanuda.'), actions);
      transferBody.hidden = false;
      show('Comprobando la descarga en este dispositivo…');
      try {
        await browserEngine.download(source, { signal: controller.signal, onProgress({ loaded, total }) {
          show('Descargando en este dispositivo…');
          progress.max = total;
          progress.value = loaded;
          stats.textContent = `${formatModelBytes(loaded)} de ${formatModelBytes(total)}`;
        } });
        cancel.disabled = true;
        await refresh();
        show('Modelo disponible en este navegador. Consultalo en Mis modelos.');
      } catch (error) {
        cancel.disabled = true;
        await refresh();
        if (error?.name === 'AbortError') show('Descarga cancelada.');
        else throw error;
      }
    }, error => show(errorText(error, 'No se pudo descargar el archivo directamente desde Hugging Face.'), true), () => {
      transferBody.hidden = true;
      if (cancel && doc.activeElement === cancel) transferStatus.focus({ preventScroll: true });
    });
  }

  doc.addEventListener(installEvent, startDownload);
  enableBrowserModelInstall(browserModelSource, probeBrowserEngine);
  void refresh();
}

const doc = globalThis.document;
const host = doc?.getElementById('browser-models');
if (host) mount(host, doc);
