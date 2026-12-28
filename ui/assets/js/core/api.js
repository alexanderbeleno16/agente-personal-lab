/** Cliente HTTP same-origin con manejo centralizado de 401 y 403. */

const SAFE_NEXT = new Set(['/', '/solution', '/settings', '/orchestrator', '/agents', '/mcp', '/tools', '/memory', '/models']);

export class ApiError extends Error {
  constructor(message, { status = 0, code = '', cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function safeNext(pathname) {
  return SAFE_NEXT.has(pathname) ? pathname : '/';
}

export function loginUrlFor(location) {
  const page = safeNext(location?.pathname ?? '/');
  const next = page === '/mcp' || page === '/models' || page === '/' ? page + (location?.search ?? '') : page;
  return `/auth/login?next=${encodeURIComponent(next)}`;
}

async function friendlyError(response, fallback) {
  try {
    const text = await response.text();
    if (!text) return fallback;
    if (text.length > 180) return fallback;
    if (text.includes('Host or Origin not allowed')) return 'El servidor rechazó el origen de la solicitud.';
    return text;
  } catch {
    return fallback;
  }
}

export function createApi(options = {}) {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const location = options.location ?? globalThis.location;
  const onUnauthorized = options.onUnauthorized ?? ((info) => location.assign(loginUrlFor(location)));
  let redirecting = false;

  function handleUnauthorized(info = {}) {
    if (redirecting) return;
    redirecting = true;
    onUnauthorized(info);
  }

  function guard(response, fallback) {
    if (response.status === 401) {
      handleUnauthorized({ reason: 'expired' });
      throw new ApiError('La sesión ha caducado.', { status: 401, code: 'UNAUTHORIZED' });
    }
    if (response.status === 403) {
      throw new ApiError('No tienes permiso para realizar esta acción.', { status: 403, code: 'FORBIDDEN' });
    }
  }

  async function parseOrThrow(response, fallback) {
    guard(response, fallback);
    if (!response.ok) {
      const message = await friendlyError(response, fallback);
      throw new ApiError(message, { status: response.status, code: response.status === 409 ? 'BUSY' : 'HTTP' });
    }
    return response;
  }

  return {
    loginUrl: () => loginUrlFor(location),

    async conversations(params = {}, signal) {
      const query = new URLSearchParams(params);
      const response = await fetchImpl(`/api/conversations?${query}`, { cache: 'no-store', signal });
      return (await parseOrThrow(response, 'No se pudo abrir el historial.')).json();
    },

    async conversationAction(input) {
      const response = await fetchImpl('/api/conversations', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
      });
      await parseOrThrow(response, 'No se pudo actualizar la conversación.');
      return response.status === 204 ? undefined : response.json();
    },

    async models() {
      const response = await fetchImpl('/api/models', { cache: 'no-store' });
      return (await parseOrThrow(response, 'No se pudieron cargar los modelos configurados.')).json();
    },

    async getSession() {
      const response = await fetchImpl('/auth/session', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });
      guard(response, 'No se pudo cargar la sesión.');
      if (!response.ok) throw new ApiError('No se pudo cargar la sesión.', { status: response.status });
      return response.json();
    },

    /** Comprobación usada por SSE: no lanza en fallos de red. */
    async checkSession() {
      try {
        const response = await fetchImpl('/auth/session', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
        });
        if (response.status === 401) {
          handleUnauthorized({ reason: 'expired' });
          return 'unauthorized';
        }
        return response.ok ? 'ok' : 'error';
      } catch {
        return 'error';
      }
    },

    async sendPrompt(prompt) {
      let response;
      try {
        response = await fetchImpl('/ask?path=%2F', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ prompt }),
        });
      } catch (error) {
        throw new ApiError('Sin conexión con el servidor. Comprueba la red e inténtalo de nuevo.', { code: 'NETWORK', cause: error });
      }
      if (response.status === 409) {
        throw new ApiError('El asistente está ocupado o la conversación no está activa.', { status: 409, code: 'BUSY' });
      }
      if (response.status === 400) {
        throw new ApiError('El mensaje no es válido o es demasiado largo.', { status: 400, code: 'BAD_REQUEST' });
      }
      await parseOrThrow(response, 'No se pudo enviar el mensaje.');
      return { ok: true };
    },

    async resetConversation() {
      let response;
      try {
        response = await fetchImpl('/reset', { method: 'POST', credentials: 'same-origin' });
      } catch (error) {
        throw new ApiError('Sin conexión con el servidor. No se reinició la conversación.', { code: 'NETWORK', cause: error });
      }
      await parseOrThrow(response, 'No se pudo iniciar una conversación nueva.');
      return { ok: true };
    },

    async setPage(path = '/') {
      let response;
      try {
        response = await fetchImpl(`/page?path=${encodeURIComponent(path)}`, { method: 'POST', credentials: 'same-origin' });
      } catch (error) {
        throw new ApiError('Sin conexión con el servidor. No se pudo reactivar el chat.', { code: 'NETWORK', cause: error });
      }
      await parseOrThrow(response, 'No se pudo reactivar el chat.');
      return { ok: true };
    },
  };
}
