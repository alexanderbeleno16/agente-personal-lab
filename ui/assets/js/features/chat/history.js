import { icon } from '../../ui/icons.js';
import { confirmDialog } from '../../ui/focus.js';

const $ = id => document.getElementById(id);
const el = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
const dayNumber = date => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
const month = new Intl.DateTimeFormat('es', { month: 'long', year: 'numeric' });

export const chatHref = id => id ? `/?chat=${encodeURIComponent(id)}` : '/';
export const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');

export function historyGroup(value, now = new Date()) {
  const date = new Date(value);
  const age = dayNumber(now) - dayNumber(date);
  if (age <= 0) return 'Hoy';
  if (age === 1) return 'Ayer';
  if (age < 7) return 'Últimos 7 días';
  if (age < 30) return 'Últimos 30 días';
  return month.format(date);
}

export function editChatValue({ title, label, initial, limit, rows = 1, saveLabel = 'Guardar', save }) {
  const dialog = $('chat-edit-dialog');
  const form = $('chat-edit-form');
  const input = $('chat-edit-value');
  const button = $('chat-edit-save');
  const feedback = $('chat-edit-status');
  $('chat-edit-title').textContent = title;
  input.value = initial;
  input.maxLength = limit;
  input.rows = rows;
  input.setAttribute('aria-label', label);
  feedback.textContent = '';
  button.textContent = saveLabel;
  form.onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim() || button.disabled) return;
    button.disabled = true;
    try { await save(input.value.trim()); dialog.close(); }
    catch (error) { feedback.textContent = error.message; }
    finally { button.disabled = false; }
  };
  $('chat-edit-cancel').onclick = () => dialog.close();
  dialog.showModal();
  input.focus();
}

export function createHistoryView({ api, toast, open, onDelete }) {
  const search = $('chat-search-dialog');
  const input = $('chat-search');
  const recent = { host: $('history-list'), more: $('history-more'), items: [], archived: false };
  const results = { host: $('chat-search-results'), more: $('search-more'), items: [], archived: false };
  let active;
  let debounce;
  let refreshTimer;

  function button(label, handler) {
    const node = el('button', 'history-menu-action', label);
    node.type = 'button';
    node.onclick = handler;
    return node;
  }

  async function change(item, action) {
    const apply = async fields => {
      await api.conversationAction({ action, id: item.id, ...fields });
      refresh();
      if (search.open) void load(results);
    };
    if (action === 'rename') {
      editChatValue({ title: 'Renombrar chat', label: 'Título', initial: item.title, limit: 120,
        save: title => apply({ title }) });
      return;
    }
    try {
      if (action === 'delete' && !await confirmDialog({ title: '¿Eliminar este chat?',
        body: 'Se eliminará esta conversación. Las demás conversaciones y ramas se conservan.', confirmLabel: 'Eliminar', danger: true })) return;
      await apply();
      if (action === 'delete') onDelete(item.id);
    } catch (error) { toast.show(error.message, { kind: 'error' }); }
  }

  function row(item) {
    const node = el('div', 'history-row');
    const link = el('a', 'history-link', item.title);
    link.href = chatHref(item.id);
    link.title = item.title;
    link.dataset.chatId = item.id;
    if (item.id === active) link.setAttribute('aria-current', 'page');
    link.onclick = event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (search.open) search.close();
      open(item.id);
    };
    const menu = el('details', 'history-menu');
    const summary = el('summary', 'icon-button');
    summary.setAttribute('aria-label', `Acciones de ${item.title}`);
    summary.append(icon('more'));
    const actions = el('div', 'history-menu-items');
    const run = action => { menu.open = false; void change(item, action); };
    actions.append(button('Renombrar', () => run('rename')),
      button(item.archived ? 'Desarchivar' : 'Archivar', () => run(item.archived ? 'restore' : 'archive')),
      button('Eliminar', () => run('delete')));
    menu.append(summary, actions);
    node.append(link, menu);
    return node;
  }

  function render(view) {
    const fragment = document.createDocumentFragment();
    let previous;
    for (const item of view.items) {
      const group = historyGroup(item.updatedAt);
      if (group !== previous) fragment.append(el('h3', 'history-group-label', group));
      fragment.append(row(item));
      previous = group;
    }
    if (!view.items.length) fragment.append(el('p', 'sidebar-empty', view === recent ? 'Aún no hay conversaciones.' : 'No hay resultados.'));
    view.host.replaceChildren(fragment);
    view.more.hidden = !view.cursor;
  }

  async function load(view, append = false) {
    view.controller?.abort();
    const controller = new AbortController();
    view.controller = controller;
    view.more.disabled = true;
    const params = { archived: view.archived ? '1' : '0' };
    if (view === results) params.q = input.value;
    if (append && view.cursor) params.cursor = `${view.cursor.updatedAt}:${view.cursor.id}`;
    try {
      const data = await api.conversations(params, controller.signal);
      if (controller.signal.aborted) return;
      const items = new Map((append ? view.items : []).map(item => [item.id, item]));
      for (const item of data.items) items.set(item.id, item);
      view.items = [...items.values()];
      view.cursor = data.cursor;
      render(view);
    } catch (error) {
      if (!controller.signal.aborted) {
        if (view.items.length) toast.show(error.message, { kind: 'error' });
        else view.host.replaceChildren(el('p', 'sidebar-empty', error.message), button('Reintentar', () => void load(view)));
      }
    } finally {
      if (view.controller === controller) view.more.disabled = false;
    }
  }

  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { void load(recent); }, 140);
  }

  $('search-chats').onclick = () => { search.showModal(); void load(results); input.focus(); };
  search.querySelector('[data-close-search]').onclick = () => search.close();
  search.addEventListener('close', () => { clearTimeout(debounce); results.controller?.abort(); });
  input.oninput = () => {
    clearTimeout(debounce);
    results.controller?.abort();
    debounce = setTimeout(() => { void load(results); }, 240);
  };
  function filter(archived) {
    clearTimeout(debounce);
    results.archived = archived;
    $('search-recent').setAttribute('aria-pressed', String(!archived));
    $('search-archived').setAttribute('aria-pressed', String(archived));
    void load(results);
  }
  $('search-recent').onclick = () => filter(false);
  $('search-archived').onclick = () => filter(true);
  for (const view of [recent, results]) view.more.onclick = () => { if (view.cursor) void load(view, true); };
  document.addEventListener('click', event => {
    for (const menu of document.querySelectorAll('.history-menu[open]')) {
      if (!menu.contains(event.target)) menu.open = false;
    }
  });
  return {
    refresh,
    setActive(id) {
      active = id;
      for (const link of document.querySelectorAll('[data-chat-id]')) {
        if (link.dataset.chatId === id) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
    },
  };
}
