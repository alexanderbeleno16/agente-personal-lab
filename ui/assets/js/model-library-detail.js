import { icon } from './ui/icons.js';
import { createBrowserInstall, createServerInstall, ggufAuxiliaryLabel } from './model-management.js';

const make = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);
const number = new Intl.NumberFormat('es');
const date = new Intl.DateTimeFormat('es', { dateStyle: 'medium' });
const STATUS = { compatible: 'Compatible', potential: 'Potencialmente compatible', incompatible: 'No compatible', unknown: 'Compatibilidad desconocida' };
const ACCESS = { public: 'Público', private: 'Privado', restricted: 'Restringido', unknown: 'Acceso desconocido' };
const CHECKS = {
  'gguf-build': 'Verificar la arquitectura, la cuantización y las partes con la versión del motor.',
  'mlc-library': 'Requiere los artefactos MLC y una biblioteca WASM compilada para el modelo, además de WebGPU.',
  'transformers-layout': 'Requiere arquitectura y tarea admitidas, archivos ONNX y los archivos de configuración o tokenización correspondientes.',
  'onnx-runtime': 'Comprobar el opset, los operadores, los datos externos y el backend WebGPU o WASM.',
  resources: 'Memoria, almacenamiento y rendimiento requieren medición en el dispositivo.',
};
const TARGETS = {
  'moto-g54': 'Moto G54', 'inference-server': 'Otro servidor de inferencia',
  'client-pc': 'PC cliente', 'client-phone': 'Celular cliente', 'client-tablet': 'Tablet cliente',
};
const FILE_KIND = { weights: 'Pesos', configuration: 'Configuración', tokenizer: 'Tokenizador', auxiliary: 'Auxiliar' };

function bytes(value) {
  if (value === null) return 'Tamaño desconocido';
  if (value < 1024) return `${number.format(value)} B`;
  const unit = Math.min(3, Math.floor(Math.log(value) / Math.log(1024)));
  return `${number.format(Math.round(value / 1024 ** unit * 10) / 10)} ${['B', 'KiB', 'MiB', 'GiB'][unit]}`;
}

function facts(entries) {
  const list = make('dl', '', { className: 'model-library-facts' });
  for (const [label, value] of entries) {
    const item = make('div');
    item.append(make('dt', label), make('dd', value ?? 'Sin datos'));
    list.append(item);
  }
  return list;
}

function overview(model) {
  const container = make('div', '', { className: 'model-library-section' });
  if (model.description) {
    container.append(make('h3', model.descriptionSource === 'readme' ? 'Extracto de la ficha' : 'Descripción'));
    container.append(make('p', model.description, { className: 'model-library-description' }));
  }
  const accessNote = model.visibility === 'restricted'
    ? model.gated === 'manual' ? 'Requiere iniciar sesión y solicitar acceso al autor en Hugging Face.'
      : model.gated === 'auto' ? 'Requiere iniciar sesión y aceptar las condiciones del repositorio en Hugging Face.'
      : 'Requiere autenticación y acceso en Hugging Face.'
    : model.visibility === 'private' ? 'Requiere una cuenta con permiso explícito.' : null;
  if (accessNote) container.append(make('p', accessNote, { className: 'settings-description' }));
  const declaredCapabilities = [
    model.documented.pipeline,
    model.documented.conversationTag ? 'Etiqueta conversacional' : null,
    model.documented.chatTemplate ? 'Plantilla de chat declarada' : null,
  ].filter(Boolean);
  container.append(facts([
    ['Repositorio', model.id], ['Licencia declarada', model.license], ['Acceso', ACCESS[model.visibility]],
    ['Arquitectura declarada', model.architectures.join(' · ') || null], ['Modelos base declarados', model.family.join(' · ') || null],
    ['Capacidades declaradas', declaredCapabilities.join(' · ') || null], ['Biblioteca declarada', model.library],
    ['Formatos declarados', model.formats.map(value => value.toUpperCase()).join(' · ') || null],
    ['Parámetros indexados', model.parameters ? `${number.format(model.parameters.count)} (${model.parameters.source})` : null],
    ['Contexto declarado', model.contextWindow === null ? null : `${number.format(model.contextWindow)} tokens (GGUF)`],
    ['Publicado en el Hub', model.createdAt ? date.format(new Date(model.createdAt)) : null],
    ['Última actualización', model.updatedAt ? date.format(new Date(model.updatedAt)) : null],
    ['Descargas', model.downloads === null ? null : number.format(model.downloads)],
    ['Me gusta', model.likes === null ? null : number.format(model.likes)],
    ['Revisión', model.revision],
  ]));
  if (model.tags.length) {
    const tags = make('div', '', { className: 'model-library-tags', ariaLabel: 'Etiquetas del Hub' });
    tags.append(...model.tags.map(tag => make('span', tag, { className: 'model-badge model-badge--plain' })));
    container.append(tags);
  }
  return container;
}

