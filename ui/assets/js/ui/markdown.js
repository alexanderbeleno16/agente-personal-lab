/**
 * Markdown restringido para respuestas del asistente.
 * - No interpreta HTML crudo: todo llega como texto.
 * - Solo permite enlaces http, https y mailto.
 * - Las imágenes Markdown se muestran como enlaces, nunca como <img>.
 * - El AST es puro (testeable en Node); el renderizador construye nodos DOM.
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

export function sanitizeUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value || /[\u0000-\u001f\u007f\s\\]/.test(value)) return null;
  if (!/^(https?:|mailto:)/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null;
    if (url.username || url.password) return null;
    return value;
  } catch {
    return null;
  }
}

function isTableSeparator(line) {
  if (!line || !line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function splitTableRow(line) {
  let value = line.trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|')) value = value.slice(0, -1);
  return value.split('|').map((cell) => cell.trim());
}

function isBlockStart(lines, index) {
  const line = lines[index] ?? '';
  if (/^\s*```/.test(line)) return true;
  if (/^\s*#{1,6}\s+/.test(line)) return true;
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (/^\s*([-*+]|\d+\.)\s+/.test(line)) return true;
  if (line.includes('|') && isTableSeparator(lines[index + 1])) return true;
  return false;
}

export function parseInline(text) {
  const nodes = [];
  let buffer = '';
  let i = 0;
  const flush = () => {
    if (buffer) {
      nodes.push({ type: 'text', value: buffer });
      buffer = '';
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}\[\]()#+\-.!]/.test(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        nodes.push({ type: 'code', value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    if (ch === '!' && text[i + 1] === '[') {
      const match = /^!\[([^\]]*)\]\(([^)\s]+)\)/.exec(text.slice(i));
      if (match) {
        flush();
        const label = `Imagen: ${match[1] || 'sin descripción'}`;
        const href = sanitizeUrl(match[2]);
        if (href) nodes.push({ type: 'link', href, children: [{ type: 'text', value: label }], image: true });
        else nodes.push({ type: 'text', value: `[${label}]` });
        i += match[0].length;
        continue;
      }
    }

    if (ch === '[') {
      const match = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(text.slice(i));
      if (match) {
        flush();
        const href = sanitizeUrl(match[2]);
        const children = parseInline(match[1]);
        if (href) nodes.push({ type: 'link', href, children });
        else nodes.push(...children);
        i += match[0].length;
        continue;
      }
    }

    if (ch === '*' || ch === '_') {
      const marker = ch + ch;
      if (text.startsWith(marker, i)) {
        const end = text.indexOf(marker, i + 2);
        if (end > i + 2) {
          flush();
          nodes.push({ type: 'strong', children: parseInline(text.slice(i + 2, end)) });
          i = end + 2;
          continue;
        }
      }
      const intrawordUnderscore = ch === '_' && i > 0 && /\w/.test(text[i - 1]) && /\w/.test(text[i + 1] ?? '');
      if (!intrawordUnderscore) {
        const end = text.indexOf(ch, i + 1);
        if (end > i + 1 && !/\s/.test(text[i + 1]) && !/\s/.test(text[end - 1])) {
          flush();
          nodes.push({ type: 'em', children: parseInline(text.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
    }

    buffer += ch;
    i += 1;
  }

  flush();
  return nodes;
}

export function parseMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = /^\s*```\s*([A-Za-z0-9_+-]*)\s*$/.exec(line);
    if (fence) {
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang: fence[1].toLowerCase(), text: code.join('\n') });
      continue;
    }

    const heading = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, inline: parseInline(heading[2]) });
      i += 1;
      continue;
    }

    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', blocks: parseMarkdown(quote.join('\n')) });
      continue;
    }

    if (line.includes('|') && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line).map(parseInline);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitTableRow(lines[i]);
        rows.push(headers.map((_, index) => parseInline(cells[index] ?? '')));
        i += 1;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    const listMatch = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[1]);
      const items = [];
      while (i < lines.length) {
        const item = /^\s*([-*+]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (!item || /\d/.test(item[1]) !== ordered) break;
        items.push(parseInline(item[2]));
        i += 1;
      }
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    const paragraph = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paragraph.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', inline: parseInline(paragraph.join('\n')) });
  }

  return blocks;
}

function make(doc, tag, className) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  return node;
}

function appendText(parent, value, doc) {
  const parts = String(value).split('\n');
  parts.forEach((part, index) => {
    if (index > 0) parent.append(doc.createElement('br'));
    if (part) parent.append(doc.createTextNode(part));
  });
}

function renderInline(nodes, parent, doc) {
  for (const node of nodes) {
    if (node.type === 'text') {
      appendText(parent, node.value, doc);
    } else if (node.type === 'strong' || node.type === 'em') {
      const tag = node.type === 'strong' ? 'strong' : 'em';
      const element = make(doc, tag);
      renderInline(node.children, element, doc);
      parent.append(element);
    } else if (node.type === 'code') {
      const code = make(doc, 'code');
      code.textContent = node.value;
      parent.append(code);
    } else if (node.type === 'link') {
      const link = make(doc, 'a', node.image ? 'md-image-link' : undefined);
      link.setAttribute('href', node.href);
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer nofollow');
      renderInline(node.children, link, doc);
      parent.append(link);
    }
  }
}

function renderBlocks(blocks, parent, doc) {
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      const p = make(doc, 'p');
      renderInline(block.inline, p, doc);
      parent.append(p);
    } else if (block.type === 'heading') {
      const heading = make(doc, `h${block.level}`);
      renderInline(block.inline, heading, doc);
      parent.append(heading);
    } else if (block.type === 'code') {
      const wrapper = make(doc, 'div', 'code-block');
      const head = make(doc, 'div', 'code-head');
      const lang = make(doc, 'span', 'code-lang');
      lang.textContent = block.lang || 'código';
      const copy = make(doc, 'button', 'copy-code');
      copy.setAttribute('type', 'button');
      copy.setAttribute('data-copy-code', '');
      copy.setAttribute('aria-label', 'Copiar bloque de código');
      copy.textContent = 'Copiar';
      head.append(lang, copy);
      const pre = make(doc, 'pre');
      const code = make(doc, 'code');
      code.textContent = block.text;
      pre.append(code);
      wrapper.append(head, pre);
      parent.append(wrapper);
    } else if (block.type === 'list') {
      const list = make(doc, block.ordered ? 'ol' : 'ul');
      for (const item of block.items) {
        const li = make(doc, 'li');
        renderInline(item, li, doc);
        list.append(li);
      }
      parent.append(list);
    } else if (block.type === 'blockquote') {
      const quote = make(doc, 'blockquote');
      renderBlocks(block.blocks, quote, doc);
      parent.append(quote);
    } else if (block.type === 'table') {
      const wrap = make(doc, 'div', 'table-wrap');
      const table = make(doc, 'table');
      const thead = make(doc, 'thead');
      const headRow = make(doc, 'tr');
      for (const cell of block.headers) {
        const th = make(doc, 'th');
        renderInline(cell, th, doc);
        headRow.append(th);
      }
      thead.append(headRow);
      const tbody = make(doc, 'tbody');
      for (const row of block.rows) {
        const tr = make(doc, 'tr');
        for (const cell of row) {
          const td = make(doc, 'td');
          renderInline(cell, td, doc);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      parent.append(wrap);
    } else if (block.type === 'hr') {
      parent.append(make(doc, 'hr'));
    }
  }
}

export function renderMarkdown(text, doc = globalThis.document) {
  const container = make(doc, 'div', 'md');
  renderBlocks(parseMarkdown(text), container, doc);
  return container;
}

export function plainTextFromMarkdown(text) {
  const parts = [];
  const walkInline = (nodes) => {
    for (const node of nodes) {
      if (node.type === 'text' || node.type === 'code') parts.push(node.value);
      else if (node.children) walkInline(node.children);
      else if (node.type === 'link') parts.push(node.href);
    }
  };
  const walkBlocks = (blocks) => {
    for (const block of blocks) {
      if (block.inline) walkInline(block.inline);
      if (block.items) for (const item of block.items) walkInline(item);
      if (block.headers) for (const cell of block.headers) walkInline(cell);
      if (block.rows) for (const row of block.rows) for (const cell of row) walkInline(cell);
      if (block.blocks) walkBlocks(block.blocks);
    }
  };
  walkBlocks(parseMarkdown(text));
  return parts.join('');
}
