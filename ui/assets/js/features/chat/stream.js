/**
 * Reductor puro de eventos SSE reales del backend (ui/app.ts y ui/runner.ts).
 * No conoce el DOM ni fetch: se puede probar con node:test.
 * Un evento `reset` reconstruye la conversación; por tanto un reenvío
 * completo del log tras reconectar es idempotente y no duplica mensajes.
 */

export function createInitialState() {
  return {
    turns: [],
    nextTurnId: 1,
    ready: false,
    readyKnown: false,
    busy: false,
    inactive: false,
    crashCount: 0,
  };
}

function withLastTurn(state, transform) {
  if (!state.turns.length) return state;
  const index = state.turns.length - 1;
  const current = state.turns[index];
  const next = transform(current);
  if (next === current) return state;
  const turns = state.turns.slice();
  turns[index] = next;
  return { ...state, turns };
}

function markOpenActivity(blocks, status) {
  let changed = false;
  const next = blocks.map((block) => {
    if (block.type === 'tool') {
      if (block.state !== 'running') return block;
      changed = true;
      return { ...block, state: status };
    }
    if (block.type === 'subagent') {
      const tools = block.tools.map((tool) => {
        if (tool.state !== 'running') return tool;
        changed = true;
        return { ...tool, state: status };
      });
      if (block.state === 'running' || tools.some((tool, i) => tool !== block.tools[i])) {
        changed = true;
        return { ...block, state: status === 'ok' ? 'done' : status, tools };
      }
      return block;
    }
    return block;
  });
  return changed ? next : blocks;
}

function applyTool(turn, event) {
  const id = String(event.id ?? '');
  if (!id) return turn;
  const name = String(event.name ?? 'herramienta');
  const input = typeof event.input === 'string'
    ? event.input
    : event.input === undefined || event.input === null
      ? ''
      : JSON.stringify(event.input);

  if (event.by) {
    const agentName = String(event.by);
    const blocks = turn.blocks.slice();
    let index = blocks.findIndex((block) => block.type === 'subagent' && block.name === agentName);
    if (index === -1) {
      blocks.push({ type: 'subagent', key: `sub:${agentName}`, name: agentName, state: 'running', text: '', tools: [] });
      index = blocks.length - 1;
    }
    const subagent = blocks[index];
    const tools = subagent.tools.slice();
    const toolIndex = tools.findIndex((tool) => tool.id === id);
    if (toolIndex === -1) tools.push({ id, name, input, state: 'running' });
    else {
      const existing = tools[toolIndex];
      tools[toolIndex] = {
        ...existing,
        name,
        input: input || existing.input,
        state: existing.state === 'running' ? 'running' : existing.state,
      };
    }
    blocks[index] = { ...subagent, tools };
    return { ...turn, blocks };
  }

  const blocks = turn.blocks.slice();
  const index = blocks.findIndex((block) => block.type === 'tool' && block.id === id);
  if (index === -1) {
    blocks.push({ type: 'tool', key: `tool:${id}`, id, name, input, state: 'running' });
  } else {
    const existing = blocks[index];
    blocks[index] = {
      ...existing,
      name,
      input: input || existing.input,
      state: existing.state === 'running' ? 'running' : existing.state,
    };
  }
  return { ...turn, blocks };
}

function applyToolEnd(turn, event) {
  const id = String(event.id ?? '');
  const nextState = event.ok ? 'ok' : 'error';
  const blocks = turn.blocks.slice();

  if (event.by) {
    const agentName = String(event.by);
    const index = blocks.findIndex((block) => block.type === 'subagent' && block.name === agentName);
    if (index === -1) return turn;
    const subagent = blocks[index];
    const toolIndex = subagent.tools.findIndex((tool) => tool.id === id);
    if (toolIndex === -1) return turn;
    const tools = subagent.tools.slice();
    tools[toolIndex] = { ...tools[toolIndex], state: nextState };
    blocks[index] = { ...subagent, tools };
    return { ...turn, blocks };
  }

  const index = blocks.findIndex((block) => block.type === 'tool' && block.id === id);
  if (index === -1) return turn;
  blocks[index] = { ...blocks[index], state: nextState };
  return { ...turn, blocks };
}