function fileRow(file) {
  const row = make('li', '', { className: 'model-library-file' });
  const copy = make('div');
  const label = [
    ggufAuxiliaryLabel(file) ?? FILE_KIND[file.kind], file.format?.toUpperCase(),
    file.quantization ? `${file.quantization} (según nombre)` : null,
    file.shard ? `Parte ${file.shard.part} de ${file.shard.count}` : null,
  ].filter(Boolean);
  copy.append(make('strong', file.path), make('p', label.join(' · '), { className: 'settings-description' }));
  row.append(icon('document'), copy, make('span', bytes(file.bytes), { className: 'model-library-file-size' }));
  return row;
}

function compatibility(model, files) {
  const section = make('div', '', { className: 'model-library-section' });
  section.append(make('p', 'Estimación por metadatos del Hub y la primera página de archivos. No se ha cargado el modelo ni verificado ningún dispositivo.', { className: 'settings-description' }));
  const assessments = files?.data.compatibility ?? model.compatibility;
  for (const engine of assessments) {
    const row = make('article', '', { className: 'model-library-engine' });
    const title = make('div', '', { className: 'model-library-toolbar' });
    title.append(make('h3', engine.name), make('span', STATUS[engine.status], { className: 'model-badge model-badge--plain' }));
    const format = engine.format.toUpperCase();
    const evidence = engine.formatSource === 'file' ? `${format}: extensión observada en la revisión.`
      : engine.formatSource === 'tag' ? `${format}: formato declarado en el Hub.`
      : engine.status === 'incompatible' && engine.format === 'gguf' ? 'No se encontraron pesos GGUF de un modelo base en esta revisión.'
      : engine.status === 'incompatible' ? `No se encontró ${format} en el árbol completo de esta revisión.`
      : `Sin evidencia de ${format} en los metadatos consultados.`;
    row.append(title,
      make('p', engine.integration === 'pending' ? 'Motor pendiente de integración' : 'Integración disponible como proveedor', { className: 'settings-description' }),
      make('p', evidence),
      make('p', engine.architectures.length ? `Arquitectura declarada: ${engine.architectures.join(', ')} · Sin verificar en el motor.` : 'Arquitectura compatible: sin datos.'),
      make('p', engine.checks.map(check => CHECKS[check]).join(' '), { className: 'settings-description' }),
      make('p', `${engine.targets.map(target => TARGETS[target]).join(' · ')}: hardware desconocido.`, { className: 'settings-description' }));
    section.append(row);
  }
  return section;
}

