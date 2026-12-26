/** Notificaciones breves no críticas. Los errores críticos se muestran además en la vista. */

export function createToaster(region = document.getElementById('toast-region')) {
  return {
    show(message, { kind = 'info', duration = 3200 } = {}) {
      if (!region) return () => {};
      const toast = document.createElement('div');
      toast.className = 'toast';
      toast.dataset.kind = kind;
      toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
      toast.textContent = message;
      region.append(toast);
      const timer = setTimeout(() => toast.remove(), duration);
      return () => {
        clearTimeout(timer);
        toast.remove();
      };
    },
  };
}
