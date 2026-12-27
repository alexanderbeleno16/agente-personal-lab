/** Vista de conversación: render incremental, auto-scroll y copia. */
import { copyText } from '../../ui/clipboard.js';
import { isNearBottom } from '../../ui/scroll.js';
import { createTurnView } from './message.js';

function answerText(turn) {
  if (!turn) return '';
  return turn.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n\n');
}

export function createChatView({ messagesEl, jumpButton, toast, onAction }) {
  const inner = document.createElement('div');
  inner.className = 'messages-inner';
  messagesEl.append(inner);

  const views = new Map();
  const latestTurns = new Map();
  const renderedTurns = new Map();
  let pinned = true;

  function updateJump() {
    if (!jumpButton) return;
    const canScroll = messagesEl.scrollHeight - messagesEl.clientHeight > 4;
    jumpButton.hidden = pinned || !canScroll || latestTurns.size === 0;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    pinned = true;
    updateJump();
  }

  function onScroll() {
    pinned = isNearBottom({
      scrollTop: messagesEl.scrollTop,
      clientHeight: messagesEl.clientHeight,
      scrollHeight: messagesEl.scrollHeight,
    });
    updateJump();
  }

  async function copyWithFeedback(button, text) {
    if (!button || button.dataset.copying === '1') return;
    button.dataset.copying = '1';
    const label = button.querySelector('span') ?? button;
    const original = label.textContent;
    const result = await copyText(text);
    if (result.ok) {
      label.textContent = 'Copiado';
      setTimeout(() => {
        if (label.isConnected) label.textContent = original;
        delete button.dataset.copying;
      }, 1800);
    } else {
      delete button.dataset.copying;
      toast?.show('No se pudo copiar automáticamente. Selecciona el texto manualmente.', { kind: 'error', duration: 5000 });
    }
  }

  messagesEl.addEventListener('scroll', onScroll, { passive: true });

  messagesEl.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const codeButton = target.closest('[data-copy-code]');
    if (codeButton) {
      const code = codeButton.closest('.code-block')?.querySelector('pre code');
      if (code) void copyWithFeedback(codeButton, code.textContent ?? '');
      return;
    }

    const button = target.closest('[data-message-action]');
    if (!button) return;
    const turn = latestTurns.get(button.closest('.turn')?.dataset.turnId);
    if (!turn) return;
    const action = button.dataset.messageAction;
    if (action === 'copy-answer' || action === 'copy-prompt') {
      const text = action === 'copy-answer' ? answerText(turn) : turn.prompt;
      if (text) void copyWithFeedback(button, text);
    } else onAction?.(action, turn);
  });

  jumpButton?.addEventListener('click', () => {
    messagesEl.scrollTop = messagesEl.scrollHeight;
    pinned = true;
    updateJump();
  });

  function render(state) {
    const turns = state.turns;
    const present = new Set(turns.map((turn) => turn.id));

    for (const [id, view] of views) {
      if (!present.has(id)) {
        view.element.remove();
        views.delete(id);
        latestTurns.delete(id);
        renderedTurns.delete(id);
      }
    }

    let appendedTurn = false;
    let prepended = false;
    const oldHeight = messagesEl.scrollHeight;
    const oldTop = messagesEl.scrollTop;

    for (const [index, turn] of turns.entries()) {
      latestTurns.set(turn.id, turn);
      const previousTurn = renderedTurns.get(turn.id);
      if (previousTurn === turn) continue;
      let view = views.get(turn.id);
      if (!view) {
        view = createTurnView(turn);
        views.set(turn.id, view);
        const next = inner.children[index];
        inner.insertBefore(view.element, next ?? null);
        if (next) prepended = true;
        else appendedTurn = true;
      } else {
        view.update(turn);
      }
      renderedTurns.set(turn.id, turn);
    }

    if (prepended && !appendedTurn) {
      messagesEl.scrollTop = oldTop + messagesEl.scrollHeight - oldHeight;
      pinned = isNearBottom(messagesEl);
      updateJump();
    } else if (appendedTurn) {
      pinned = true;
      scrollToBottom();
    } else if (pinned) {
      scrollToBottom();
    } else {
      updateJump();
    }
  }

  updateJump();

  return {
    render,
    scrollToBottom,
    destroy() {
      messagesEl.removeEventListener('scroll', onScroll);
    },
  };
}
