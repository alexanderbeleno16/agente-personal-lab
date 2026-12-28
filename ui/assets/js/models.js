/** Administración de proveedores y modelos de inferencia (solo administradores). */
import { loginUrlFor } from './core/api.js';
import { confirmDialog } from './ui/focus.js';
import { declaredHubModelLink, openModelLibrary } from './model-library.js';

const $ = (id) => document.getElementById(id);
const make = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), { textContent: text }, props);

const KIND_LABELS = {
  llamacpp: 'llama.cpp',
  'openai-compatible': 'Compatible con OpenAI',
  ollama: 'Ollama',
};
const CAPABILITY_LABELS = { unknown: 'Sin declarar', declared: 'Declarado', confirmed: 'Confirmado' };
const SUPPORT_LABELS = { unknown: 'Sin datos', supported: 'Compatible', unsupported: 'No compatible' };

let data = { providers: [], preferences: { default: null }, catalog: { models: [], default: null } };
let editingProvider = null;
let editingModel = null;
let busy = false;

function setStatus(message = '', kind = '') {
  const node = $('models-status');
  if (!node) return;
  node.textContent = message;
  node.dataset.kind = kind;
}

async function api(path, payload) {
  let response;
  try {
    response = await fetch(path, payload ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    } : { cache: 'no-store' });
  } catch {
    throw new Error('Sin conexión con el servidor.');
  }
  if (response.status === 401) {
    location.assign(loginUrlFor(location));
    throw new Error('La sesión ha caducado.');
  }
  if (!response.ok) {
    let message = '';
    try { message = (await response.text()).trim().slice(0, 250); } catch { /* respuesta ilegible */ }
    throw new Error(message || `No se pudo completar la solicitud (${response.status}).`);
  }
  return response.status === 204 ? undefined : response.json();
}

function field(title, input, hint) {
  const label = make('label');
  label.append(make('span', title), input);
  if (hint) label.append(make('span', hint, { className: 'settings-description models-hint' }));
  return label;
}

function checkboxField(title, input, hint) {
  const label = make('label', '', { className: 'models-checkbox' });
  label.append(input, make('span', title));
  if (hint) label.append(make('span', hint, { className: 'settings-description models-hint' }));
  return label;
}

function button(title, handler, className = 'settings-button') {
  const node = make('button', title, { type: 'button', className });
  node.addEventListener('click', handler);
  return node;
}

function isDefault(providerId, modelId) {
  const value = data.preferences?.default;
  return Boolean(value && value.providerId === providerId && value.modelId === modelId);
}

function capabilityText(capabilities) {
  if (!capabilities || capabilities.status === 'unknown') return 'Capacidades sin declarar';
  const parts = [];
  if (capabilities.contextWindow) parts.push(`contexto ${capabilities.contextWindow} tokens`);
  const tools = capabilities.tools === 'supported' ? 'herramientas sí'
    : capabilities.tools === 'unsupported' ? 'sin herramientas' : 'herramientas sin datos';
  const vision = capabilities.vision === 'supported' ? 'visión sí'
    : capabilities.vision === 'unsupported' ? 'sin visión' : 'visión sin datos';
  parts.push(tools, vision);
  return `${CAPABILITY_LABELS[capabilities.status] ?? capabilities.status} · ${parts.join(' · ')}`;
}

function parameterText(parameters = {}) {
  const parts = [];
  if (parameters.temperature !== undefined) parts.push(`temp ${parameters.temperature}`);
  if (parameters.maxTokens !== undefined) parts.push(`máx ${parameters.maxTokens}`);
  if (parameters.topP !== undefined) parts.push(`top-p ${parameters.topP}`);
  return parts.length ? parts.join(' · ') : 'Parámetros por defecto del servidor';
}