export function openModelDetail({ host, id, signal, request, cacheStatus, modelMark, backHref }) {
  let modelPage;
  let firstFiles;
  let filePage;
  let section = 'overview';
  let fileIndex = 0;
  let cursors = [''];
  let modelTimer;
  let fileTimer;
  let writingFiles = false;
  let writingModel = false;
  let fileError = '';
  const serverInstall = createServerInstall(signal);

  const back = make('a', '', { href: backHref, className: 'library-back' });
  back.dataset.moduleLink = '';
  back.append(icon('arrowLeft'), ' Volver a Explorar');
  const status = make('p', '', { className: 'settings-description' });
  status.setAttribute('role', 'status');
  const head = make('div', '', { className: 'model-library-toolbar' });
  const identity = make('div', '', { className: 'model-library-identity' });
  const title = make('h2', id, { tabIndex: -1 });
  const actions = make('div', '', { className: 'model-library-actions' });
  const refresh = make('button', 'Actualizar', { type: 'button', className: 'settings-button' });
  const nav = make('div', '', { className: 'model-library-segments model-library-detail-nav', hidden: true });
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', 'Detalle del modelo');
  const body = make('div');
  const fileStatus = make('p', '', { className: 'settings-description' });
  fileStatus.setAttribute('role', 'status');
  let mark;
  let markAuthor;
  identity.append(title);
  actions.append(refresh);
  head.append(identity, actions);
  host.replaceChildren(back, head, status, nav, body);
  title.focus({ preventScroll: true });

  function fileContent() {
    const wrap = make('div', '', { className: 'model-library-section' });
    const total = firstFiles?.data.totalBytes;
    wrap.append(make('p', total == null ? 'Tamaño total del repositorio desconocido.'
      : `Tamaño total del repositorio: ${bytes(total)}. Incluye todas las variantes y archivos, no la memoria de ejecución.`, { className: 'settings-description' }));
    wrap.append(fileStatus);
    if (fileError && !writingFiles) {
      const retry = make('button', 'Volver a consultar archivos', { type: 'button', className: 'settings-button' });
      retry.addEventListener('click', () => void loadFiles(fileIndex, 0, true));
      wrap.append(retry);
    }
    if (!filePage) return wrap;
    const list = make('ul', '', { className: 'model-library-file-list', ariaLabel: 'Archivos del repositorio' });
    list.append(...filePage.data.files.map(fileRow));
    wrap.append(list);
    if (!filePage.data.files.length && !writingFiles) wrap.append(make('p', 'No hay archivos en esta página.', { className: 'settings-description' }));
    else {
      const model = modelPage.data;
      serverInstall.update(model, filePage.data, writingFiles);
      wrap.append(serverInstall.element);
      if (!writingFiles) {
        const browserInstall = createBrowserInstall(model, filePage.data, signal);
        if (browserInstall) wrap.append(browserInstall);
      }
    }
    if (fileIndex || filePage.cursor) {
      const paging = make('div', '', { className: 'model-library-pages' });
      const previous = make('button', 'Anterior', { type: 'button', className: 'settings-button', disabled: writingFiles || !fileIndex });
      const next = make('button', 'Siguiente', { type: 'button', className: 'settings-button', disabled: writingFiles || !filePage.cursor });
      previous.addEventListener('click', () => void loadFiles(fileIndex - 1));
      next.addEventListener('click', () => { cursors[fileIndex + 1] = filePage.cursor; void loadFiles(fileIndex + 1); });
      paging.append(previous, make('span', `Página ${fileIndex + 1}`, { tabIndex: -1 }), next);
      wrap.append(paging);
    }
    return wrap;
  }

  function render() {
    if (!modelPage) return;
    if (section === 'files') body.replaceChildren(fileContent());
    else if (section === 'compatibility') body.replaceChildren(compatibility(modelPage.data, firstFiles), fileStatus);
    else body.replaceChildren(overview(modelPage.data));
    for (const button of nav.children) button.setAttribute('aria-pressed', String(button.dataset.hfSection === section));
  }

  for (const [key, label] of [['overview', 'Información general'], ['files', 'Archivos'], ['compatibility', 'Compatibilidad']]) {
    const button = make('button', label, { type: 'button', className: 'library-chip' });
    button.dataset.hfSection = key;
    button.addEventListener('click', () => {
      section = key;
      render();
      if (key !== 'overview' && !firstFiles) void loadFiles(0);
    });
    nav.append(button);
  }

  async function loadFiles(index, attempt = 0, force = false) {
    if (writingFiles || signal?.aborted) return;
    const revision = modelPage?.data.revision;
    if (!revision) {
      fileStatus.textContent = 'Hugging Face no informó un commit para consultar los archivos de esta revisión.';
      return;
    }
    writingFiles = true;
    clearTimeout(fileTimer);
    fileStatus.textContent = 'Consultando archivos…';
    render();
    try {
      const result = await request({ view: 'files', id, revision, cursor: cursors[index] }, { signal, force });
      if (signal?.aborted || modelPage.data.revision !== revision) return;
      filePage = result;
      fileIndex = index;
      if (!index) firstFiles = result;
      fileError = cacheStatus(result);
      if (result.refreshing && attempt < 10) fileTimer = setTimeout(() => void loadFiles(index, attempt + 1), 1400);
      if (result.refreshing && attempt >= 10) fileError = 'La copia sigue en caché. Podés volver a consultar los archivos.';
    } catch (error) {
      if (!signal?.aborted) fileError = error.message;
    } finally {
      writingFiles = false;
      if (!signal?.aborted) {
        fileStatus.textContent = fileError;
        render();
        if (modelPage.data.revision !== revision && section !== 'overview') void loadFiles(0);
        else if (!attempt && index !== 0 && section === 'files') body.querySelector('.model-library-pages span')?.focus({ preventScroll: true });
      }
    }
  }

  async function loadModel(force = false, attempt = 0) {
    if (writingModel || signal?.aborted) return;
    clearTimeout(modelTimer);
    writingModel = refresh.disabled = true;
    if (!attempt) status.textContent = modelPage ? 'Actualizando ficha…' : 'Consultando la ficha de Hugging Face…';
    try {
      const result = await request({ view: 'model', id }, { signal, force });
      if (signal?.aborted) return;
      const changed = !modelPage || result.data.revision !== modelPage.data.revision;
      modelPage = result;
      status.textContent = cacheStatus(result);
      title.textContent = result.data.name;
      title.dataset.hfModel = '';
      const author = make('p', result.data.author ?? result.data.id, { className: 'settings-description' });
      if (!mark || markAuthor !== result.data.author) {
        mark = modelMark(result.data);
        markAuthor = result.data.author;
        if (markAuthor) {
          const avatar = make('img', '', { alt: '', decoding: 'async' });
          avatar.addEventListener('load', () => avatar.parentElement?.classList.add('has-image'), { once: true });
          avatar.addEventListener('error', () => avatar.remove(), { once: true });
          avatar.src = `/api/model-library/avatar?author=${encodeURIComponent(markAuthor)}`;
          mark.append(avatar);
        }
      }
      identity.replaceChildren(mark, wrapIdentity(title, author));
      const official = make('a', 'Ver en Hugging Face ↗', {
        href: result.data.url, target: '_blank', rel: 'noopener noreferrer', className: 'library-back',
      });
      actions.replaceChildren(refresh, official);
      nav.hidden = false;
      if (changed) {
        clearTimeout(fileTimer);
        firstFiles = filePage = undefined;
        fileIndex = 0;
        cursors = [''];
        fileStatus.textContent = fileError = '';
      }
      render();
      if (changed && section !== 'overview') void loadFiles(0);
      if (result.refreshing && attempt < 10) modelTimer = setTimeout(() => void loadModel(false, attempt + 1), 1400);
    } catch (error) {
      if (!signal?.aborted) status.textContent = error.message;
    } finally { writingModel = refresh.disabled = false; }
  }

  refresh.addEventListener('click', () => void loadModel(true));
  signal?.addEventListener('abort', () => { clearTimeout(modelTimer); clearTimeout(fileTimer); }, { once: true });
  void loadModel();
}

function wrapIdentity(title, author) {
  const labels = make('div');
  labels.append(title, author);
  return labels;
}
