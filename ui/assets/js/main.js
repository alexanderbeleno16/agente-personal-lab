/** Punto de entrada del App Shell de Personal AI. */
import { ApiError, createApi, loginUrlFor } from './core/api.js';
import { createStore } from './core/store.js';
import { createSseClient } from './core/sse.js';
import { initials } from './core/dom.js';
import { icon } from './ui/icons.js';
import { createToaster } from './ui/toast.js';
import { confirmDialog } from './ui/focus.js';
import { createHeader } from './features/shell/header.js';
import { initSidebar } from './features/shell/sidebar.js';
import { createComposer } from './features/composer/composer.js';
import { createModelPicker } from './features/composer/model-picker.js';
import { createChatView } from './features/chat/chat.js';
import { chatHref, createHistoryView, editChatValue, requestId } from './features/chat/history.js';
import { createInitialState, reduceEvent } from './features/chat/stream.js';

const $ = (id) => document.getElementById(id);

function hydrateIcons(root = document) {
  for (const node of root.querySelectorAll('[data-icon]')) {
    node.replaceChildren(icon(node.dataset.icon));
  }
}

function updateAppHeight() {
  const height = globalThis.visualViewport?.height ?? globalThis.innerHeight;
  document.documentElement.style.setProperty('--app-height', `${Math.max(1, Math.round(height))}px`);
}

