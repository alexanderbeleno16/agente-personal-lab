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
import { createWelcome } from './features/welcome/welcome.js';
import { createComposer } from './features/composer/composer.js';
import { createChatView } from './features/chat/chat.js';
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
    menuButton: $('menu-button'),
    closeButton: $('sidebar-close'),
    collapseButton: $('sidebar-collapse'),
    backdrop: $('sidebar-backdrop'),
    workspace,
  });

  const store = createStore(createInitialState());
  const messagesEl = $('messages');
  const jumpButton = $('jump-latest');
  const welcomeView = $('welcome-view');
  const chatView = $('chat-view');
  const noticeRegion = $('notice-region');
  const srStatus = $('sr-status');
  const newChatButtons = [$('new-chat'), $('header-new-chat')];

  const chatViewApi = createChatView({ messagesEl, jumpButton, toast });

  let composer;
  const welcome = createWelcome({
    greeting: $('welcome-greeting'),
    list: $('suggestions'),
    onSelect(prompt) {
      composer.setValue(prompt);
      composer.focus();
    },
  });

  let redirecting = false;
  let sseClient = null;
  let connectionState = 'connecting';
  let dismissedCrashCount = 0;
  let previousStreaming = false;
  let previousState = store.getState();
  let noticeSignature = '';
  let awaitingGeneration = false;

  const api = createApi({
    onUnauthorized() {
      if (redirecting) return;
      redirecting = true;
      try { sseClient?.close('unauthorized'); } catch { /* ya cerrado */ }
      location.assign(loginUrlFor(location));
    },
  });

  async function reactivateChat() {
    try {
      await api.setPage('/');
    } catch (error) {
      toast.show(error instanceof ApiError ? error.message : 'No se pudo reactivar el chat.', { kind: 'error' });
    }
  }

  function renderNotices(state, force = false) {
    const showInactive = state.inactive;
    const showReconnect = connectionState === 'reconnecting' || connectionState === 'connecting';
    const showCrash = state.crashCount > dismissedCrashCount;
    const signature = `${showInactive}|${showReconnect && connectionState === 'reconnecting'}|${showCrash}`;
    if (!force && signature === noticeSignature) return;
    noticeSignature = signature;

    const nodes = [];

    if (showInactive) {
      const notice = document.createElement('div');
      notice.className = 'notice';
      notice.dataset.kind = 'warning';
      notice.setAttribute('role', 'status');
      const text = document.createElement('span');
      text.textContent = 'La conversación se desactivó porque otra sesión cambió de vista.';
      const actions = document.createElement('div');
      actions.className = 'notice-actions';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button button--ghost';
      button.textContent = 'Volver al chat';
      button.addEventListener('click', () => { void reactivateChat(); });
      actions.append(button);
      notice.append(text, actions);
      nodes.push(notice);
    }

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

  function renderNewChatControls(state) {
    const active = state.busy || awaitingGeneration;
    for (const button of newChatButtons) {
      if (!button) continue;
      button.disabled = active;
      button.title = active ? 'Espera a que termine la respuesta para iniciar una conversación nueva' : 'Nuevo chat';
    }
  }

  function renderState(state) {
    const welcomeVisible = state.turns.length === 0;
    welcomeView.hidden = !welcomeVisible;
    chatView.hidden = welcomeVisible;

    chatViewApi.render(state);
    header.setAgent(state);
    header.setTitle(welcomeVisible ? 'Personal AI' : 'Conversación');

    if (state.busy) awaitingGeneration = false;

    const placeholder = state.inactive
      ? 'Conversación desactivada'
      : state.ready
        ? 'Escribe un mensaje…'
        : state.readyKnown
          ? 'El asistente no está disponible'
          : 'Preparando asistente…';

    composer.setState({
      disabled: !state.ready || state.inactive,
      busy: state.busy,
      placeholder,
    });

    renderNewChatControls(state);

    const streaming = state.turns.at(-1)?.status === 'streaming';
    if (!previousStreaming && streaming) srStatus.textContent = 'Generando respuesta.';
    if (previousStreaming && !streaming && state.turns.length) {
      const last = state.turns.at(-1);
      srStatus.textContent = last?.status === 'error' ? 'La respuesta terminó con un error.' : 'Respuesta completada.';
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
    async onSubmit(prompt) {
      // Mantiene «Nuevo chat» bloqueado desde antes del POST hasta que SSE confirme `busy`
      // (o falle el envío); así una respuesta muy rápida no deja el botón bloqueado.
      awaitingGeneration = true;
      renderNewChatControls(store.getState());
      try {
        await api.sendPrompt(prompt);
        return { ok: true };
      } catch (error) {
        awaitingGeneration = false;
        renderNewChatControls(store.getState());
        if (error instanceof ApiError) {
          if (error.code === 'UNAUTHORIZED') return { ok: false, silent: true };
          return { ok: false, error: error.message };
        }
        return { ok: false, error: 'No se pudo enviar el mensaje.' };
      }
    },
  });

  store.subscribe(renderState);
  renderState(store.getState());

  let newChatPending = false;
  async function startNewChat() {
    if (newChatPending) return;
    const state = store.getState();
    if (state.busy || awaitingGeneration) {
      toast.show('Espera a que termine la respuesta antes de iniciar una conversación nueva.', { kind: 'info' });
      return;
    }
    const confirmed = await confirmDialog({
      title: '¿Iniciar una conversación nueva?',
      body: 'Se reiniciará la conversación actual, compartida por todas las sesiones conectadas en este servidor. Todavía no hay historial guardado.',
      confirmLabel: 'Nuevo chat',
      cancelLabel: 'Cancelar',
    });
    if (!confirmed) return;
    const current = store.getState();
    if (current.busy || awaitingGeneration) {
      toast.show('La respuesta sigue en curso. Espera a que termine antes de iniciar una conversación nueva.', { kind: 'info' });
      return;
    }
    newChatPending = true;
    sidebar.closeDrawer();
    try {
      if (current.inactive) await api.setPage('/');
      else await api.resetConversation();
    } catch (error) {
      toast.show(error instanceof ApiError ? error.message : 'No se pudo iniciar una conversación nueva.', { kind: 'error' });
    } finally {
      newChatPending = false;
    }
  }

  for (const button of newChatButtons) {
    button?.addEventListener('click', () => { void startNewChat(); });
  }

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
    welcome.setUser(user);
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

  function connectSse() {
    sseClient = createSseClient({
      url: '/events?path=%2F',
      EventSourceImpl: globalThis.EventSource,
      onEvent(event) {
        store.update((state) => reduceEvent(state, event));
      },
      onState(next) {
        connectionState = next;
        header.setConnection(next);
        renderNotices(store.getState(), true);
      },
      checkSession: () => api.checkSession(),
    });
  }

  const onViewportChange = () => updateAppHeight();
  globalThis.visualViewport?.addEventListener('resize', onViewportChange);
  globalThis.addEventListener('resize', onViewportChange);

  function cleanup() {
    try { sseClient?.close(); } catch { /* ya cerrado */ }
    chatViewApi.destroy();
    globalThis.visualViewport?.removeEventListener('resize', onViewportChange);
    globalThis.removeEventListener('resize', onViewportChange);
  }

  async function prepare() {
    if (!(await loadSession())) return;
    try {
      // Garantiza que el backend sirva la conversación de `/` aunque otra sesión lo hubiera cambiado de página.
      await api.setPage('/');
    } catch (error) {
      if (redirecting || (error instanceof ApiError && error.code === 'UNAUTHORIZED')) return;
      toast.show(error instanceof ApiError ? error.message : 'No se pudo activar el chat.', { kind: 'error' });
    }
    if (!redirecting) connectSse();
  }

  globalThis.addEventListener('pagehide', cleanup);
  globalThis.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

  void prepare();
}

boot();
