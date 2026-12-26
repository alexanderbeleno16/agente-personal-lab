/**
 * Portapapeles con alternativa para contextos HTTP sin API asíncrona.
 * Devuelve siempre un resultado explícito para que la UI pueda informar.
 */

export async function copyText(text, options = {}) {
  const value = String(text ?? '');
  const nav = options.navigator ?? globalThis.navigator;
  const doc = options.document ?? globalThis.document;

  try {
    if (nav?.clipboard?.writeText) {
      await nav.clipboard.writeText(value);
      return { ok: true, method: 'clipboard' };
    }
  } catch {
    // Sin permiso, sin foco o contexto no seguro: se intenta el método clásico.
  }

  try {
    if (!doc?.body || typeof doc.createElement !== 'function') return { ok: false };
    const area = doc.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    doc.body.append(area);
    area.focus({ preventScroll: true });
    area.select();
    if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, value.length);
    const copied = typeof doc.execCommand === 'function' && doc.execCommand('copy');
    area.remove();
    return copied ? { ok: true, method: 'execCommand' } : { ok: false };
  } catch {
    return { ok: false };
  }
}
