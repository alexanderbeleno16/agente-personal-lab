/** Chat local: solo recibe el motor del navegador, nunca un cliente HTTP. */
import { ggufAuxiliaryRole } from './gguf-role.js';

const PROVIDER = 'En este navegador';
const PREFIX = 'personal-ai.browser-chat.v1:';
const STOPPED = 'Respuesta detenida.';
const NO_MODEL = 'Elegí un modelo descargado en este navegador.';
const NO_ACCOUNT = 'No se pudo verificar la cuenta para el chat en el navegador.';
const NO_CHAT = 'No se encontró este chat en el navegador para esta cuenta.';
const STORAGE_READ = 'No se pudo leer el historial de este navegador.';
const STORAGE_WRITE = 'No se pudo guardar el chat en este navegador. Revisá el almacenamiento disponible.';
const CONTEXT = 2048;
export const BROWSER_AUXILIARY_MESSAGE = 'Este archivo GGUF auxiliar requiere el modelo base. Elegí los pesos GGUF de un modelo base compatible.';

export function browserAuxiliaryModelId(id) {
  try {
    const url = new URL(id);
    return url.origin === 'https://huggingface.co' && Boolean(ggufAuxiliaryRole(decodeURIComponent(url.pathname)));
  } catch { return false; }
}

export const browserChatHref = (id = '') => `/?browser=${encodeURIComponent(id)}`;
/** @param {URLSearchParams} params */
export const browserChatRoute = params => params.has('browser') ? { id: params.get('browser') ?? '' } : null;

/** @param {Array<{id: string, repoId: string, path: string}>} sources */
export function browserPickerModels(sources) {
  return sources.filter(source => !ggufAuxiliaryRole(source.path) && !browserAuxiliaryModelId(source.id)).map(source => ({
    execution: 'browser', providerId: 'browser-local', modelId: source.id,
    providerName: PROVIDER, providerKind: 'wasm-cpu',
    modelDisplayName: `${source.repoId} · ${source.path}`,
    capabilities: { contextWindow: CONTEXT, tools: 'unsupported' },
  }));
}

const errors = new Map([
  ['insecure-context', 'Abrí la aplicación con HTTPS de confianza o en localhost para usar modelos del navegador.'],
  ['wasm-unavailable', 'Este navegador no admite las funciones WebAssembly que requiere el motor.'],
  ['worker-unavailable', 'Este navegador no admite los workers que requiere el motor.'],
  ['storage-unavailable', 'El almacenamiento de modelos no está disponible en este navegador.'],
  ['browser-api-unavailable', 'Este navegador no admite las funciones necesarias para la inferencia local.'],
  ['not-downloaded', 'El modelo ya no está descargado en este navegador. Descargalo de nuevo desde Modelos.'],
  ['auxiliary-model', BROWSER_AUXILIARY_MESSAGE],
  ['sharded-model', 'Este GGUF tiene varias partes. Elegí un GGUF de un solo archivo para este navegador.'],
  ['model-too-large', 'El motor del navegador solo admite archivos de menos de 2 GiB. Elegí un GGUF más pequeño.'],
  ['runtime-in-use', 'Otro chat o pestaña está usando el motor del navegador. Cerralo o liberá el modelo y reintentá.'],
  ['busy', 'El motor del navegador está ocupado. Esperá y reintentá.'],
  ['load-failed', 'No se pudo cargar el modelo. Puede faltar memoria o el archivo no ser compatible.'],
  ['chat-failed', `No se pudo generar la respuesta. El historial y la respuesta deben caber en ${CONTEXT} tokens; probá con un chat nuevo o un mensaje más corto.`],
  ['worker-error', 'Falló el motor del navegador. Reintentá para recargarlo.'],
  ['worker-timeout', 'El motor del navegador no respondió a tiempo. Reintentá para recargarlo.'],
]);

export function browserEngineError(error, fallback = 'Falló el motor del navegador. No se envió el mensaje al servidor.') {
  return errors.get(error?.code) ?? fallback;
}

function metadata(model) {
  return {
    provider: { id: 'browser-local', name: PROVIDER, kind: 'WASM · CPU' },
    model: { id: model.modelId, displayName: model.modelDisplayName },
  };
}

function turnState(turn) {
  return {
    id: turn.id, prompt: turn.prompt, status: turn.status, error: turn.error,
    metadata: metadata(turn.model),
    blocks: turn.text ? [{ type: 'text', key: `text:${turn.id}`, text: turn.text }] : [],
  };
}

function readChat(value, id) {
  if (!value) return null;
  const row = JSON.parse(value);
  if (row?.id !== id || typeof row.title !== 'string' || typeof row.updatedAt !== 'string' ||
      !isModel(row.model) || !Array.isArray(row.turns) || !row.turns.every(turn =>
        turn && isModel(turn.model) && ['id', 'prompt', 'text', 'status', 'error'].every(key => typeof turn[key] === 'string'))) {
    throw new Error(STORAGE_READ);
  }
  return {
    ...row, turns: row.turns.map(turn => turn.status === 'streaming'
      ? { ...turn, status: 'error', error: 'La respuesta se interrumpió.' } : turn),
  };
}

function isModel(model) {
  return model?.execution === 'browser' && model.providerId === 'browser-local' && typeof model.modelId === 'string';
}

/**
 * @param {{engine: object | (() => Promise<object>), storage: () => Storage, newId: () => string,
 * onChange?: (historyChanged: boolean) => void, onError?: (message: string) => void}} options
 */
