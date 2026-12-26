/** Barra lateral: plegado en escritorio y drawer accesible en móvil. */
import { icon } from '../../ui/icons.js';
import { trapFocus } from '../../ui/focus.js';

const STORAGE_KEY = 'personal-ai.sidebar-collapsed';

function readCollapsed() {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(value) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, value ? '1' : '0');
  } catch {
    // Almacenamiento no disponible (modo privado): solo se pierde la preferencia visual.
  }
}

export function initSidebar({ app, sidebar, menuButton, closeButton, collapseButton, backdrop, workspace }) {
  const mobileQuery = globalThis.matchMedia?.('(max-width: 900px)');
  let collapsed = readCollapsed();
  let drawerOpen = false;

  function isMobile() {
    return Boolean(mobileQuery?.matches);
  }

  function applyCollapsed() {
    app.dataset.sidebar = collapsed ? 'collapsed' : 'expanded';
    if (collapseButton) {
      collapseButton.replaceChildren(icon(collapsed ? 'panelLeftOpen' : 'panelLeftClose'));
      const label = collapsed ? 'Expandir barra lateral' : 'Contraer barra lateral';
      collapseButton.setAttribute('aria-label', label);
      collapseButton.setAttribute('title', label);
      collapseButton.setAttribute('aria-expanded', String(!collapsed));
    }
  }

  function onDrawerKeydown(event) {
    if (!drawerOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDrawer();
      return;
    }
    trapFocus(sidebar, event);
  }

  function openDrawer() {
    if (!isMobile() || drawerOpen) return;
    drawerOpen = true;
    app.classList.add('sidebar-open');
    if (backdrop) backdrop.hidden = false;
    if (closeButton) closeButton.hidden = false;
    menuButton.setAttribute('aria-expanded', 'true');
    menuButton.setAttribute('aria-label', 'Cerrar menú');
    if (workspace) workspace.inert = true;
    closeButton?.focus({ preventScroll: true });
    document.addEventListener('keydown', onDrawerKeydown);
  }

  function closeDrawer({ returnFocus = true } = {}) {
    if (!drawerOpen) return;
    drawerOpen = false;
    app.classList.remove('sidebar-open');
    if (backdrop) backdrop.hidden = true;
    if (closeButton) closeButton.hidden = true;
    menuButton.setAttribute('aria-expanded', 'false');
    menuButton.setAttribute('aria-label', 'Abrir menú');
    if (workspace) workspace.inert = false;
    document.removeEventListener('keydown', onDrawerKeydown);
    if (returnFocus && isMobile()) menuButton.focus({ preventScroll: true });
  }

  menuButton?.addEventListener('click', () => {
    if (drawerOpen) closeDrawer();
    else openDrawer();
  });

  closeButton?.addEventListener('click', () => closeDrawer());
  backdrop?.addEventListener('click', () => closeDrawer());

  collapseButton?.addEventListener('click', () => {
    collapsed = !collapsed;
    writeCollapsed(collapsed);
    applyCollapsed();
  });

  sidebar.addEventListener('click', (event) => {
    if (!isMobile() || !drawerOpen) return;
    const target = event.target instanceof Element ? event.target : null;
    const action = target?.closest('.nav-item, .logout-button, .sidebar-search');
    if (action) closeDrawer({ returnFocus: false });
  });

  mobileQuery?.addEventListener?.('change', () => {
    if (!isMobile()) closeDrawer({ returnFocus: false });
  });

  applyCollapsed();
  if (closeButton) closeButton.hidden = true;

  return {
    closeDrawer,
    isDrawerOpen: () => drawerOpen,
    toggleCollapsed() {
      collapsed = !collapsed;
      writeCollapsed(collapsed);
      applyCollapsed();
    },
  };
}
