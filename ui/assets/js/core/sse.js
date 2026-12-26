/**
 * Adaptador SSE. Mantiene el protocolo existente (/events?path=/) y añade
 * detección de sesión caducada, backoff y cierre limpio.
 * Los duplicados por reenvío se resuelven en el reductor (evento reset).
 */

const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000];

export function createSseClient(options) {
  const EventSourceImpl = options.EventSourceImpl ?? globalThis.EventSource;
  const setTimer = options.setTimeoutImpl ?? setTimeout;
  const clearTimer = options.clearTimeoutImpl ?? clearTimeout;
  const url = options.url;
  const onEvent = options.onEvent ?? (() => {});
  const onState = options.onState ?? (() => {});
  const checkSession = options.checkSession ?? (async () => 'ok');
  const onParseError = options.onParseError ?? (() => {});

  let source = null;
  let state = 'idle';
  let closed = false;
  let retryAttempt = 0;
  let retryTimer = null;
  let checking = false;

  function setState(next) {
    if (state === next) return;
    state = next;
    onState(next);
  }

  function scheduleReconnect() {
    if (closed || retryTimer) return;
    const delay = RECONNECT_DELAYS[Math.min(retryAttempt, RECONNECT_DELAYS.length - 1)];
    retryAttempt += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      connect();
    }, delay);
    setState('reconnecting');
  }

  function clearRetry() {
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
  }

  async function handleError(current) {
    if (closed || source !== current) return;
    setState('reconnecting');
    if (checking) return;
    checking = true;
    let result = 'error';
    try {
      result = await checkSession();
    } catch {
      result = 'error';
    } finally {
      checking = false;
    }
    if (closed || source !== current) return;
    if (result === 'unauthorized') {
      close('unauthorized');
      return;
    }
    if (current.readyState === 2) {
      current.close();
      scheduleReconnect();
    }
  }

  function connect() {
    if (closed) return;
    if (typeof EventSourceImpl !== 'function') {
      setState('error');
      return;
    }
    clearRetry();
    setState(retryAttempt > 0 ? 'reconnecting' : 'connecting');

    const current = new EventSourceImpl(url, { withCredentials: true });
    source = current;

    current.onopen = () => {
      if (closed || source !== current) return;
      retryAttempt = 0;
      setState('open');
    };

    current.onmessage = (event) => {
      if (closed || source !== current) return;
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        onParseError(event);
        return;
      }
      if (!data || typeof data !== 'object' || typeof data.type !== 'string') {
        onParseError(event);
        return;
      }
      onEvent(data);
    };

    current.onerror = () => {
      void handleError(current);
    };
  }

  function close(reason = 'closed') {
    if (closed && !source) return;
    closed = true;
    clearRetry();
    if (source) {
      const old = source;
      source = null;
      old.onopen = null;
      old.onmessage = null;
      old.onerror = null;
      try { old.close(); } catch { /* ya cerrado */ }
    }
    setState(reason === 'unauthorized' ? 'unauthorized' : 'closed');
  }

  connect();

  return {
    close,
    getState: () => state,
  };
}
