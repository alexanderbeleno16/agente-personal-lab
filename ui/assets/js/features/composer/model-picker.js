/** Selector de modelo del compositor: búsqueda local sobre el catálogo público. */
import { icon } from '../../ui/icons.js';
import { BROWSER_AUXILIARY_MESSAGE, browserAuxiliaryModelId } from '../../browser-chat.js';

const normalize = (value) => String(value ?? '')
  .normalize('NFD')
  .replace(/\p{M}/gu, '')
  .toLowerCase();

function selectionRef(value) {
  if (!value || typeof value !== 'object') return null;
  const { providerId, modelId } = value;
  if (typeof providerId !== 'string' || typeof modelId !== 'string') return null;
  return { providerId, modelId, ...(value.execution === 'browser' ? { execution: 'browser' } : {}) };
}

function modelKey(ref) {
  return ref ? JSON.stringify([ref.execution ?? 'server', ref.providerId, ref.modelId]) : '';
}

function modelMatches(model, query) {
  if (!query) return true;
  return [model.modelDisplayName, model.modelId, model.providerName, model.providerId, model.providerKind]
    .some((value) => normalize(value).includes(query));
}

function capabilitySummary(model) {
  const parts = [];
  if (model.capabilities?.contextWindow) parts.push(`${model.capabilities.contextWindow} tokens`);
  if (model.capabilities?.tools === 'unsupported') parts.push('sin herramientas');
  if (model.capabilities?.vision === 'supported') parts.push('visión');
  return parts.join(' · ');
}

