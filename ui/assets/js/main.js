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
import { browserChatHref, browserChatRoute, browserEngineError, browserPickerModels, createBrowserChat } from './browser-chat.js';

const loadBrowserEngine = () => import('./browser-engine.js');

const $ = (id) => document.getElementById(id);
const DRAFT_HANDOFF = 'personal-ai.document-drafts.v1';
const isModelsRoute = path => path === '/models';
const isBrowserChatDocument = (path, search) => (path === '/' || path === '/solution')
  && new URLSearchParams(search).has('browser');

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
  // Match the policy on the original HTML response, not the current history entry.
  const modelsDocument = isModelsRoute(location.pathname);
  const browserDocument = isBrowserChatDocument(location.pathname, location.search);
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
  let handoffEnabled = modelsDocument;
  let modelsReturnChat = null;

  function needsDocument(path, search) {
    // The download document must never be used for other views. A directly loaded browser
    // chat also has the server's browser CSP; do not carry it into ordinary chat/settings.
    return modelsDocument !== isModelsRoute(path) || (browserDocument && !isBrowserChatDocument(path, search));
  }

  async function showRoute(focus = false) {
    if (needsDocument(location.pathname, location.search)) {
      handoffEnabled = true;
      location.reload(); // A same-document Back/Forward entry needs its own response headers.
      return;
    }
    const version = ++navigationVersion;
    const [view, title] = routes.get(location.pathname) ?? routes.get('/');
    settingsNavigation?.abort();
    const navigation = new AbortController();
    settingsNavigation = navigation;
    currentView = view;
    if (view !== 'mcp' && $('mcp-edit-dialog')?.open) $('mcp-edit-dialog').close();
    const params = new URLSearchParams(location.search);
    const local = view === 'chat' ? browserChatRoute(params) : null;
    $('main').hidden = view !== 'chat';
    activityToggle.hidden = view !== 'chat' || !!local;
    if (view === 'chat') {
      composer?.resize();
      if (local) {
        activateBrowserConversation(local.id);
        if (accountReady) void loadBrowserCatalog();
      } else {
        void activateConversation(params.get('chat'));
        if (sessionReady) void loadModelCatalog();
      }
    } else if (currentBrowser !== null) {
      leaveBrowserConversation();
    }
    if (activityToggle.hidden && !activityPanel.hidden) {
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
    const target = new URL(url, location.origin);
    if (needsDocument(target.pathname, target.search)) {
      handoffEnabled = true;
      location.assign(url);
      return;
    }
    if (url !== location.pathname + location.search + location.hash) history.pushState(null, '', url);
    void showRoute(true);
  }
  document.addEventListener('click', event => {
    const link = event.target instanceof Element && event.target.closest('.nav-item, .brand, [data-module-link]');
    if (!link || !routes.has(link.pathname) || link.origin !== location.origin || event.defaultPrevented ||
      event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    $('profile-menu').open = false;
    sidebar.closeDrawer({ returnFocus: false });
    const activeChat = currentBrowser === null
      ? chatHref(currentConversation ?? (currentView !== 'chat' ? modelsReturnChat : null)) : browserChatHref(currentBrowser);
    navigate(link.classList.contains('brand') ? activeChat : link.pathname + link.search + link.hash);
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
  let accountReady = false;
  let accountId = '';
  let browserDraft = null;
  let draftServerSelection = null;
  let currentBrowser = null;
  let browserRouteError = '';
  let receipt;
  let newChatSelection = null;
  let modelCatalog = { models: [], default: null };
  let browserModels = [];
  let modelCatalogVersion = 0;
  let browserCatalogVersion = 0;
  let serverCatalogStatus = '';
  let browserCatalogStatus = '';
  const drafts = new Map();
  const composerInput = $('composer-input');
  const spellcheck = composerInput.getAttribute('spellcheck');
  const browserHistorySection = document.createElement('section');
  browserHistorySection.className = 'sidebar-section conversation-history';
  browserHistorySection.hidden = true;
  browserHistorySection.setAttribute('aria-labelledby', 'browser-history-heading');
  const browserHistoryHeading = document.createElement('h2');
  browserHistoryHeading.className = 'sidebar-heading';
  browserHistoryHeading.id = 'browser-history-heading';
  browserHistoryHeading.textContent = 'Chats en este navegador';
  const browserHistoryList = document.createElement('div');
  browserHistorySection.append(browserHistoryHeading, browserHistoryList);
  $('history-list').closest('section').after(browserHistorySection);

  const browserChat = createBrowserChat({
    engine: async () => (await loadBrowserEngine()).browserEngine,
    storage: () => globalThis.localStorage,
    newId: requestId,
    onChange(historyChanged) {
      if (currentBrowser !== null) renderBrowserConversation();
      if (historyChanged) renderBrowserHistory();
    },
    onError: message => toast.show(message, { kind: 'error' }),
  });

  const api = createApi({
    onUnauthorized() {
      if (redirecting) return;
      redirecting = true;
      try { sseClient?.close('unauthorized'); } catch { /* ya cerrado */ }
      accountReady = false;
      accountId = '';
      browserChat.setAccount('');
      renderBrowserHistory();
      if (currentBrowser !== null) {
        composer.clear();
        browserRouteError = 'La sesión ha caducado.';
        renderBrowserConversation();
      }
      location.assign(loginUrlFor(location));
    },
  });

  const historyView = createHistoryView({ api, toast, open: openConversation,
    onDelete: id => { if (id === currentConversation) openConversation(null); } });

  function updateModelPicker() {
    const conversation = store.getState().conversation;
    const selection = conversation ? conversation.modelSelection ?? null : newChatSelection;
    modelPicker.setCatalog({ ...modelCatalog, browserModels });
    modelPicker.setSelection(selection, { browser: currentBrowser !== null });
  }

  async function loadModelCatalog(showStatus = false) {
    const version = ++modelCatalogVersion;
    if (showStatus) { serverCatalogStatus = 'Cargando modelos del servidor…'; updateCatalogStatus(); }
    try {
      const catalog = await api.models();
      if (version !== modelCatalogVersion || redirecting) return;
      modelCatalog = {
        models: Array.isArray(catalog?.models) ? catalog.models : [],
        default: catalog?.default ?? null,
      };
      serverCatalogStatus = '';
      updateCatalogStatus();
      updateModelPicker();
    } catch (error) {
      if (version !== modelCatalogVersion || redirecting) return;
      if (showStatus || !modelCatalog.models.length) {
        serverCatalogStatus = error?.message || 'No se pudieron cargar los modelos configurados.';
        updateCatalogStatus();
      }
    }
  }

  function updateCatalogStatus() {
    modelPicker.setStatus([serverCatalogStatus, browserCatalogStatus].filter(Boolean).join(' '));
  }

  async function loadBrowserCatalog(showStatus = false) {
    const version = ++browserCatalogVersion;
    if (!accountReady) {
      if (showStatus) {
        browserCatalogStatus = 'Iniciá sesión para usar modelos en este navegador.';
        updateCatalogStatus();
      }
      return;
    }
    if (showStatus) { browserCatalogStatus = 'Buscando descargas del navegador…'; updateCatalogStatus(); }
    try {
      const { browserEngine } = await loadBrowserEngine();
      const models = await browserEngine.list();
      if (version !== browserCatalogVersion || !accountReady) return;
      browserModels = browserPickerModels(models);
      browserCatalogStatus = browserModels.length ? '' : models.length
        ? 'Los archivos descargados son auxiliares y requieren un modelo base. Descargá los pesos del modelo base desde Modelos.'
        : 'No hay modelos descargados en este navegador. Descargá uno desde Modelos.';
    } catch (error) {
      if (version !== browserCatalogVersion || !accountReady) return;
      browserModels = [];
      browserCatalogStatus = browserEngineError(error, 'No se pudieron consultar los modelos descargados en este navegador.');
    }
    updateCatalogStatus();
    updateModelPicker();
  }

  const modelPicker = createModelPicker({
    button: $('model-selector'),
    label: $('model-selector-label'),
    dialog: $('model-picker-dialog'),
    search: $('model-picker-search'),
    list: $('model-picker-list'),
    status: $('model-picker-status'),
    closeButton: $('model-picker-close'),
    onOpen: () => Promise.all([loadModelCatalog(true), loadBrowserCatalog(true)]),
    async onChoose(selection) {
      if (selection?.execution === 'browser') {
        const model = browserModels.find(model => model.modelId === selection.modelId);
        try {
          if (!accountReady || !model) throw new Error('El modelo no está disponible en este navegador.');
          if (currentBrowser === null || browserRouteError) navigate(browserChatHref());
          browserChat.select(model);
        } catch (error) {
          toast.show(error.message, { kind: 'error' });
          throw error;
        }
        return;
      }
      if (currentBrowser !== null) openConversation(null);
      if (currentConversation) {
        const activeId = currentConversation;
        const version = conversationVersion;
        try {
          await api.conversationAction({ action: 'model', id: activeId, model: selection });
          if (version !== conversationVersion) return;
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

  function saveServerDraft() {
    drafts.delete(currentConversation);
    if (composer.getValue()) drafts.set(currentConversation, composer.getValue());
    if (drafts.size > 12) drafts.delete(drafts.keys().next().value);
  }

  function saveDocumentDrafts() {
    if (!handoffEnabled || !accountId) return;
    if (currentBrowser !== null) {
      browserDraft = { id: currentBrowser, text: composer.getValue(),
        selection: currentBrowser === '' ? browserChat.state().conversation?.modelSelection ?? null : null };
      modelsReturnChat = null;
    } else if (!modelsDocument) {
      saveServerDraft();
      modelsReturnChat = currentView === 'chat' ? currentConversation : currentConversation ?? modelsReturnChat;
      draftServerSelection = newChatSelection;
    }
    try {
      // Tab-local only. IDs and route parameters are the only data used in navigation URLs.
      globalThis.sessionStorage.setItem(DRAFT_HANDOFF, JSON.stringify({ accountId, server: [...drafts],
        serverSelection: draftServerSelection, browser: browserDraft, returnChat: modelsReturnChat }));
    } catch { /* Browser storage can be unavailable; navigation must still enforce the destination CSP. */ }
  }

  function restoreDocumentDrafts() {
    if (!accountId) return;
    try {
      const storage = globalThis.sessionStorage;
      const raw = storage.getItem(DRAFT_HANDOFF);
      if (raw === null) return;
      storage.removeItem(DRAFT_HANDOFF);
      const saved = JSON.parse(raw);
      if (saved?.accountId !== accountId) return;
      handoffEnabled = true;
      for (const [id, text] of (Array.isArray(saved.server) ? saved.server : []).slice(-12)) {
        if ((id === null || typeof id === 'string') && typeof text === 'string') drafts.set(id, text);
      }
      modelsReturnChat = typeof saved.returnChat === 'string' ? saved.returnChat : null;
      if (typeof saved.browser?.id === 'string' && typeof saved.browser.text === 'string') browserDraft = saved.browser;
      const model = saved.serverSelection;
      if (typeof model?.providerId === 'string' && typeof model.modelId === 'string') {
        draftServerSelection = { providerId: model.providerId, modelId: model.modelId };
      }
    } catch { /* Ignore unavailable or invalid tab-local draft data. */ }
  }

  function leaveBrowserConversation() {
    browserChat.leave();
    currentBrowser = null;
    browserRouteError = '';
    composer.clear();
    if (spellcheck === null) composerInput.removeAttribute('spellcheck');
    else composerInput.setAttribute('spellcheck', spellcheck);
    renderBrowserHistory();
    store.update(createInitialState);
    // Reset the server connection label until its own stream reports state.
    connectionState = 'connecting';
    header.setConnection(connectionState);
    composer.setValue(drafts.get(null) ?? '');
  }

  function renderBrowserConversation() {
    store.update(() => ({ ...createInitialState(), ...browserChat.state() }));
  }

  function activateBrowserConversation(id, force = false) {
    if (currentBrowser === id && !force) return;
    if (currentBrowser === null) saveServerDraft();
    ++conversationVersion;
    sseClient?.close();
    sseClient = null;
    currentConversation = null;
    currentBrowser = id;
    browserRouteError = '';
    receipt = undefined;
    newChatSelection = null;
    historyView.setActive(null);
    composer.clear();
    composerInput.setAttribute('spellcheck', 'false');
    if (accountReady) {
      try {
        browserChat.open(id);
        if (browserDraft?.id === id) {
          if (id === '' && browserDraft.selection) browserChat.select(browserDraft.selection);
          composer.setValue(browserDraft.text);
          browserDraft = null;
        }
      } catch (error) { browserRouteError = error.message; }
    }
    renderBrowserConversation();
    renderBrowserHistory();
  }

  function openBrowserConversation(id) {
    sidebar.closeDrawer({ returnFocus: false });
    navigate(browserChatHref(id));
  }

  function renderBrowserHistory() {
    browserHistorySection.hidden = !accountReady;
    browserHistoryList.replaceChildren();
    if (!accountReady) return;
    try {
      for (const item of browserChat.list()) {
        const row = document.createElement('div');
        row.className = 'history-row';
        const link = document.createElement('a');
        link.className = 'history-link';
        link.href = browserChatHref(item.id);
        link.textContent = link.title = item.title;
        if (currentBrowser === item.id) link.setAttribute('aria-current', 'page');
        link.onclick = event => {
          if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openBrowserConversation(item.id);
        };
        const remove = document.createElement('button');
        remove.className = 'icon-button';
        remove.type = 'button';
        remove.setAttribute('aria-label', `Eliminar ${item.title} de este navegador`);
        remove.append(icon('x'));
        remove.onclick = async () => {
          if (!await confirmDialog({ title: '¿Eliminar este chat del navegador?',
            body: 'Se eliminará solo este chat de este navegador.', confirmLabel: 'Eliminar', danger: true })) return;
          try {
            browserChat.remove(item.id);
            if (currentBrowser === item.id) openBrowserConversation('');
          } catch (error) { toast.show(error.message, { kind: 'error' }); }
        };
        row.append(link, remove);
        browserHistoryList.append(row);
      }
      if (browserHistoryList.childElementCount) return;
      const empty = document.createElement('p');
      empty.className = 'sidebar-empty';
      empty.textContent = 'Aún no hay chats locales.';
      browserHistoryList.append(empty);
    } catch (error) {
      browserHistoryList.textContent = error.message;
    }
  }

  async function activateConversation(id) {
    if (currentBrowser !== null) leaveBrowserConversation();
    if (id === currentConversation && sseClient) return;
    const version = ++conversationVersion;
    if (id === null) {
      newChatSelection = null;
      updateModelPicker();
    }
    if (id !== currentConversation) {
      saveServerDraft();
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
    if (currentBrowser !== null) {
      const signature = `browser|${browserRouteError}`;
      if (!force && signature === noticeSignature) return;
      noticeSignature = signature;
      const notice = document.createElement('div');
      notice.className = 'notice';
      notice.dataset.kind = browserRouteError ? 'warning' : 'info';
      notice.setAttribute('role', 'status');
      notice.textContent = browserRouteError || 'Chat en este navegador. Los mensajes no se envían al servidor y no se usan herramientas.';
      noticeRegion.replaceChildren(notice);
      noticeRegion.hidden = false;
      return;
    }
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
    if (currentBrowser !== null) {
      // Browser responses can echo prompts. Keep generated links inert; no branch actions go to the server.
      for (const link of messagesEl.querySelectorAll('.md a[href]')) link.removeAttribute('href');
      for (const action of messagesEl.querySelectorAll('[data-message-action="edit"], [data-message-action="regenerate"]')) action.hidden = true;
      $('connection-chip').dataset.state = 'offline';
      $('connection-chip').title = 'Este chat no usa el servidor';
      $('connection-label').textContent = 'En este navegador';
      $('agent-chip').title = 'Estado del motor local del navegador';
    }
    if (currentView === 'chat') header.setTitle(state.conversation?.title ?? (currentBrowser !== null ? 'Chat en este navegador' : 'Personal AI'));
    $('older-messages').hidden = !state.before;
    const origin = $('chat-origin');
    origin.hidden = !state.conversation?.originId;
    if (state.conversation?.originId) origin.href = chatHref(state.conversation.originId);
    let placeholder = 'Escribe un mensaje…';
    if (currentBrowser !== null && !state.ready) {
      placeholder = browserRouteError || (accountReady ? 'Elegí un modelo descargado en este navegador' : 'Verificando la sesión…');
    } else if (state.conversation?.archived) placeholder = 'Desarchivá este chat para continuarlo';
    else if (!state.ready) placeholder = state.readyKnown ? 'El asistente no está disponible' : 'Preparando asistente…';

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
      if (currentBrowser !== null) { browserChat.cancel(); return; }
      const turn = store.getState().turns.at(-1);
      if (currentConversation && turn?.status === 'streaming') {
        await api.conversationAction({ action: 'cancel', id: currentConversation, messageId: turn.id });
      }
    },
    async onSubmit(prompt) {
      if (currentBrowser !== null) {
        try {
          const { id } = browserChat.submit(prompt);
          if (currentBrowser !== id) {
            currentBrowser = id;
            history.replaceState(null, '', browserChatHref(id));
            renderBrowserHistory();
          }
          return { ok: true };
        } catch (error) { return { ok: false, error: error.message }; }
      }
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
    if (currentBrowser !== null) return;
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
    newChatSelection = draftServerSelection = null;
    modelsReturnChat = null;
    receipt = undefined;
    if (currentBrowser === null && !currentConversation) composer.clear();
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
      accountId = typeof session.user?.id === 'string' ? session.user.id : '';
      accountReady = Boolean(accountId);
      if (accountReady) browserChat.setAccount(accountId);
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
  function refreshOnFocus() {
    historyView.refresh();
    renderBrowserHistory();
    if (currentBrowser !== null) void loadBrowserCatalog();
  }
  globalThis.addEventListener('focus', refreshOnFocus);
  globalThis.addEventListener('storage', renderBrowserHistory);

  let cleaned = false;
  function cleanup() {
    if (cleaned) return; // A BFCache restore reloads; do not overwrite its newer handoff on the second pagehide.
    cleaned = true;
    saveDocumentDrafts();
    settingsNavigation?.abort();
    browserChat.leave();
    try { sseClient?.close(); } catch { /* ya cerrado */ }
    chatViewApi.destroy();
    globalThis.visualViewport?.removeEventListener('resize', onViewportChange);
    globalThis.removeEventListener('resize', onViewportChange);
    globalThis.removeEventListener('focus', refreshOnFocus);
    globalThis.removeEventListener('storage', renderBrowserHistory);
  }

  async function prepare() {
    if (!(await loadSession())) return;
    sessionReady = true;
    restoreDocumentDrafts();
    historyView.refresh();
    renderBrowserHistory();
    if (redirecting) return;
    if (currentBrowser !== null) {
      activateBrowserConversation(currentBrowser, true);
      if (!accountReady) {
        browserRouteError = 'No se pudo verificar la cuenta para el chat en el navegador.';
        renderBrowserConversation();
      } else void loadBrowserCatalog();
    } else {
      void loadModelCatalog();
      const activation = activateConversation(currentConversation);
      if (!modelsDocument) {
        if (drafts.has(currentConversation)) composer.setValue(drafts.get(currentConversation));
        if (currentConversation === null && draftServerSelection) {
          newChatSelection = draftServerSelection;
          updateModelPicker();
        }
      }
      await activation;
    }
  }

  globalThis.addEventListener('pagehide', cleanup);
  globalThis.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

  void showRoute();
  void prepare();
}

boot();