function renderProviderModels(provider) {
  const container = make('div', '', { className: 'models-list' });
  if (!provider.models.length) {
    container.append(make('p', 'Este proveedor todavía no tiene modelos. Descubrilos o agregá uno manualmente.', { className: 'settings-description' }));
    return container;
  }
  for (const model of provider.models) {
    const row = make('div', '', { className: 'model-row' });
    const head = make('div', '', { className: 'model-row-head' });
    head.append(make('strong', model.displayName || model.modelId), make('code', model.modelId));
    const hub = declaredHubModelLink(model);
    if (hub) {
      const link = make('a', 'Referencia del proveedor en Hugging Face', { className: 'library-back', href: hub });
      link.dataset.moduleLink = '';
      head.append(link);
    }
    if (isDefault(provider.id, model.modelId)) head.append(make('span', 'Predeterminado', { className: 'model-badge' }));
    if (!model.enabled) head.append(make('span', 'Deshabilitado', { className: 'model-badge model-badge--off' }));
    head.append(make('span', model.source === 'discovered' ? 'Descubierto' : 'Manual', { className: 'model-badge model-badge--plain' }));
    row.append(
      head,
      make('p', capabilityText(model.capabilities), { className: 'settings-description' }),
      make('p', parameterText(model.parameters), { className: 'settings-description' }),
    );
    const actions = make('div', '', { className: 'models-actions' });
    if (!isDefault(provider.id, model.modelId)) {
      actions.append(button('Predeterminado', () => void run(() => api('/api/providers', {
        action: 'set-default', model: { providerId: provider.id, modelId: model.modelId },
      }).then(() => loadProviders(false)), 'Modelo predeterminado actualizado.')));
    }
    actions.append(
      button('Editar', () => openModelDialog(provider.id, model)),
      button(model.enabled ? 'Desactivar' : 'Activar', () => void run(() => api('/api/providers', {
        action: 'update-model', providerId: provider.id, modelId: model.modelId, enabled: !model.enabled,
      }).then(() => loadProviders(false)), model.enabled ? 'Modelo desactivado.' : 'Modelo activado.')),
      button('Eliminar', () => void removeModel(provider, model), 'settings-button models-danger'),
    );
    row.append(actions);
    container.append(row);
  }
  return container;
}

function renderProvider(provider) {
  const card = make('article', '', { className: 'provider-card' });
  const header = make('div', '', { className: 'provider-head' });
  const title = make('div');
  title.append(make('h2', provider.name), make('p', `${KIND_LABELS[provider.kind] ?? provider.kind} · ${provider.baseUrl}`, { className: 'settings-description' }));
  header.append(title);
  const badges = make('div', '', { className: 'provider-badges' });
  badges.append(
    make('span', provider.enabled ? 'Habilitado' : 'Deshabilitado', {
      className: `model-badge${provider.enabled ? '' : ' model-badge--off'}`,
    }),
    make('span', provider.externalAuthorized ? 'Externo autorizado' : 'Solo local/privado', {
      className: `model-badge${provider.externalAuthorized ? ' model-badge--plain' : ''}`,
    }),
  );
  header.append(badges);
  card.append(header);
  const facts = make('div', '', { className: 'provider-facts' });
  facts.append(make('span', provider.apiKeyEnv
    ? `Credencial: ${provider.apiKeyEnv} · ${provider.hasApiKey ? 'variable configurada' : 'variable sin configurar'}`
    : 'Sin credencial configurada'));
  card.append(facts);
  const actions = make('div', '', { className: 'models-actions' });
  actions.append(
    button('Probar conexión', () => void testProvider(provider)),
    button('Descubrir modelos', () => void discoverModels(provider)),
    button('Añadir modelo', () => openModelDialog(provider.id)),
    button('Editar proveedor', () => openProviderDialog(provider)),
    button(provider.enabled ? 'Deshabilitar' : 'Habilitar', () => void run(() => api('/api/providers', {
      action: 'update', id: provider.id, enabled: !provider.enabled,
    }).then(() => loadProviders(false)), provider.enabled ? 'Proveedor deshabilitado.' : 'Proveedor habilitado.')),
    button('Eliminar', () => void removeProvider(provider), 'settings-button models-danger'),
  );
  card.append(actions);
  return card;
}

function renderDefaultSummary() {
  const selected = data.preferences?.default;
  const model = selected ? data.catalog?.models?.find((item) =>
    item.providerId === selected.providerId && item.modelId === selected.modelId) : undefined;
  const bar = make('div', '', { className: 'models-default-bar' });
  const text = selected
    ? model
      ? `Modelo predeterminado: ${model.modelDisplayName || model.modelId} · ${model.providerName}`
      : `Modelo predeterminado configurado: ${selected.providerId}/${selected.modelId} (no disponible)`
    : 'Sin modelo predeterminado configurado.';
  bar.append(make('p', text, { className: 'settings-description' }));
  if (selected) {
    bar.append(button('Quitar predeterminado', () => void run(() => api('/api/providers', {
      action: 'set-default', model: null,
    }).then(() => loadProviders(false)), 'Modelo predeterminado quitado.')));
  }
  return bar;
}