export function createModelPicker({ button, label, dialog, search, list, status, closeButton, onOpen, onChoose }) {
  let catalog = { models: [], default: null };
  let catalogSignature = '';
  let selection = null;
  let browserChat = false;
  let externalStatus = '';
  let busy = false;

  function findModel(ref) {
    if (!ref) return null;
    const key = modelKey(ref);
    return catalog.models.find((model) => modelKey(model) === key) ?? null;
  }

  function nearestModel(ref) {
    if (!ref) return null;
    return findModel(ref) ?? (!ref.providerId ? catalog.models.find((model) => model.modelId === ref.modelId) : null);
  }

  function updateLabel() {
    const selected = selectionRef(selection);
    const model = selected ? findModel(selected) ?? nearestModel(selected) : browserChat ? null : findModel(catalog.default);
    if (selected && !model) {
      const local = selected.execution === 'browser';
      const auxiliary = local && browserAuxiliaryModelId(selected.modelId);
      label.textContent = auxiliary ? 'Navegador · requiere modelo base'
        : local ? 'Navegador · modelo no disponible' : `${selected.modelId} · no disponible`;
      button.dataset.state = 'missing';
      button.title = auxiliary ? BROWSER_AUXILIARY_MESSAGE
        : local ? 'El modelo de este chat no figura entre las descargas del navegador. Revisá Modelos.'
          : `El modelo elegido (${selected.providerId}/${selected.modelId}) no está disponible. Elegí otro.`;
      return;
    }
    if (model) {
      const name = model.modelDisplayName || model.modelId;
      label.textContent = model.execution === 'browser' ? `Navegador · ${name}` : name;
      button.dataset.state = selected ? 'selected' : 'default';
      button.title = `${selected ? 'Modelo de esta conversación' : 'Modelo predeterminado'}: ${model.providerName} · ${model.modelId}`;
      return;
    }
    label.textContent = browserChat ? 'Navegador · elegir modelo' : catalog.models.length ? 'Elegir modelo' : 'Sin modelos';
    button.dataset.state = 'empty';
    button.title = catalog.models.length
      ? 'Elegir modelo'
      : 'No hay modelos disponibles. Configuralos en Modelos.';
  }

  function setStatus(message = '') {
    externalStatus = message;
    if (status) status.textContent = message;
  }

  function optionRow({ ref, title, detail, meta, selected, disabled = false }) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'model-picker-item';
    item.dataset.selected = String(Boolean(selected));
    item.setAttribute('aria-pressed', String(Boolean(selected)));
    item.disabled = disabled;
    const main = document.createElement('span');
    main.className = 'model-picker-item-main';
    const name = document.createElement('span');
    name.className = 'model-picker-item-name';
    name.textContent = title;
    const sub = document.createElement('span');
    sub.className = 'model-picker-item-detail';
    sub.textContent = detail;
    main.append(name, sub);
    item.append(main);
    if (meta) {
      const badge = document.createElement('span');
      badge.className = 'model-picker-item-meta';
      badge.textContent = meta;
      item.append(badge);
    }
    if (selected) {
      const check = document.createElement('span');
      check.className = 'model-picker-item-check';
      check.append(icon('check'));
      item.append(check);
    }
    if (!disabled) item.addEventListener('click', () => { void choose(ref); });
    return item;
  }

  function renderList() {
    if (!dialog?.open || !list) return;
    const query = normalize(search?.value ?? '').trim();
    list.replaceChildren();

    if (!catalog.models.length) {
      const empty = document.createElement('p');
      empty.className = 'settings-description';
      empty.textContent = 'No hay modelos habilitados. Un administrador puede añadirlos desde Modelos.';
      list.append(empty);
      if (!externalStatus && status) status.textContent = '';
      return;
    }

    const models = catalog.models.filter((model) => modelMatches(model, query));
    const defaultModel = findModel(catalog.default);
    if (!query) {
      list.append(optionRow({
        ref: null,
        title: defaultModel ? defaultModel.modelDisplayName || defaultModel.modelId : 'Sin modelo predeterminado',
        detail: defaultModel
          ? `Predeterminado del servidor · ${defaultModel.providerName}`
          : 'Configurá un modelo predeterminado en Modelos.',
        meta: defaultModel ? capabilitySummary(defaultModel) : '',
        selected: !browserChat && selectionRef(selection) === null,
        disabled: !defaultModel,
      }));
    }

    for (const model of models) {
      const ref = selectionRef(model);
      list.append(optionRow({
        ref,
        title: model.modelDisplayName || model.modelId,
        detail: model.execution === 'browser' ? 'En este navegador · solo texto, sin servidor' : `${model.providerName} · ${model.modelId}`,
        meta: capabilitySummary(model),
        selected: selectionRef(selection) !== null && modelKey(selection) === modelKey(ref),
      }));
    }

    if (!externalStatus && status) {
      status.textContent = models.length ? '' : 'No hay modelos que coincidan con la búsqueda.';
    }
  }

  async function choose(ref) {
    if (busy) return;
    busy = true;
    try {
      await onChoose?.(selectionRef(ref));
      close();
    } catch {
      // El llamador muestra el error; el diálogo sigue abierto para reintentar.
    } finally {
      busy = false;
    }
  }

  async function open() {
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    button?.setAttribute('aria-expanded', 'true');
    if (search) search.value = '';
    renderList();
    search?.focus();
    try { await onOpen?.(); } catch { /* el estado del catálogo comunica el error */ }
  }

  function close() {
    if (!dialog?.open) {
      button?.setAttribute('aria-expanded', 'false');
      return;
    }
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    button?.setAttribute('aria-expanded', 'false');
  }

  button?.addEventListener('click', () => { void open(); });
  closeButton?.addEventListener('click', close);
  search?.addEventListener('input', renderList);
  dialog?.addEventListener('close', () => { button?.setAttribute('aria-expanded', 'false'); });
  dialog?.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  updateLabel();

  return {
    setCatalog(next) {
      const valid = model => model && typeof model.providerId === 'string' && typeof model.modelId === 'string';
      const serverModels = Array.isArray(next?.models)
        ? next.models.filter(valid).map(({ execution, ...model }) => model) : [];
      const localModels = Array.isArray(next?.browserModels)
        ? next.browserModels.filter(valid).map(model => ({ ...model, execution: 'browser' })) : [];
      const serverDefault = selectionRef(next?.default);
      if (serverDefault) delete serverDefault.execution;
      const normalized = { models: [...serverModels, ...localModels], default: serverDefault };
      const signature = JSON.stringify(normalized);
      if (signature === catalogSignature) return;
      catalogSignature = signature;
      catalog = normalized;
      updateLabel();
      renderList();
    },
    setSelection(next, { browser = false } = {}) {
      const normalized = selectionRef(next);
      if (browser === browserChat && modelKey(normalized) === modelKey(selection)) return;
      browserChat = browser;
      selection = normalized;
      updateLabel();
      renderList();
    },
    setStatus,
    close,
    open,
  };
}
