const idPattern = /^[a-z][a-z0-9_]{0,23}$/;
const refPattern = /^MCP_SECRET_[A-Z0-9_]{1,64}$/;
const envPattern = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/;
const headerPattern = /^(authorization|x-[a-z0-9-]{1,60})$/;

const object = value => value && typeof value === 'object' && !Array.isArray(value);

function references(value, header = false) {
  if (!object(value) || Object.keys(value).length > 12) throw new Error('Usa un objeto con hasta 12 referencias.');
  const entries = Object.entries(value).map(([name, input]) => {
    const key = header ? name.toLowerCase() : name;
    const ref = typeof input === 'string' ? input.replace(/^\$\{(MCP_SECRET_[A-Z0-9_]+)\}$/, '$1') : '';
    if (!(header ? headerPattern : envPattern).test(key) || !refPattern.test(ref)) {
      throw new Error('Usa nombres permitidos y referencias MCP_SECRET_…, nunca valores de credenciales.');
    }
    return [key, ref];
  });
  if (new Set(entries.map(([name]) => name)).size !== entries.length) throw new Error('No repitas nombres de cabeceras.');
  return Object.fromEntries(entries);
}

function argumentsList(value) {
  if (!Array.isArray(value) || value.length > 32 ||
      value.some(arg => typeof arg !== 'string' || arg.length > 1024 || /[\0\r\n]/.test(arg))) {
    throw new Error('Los argumentos deben ser una lista JSON de hasta 32 cadenas.');
  }
  return value;
}

export function importMcp(text) {
  if (text.length > 64_000) throw new Error('La configuración importada es demasiado grande.');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('El JSON no es válido.'); }
  const scopes = [];
  for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")\s*(:)?|([{}])/gsu)) {
    if (token[3] === '{') scopes.push(new Set());
    else if (token[3] === '}') scopes.pop();
    else if (token[2]) {
      const key = JSON.parse(token[1]);
      const scope = scopes.at(-1);
      if (scope.has(key)) throw new Error('El JSON contiene claves duplicadas.');
      scope.add(key);
    }
  }
  if (!object(parsed)) throw new Error('Se esperaba un objeto con servidores MCP.');
  const entries = Object.entries(parsed.mcpServers ?? parsed);
  if (!object(parsed.mcpServers ?? parsed) || !entries.length || entries.length > 8) {
    throw new Error('Importa entre uno y ocho servidores MCP.');
  }
  return entries.map(([id, value]) => {
    if (!idPattern.test(id) || !object(value)) throw new Error('Revisa los identificadores y las configuraciones de los servidores.');
    const shared = { name: id, description: '', enabled: false };
    if (typeof value.url === 'string' && value.command === undefined) {
      if (Object.keys(value).some(key => !['url', 'headers', 'type', 'transport'].includes(key))) throw new Error('La configuración HTTP contiene campos no admitidos.');
      return [id, { ...shared, transport: 'http', url: checkedUrl(value.url), headers: references(value.headers ?? {}, true) }];
    }
    if (typeof value.command !== 'string' || value.url !== undefined ||
        Object.keys(value).some(key => !['command', 'args', 'env', 'cwd', 'type', 'transport'].includes(key))) {
      throw new Error('Cada servidor debe contener una URL o un comando STDIO compatible.');
    }
    return [id, {
      ...shared, transport: 'stdio', command: checkedCommand(value.command), args: argumentsList(value.args ?? []),
      env: references(value.env ?? {}), ...checkedCwd(value.cwd),
    }];
  });
}

function checkedUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Introduce una URL MCP HTTPS válida.'); }
  if (!value.startsWith('https://') || value.length > 512 || /[?#\s\\]/.test(value) || url.username || url.password) {
    throw new Error('Usa HTTPS sin credenciales, parámetros ni fragmentos.');
  }
  return url.href;
}

function checkedCommand(value) {
  if (!value.trim() || value.length > 512 || /[\0\r\n]/.test(value)) throw new Error('Introduce un ejecutable STDIO válido.');
  return value.trim();
}

function checkedCwd(value) {
  if (value === undefined || value === '') return {};
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 512 || /[\0\r\n]/.test(value)) {
    throw new Error('Usa una ruta absoluta para el directorio de trabajo.');
  }
  return { cwd: value };
}

function json(text, label) {
  try { return JSON.parse(text); } catch { throw new Error(`${label}: utiliza JSON válido.`); }
}

export function createMcpFields(make, field, initial, update) {
  const name = make('input', '', { value: initial.name, maxLength: 80 });
  const description = make('input', '', { value: initial.description, maxLength: 400 });
  const enabled = make('input', '', { type: 'checkbox', checked: initial.enabled });
  let transport = initial.transport;
  const options = make('div', '', { className: 'mcp-segments' });
  const url = make('input', '', { type: 'url', value: initial.url ?? '', maxLength: 512, placeholder: 'https://servidor.example/mcp' });
  const command = make('input', '', { value: initial.command ?? '', maxLength: 512 });
  const cwd = make('input', '', { value: initial.cwd ?? '', maxLength: 512 });
  const args = make('textarea', '', { value: JSON.stringify(initial.args ?? []), rows: 2 });
  const headers = make('textarea', '', { value: JSON.stringify(initial.headers ?? {}), rows: 2 });
  const env = make('textarea', '', { value: JSON.stringify(initial.env ?? {}), rows: 2 });
  const http = make('div', '', { className: 'settings-stack' });
  http.append(field('URL HTTPS', url).label, field('Cabeceras (JSON con referencias MCP_SECRET_…)', headers).label);
  const stdio = make('div', '', { className: 'settings-stack' });
  stdio.append(field('Ejecutable aprobado', command).label, field('Argumentos (lista JSON)', args).label,
    field('Directorio de trabajo (opcional)', cwd).label, field('Variables (JSON con referencias MCP_SECRET_…)', env).label);
  const editor = make('div', '', { className: 'settings-stack' });
  const toggleTransport = () => {
    http.hidden = transport !== 'http';
    url.disabled = http.hidden;
    stdio.hidden = !http.hidden;
  };
  const enabledField = field('Habilitado', enabled).label;
  enabledField.className = 'mcp-checkbox';
  for (const [value, label] of [['http', 'Streamable HTTP'], ['stdio', 'STDIO']]) {
    const button = make('button', label, { type: 'button', className: 'settings-button' });
    button.setAttribute('aria-pressed', String(value === transport));
    button.addEventListener('click', () => {
      transport = value;
      for (const option of options.children) option.setAttribute('aria-pressed', String(option === button));
      toggleTransport();
      update();
    });
    options.append(button);
  }
  editor.append(field('Nombre', name).label, field('Descripción', description).label, options,
    enabledField, http, stdio);
  editor.addEventListener('input', update);
  toggleTransport();
  return {
    editor,
    read() {
      if (!name.value.trim()) throw new Error('El servidor necesita un nombre.');
      const shared = { name: name.value.trim(), description: description.value.trim(), enabled: enabled.checked,
        ...(initial.source ? { source: initial.source } : {}),
        ...(initial.sourceVersion ? { sourceVersion: initial.sourceVersion } : {}) };
      if (transport === 'http') return { ...shared, transport: 'http', url: checkedUrl(url.value), headers: references(json(headers.value, 'Cabeceras'), true) };
      return { ...shared, transport: 'stdio', command: checkedCommand(command.value), args: argumentsList(json(args.value, 'Argumentos')),
        env: references(json(env.value, 'Variables')), ...checkedCwd(cwd.value.trim()) };
    },
  };
}
