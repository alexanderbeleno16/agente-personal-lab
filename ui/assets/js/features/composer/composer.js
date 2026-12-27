/** Compositor de mensajes: textarea creciente, teclado, IME y envío sin duplicados. */

export const MAX_PROMPT_LENGTH = 8000;
const MAX_HEIGHT = 200;

/** Reglas puras de teclado, testeables sin DOM. */
export function enterAction({ key, shiftKey = false, isComposing = false, finePointer = false }) {
  if (key !== 'Enter' || isComposing) return 'none';
  if (shiftKey) return 'newline';
  return finePointer ? 'send' : 'newline';
}

export function canSubmitPrompt({ value, disabled, busy, submitting }) {
  const prompt = String(value ?? '').trim();
  return !disabled && !busy && !submitting && prompt.length > 0 && prompt.length <= MAX_PROMPT_LENGTH;
}

export function createComposer({ form, input, sendButton, errorNode, charCount, hint, onSubmit, onCancel }) {
  let disabled = true;
  let busy = false;
  let submitting = false;
  let composing = false;
  let stopping = false;
  let revision = 0;
  let placeholder = 'Escribe un mensaje…';
  const finePointer = globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches ?? true;

  function resize() {
    const previousHeight = input.style.height;
    input.style.height = 'auto';
    const measured = input.scrollHeight;
    if (!measured) {
      input.style.height = previousHeight;
      return;
    }
    const next = Math.min(measured, MAX_HEIGHT);
    input.style.height = `${Math.max(28, next)}px`;
    input.style.overflowY = input.scrollHeight > MAX_HEIGHT ? 'auto' : 'hidden';
  }

  function setError(message = '') {
    if (!errorNode) return;
    if (message) {
      errorNode.textContent = message;
      errorNode.hidden = false;
    } else {
      errorNode.textContent = '';
      errorNode.hidden = true;
    }
  }

  function refresh() {
    const length = input.value.length;
    if (charCount) {
      const showCount = length >= 7000;
      charCount.hidden = !showCount;
      charCount.textContent = showCount ? `${length} / ${MAX_PROMPT_LENGTH}` : '';
    }
    input.disabled = disabled;
    input.placeholder = disabled ? placeholder : 'Escribe un mensaje…';
    const canSend = canSubmitPrompt({ value: input.value, disabled, busy, submitting });
    const canStop = busy && Boolean(onCancel);
    sendButton.disabled = canStop ? stopping : !canSend;
    sendButton.classList.toggle('is-loading', submitting);
    sendButton.classList.toggle('is-stopping', canStop);
    sendButton.setAttribute('aria-label', canStop ? 'Detener respuesta' : submitting ? 'Enviando mensaje' : 'Enviar mensaje');
    sendButton.setAttribute('aria-busy', submitting || stopping ? 'true' : 'false');
    if (hint) {
      hint.hidden = !busy;
      hint.textContent = busy ? 'Generando respuesta…' : '';
    }
  }

  async function submit() {
    if (!canSubmitPrompt({ value: input.value, disabled, busy, submitting })) return;
    const prompt = input.value.trim();
    const submittedRevision = revision;
    if (!prompt) return;
    submitting = true;
    setError('');
    refresh();
    try {
      const result = await onSubmit(prompt);
      if (result?.ok && submittedRevision === revision) {
        input.value = '';
        resize();
        setError('');
      } else if (result?.silent || submittedRevision !== revision) {
        setError('');
      } else {
        setError(result?.error || 'No se pudo enviar el mensaje.');
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'No se pudo enviar el mensaje.');
    } finally {
      submitting = false;
      refresh();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy && onCancel) {
      if (stopping) return;
      stopping = true;
      refresh();
      void onCancel().catch(error => setError(error.message)).finally(() => { stopping = false; refresh(); });
    } else void submit();
  });

  input.addEventListener('input', () => {
    revision++;
    if (!errorNode?.hidden) setError('');
    resize();
    refresh();
  });

  input.addEventListener('compositionstart', () => {
    composing = true;
  });

  input.addEventListener('compositionend', () => {
    composing = false;
  });

  input.addEventListener('keydown', (event) => {
    const action = enterAction({
      key: event.key,
      shiftKey: event.shiftKey,
      isComposing: composing || event.isComposing || event.keyCode === 229,
      finePointer,
    });
    if (action === 'send') {
      event.preventDefault();
      void submit();
    }
  });

  resize();
  refresh();

  return {
    resize,
    focus() {
      if (!disabled) input.focus({ preventScroll: true });
    },
    setState(next = {}) {
      if (next.disabled !== undefined) disabled = Boolean(next.disabled);
      if (next.busy !== undefined) busy = Boolean(next.busy);
      if (next.placeholder !== undefined) placeholder = next.placeholder;
      refresh();
    },
    getValue() {
      return input.value;
    },
    setValue(value) {
      revision++;
      input.value = String(value ?? '');
      setError('');
      resize();
      refresh();
    },
    clear() {
      revision++;
      input.value = '';
      setError('');
      resize();
      refresh();
    },
  };
}
