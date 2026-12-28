import { loginUrlFor } from './core/api.js';
import { icon } from './ui/icons.js';

const $ = id => document.getElementById(id);
const make = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);
const FORMATS = [['', 'Todos'], ['gguf', 'GGUF'], ['onnx', 'ONNX'], ['mlc', 'MLC']];
const TASKS = [['', 'Todas las tareas'], ['text-generation', 'Texto'], ['conversational', 'Conversación'],
  ['image-text-to-text', 'Multimodal'], ['feature-extraction', 'Extracción de características'], ['sentence-similarity', 'Embeddings']];
const ENGINES = [['', 'Todos'], ['llamacpp', 'llama.cpp'], ['webllm', 'WebLLM'], ['transformers', 'Transformers.js'],
  ['onnxruntime', 'ONNX Runtime Web'], ['wllama', 'wllama']];
const SORTS = [['downloads', 'Descargas'], ['likes', 'Me gusta'], ['lastModified', 'Actualización'], ['createdAt', 'Publicación en el Hub']];
const FIELDS = ['author', 'architecture', 'family', 'license', 'tags', 'size'];
const LABELS = ['Autor', 'Arquitectura', 'Familia', 'Licencia', 'Etiquetas', 'Parámetros'];
const EXPLORE = '/models?tab=explore';

export function declaredHubModelLink(model) {
  if (model.source !== 'discovered' || typeof model.modelId !== 'string') return null;
  const official = /^https:\/\/huggingface\.co\/([\w][\w.-]{0,95}\/[\w][\w.-]{0,95})\/?$/u.exec(model.modelId);
  return official && !official[1].includes('..') ? `${EXPLORE}&model=${encodeURIComponent(official[1])}` : null;
}

let format = '';
let task = '';
let filters = { sort: 'downloads', engine: '' };
let draft = null;
let cursors = [''];
let pageIndex = 0;
let page = null;
let pending;
let timer;
let activeSignal;
let shownModel = null;
let browseScroll = null;
let restoreModel = null;

function link(text, href, className) {
  const node = make('a', text, { href, className });
  node.dataset.moduleLink = '';
  return node;
}

function searchParams() {
  return {
    q: $('hf-search').value.trim(), format, task, ...filters,
    cursor: cursors[pageIndex],
  };
}

async function requestModelLibrary(values, { signal, force = false } = {}) {
  const url = new URLSearchParams(values);
  const response = await fetch(`/api/model-library?${url}`, { method: force ? 'POST' : 'GET', cache: 'no-store', signal });
  if (response.status === 401) location.assign(loginUrlFor(location));
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? 'No se pudo consultar la biblioteca.');
  return data;
}

function segments(id, options, value, choose) {
  const buttons = options.map(([key, label]) => {
    const button = make('button', label, { type: 'button', className: 'library-chip' });
    button.setAttribute('aria-pressed', String(key === value));
    button.addEventListener('click', () => {
      for (const peer of buttons) peer.setAttribute('aria-pressed', String(peer === button));
      choose(key);
    });
    return button;
  });
  $(id).replaceChildren(...buttons);
}

function applySummary() {
  const summary = FIELDS.flatMap((key, i) => filters[key] ? [`${LABELS[i]}: ${filters[key]}`] : []);
  if (filters.engine) summary.push(`Formato para ${ENGINES.find(([key]) => key === filters.engine)[1]}`);
  summary.push(`Orden: ${SORTS.find(([key]) => key === filters.sort)[1]}`);
  $('hf-applied').hidden = false;
  $('hf-applied').textContent = summary.join(' · ');
}

function renderDialog() {
  for (const key of FIELDS) $('hf-filter-form').elements.namedItem(key).value = draft[key] ?? '';
  segments('hf-engines', ENGINES, draft.engine, value => { draft.engine = value; });
  segments('hf-sorts', SORTS, draft.sort, value => { draft.sort = value; });
}

function libraryModelMark(model) {
  const mark = make('span', '', { className: 'library-mark' });
  const glyph = model.pipeline === 'image-text-to-text' ? 'spark'
    : ['feature-extraction', 'sentence-similarity'].includes(model.pipeline) ? 'database'
    : model.pipeline === 'text-generation' ? 'message' : 'brain';
  mark.append(icon(glyph));
  return mark;
}

function modelRow(model) {
  const row = make('li', '', { className: 'library-row' });
  const anchor = link('', `${EXPLORE}&model=${encodeURIComponent(model.id)}`, 'library-row-link');
  const copy = make('span', '', { className: 'library-row-copy' });
  copy.append(make('strong', model.name), make('span', [
    model.author, ...model.formats.map(format => format.toUpperCase()), model.visibility === 'restricted' ? 'Restringido' : null,
  ].filter(Boolean).join(' · ') || model.id));
  if (model.description) copy.append(make('span', model.description));
  anchor.append(libraryModelMark(model), copy, make('span', '›', { className: 'model-library-chevron', ariaHidden: 'true' }));
  anchor.title = model.id;
  row.append(anchor);
  return row;
}

const age = value => new Intl.DateTimeFormat('es', { dateStyle: 'short', timeStyle: 'short' }).format(value);

function libraryCacheStatus(result) {
  if (!result.stale) return '';
  return `Copia del ${age(result.updatedAt)}${result.refreshing ? ' · Actualizando…' : result.warning ? ` · ${result.warning}` : ''}`;
}