function applyText(turn, event) {
  const text = String(event.text ?? '');
  if (!text) return turn;
  const blocks = turn.blocks.slice();

  if (event.by) {
    const agentName = String(event.by);
    let index = blocks.findIndex((block) => block.type === 'subagent' && block.name === agentName);
    if (index === -1) {
      blocks.push({ type: 'subagent', key: `sub:${agentName}`, name: agentName, state: 'running', text, tools: [] });
    } else {
      blocks[index] = { ...blocks[index], text: blocks[index].text + text };
    }
    return { ...turn, blocks };
  }

  const lastIndex = blocks.length - 1;
  const last = blocks[lastIndex];
  if (last?.type === 'text') {
    blocks[lastIndex] = { ...last, text: last.text + text };
  } else {
    blocks.push({ type: 'text', key: `text:${turn.id}:${blocks.length}`, text });
  }
  return { ...turn, blocks };
}

export function reduceEvent(state, event) {
  if (!event || typeof event !== 'object') return state;

  switch (event.type) {
    case 'reset':
      return createInitialState();

    case 'ready': {
      const ok = event.ok === true;
      if (ok) return { ...state, ready: true, readyKnown: true };
      const next = withLastTurn(state, (turn) => {
        if (turn.status !== 'streaming') return turn;
        return {
          ...turn,
          status: 'error',
          error: 'El asistente se detuvo antes de terminar la respuesta.',
          blocks: markOpenActivity(turn.blocks, 'error'),
        };
      });
      return { ...next, ready: false, readyKnown: true, busy: false };
    }

    case 'ask': {
      const prompt = String(event.prompt ?? '');
      const turn = {
        id: `t${state.nextTurnId}`,
        prompt,
        status: 'streaming',
        error: '',
        blocks: [],
      };
      return {
        ...state,
        turns: [...state.turns, turn],
        nextTurnId: state.nextTurnId + 1,
        busy: true,
        inactive: false,
      };
    }

    case 'text':
      return withLastTurn(state, (turn) => {
        if (turn.status !== 'streaming') return turn;
        return applyText(turn, event);
      });

    case 'tool':
      return withLastTurn(state, (turn) => {
        if (turn.status !== 'streaming') return turn;
        return applyTool(turn, event);
      });

    case 'toolEnd':
      return withLastTurn(state, (turn) => {
        if (turn.status !== 'streaming') return turn;
        return applyToolEnd(turn, event);
      });

    case 'done':
      return {
        ...withLastTurn(state, (turn) => ({
          ...turn,
          status: turn.status === 'error' ? 'error' : 'done',
          blocks: markOpenActivity(turn.blocks, 'ok'),
        })),
        busy: false,
      };

    case 'error':
      return {
        ...withLastTurn(state, (turn) => ({
          ...turn,
          status: 'error',
          error: String(event.text ?? 'El asistente no pudo completar la respuesta.'),
          blocks: markOpenActivity(turn.blocks, 'error'),
        })),
        busy: false,
      };

    case 'crash':
      // stderr del proceso hijo: no se muestra su contenido, solo un aviso discreto.
      return { ...state, crashCount: state.crashCount + 1 };

    case 'inactive':
      return {
        ...withLastTurn(state, (turn) => {
          if (turn.status !== 'streaming') return turn;
          return {
            ...turn,
            status: 'error',
            error: 'La conversación se desactivó porque otra sesión cambió de vista.',
            blocks: markOpenActivity(turn.blocks, 'error'),
          };
        }),
        ready: false,
        busy: false,
        inactive: true,
      };

    default:
      // Eventos desconocidos o campos futuros se ignoran sin romper la UI.
      return state;
  }
}