function boot() {
  // La ruta heredada /solution conserva su entrada en el servidor, pero Personal AI vive en /.
  if (location.pathname === '/solution') {
    history.replaceState(null, '', '/');
  }

  hydrateIcons();
  updateAppHeight();

  const app = $('app');
  const workspace = $('workspace');
  const toast = createToaster($('toast-region'));
  const header = createHeader({
    connectionChip: $('connection-chip'),
    connectionLabel: $('connection-label'),
    agentChip: $('agent-chip'),
    agentLabel: $('agent-label'),
    title: $('conversation-title'),
  });
  header.setConnection('connecting');

  const sidebar = initSidebar({
    app,
    sidebar: $('sidebar'),
    toggle: $('sidebar-toggle'),
    topbar: $('topbar'),
    backdrop: $('sidebar-backdrop'),
    workspace,
  });

  const store = createStore(createInitialState());
  const activityPanel = $('activity-panel');
  const activityToggle = $('activity-toggle');
  const activityList = $('activity-list');
  function setActivityOpen(open) {
    activityPanel.hidden = !open;
    app.classList.toggle('activity-open', open);
    activityToggle.setAttribute('aria-expanded', String(open));
    activityToggle.setAttribute('aria-label', open ? 'Ocultar actividad' : 'Mostrar actividad');
    if (open) $('activity-close').focus();
    else activityToggle.focus();
  }
  activityToggle.addEventListener('click', () => setActivityOpen(activityPanel.hidden));
  $('activity-close').addEventListener('click', () => setActivityOpen(false));
  activityPanel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setActivityOpen(false);
  });

  const routes = new Map([
    ['/', ['chat', 'Personal AI']], ['/orchestrator', ['principal', 'Orquestador']],
    ['/agents', ['subagents', 'Agentes']], ['/mcp', ['mcp', 'Servidores MCP']],
    ['/tools', ['tools', 'Herramientas']], ['/settings', ['general', 'Configuración']],
    ['/memory', ['pending', 'Memoria']], ['/models', ['models', 'Modelos']],
  ]);
  const legacyRoutes = new Map([['#principal', '/orchestrator'], ['#subagents', '/agents'], ['#mcp', '/mcp'], ['#tools', '/tools']]);
  if (location.pathname === '/settings' && legacyRoutes.has(location.hash)) {
    history.replaceState(null, '', legacyRoutes.get(location.hash));
  }
  let currentView = 'chat';
  let navigationVersion = 0;
  let settingsNavigation;
  let composer;
  async function showRoute(focus = false) {
    const version = ++navigationVersion;
    const [view, title] = routes.get(location.pathname) ?? routes.get('/');
    settingsNavigation?.abort();
    const navigation = new AbortController();
    settingsNavigation = navigation;
    currentView = view;
    if (view !== 'mcp' && $('mcp-edit-dialog')?.open) $('mcp-edit-dialog').close();
    $('main').hidden = activityToggle.hidden = view !== 'chat';
    if (view === 'chat') {
      composer?.resize();
      void activateConversation(new URLSearchParams(location.search).get('chat'));
      if (sessionReady) void loadModelCatalog();
    }
    if (view !== 'chat' && !activityPanel.hidden) {
      setActivityOpen(false);
    }
    const settings = $('settings-content');
    if (settings) settings.hidden = view === 'chat' || view === 'pending';
    $('pending-module').hidden = view !== 'pending';
    $('pending-title').textContent = view === 'pending' ? title : '';
    header.setTitle(view === 'chat' ? store.getState().conversation?.title ?? title : title);
    for (const link of $('sidebar').querySelectorAll('.nav-item')) {
      if (link.pathname === location.pathname && (link.search === location.search || view === 'models')) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    if (settings && !settings.hidden) {
      try {
        const { openSettings } = await import('./settings.js');
        if (navigationVersion === version) openSettings(view, navigation.signal);
      } catch {
        toast.show('No se pudo abrir la sección.', { kind: 'error' });
      }
    }
    if (focus && navigationVersion === version) (view === 'chat' ? $('main') : view === 'pending' ? $('pending-module') : settings)?.focus();
  }
  function navigate(url) {
    if (url !== location.pathname + location.search) history.pushState(null, '', url);
    void showRoute(true);
  }
  document.addEventListener('click', event => {
    const link = event.target instanceof Element && event.target.closest('.nav-item, .brand, [data-module-link]');
    if (!link || !routes.has(link.pathname) || link.origin !== location.origin || event.defaultPrevented ||
      event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    $('profile-menu').open = false;
    sidebar.closeDrawer({ returnFocus: false });
    navigate(link.classList.contains('brand') ? chatHref(currentConversation) : link.pathname + link.search);
  });
  globalThis.addEventListener('popstate', () => { void showRoute(); });

  function renderActivity(state) {
    if (activityPanel.hidden) return;
    $('activity-status').textContent = state.busy ? 'Ejecución en curso' : state.ready ? 'Agente listo' : 'Agente no disponible';
    const nodes = [];
    for (const turn of state.turns) {
      for (const block of turn.blocks) {
        if (block.type !== 'tool' && block.type !== 'subagent') continue;
        const item = document.createElement('p');
        item.className = 'activity-panel-item';
        item.textContent = `${block.type === 'tool' ? 'Herramienta' : 'Subagente'}: ${block.name} · ${block.state}`;
        nodes.push(item);
        if (block.type === 'subagent') for (const tool of block.tools) {
          const child = document.createElement('p');
          child.className = 'activity-panel-item';
          child.textContent = `  Herramienta: ${tool.name} · ${tool.state}`;
          nodes.push(child);
        }
      }
      if (turn.error) {
        const error = document.createElement('p');
        error.className = 'activity-panel-item';
        error.textContent = `Error: ${turn.error}`;
        nodes.push(error);
      }
    }
    if (!nodes.length) {
      const empty = document.createElement('p');
      empty.textContent = 'Todavía no hay actividad de herramientas o subagentes.';
      nodes.push(empty);
    }
    activityList.replaceChildren(...nodes);
  }
  activityToggle.addEventListener('click', () => renderActivity(store.getState()));
  const messagesEl = $('messages');
  const jumpButton = $('jump-latest');
  const welcomeView = $('welcome-view');
  const chatView = $('chat-view');
  const noticeRegion = $('notice-region');
  const srStatus = $('sr-status');
  const newChatButton = $('new-chat');

  const chatViewApi = createChatView({ messagesEl, jumpButton, toast, onAction: messageAction });

  let redirecting = false;
  let sseClient = null;
  let connectionState = 'connecting';
  let dismissedCrashCount = 0;
  let previousStreaming = false;
  let previousState = store.getState();
  let noticeSignature = '';
  let currentConversation = null;
  let conversationVersion = 0;
  let sessionReady = false;
  let receipt;
  let newChatSelection = null;
  let modelCatalog = { models: [], default: null };
  let modelCatalogVersion = 0;
  const drafts = new Map();

  const api = createApi({
    onUnauthorized() {
      if (redirecting) return;
      redirecting = true;
      try { sseClient?.close('unauthorized'); } catch { /* ya cerrado */ }
      location.assign(loginUrlFor(location));
    },
  });

  const historyView = createHistoryView({ api, toast, open: openConversation,
    onDelete: id => { if (id === currentConversation) openConversation(null); } });

  function updateModelPicker() {
    const conversation = store.getState().conversation;
    const selection = conversation ? conversation.modelSelection ?? null : newChatSelection;
    modelPicker.setCatalog(modelCatalog);
    modelPicker.setSelection(selection);
  }

  async function loadModelCatalog(showStatus = false) {
    const version = ++modelCatalogVersion;
    if (showStatus) modelPicker.setStatus('Cargando modelos…');
    try {
      const catalog = await api.models();
      if (version !== modelCatalogVersion || redirecting) return;
      modelCatalog = {
        models: Array.isArray(catalog?.models) ? catalog.models : [],
        default: catalog?.default ?? null,
      };
      if (showStatus) modelPicker.setStatus('');
      updateModelPicker();
    } catch (error) {
      if (version !== modelCatalogVersion || redirecting) return;
      if (showStatus || !modelCatalog.models.length) {
        modelPicker.setStatus(error?.message || 'No se pudieron cargar los modelos configurados.');
      }
    }
  }

  const modelPicker = createModelPicker({
    button: $('model-selector'),
    label: $('model-selector-label'),
    dialog: $('model-picker-dialog'),
    search: $('model-picker-search'),
    list: $('model-picker-list'),
    status: $('model-picker-status'),
    closeButton: $('model-picker-close'),
    onOpen: () => loadModelCatalog(true),
    async onChoose(selection) {
      if (currentConversation) {
        try {
          await api.conversationAction({ action: 'model', id: currentConversation, model: selection });
          const activeId = currentConversation;
          store.update(state => state.conversation && state.conversation.id === activeId
            ? { ...state, conversation: { ...state.conversation, modelSelection: selection } }
            : state);
        } catch (error) {
          toast.show(error.message || 'No se pudo cambiar el modelo.', { kind: 'error' });
          throw error;
        }
      } else {
        newChatSelection = selection;
        receipt = undefined;
        updateModelPicker();
      }
    },
  });

  function openConversation(id) {
    sidebar.closeDrawer({ returnFocus: false });
    navigate(chatHref(id));
  }

  async function activateConversation(id) {
    if (id === currentConversation && sseClient) return;
    const version = ++conversationVersion;
    if (id === null) {
      newChatSelection = null;
      updateModelPicker();
    }
    if (id !== currentConversation) {
      drafts.delete(currentConversation);
      if (composer.getValue()) drafts.set(currentConversation, composer.getValue());
      if (drafts.size > 12) drafts.delete(drafts.keys().next().value);
      currentConversation = id;
      historyView.setActive(id);
      composer.setValue(drafts.get(id) ?? '');
      store.update(() => createInitialState());
    }
    sseClient?.close();
    sseClient = null;
    if (!sessionReady) return;
    if (id) {
      try {
        const snapshot = await api.conversations({ id });
        if (version !== conversationVersion) return;
        store.update(state => reduceEvent(state, { type: 'snapshot', ...snapshot }));
      } catch (error) {
        if (version !== conversationVersion || redirecting) return;
        toast.show(error.message, { kind: 'error' });
        if (error.status === 404) openConversation(null);
        return;
      }
    }
    if (version === conversationVersion) connectSse(id, version);
  }

  function renderNotices(state, force = false) {
    const showReconnect = connectionState === 'reconnecting';
    const showCrash = state.crashCount > dismissedCrashCount;
    const signature = `${showReconnect}|${showCrash}`;
    if (!force && signature === noticeSignature) return;
    noticeSignature = signature;

    const nodes = [];

    if (connectionState === 'reconnecting') {
      const notice = document.createElement('div');
      notice.className = 'notice';
      notice.dataset.kind = 'info';
      notice.setAttribute('role', 'status');
      notice.textContent = 'Se perdió la conexión con el asistente. Reconectando…';
      nodes.push(notice);
    }

    if (showCrash) {
      const notice = document.createElement('div');
      notice.className = 'notice';
      notice.dataset.kind = 'warning';
      notice.setAttribute('role', 'status');
      const text = document.createElement('span');
      text.textContent = 'El asistente registró un problema interno.';
      const actions = document.createElement('div');
      actions.className = 'notice-actions';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button button--ghost';
      button.textContent = 'Descartar';
      button.addEventListener('click', () => {
        dismissedCrashCount = store.getState().crashCount;
        renderNotices(store.getState(), true);
      });
      actions.append(button);
      notice.append(text, actions);
      nodes.push(notice);
    }

    noticeRegion.replaceChildren(...nodes);
    noticeRegion.hidden = nodes.length === 0;
  }

  function renderState(state) {
    renderActivity(state);
    updateModelPicker();
    const welcomeVisible = state.turns.length === 0;
    workspace.dataset.view = welcomeVisible ? 'welcome' : 'chat';
    welcomeView.hidden = !welcomeVisible;
    chatView.hidden = welcomeVisible;

    chatViewApi.render(state);
    header.setAgent(state);
    if (currentView === 'chat') header.setTitle(state.conversation?.title ?? 'Personal AI');
    $('older-messages').hidden = !state.before;
    const origin = $('chat-origin');
    origin.hidden = !state.conversation?.originId;
    if (state.conversation?.originId) origin.href = chatHref(state.conversation.originId);
    const placeholder = state.conversation?.archived
      ? 'Desarchivá este chat para continuarlo'
      : state.ready
        ? 'Escribe un mensaje…'
        : state.readyKnown
          ? 'El asistente no está disponible'
          : 'Preparando asistente…';

    composer.setState({
      disabled: !state.ready || Boolean(state.conversation?.archived),
      busy: state.busy,
      placeholder,
    });

    const streaming = state.turns.at(-1)?.status === 'streaming';
    if (!previousStreaming && streaming) srStatus.textContent = 'Generando respuesta.';
    if (previousStreaming && !streaming && state.turns.length) {
      const last = state.turns.at(-1);
      srStatus.textContent = last.error || 'Respuesta completada.';
    }
    previousStreaming = streaming;

    if (state.crashCount > previousState.crashCount && previousState.crashCount === dismissedCrashCount) {
      toast.show('El asistente registró un problema interno.', { kind: 'error' });
    }

    previousState = state;
    renderNotices(state);
  }

  composer = createComposer({
    form: $('composer-form'),
    input: $('composer-input'),
    sendButton: $('send-button'),
    errorNode: $('composer-error'),
    charCount: $('char-count'),
    hint: $('composer-hint'),
    async onCancel() {
      const turn = store.getState().turns.at(-1);
      if (currentConversation && turn?.status === 'streaming') {
        await api.conversationAction({ action: 'cancel', id: currentConversation, messageId: turn.id });
      }
    },
    async onSubmit(prompt) {
      const id = currentConversation;
      const version = conversationVersion;
      if (!receipt || receipt.prompt !== prompt || receipt.id !== id) {
        receipt = { id, prompt, requestId: requestId() };
        if (!id && newChatSelection) receipt.model = { ...newChatSelection };
      }
      try {
        const accepted = await api.conversationAction({ action: 'send', ...receipt });
        receipt = undefined;
        if (!id) {
          newChatSelection = null;
        }
        if (version !== conversationVersion) {
          if (drafts.get(id)?.trim() === prompt) drafts.delete(id);
        } else if (!id) {
          const nextDraft = composer.getValue().trim() === prompt ? '' : composer.getValue();
          if (nextDraft) drafts.set(accepted.conversationId, nextDraft);
          composer.clear();
          if (currentView === 'chat') openConversation(accepted.conversationId);
          else void activateConversation(accepted.conversationId);
        }
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.code === 'UNAUTHORIZED') return { ok: false, silent: true };
          return { ok: false, error: error.message };
        }
        return { ok: false, error: 'No se pudo confirmar el envío. Podés reintentar sin duplicar el mensaje.' };
      }
    },
  });

  store.subscribe(renderState);
  renderState(store.getState());

  async function messageAction(action, turn) {
    const id = currentConversation;
    if (!id || !turn.userId) return;
    let request;
    const branch = async prompt => {
      if (!request || request.prompt !== prompt) request = { action, requestId: requestId(), id, userId: turn.userId, prompt };
      const result = await api.conversationAction(request);
      openConversation(result.conversationId);
    };
    if (action === 'edit') {
      editChatValue({ title: 'Editar mensaje en una rama', label: 'Mensaje', initial: turn.prompt, limit: 8000, rows: 5,
        saveLabel: 'Crear rama', save: branch });
    } else if (await confirmDialog({ title: '¿Regenerar en un chat nuevo?',
      body: 'Se conservará el original. La nueva respuesta se generará sin ejecutar herramientas.',
      confirmLabel: 'Regenerar' })) {
      try { await branch(); }
      catch (error) { toast.show(error.message, { kind: 'error' }); }
    }
  }

  newChatButton.addEventListener('click', () => {
    drafts.delete(null);
    newChatSelection = null;
    receipt = undefined;
    if (!currentConversation) composer.clear();
    openConversation(null);
    updateModelPicker();
  });

  $('older-messages').onclick = async event => {
    const id = currentConversation;
    const before = store.getState().before;
    if (!id || !before) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const page = await api.conversations({ id, before });
      if (currentConversation === id) store.update(state => reduceEvent(state, { type: 'older', ...page }));
    } catch (error) { toast.show(error.message, { kind: 'error' }); }
    finally { button.disabled = false; }
  };

  function applyAdminVisibility(user) {
    const isAdmin = user?.role === 'admin';
    for (const node of document.querySelectorAll('[data-admin-only]')) {
      node.hidden = !isAdmin;
    }
  }

  function applyUser(user) {
    const displayName = String(user?.displayName ?? '').trim();
    const username = String(user?.username ?? '').trim();
    $('profile-avatar').textContent = initials(displayName || username || '?');
    $('profile-name').textContent = displayName || username || 'Personal AI';
    const suffix = user?.role === 'admin' ? ' · Administrador' : '';
    $('profile-username').textContent = username ? `@${username}${suffix}` : (user?.role ?? '');
    if ($('settings-account')) $('settings-account').textContent = displayName || username;
    const firstName = displayName.split(/\s+/)[0];
    $('welcome-greeting').textContent = firstName ? `Hola, ${firstName}` : 'Hola';
    applyAdminVisibility(user);
  }

  async function loadSession() {
    try {
      const session = await api.getSession();
      applyUser(session.user);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'UNAUTHORIZED') return false;
      toast.show('No se pudo cargar la sesión. Comprueba la conexión.', { kind: 'error' });
      return true;
    }
  }

  function connectSse(id, version) {
    sseClient = createSseClient({
      url: id ? `/events?conversation=${encodeURIComponent(id)}` : '/events',
      EventSourceImpl: globalThis.EventSource,
      onEvent(event) {
        if (version !== conversationVersion) return;
        if (event.type === 'history') {
          historyView.refresh();
          if (event.conversation?.id === id) store.update(state => ({ ...state, conversation: event.conversation }));
          return;
        }
        if (event.type === 'deleted') {
          toast.show('La conversación fue eliminada.');
          if (currentView === 'chat') openConversation(null);
          else void activateConversation(null);
          return;
        }
        if (event.conversationId && event.conversationId !== id) return;
        store.update((state) => reduceEvent(state, event));
      },
      onState(next) {
        if (version !== conversationVersion) return;
        connectionState = next;
        header.setConnection(next);
        renderNotices(store.getState(), true);
        if (next === 'open') historyView.refresh();
      },
      async checkSession() {
        const status = await api.checkSession();
        if (status === 'ok' && id && version === conversationVersion) {
          try { await api.conversations({ id }); }
          catch (error) {
            if (error.status === 404 && version === conversationVersion) {
              if (currentView === 'chat') openConversation(null);
              else void activateConversation(null);
            }
          }
        }
        return status;
      },
    });
  }

  const onViewportChange = () => {
    updateAppHeight();
    if (currentView === 'chat') composer.resize();
  };
  document.fonts?.ready.then(() => { if (currentView === 'chat') composer.resize(); });
  globalThis.visualViewport?.addEventListener('resize', onViewportChange);
  globalThis.addEventListener('resize', onViewportChange);
  globalThis.addEventListener('focus', historyView.refresh);

  function cleanup() {
    try { sseClient?.close(); } catch { /* ya cerrado */ }
    chatViewApi.destroy();
    globalThis.visualViewport?.removeEventListener('resize', onViewportChange);
    globalThis.removeEventListener('resize', onViewportChange);
    globalThis.removeEventListener('focus', historyView.refresh);
  }

  async function prepare() {
    if (!(await loadSession())) return;
    sessionReady = true;
    historyView.refresh();
    void loadModelCatalog();
    if (!redirecting) await activateConversation(currentConversation);
  }

  globalThis.addEventListener('pagehide', cleanup);
  globalThis.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

  void showRoute();
  void prepare();
}

boot();
