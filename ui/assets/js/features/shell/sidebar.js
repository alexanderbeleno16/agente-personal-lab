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

export function initSidebar({ app, sidebar, toggle, topbar, backdrop, workspace }) {
  const mobileQuery = globalThis.matchMedia?.('(max-width: 900px)');
  const head = sidebar.querySelector('.sidebar-head');
  let collapsed = readCollapsed();
  let drawerOpen = false;

  function isMobile() {
    return Boolean(mobileQuery?.matches);
  }

  function syncToggle() {
    const mobile = isMobile();
    const expanded = mobile ? drawerOpen : !collapsed;
    app.dataset.sidebar = !mobile && collapsed ? 'collapsed' : 'expanded';
    sidebar.inert = mobile && !drawerOpen;
    const label = mobile
      ? (drawerOpen ? 'Cerrar menú' : 'Abrir menú')
      : (collapsed ? 'Expandir barra lateral' : 'Contraer barra lateral');
    const destination = mobile && !drawerOpen ? topbar : head;
    const restoreFocus = document.activeElement === toggle;
    if (toggle.parentElement !== destination) {
      if (destination === topbar) topbar.prepend(toggle);
      else head.append(toggle);
    }
    toggle.replaceChildren(icon(mobile ? (drawerOpen ? 'x' : 'menu') : (collapsed ? 'panelLeftOpen' : 'panelLeftClose')));
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.setAttribute('aria-expanded', String(expanded));
    if (restoreFocus) toggle.focus({ preventScroll: true });
  }

  function onDrawerKeydown(event) {
    if (!drawerOpen || document.querySelector('dialog:modal')) return;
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
    backdrop.hidden = false;
    syncToggle();
    workspace.inert = true;
    toggle.focus({ preventScroll: true });
    document.addEventListener('keydown', onDrawerKeydown);
  }

  function closeDrawer({ returnFocus = true } = {}) {
    if (!drawerOpen) return;
    drawerOpen = false;
    app.classList.remove('sidebar-open');
    backdrop.hidden = true;
    workspace.inert = false;
    syncToggle();
    document.removeEventListener('keydown', onDrawerKeydown);
    if (returnFocus && isMobile()) toggle.focus({ preventScroll: true });
  }

  toggle.addEventListener('click', () => {
    if (isMobile()) {
      if (drawerOpen) closeDrawer();
      else openDrawer();
      return;
    }
    collapsed = !collapsed;
    writeCollapsed(collapsed);
    syncToggle();
  });
  backdrop.addEventListener('click', () => closeDrawer());

  sidebar.addEventListener('click', (event) => {
    if (!isMobile() || !drawerOpen) return;
    const target = event.target instanceof Element ? event.target : null;
    const action = target?.closest('.nav-item, .logout-button');
    if (action) closeDrawer({ returnFocus: false });
  });

  mobileQuery?.addEventListener?.('change', () => {
    if (!isMobile()) closeDrawer({ returnFocus: false });
    syncToggle();
  });

  syncToggle();
  return { closeDrawer };
}
