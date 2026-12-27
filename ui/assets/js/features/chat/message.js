/** Vista incremental de un turno de conversación. */
import { icon } from '../../ui/icons.js';
import { renderMarkdown } from '../../ui/markdown.js';
import { createSubagentActivity, createToolActivity } from './activity.js';

function messageAction(action, label, glyph) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'action-button';
  button.dataset.messageAction = action;
  button.setAttribute('aria-label', label);
  button.title = label;
  const text = document.createElement('span');
  text.className = 'sr-only';
  text.textContent = label;
  button.append(icon(glyph), text);
  return button;
}

export function createTurnView(initialTurn) {
  const root = document.createElement('article');
  root.className = 'turn';
  root.dataset.turnId = initialTurn.id;

  const user = document.createElement('div');
  user.className = 'message-user';
  user.textContent = initialTurn.prompt;
  const userActions = document.createElement('div');
  userActions.className = 'message-actions user-message-actions';
  userActions.append(messageAction('copy-prompt', 'Copiar mensaje', 'copy'), messageAction('edit', 'Editar en una rama', 'edit'));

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
  const copyButton = messageAction('copy-answer', 'Copiar respuesta', 'copy');
  actions.append(copyButton, messageAction('regenerate', 'Regenerar en una rama', 'retry'));

  const meta = document.createElement('details');
  meta.className = 'response-meta';
  meta.hidden = true;
  const metaSummary = document.createElement('summary');
  const metaList = document.createElement('dl');
  metaList.className = 'response-meta-list';
  meta.append(metaSummary, metaList);

  body.append(blocksHost, status, errorNode, actions, meta);
  assistant.append(avatar, body);
  root.append(user, userActions, assistant);

  const blockViews = new Map();
  let metaSignature = '';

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

  function updateMeta(metadata) {
    const data = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
    const provider = data.provider && typeof data.provider === 'object' ? data.provider : null;
    const model = data.model && typeof data.model === 'object' ? data.model : null;
    const providerName = provider ? String(provider.name || provider.id || '').trim() : '';
    const modelName = model ? String(model.displayName || model.id || '').trim() : '';
    const summaryParts = [];
    if (providerName) summaryParts.push(providerName);
    if (modelName) summaryParts.push(modelName);
    const rows = [];
    if (provider) {
      rows.push(['Proveedor', providerName || String(provider.id ?? '')]);
      if (provider.kind) rows.push(['Tipo de proveedor', String(provider.kind)]);
    }
    if (model) {
      rows.push(['Modelo', modelName || String(model.id ?? '')]);
      if (model.id && modelName && model.id !== modelName) rows.push(['Identificador del modelo', String(model.id)]);
    }
    if (data.parameters && typeof data.parameters === 'object' && !Array.isArray(data.parameters)) {
      const parts = [];
      if (data.parameters.temperature !== undefined) parts.push(`temperatura ${data.parameters.temperature}`);
      if (data.parameters.maxTokens !== undefined) parts.push(`máximo ${data.parameters.maxTokens} tokens`);
      if (data.parameters.topP !== undefined) parts.push(`top-p ${data.parameters.topP}`);
      rows.push(['Parámetros', parts.length ? parts.join(' · ') : 'Sin parámetros configurados']);
    }
    if (data.usage && typeof data.usage === 'object' && !Array.isArray(data.usage)) {
      const labels = [
        ['inputTokens', 'entrada'], ['outputTokens', 'salida'], ['totalTokens', 'total'],
        ['cacheReadInputTokens', 'caché leída'], ['cacheWriteInputTokens', 'caché escrita'],
      ];
      const parts = [];
      for (const [key, label] of labels) {
        const value = data.usage[key];
        if (typeof value === 'number' && Number.isFinite(value)) parts.push(`${label} ${value}`);
      }
      if (parts.length) rows.push(['Uso de tokens', parts.join(' · ')]);
    }
    if (typeof data.contextTokens === 'number' && Number.isFinite(data.contextTokens)) {
      const projected = typeof data.projectedContextTokens === 'number' && Number.isFinite(data.projectedContextTokens)
        ? ` · proyectado ${data.projectedContextTokens}` : '';
      rows.push(['Contexto', `${data.contextTokens} tokens${projected}`]);
    }
    if (typeof data.latencyMs === 'number' && Number.isFinite(data.latencyMs)) {
      rows.push(['Latencia', `${data.latencyMs} ms`]);
    }
    if (typeof data.stopReason === 'string' && data.stopReason) {
      rows.push(['Motivo de finalización', data.stopReason]);
    }
    const signature = JSON.stringify([summaryParts, rows]);
    if (signature === metaSignature) return;
    metaSignature = signature;
    meta.hidden = rows.length === 0;
    metaSummary.textContent = summaryParts.length ? `Modelo: ${summaryParts.join(' · ')}` : 'Detalles de la respuesta';
    metaList.replaceChildren();
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      metaList.append(dt, dd);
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

    if (nextTurn.error) {
      errorNode.hidden = false;
      errorNode.textContent = nextTurn.error;
    } else {
      errorNode.hidden = true;
      errorNode.textContent = '';
    }

    const hasMainText = nextTurn.blocks.some((block) => block.type === 'text' && block.text.trim());
    copyButton.hidden = !hasMainText;
    actions.hidden = streamingTurn;
    userActions.lastElementChild.hidden = streamingTurn;
    updateMeta(nextTurn.metadata);
  }

  update(initialTurn);

  return {
    element: root,
    update,
  };
}
