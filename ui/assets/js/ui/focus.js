/** Gestión de foco para drawer móvil y confirmaciones accesibles. */

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function getFocusable(container) {
  return [...container.querySelectorAll(FOCUSABLE)].filter((node) => !node.hasAttribute('hidden') && node.getClientRects().length > 0);
}

export function trapFocus(container, event) {
  if (event.key !== 'Tab') return;
  const focusable = getFocusable(container);
  if (!focusable.length) {
    event.preventDefault();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = container.ownerDocument?.activeElement;
  if (event.shiftKey && (active === first || !container.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

export function confirmDialog({ title, body, confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', danger = false }) {
  const dialog = document.getElementById('confirm-dialog');
  if (!dialog || typeof dialog.showModal !== 'function') {
    return Promise.resolve(globalThis.confirm ? globalThis.confirm(`${title}\n\n${body}`) : false);
  }

  const titleNode = dialog.querySelector('#confirm-title');
  const bodyNode = dialog.querySelector('#confirm-body');
  const confirmButton = dialog.querySelector('#confirm-accept');
  const cancelButton = dialog.querySelector('#confirm-cancel');
  const previousFocus = document.activeElement;

  if (titleNode) titleNode.textContent = title;
  if (bodyNode) bodyNode.textContent = body;
  if (confirmButton) {
    confirmButton.textContent = confirmLabel;
    confirmButton.className = danger ? 'button button--danger' : 'button button--primary';
  }
  if (cancelButton) cancelButton.textContent = cancelLabel;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dialog.open) dialog.close();
      resolve(value);
    };
    const onConfirm = () => finish(true);
    const onCancel = () => finish(false);
    const onCancelEvent = (event) => {
      event.preventDefault();
      finish(false);
    };
    const onBackdrop = (event) => {
      if (event.target === dialog) finish(false);
    };
    const onKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    };
    const cleanup = () => {
      confirmButton?.removeEventListener('click', onConfirm);
      cancelButton?.removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancelEvent);
      dialog.removeEventListener('click', onBackdrop);
      dialog.removeEventListener('keydown', onKeydown);
      if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
    };

    confirmButton?.addEventListener('click', onConfirm);
    cancelButton?.addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancelEvent);
    dialog.addEventListener('click', onBackdrop);
    dialog.addEventListener('keydown', onKeydown);
    dialog.showModal();
    cancelButton?.focus();
  });
}