export function createBrowserChat({ engine, storage, newId, onChange = () => {}, onError = () => {} }) {
  let prefix = '';
  let active = false;
  let row = null;
  let selection = null;
  let job = null;
  let pending = null;
  let runtime = null;
  let ownedId = null;

  function read(id) {
    try { return readChat(storage().getItem(prefix + id), id); }
    catch { throw new Error(STORAGE_READ); }
  }

  function save(next) {
    try { storage().setItem(prefix + next.id, JSON.stringify(next)); }
    catch { throw new Error(STORAGE_WRITE); }
  }

  function release() {
    if (ownedId && runtime?.loadedModel?.id === ownedId) runtime.unload();
    ownedId = null;
  }

  function replaceTurn(turn) {
    row = { ...row, turns: [...row.turns.slice(0, -1), turn] };
  }

  function finish(current, status, error, text) {
    if (job !== current) return;
    job = null;
    const turn = row.turns.at(-1);
    replaceTurn({ ...turn, status, error, text: text ?? turn.text });
    try { save(row); } catch { onError(STORAGE_WRITE); }
    onChange(true);
  }

  function cancel() {
    if (!job) return;
    const current = job;
    current.controller.abort();
    if (current.loading) runtime.unload();
    release();
    finish(current, 'error', STOPPED);
  }

  function leave() {
    cancel();
    release();
    active = false;
    row = selection = null;
  }

  return {
    setAccount(account) {
      const next = typeof account === 'string' && account ? PREFIX + encodeURIComponent(account) + ':' : '';
      if (next !== prefix) { leave(); prefix = next; }
    },
    open(id) {
      if (active && id === (row?.id ?? '') && prefix) return;
      leave();
      if (!prefix) throw new Error(NO_ACCOUNT);
      const next = id ? read(id) : null;
      if (id && !next) throw new Error(NO_CHAT);
      row = next;
      selection = row?.model ?? null;
      active = true;
    },
    list() {
      if (!prefix) return [];
      try {
        const local = storage();
        const entries = [];
        for (let i = 0; i < local.length; i++) {
          const key = local.key(i);
          if (!key?.startsWith(prefix)) continue;
          const id = key.slice(prefix.length);
          const chat = readChat(local.getItem(key), id);
          if (chat) entries.push({ id, title: chat.title, updatedAt: chat.updatedAt });
        }
        return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      } catch { throw new Error(STORAGE_READ); }
    },
    remove(id) {
      if (!prefix) throw new Error(NO_ACCOUNT);
      if (row?.id === id) leave();
      try { storage().removeItem(prefix + id); }
      catch { throw new Error('No se pudo eliminar el chat de este navegador.'); }
      onChange(true);
    },
    select(model) {
      if (!active || !isModel(model)) throw new Error(NO_MODEL);
      if (browserAuxiliaryModelId(model.modelId)) throw new Error(BROWSER_AUXILIARY_MESSAGE);
      if (selection?.modelId === model.modelId) return;
      cancel();
      if (row) {
        const next = { ...row, model };
        save(next);
        row = next;
      }
      release();
      selection = model;
      onChange(false);
    },
    cancel,
    leave,
    state() {
      return {
        readyKnown: true, ready: active && !!selection, busy: !!job, crashCount: 0,
        conversation: active ? { id: row?.id, title: row?.title ?? 'Chat en este navegador', modelSelection: selection } : undefined,
        turns: row?.turns.map(turnState) ?? [],
      };
    },
    submit(prompt) {
      if (!active || !selection) throw new Error(NO_MODEL);
      if (browserAuxiliaryModelId(selection.modelId)) throw new Error(BROWSER_AUXILIARY_MESSAGE);
      if (job) throw new Error(errors.get('busy'));
      const model = selection;
      const messages = (row?.turns ?? []).flatMap(turn => turn.status === 'done'
        ? [{ role: 'user', content: turn.prompt }, { role: 'assistant', content: turn.text }] : []);
      messages.push({ role: 'user', content: prompt });
      const updatedAt = new Date().toISOString();
      const turn = { id: newId(), prompt, model, status: 'streaming', error: '', text: '' };
      const id = row?.id ?? newId();
      const next = { id, title: row?.title ?? prompt.replace(/\s+/g, ' ').slice(0, 72), model, updatedAt,
        turns: [...(row?.turns ?? []), turn] };
      save(next);
      row = next;
      const current = job = { controller: new AbortController(), loading: false };
      const { signal } = current.controller;
      const previous = pending;
      const completion = pending = (async () => {
        try {
          await previous;
          signal.throwIfAborted();
          runtime = typeof engine === 'function' ? await engine() : engine;
          signal.throwIfAborted();
          if (runtime.loadedModel?.id !== model.modelId) {
            current.loading = true;
            try { await runtime.load(model.modelId); } finally { current.loading = false; }
          }
          signal.throwIfAborted();
          ownedId = model.modelId;
          const text = await runtime.chat(messages, { signal, onDelta(delta) {
            if (job !== current || signal.aborted) return;
            const last = row.turns.at(-1);
            replaceTurn({ ...last, text: last.text + delta });
            onChange(false);
          } });
          signal.throwIfAborted();
          finish(current, 'done', '', text);
        } catch (error) {
          finish(current, 'error', signal.aborted ? STOPPED : browserEngineError(error));
        }
      })();
      void completion.finally(() => { if (pending === completion) pending = null; });
      onChange(true);
      return { id, completion };
    },
  };
}