function renderPage(result) {
  $('hf-results').replaceChildren(...result.data.map(modelRow));
  if (browseScroll !== null) {
    $('settings-content').scrollTop = browseScroll;
    [...$('hf-results').querySelectorAll('a')].find(anchor => anchor.title === restoreModel)?.focus({ preventScroll: true });
    browseScroll = restoreModel = null;
  }
  $('hf-status').textContent = libraryCacheStatus(result) || (result.data.length ? '' : 'No se encontraron modelos con estos filtros.');
  $('hf-page-number').textContent = `Página ${pageIndex + 1}`;
  $('hf-pages').hidden = pageIndex === 0 && !result.cursor;
  $('hf-prev').disabled = pageIndex === 0;
  $('hf-next').disabled = !result.cursor;
}

function cancel() {
  clearTimeout(timer);
  pending?.abort();
  pending = undefined;
  $('hf-refresh').disabled = false;
}

function resetPage() {
  cancel();
  browseScroll = restoreModel = null;
  page = null;
  cursors = [''];
  pageIndex = 0;
  $('hf-results').replaceChildren();
  $('hf-pages').hidden = true;
}

async function browse({ force = false, poll = false, attempt = 0 } = {}) {
  if (activeSignal?.aborted || shownModel) return;
  cancel();
  const request = new AbortController();
  pending = request;
  if (!poll) {
    $('hf-status').textContent = page ? 'Actualizando resultados…' : 'Consultando Hugging Face…';
    $('hf-refresh').disabled = true;
    $('hf-prev').disabled = $('hf-next').disabled = true;
  }
  try {
    const result = await requestModelLibrary(searchParams(), { signal: request.signal, force });
    if (request.signal.aborted) return;
    page = result;
    const focused = document.activeElement;
    if (!poll || !result.refreshing) {
      renderPage(result);
      if (focused === $('hf-prev') || focused === $('hf-next')) {
        const button = focused.disabled ? $('hf-page-number') : focused;
        if (button === $('hf-page-number')) button.tabIndex = -1;
        button.focus({ preventScroll: true });
      }
    } else $('hf-status').textContent = libraryCacheStatus(result);
    if (result.refreshing && attempt < 10) timer = setTimeout(() => void browse({ poll: true, attempt: attempt + 1 }), 1400);
    if (result.refreshing && attempt >= 10) $('hf-status').textContent = `Copia del ${age(result.updatedAt)} · Podés volver a consultar la actualización.`;
  } catch (error) {
    if (request.signal.aborted) return;
    $('hf-status').textContent = `${page ? `Copia del ${age(page.updatedAt)} · ` : ''}${error.message}`;
    $('hf-prev').disabled = pageIndex === 0;
    $('hf-next').disabled = !page?.cursor;
    $('hf-pages').hidden = pageIndex === 0 && !page?.cursor;
  } finally {
    if (pending === request) $('hf-refresh').disabled = false;
  }
}

function changePage(offset) {
  const next = pageIndex + offset;
  if ((offset > 0 && !page?.cursor) || next < 0) return;
  if (offset > 0) cursors[next] = page.cursor;
  pageIndex = next;
  page = null;
  $('hf-results').replaceChildren();
  $('hf-browse').scrollIntoView({ block: 'start' });
  void browse();
}

function wireBrowse() {
  segments('hf-formats', FORMATS, format, value => { format = value; resetPage(); void browse(); });
  segments('hf-tasks', TASKS, task, value => { task = value; resetPage(); void browse(); });
  $('hf-search').addEventListener('input', () => {
    resetPage();
    $('hf-status').textContent = 'Preparando búsqueda…';
    timer = setTimeout(() => void browse(), 320);
  });
  $('hf-search-form').addEventListener('submit', event => { event.preventDefault(); resetPage(); void browse(); });
  $('hf-filter-open').addEventListener('click', () => {
    draft = { ...filters };
    renderDialog();
    $('hf-filter-dialog').showModal();
  });
  $('hf-filter-close').addEventListener('click', () => $('hf-filter-dialog').close());
  $('hf-filter-reset').addEventListener('click', () => { draft = { engine: '', sort: 'downloads' }; renderDialog(); });
  $('hf-filter-form').addEventListener('submit', event => {
    event.preventDefault();
    for (const key of FIELDS) draft[key] = event.target.elements.namedItem(key).value.trim();
    filters = draft;
    applySummary();
    $('hf-filter-dialog').close();
    resetPage();
    void browse();
  });
  $('hf-refresh').addEventListener('click', () => void browse({ force: true }));
  $('hf-prev').addEventListener('click', () => changePage(-1));
  $('hf-next').addEventListener('click', () => changePage(1));
  applySummary();
}

export function openModelLibrary(query, signal) {
  activeSignal = signal;
  signal?.addEventListener('abort', () => {
    cancel();
    $('hf-filter-dialog').close();
  }, { once: true });
  if (!$('hf-library').dataset.ready) {
    wireBrowse();
    $('hf-library').dataset.ready = 'true';
  }
  const id = query.get('model');
  if (id && !shownModel) {
    browseScroll = $('settings-content').scrollTop;
    restoreModel = id;
  }
  shownModel = id;
  $('hf-browse').hidden = Boolean(shownModel);
  $('hf-detail').hidden = !shownModel;
  if (shownModel) {
    $('settings-content').scrollTop = 0;
    $('hf-detail').replaceChildren();
    void import('./model-library-detail.js').then(({ openModelDetail }) => {
      if (!signal?.aborted && shownModel === id) openModelDetail({
        host: $('hf-detail'), id, signal, request: requestModelLibrary, cacheStatus: libraryCacheStatus,
        modelMark: libraryModelMark, backHref: EXPLORE,
      });
    }).catch(() => {
      if (!signal?.aborted) $('hf-detail').replaceChildren(link('Volver a Explorar', EXPLORE, 'library-back'), make('p', 'No se pudo abrir el modelo.'));
    });
    return;
  }
  if (page) renderPage(page);
  void browse({ poll: Boolean(page) });
}