function render() {
  const list = $('providers-list');
  const models = $('configured-models');
  if (!list || !models) return;
  list.replaceChildren();
  models.replaceChildren(renderDefaultSummary());
  if (!data.providers.length) {
    list.append(make('p', 'No hay proveedores configurados. Añadí uno para empezar.', { className: 'settings-description' }));
    return;
  }
  for (const provider of data.providers) {
    list.append(renderProvider(provider));
    const group = make('section', '', { className: 'provider-card' });
    const head = make('div', '', { className: 'provider-head' });
    head.append(make('h2', provider.name), button('Añadir modelo', () => openModelDialog(provider.id)));
    group.append(head, renderProviderModels(provider));
    models.append(group);
  }
}

async function loadProviders(showLoading = true) {
  if (showLoading) setStatus('Cargando proveedores…');
  try {
    data = await api('/api/providers');
    render();
    if (showLoading) setStatus('');
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

async function run(task, success = '') {
  if (busy) return;
  busy = true;
  setStatus('Procesando…');
  try {
    await task();
    if (success) setStatus(success, 'ok');
  } catch (error) {
    setStatus(error.message || 'No se pudo completar la acción.', 'error');
  } finally {
    busy = false;
  }
}

async function testProvider(provider) {
  if (busy) return;
  busy = true;
  setStatus('Probando conexión…');
  try {
    const result = await api('/api/providers', { action: 'test', id: provider.id });
    setStatus(result.detail || 'Conexión correcta.', 'ok');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    busy = false;
  }
}

async function discoverModels(provider) {
  if (busy) return;
  busy = true;
  setStatus('Descubriendo modelos…');
  try {
    const result = await api('/api/providers', { action: 'discover', id: provider.id });
    await loadProviders(false);
    setStatus(`Descubrimiento completado · ${result.discovered} modelo${result.discovered === 1 ? '' : 's'}.`, 'ok');
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    busy = false;
  }
}

async function removeProvider(provider) {
  const confirmed = await confirmDialog({
    title: 'Eliminar proveedor',
    body: `Se eliminarán ${provider.name} y sus modelos configurados. Las respuestas anteriores conservarán su metadata histórica.`,
    confirmLabel: 'Eliminar proveedor', danger: true,
  });
  if (!confirmed) return;
  await run(() => api('/api/providers', { action: 'delete', id: provider.id }).then(() => loadProviders(false)), 'Proveedor eliminado.');
}

async function removeModel(provider, model) {
  const confirmed = await confirmDialog({
    title: 'Eliminar modelo',
    body: `Se quitará ${model.modelId} de ${provider.name}. Las respuestas anteriores conservarán su metadata histórica.`,
    confirmLabel: 'Eliminar modelo', danger: true,
  });
  if (!confirmed) return;
  await run(() => api('/api/providers', {
    action: 'delete-model', providerId: provider.id, modelId: model.modelId,
  }).then(() => loadProviders(false)), 'Modelo eliminado.');
}

const providerDialog = $('provider-dialog');
const modelDialog = $('model-dialog');

function openProviderDialog(provider) {
  editingProvider = provider?.id ?? null;
  $('provider-title').textContent = provider ? 'Editar proveedor' : 'Añadir proveedor';
  $('provider-error').textContent = '';
  const fields = $('provider-fields');
  fields.replaceChildren();
  const name = make('input', '', { value: provider?.name ?? '', maxLength: 80, required: true });
  const kind = make('select');
  for (const [value, label] of Object.entries(KIND_LABELS)) kind.append(make('option', label, { value }));
  kind.value = provider?.kind ?? 'llamacpp';
  const baseUrl = make('input', '', { value: provider?.baseUrl ?? 'http://127.0.0.1:8080/v1', maxLength: 500, required: true });
  const enabled = make('input', '', { type: 'checkbox', checked: provider?.enabled ?? true });
  const external = make('input', '', { type: 'checkbox', checked: provider?.externalAuthorized ?? false });
  const apiKeyEnv = make('input', '', {
    value: provider?.apiKeyEnv ?? '', maxLength: 64, placeholder: 'MODEL_SECRET_OPENAI', spellcheck: false, autocomplete: 'off',
  });
  const secretHint = provider?.apiKeyEnv
    ? (provider.hasApiKey ? 'La variable de entorno está configurada. Su valor nunca se guarda ni se muestra.' : 'La variable de entorno no está configurada actualmente. Su valor nunca se guarda ni se muestra.')
    : 'Opcional. Solo el nombre de una variable MODEL_SECRET_*; el valor se resuelve en el servidor y nunca llega al navegador.';
  const urlHint = make('span', provider?.kind === 'ollama'
    ? 'Ejemplo: http://127.0.0.1:11434' : 'Ejemplo: http://127.0.0.1:8080/v1', { className: 'settings-description models-hint' });
  kind.addEventListener('change', () => {
    urlHint.textContent = kind.value === 'ollama'
      ? 'Ejemplo: http://127.0.0.1:11434' : 'Ejemplo: http://127.0.0.1:8080/v1';
  });
  const urlField = field('URL base', baseUrl);
  urlField.append(urlHint);
  fields.append(
    field('Nombre', name),
    field('Tipo', kind),
    urlField,
    checkboxField('Habilitado', enabled),
    checkboxField('Autorizar destinos externos', external,
      'Sin esta autorización solo se permiten destinos loopback o de red privada. Los destinos públicos requieren autorización explícita.'),
    field('Variable de entorno de la credencial', apiKeyEnv, secretHint),
  );
  $('provider-form')._readValues = () => ({
    name: name.value.trim(), kind: kind.value, baseUrl: baseUrl.value.trim(),
    enabled: enabled.checked, externalAuthorized: external.checked,
    apiKeyEnv: apiKeyEnv.value.trim() || null,
  });
  providerDialog.showModal();
  name.focus();
}

function openModelDialog(providerId, model) {
  editingModel = { providerId, modelId: model?.modelId ?? null };
  $('model-title').textContent = model ? 'Editar modelo' : 'Añadir modelo';
  $('model-error').textContent = '';
  const fields = $('model-fields');
  fields.replaceChildren();
  const modelId = make('input', '', { value: model?.modelId ?? '', maxLength: 200, required: true, spellcheck: false, autocomplete: 'off' });
  if (model) modelId.disabled = true;
  const displayName = make('input', '', { value: model?.displayName ?? '', maxLength: 120 });
  const enabled = make('input', '', { type: 'checkbox', checked: model?.enabled ?? true });
  const status = make('select');
  for (const [value, label] of Object.entries(CAPABILITY_LABELS)) status.append(make('option', label, { value }));
  status.value = model?.capabilities?.status ?? 'unknown';
  const tools = make('select');
  const vision = make('select');
  for (const [value, label] of Object.entries(SUPPORT_LABELS)) {
    tools.append(make('option', label, { value }));
    vision.append(make('option', label, { value }));
  }
  tools.value = model?.capabilities?.tools ?? 'unknown';
  vision.value = model?.capabilities?.vision ?? 'unknown';
  const contextWindow = make('input', '', {
    type: 'number', min: '1', max: '10000000', step: '1',
    value: model?.capabilities?.contextWindow ?? '', placeholder: 'Sin declarar',
  });
  function syncCapabilityFields() {
    const known = status.value !== 'unknown';
    for (const node of [tools, vision, contextWindow]) node.disabled = !known;
  }
  status.addEventListener('change', syncCapabilityFields);
  syncCapabilityFields();
  const capabilityGroup = make('div', '', { className: 'models-form-grid models-form-row' });
  capabilityGroup.append(field('Herramientas', tools), field('Visión', vision), field('Ventana de contexto (tokens)', contextWindow));
  const temperature = make('input', '', {
    type: 'number', min: '0', max: '2', step: '0.01',
    value: model?.parameters?.temperature ?? '', placeholder: 'Servidor',
  });
  const maxTokens = make('input', '', {
    type: 'number', min: '1', max: '1000000', step: '1',
    value: model?.parameters?.maxTokens ?? '', placeholder: 'Servidor',
  });
  const topP = make('input', '', {
    type: 'number', min: '0', max: '1', step: '0.01',
    value: model?.parameters?.topP ?? '', placeholder: 'Servidor',
  });
  const parameterGroup = make('div', '', { className: 'models-form-grid models-form-row' });
  parameterGroup.append(
    field('Temperatura (0–2)', temperature),
    field('Máximo de tokens de salida', maxTokens),
    field('Top-p (0–1)', topP),
  );
  fields.append(
    field('Identificador del modelo', modelId, model ? 'El identificador no se puede cambiar.' : 'Debe coincidir con el nombre que espera el proveedor.'),
    field('Nombre visible', displayName),
    checkboxField('Habilitado', enabled),
    field('Estado de capacidades', status,
      'Sin declarar evita inventar límites. Declarado registra datos informados. Confirmado conserva lo verificado al descubrir.'),
    capabilityGroup,
    parameterGroup,
  );
  $('model-form')._readValues = () => ({
    modelId: modelId.value.trim(), displayName: displayName.value.trim(), enabled: enabled.checked,
    capabilityStatus: status.value, tools: tools.value, vision: vision.value,
    contextWindow: contextWindow.value.trim(), temperature: temperature.value.trim(),
    maxTokens: maxTokens.value.trim(), topP: topP.value.trim(),
  });
  modelDialog.showModal();
  (model ? displayName : modelId).focus();
}

function optionalNumber(value, { integer = false, min, max, label }) {
  if (value === '' || value === undefined || value === null) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw new Error(`${label} no es válido.`);
  }
  return number;
}

function readModelForm() {
  const read = $('model-form')._readValues();
  if (!editingModel?.modelId && !read.modelId) throw new Error('El identificador del modelo es obligatorio.');
  let capabilities;
  if (read.capabilityStatus === 'unknown') {
    capabilities = { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null };
  } else {
    const contextWindow = read.contextWindow === ''
      ? null : optionalNumber(read.contextWindow, { integer: true, min: 1, max: 10_000_000, label: 'La ventana de contexto' });
    capabilities = { status: read.capabilityStatus, tools: read.tools, vision: read.vision, contextWindow };
  }
  const parameters = {};
  const temperature = optionalNumber(read.temperature, { min: 0, max: 2, label: 'La temperatura' });
  const maxTokens = optionalNumber(read.maxTokens, { integer: true, min: 1, max: 1_000_000, label: 'El máximo de tokens' });
  const topP = optionalNumber(read.topP, { min: 0, max: 1, label: 'Top-p' });
  if (temperature !== undefined) parameters.temperature = temperature;
  if (maxTokens !== undefined) parameters.maxTokens = maxTokens;
  if (topP !== undefined) parameters.topP = topP;
  return { modelId: read.modelId, displayName: read.displayName, enabled: read.enabled, capabilities, parameters };
}

let savingProvider = false;
$('provider-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!providerDialog?.open || savingProvider) return;
  const errorNode = $('provider-error');
  errorNode.textContent = '';
  const value = $('provider-form')._readValues();
  if (!value.name || !value.baseUrl) {
    errorNode.textContent = 'Completá el nombre y la URL base.';
    return;
  }
  savingProvider = true;
  try {
    const payload = editingProvider
      ? { action: 'update', id: editingProvider, ...value }
      : { action: 'create', ...value };
    await api('/api/providers', payload);
    providerDialog.close();
    await loadProviders(false);
    setStatus(editingProvider ? 'Proveedor actualizado.' : 'Proveedor añadido.', 'ok');
  } catch (error) {
    errorNode.textContent = error.message || 'No se pudo guardar el proveedor.';
  } finally {
    savingProvider = false;
  }
});

