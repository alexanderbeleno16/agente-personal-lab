/** Vista incremental de un turno de conversación. */
import { icon } from '../../ui/icons.js';
import { renderMarkdown } from '../../ui/markdown.js';
import { createSubagentActivity, createToolActivity } from './activity.js';

function createCopyAnswerButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'action-button';
  button.dataset.copyAnswer = '';
  button.setAttribute('aria-label', 'Copiar respuesta');
  button.append(icon('copy'));
  const label = document.createElement('span');
  label.textContent = 'Copiar respuesta';
  button.append(label);
  return button;
}

export function createTurnView(initialTurn) {
  const root = document.createElement('article');
  root.className = 'turn';
  root.dataset.turnId = initialTurn.id;

  const user = document.createElement('div');
  user.className = 'message-user';
  user.textContent = initialTurn.prompt;

  const assistant = document.createElement('div');
  assistant.className = 'message-assistant';

  const avatar = document.createElement('span');
  avatar.className = 'brand-mark assistant-avatar';
  avatar.setAttribute('aria-hidden', 'true');

  const body = document.createElement('div');
  body.className = 'assistant-body';

  const blocksHost = document.createElement('div');
  blocksHost.className = 'assistant-blocks';

  const status = document.createElement('div');
  status.className = 'assistant-status';
  const statusSpinner = document.createElement('span');
  statusSpinner.className = 'spinner';
  statusSpinner.setAttribute('aria-hidden', 'true');
  const statusText = document.createElement('span');
  status.append(statusSpinner, statusText);

  const errorNode = document.createElement('div');
  errorNode.className = 'assistant-error';
  errorNode.setAttribute('role', 'alert');

  const actions = document.createElement('div');
  actions.className = 'message-actions';
  const copyButton = createCopyAnswerButton();
  actions.append(copyButton);

  body.append(blocksHost, status, errorNode, actions);
  assistant.append(avatar, body);
  root.append(user, assistant);

  const blockViews = new Map();

  function createBlockView(block, streaming) {
    if (block.type === 'text') return { kind: 'text', mode: streaming ? 'streaming' : 'markdown', text: '', element: null };
    if (block.type === 'tool') return { kind: 'tool', activity: createToolActivity(block) };
    if (block.type === 'subagent') return { kind: 'subagent', activity: createSubagentActivity(block) };
    return null;
  }

  function updateTextBlock(view, block, streaming) {
    const mode = streaming ? 'streaming' : 'markdown';
    if (mode === 'streaming') {
      if (view.mode !== 'streaming' || !view.element) {
        const plain = document.createElement('div');
        plain.className = 'md streaming-text';
        plain.textContent = block.text;
        if (view.element) view.element.replaceWith(plain);
        else blocksHost.append(plain);
        view.element = plain;
        view.mode = 'streaming';
        view.text = block.text;
      } else if (view.text !== block.text) {
        view.element.textContent = block.text;
        view.text = block.text;
      }
      return;
    }

    if (view.mode !== 'markdown' || view.text !== block.text || !view.element) {
      const rendered = renderMarkdown(block.text);
      if (view.element) view.element.replaceWith(rendered);
      else blocksHost.append(rendered);
      view.element = rendered;
      view.mode = 'markdown';
      view.text = block.text;
    }
  }

  function update(nextTurn) {
    const streamingTurn = nextTurn.status === 'streaming';

    for (const block of nextTurn.blocks) {
      let view = blockViews.get(block.key);
      if (!view) {
        view = createBlockView(block, streamingTurn);
        if (!view) continue;
        blockViews.set(block.key, view);
        if (view.kind === 'text') updateTextBlock(view, block, streamingTurn);
        else blocksHost.append(view.activity.element);
      } else if (view.kind === 'text') {
        updateTextBlock(view, block, streamingTurn);
      } else {
        view.activity.update(block);
      }
    }

    if (streamingTurn) {
      status.hidden = false;
      statusText.textContent = nextTurn.blocks.length ? 'Generando respuesta…' : 'Esperando respuesta…';
    } else {
      status.hidden = true;
    }

    if (nextTurn.status === 'error' && nextTurn.error) {
      errorNode.hidden = false;
      errorNode.textContent = nextTurn.error;
    } else {
      errorNode.hidden = true;
      errorNode.textContent = '';
    }

    const hasMainText = nextTurn.blocks.some((block) => block.type === 'text' && block.text.trim());
    actions.hidden = streamingTurn || !hasMainText;
  }

  update(initialTurn);

  return {
    element: root,
    update,
  };
}
