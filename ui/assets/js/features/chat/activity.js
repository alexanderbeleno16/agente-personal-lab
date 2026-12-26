/** Actividad discreta y expandible para herramientas y subagentes. */
import { icon, iconSvg } from '../../ui/icons.js';
import { renderMarkdown } from '../../ui/markdown.js';

const STATE_LABELS = {
  running: 'En curso',
  ok: 'Listo',
  done: 'Listo',
  error: 'Error',
};

function stateLabel(state) {
  return STATE_LABELS[state] ?? 'En curso';
}

function activitySummary({ iconName, name }) {
  const summary = document.createElement('summary');
  const iconWrap = document.createElement('span');
  iconWrap.className = 'activity-icon';
  iconWrap.innerHTML = iconSvg(iconName);
  const nameNode = document.createElement('span');
  nameNode.className = 'activity-name';
  nameNode.textContent = name;
  const stateNode = document.createElement('span');
  stateNode.className = 'activity-state';
  summary.append(iconWrap, nameNode, stateNode);
  return { summary, nameNode, stateNode };
}

export function createToolActivity(block) {
  const element = document.createElement('details');
  element.className = 'activity-item activity-tool';
  const { summary, nameNode, stateNode } = activitySummary({ iconName: 'tool', name: block.name });
  const body = document.createElement('div');
  body.className = 'activity-body';
  const inputPre = document.createElement('pre');
  inputPre.className = 'activity-input';
  let lastInput = null;

  function apply(next) {
    element.dataset.state = next.state;
    nameNode.textContent = next.name || 'herramienta';
    stateNode.textContent = stateLabel(next.state);
    const input = next.input || '';
    if (input !== lastInput) {
      lastInput = input;
      inputPre.textContent = input;
      if (input) body.replaceChildren(inputPre);
      else body.replaceChildren();
    }
    if (!input) {
      if (element.open) element.open = false;
      summary.setAttribute('aria-disabled', 'true');
    } else {
      summary.removeAttribute('aria-disabled');
    }
  }

  element.append(summary, body);
  apply(block);

  return {
    element,
    update(next) {
      apply(next);
    },
  };
}

function renderSubagentText(container, block, previous) {
  if (previous && previous.text === block.text && previous.final === (block.state !== 'running')) return;
  if (block.state === 'running') {
    const plain = document.createElement('div');
    plain.className = 'md streaming-text';
    plain.textContent = block.text;
    container.replaceChildren(plain);
  } else if (block.text.trim()) {
    container.replaceChildren(renderMarkdown(block.text));
  } else {
    container.replaceChildren();
  }
}

export function createSubagentActivity(block) {
  const element = document.createElement('details');
  element.className = 'activity-item activity-subagent';
  const { summary, nameNode, stateNode } = activitySummary({ iconName: 'spark', name: block.name });
  const body = document.createElement('div');
  body.className = 'activity-body';
  const textHost = document.createElement('div');
  const toolsHost = document.createElement('div');
  toolsHost.className = 'activity-subtools';
  body.append(toolsHost, textHost);

  const toolNodes = new Map();
  let previous = null;

  function apply(next) {
    element.dataset.state = next.state;
    nameNode.textContent = next.name || 'subagente';
    stateNode.textContent = stateLabel(next.state);

    const seen = new Set();
    for (const tool of next.tools) {
      seen.add(tool.id);
      let node = toolNodes.get(tool.id);
      if (!node) {
        node = document.createElement('div');
        node.className = 'activity-subtool';
        const iconNode = icon('tool');
        const name = document.createElement('span');
        node.append(iconNode, name);
        toolNodes.set(tool.id, node);
        toolsHost.append(node);
      }
      node.dataset.state = tool.state;
      node.lastElementChild.textContent = tool.name;
    }
    for (const [id, node] of toolNodes) {
      if (!seen.has(id)) {
        node.remove();
        toolNodes.delete(id);
      }
    }

    const info = { text: next.text, final: next.state !== 'running' };
    if (!previous || previous.text !== info.text || previous.final !== info.final) {
      renderSubagentText(textHost, next, previous);
      previous = info;
    }
  }

  element.append(summary, body);
  apply(block);

  return {
    element,
    update(next) {
      apply(next);
    },
  };
}