let savingModel = false;
$('model-form')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!modelDialog?.open || savingModel) return;
  const errorNode = $('model-error');
  errorNode.textContent = '';
  let values;
  try {
    values = readModelForm();
  } catch (error) {
    errorNode.textContent = error.message;
    return;
  }
  const providerId = editingModel?.providerId;
  savingModel = true;
  try {
    const payload = editingModel?.modelId
      ? {
          action: 'update-model', providerId, modelId: editingModel.modelId, displayName: values.displayName,
          enabled: values.enabled, capabilities: values.capabilities, parameters: values.parameters,
        }
      : {
          action: 'add-model', providerId, modelId: values.modelId, displayName: values.displayName,
          enabled: values.enabled, capabilities: values.capabilities, parameters: values.parameters,
        };
    await api('/api/providers', payload);
    modelDialog.close();
    await loadProviders(false);
    setStatus(editingModel?.modelId ? 'Modelo actualizado.' : 'Modelo añadido.', 'ok');
  } catch (error) {
    errorNode.textContent = error.message || 'No se pudo guardar el modelo.';
  } finally {
    savingModel = false;
  }
});

$('provider-close')?.addEventListener('click', () => providerDialog?.close());
$('provider-cancel')?.addEventListener('click', () => providerDialog?.close());
$('model-close')?.addEventListener('click', () => modelDialog?.close());
$('model-cancel')?.addEventListener('click', () => modelDialog?.close());
$('provider-add')?.addEventListener('click', () => openProviderDialog());
for (const dialog of [providerDialog, modelDialog]) {
  dialog?.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
}

export function openModels(signal) {
  const query = new URLSearchParams(location.search);
  const requested = query.get('tab');
  const tab = requested === 'explore' || requested === 'providers' ? requested : 'mine';
  $('configured-models').hidden = tab !== 'mine';
  $('model-providers').hidden = tab !== 'providers';
  $('hf-library').hidden = tab !== 'explore';
  $('models-pending').hidden = tab !== 'mine';
  $('models-status').hidden = tab === 'explore';
  for (const link of $('models-nav').querySelectorAll('[data-models-tab]')) {
    if (link.dataset.modelsTab === tab) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (tab !== 'explore') return loadProviders(true);
  if (!signal?.aborted) openModelLibrary(query, signal);
}
