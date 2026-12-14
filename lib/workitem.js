'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { request, requestBinary, buildBase } = require('./api');
const { findForbiddenMarkup } = require('./verify');
const { applyMentions, resolveMentions } = require('./mentions');

// Extensions embeddable as a data: URI, and the media type each one declares.
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const API = '7.1';

/**
 * Minimal markdown-to-HTML converter for work-item content.
 * Azure DevOps WI comments and long-form fields render HTML, not Markdown. Feeding
 * raw markdown results in visible tags and collapsed line breaks. This covers the
 * common constructs: headings, bold, inline code, code blocks, bulleted and
 * numbered lists (nested by indentation), GFM pipe tables, block quotes, paragraphs
 * and line breaks.
 *
 * Two output profiles, because the two surfaces sanitize differently:
 *
 *   - 'comment' (default) — WI discussion. Keeps <table> with the inline styles that
 *     make it readable (Azure renders comment HTML without any stylesheet of ours).
 *   - 'field' — long-form form fields (System.Description, ReproSteps, Custom.*).
 *     The form strips `style=` and renders tables inconsistently, so this profile
 *     emits NO style attributes and turns every table into a <ul>.
 *
 * Text that is already HTML is passed through untouched (see classifyCommentBody).
 *
 * `format` picks the path without the heuristic: 'auto' (default) classifies the body,
 * 'html' passes it through as-is, 'markdown' converts it even if it looks like HTML.
 */
function markdownToHtml(md, { profile = 'comment', format = 'auto' } = {}) {
  if (!BODY_FORMATS.includes(format)) {
    throw new Error(`Unknown body format "${format}". Expected one of: ${BODY_FORMATS.join(', ')}.`);
  }
  const field = profile === 'field';
  const BOLD = field ? 'b' : 'strong';
  if (md == null) return '';
  let text = String(md).trim();

  // HTML is stored as written (newlines normalized). The heuristic only runs in 'auto';
  // an ambiguous body falls back to Markdown here, as it always did — the CLI refuses it
  // before calling this, so only a direct library caller gets the fallback.
  if (format === 'html' || (format === 'auto' && classifyCommentBody(text) === 'html')) {
    return text.replace(/\r\n/g, '\n');
  }

  // Replace CRLF with LF.
  text = text.replace(/\r\n/g, '\n');

  // Fenced code blocks (``` ... ```). Stash them as placeholders BEFORE escaping so the
  // escapeHtml() pass below (and the later paragraph/<br/> passes) don't mangle the
  // <pre><code> built here: escaped a second time, the block renders as a literal
  // "&lt;pre&gt;...". Restored verbatim at the very end.
  // The opening-fence info string (e.g. ```ts) is dropped.
  const codeBlocks = [];
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (match, code) => {
    const escaped = escapeHtml(code.replace(/\n+$/g, ''));
    codeBlocks.push(`<pre><code>${escaped}</code></pre>`);
    return `\n\n[[[CODEBLOCK${codeBlocks.length - 1}]]]\n\n`;
  });

  // Images. Stashed before the escape pass for the same reason as code blocks: escaped,
  // the tag renders as literal "&lt;img ...&gt;" instead of a picture. Azure DevOps shows
  // <img> in a comment or a field when src points at an attachment already linked to the
  // item — upload it first with `wi attach`, then reference the url it prints.
  const images = [];
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, url) => {
    images.push(`<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}">`);
    return `[[[IMAGE${images.length - 1}]]]`;
  });

  // Links. Without this pass `[text](url)` reached the form as literal brackets, and the
  // write guard (verify.js "raw markdown link") refused the body, so a link could only go
  // in by hand-writing HTML, which the escape pass below then turned into visible
  // "&lt;a href=...". Both spellings are stashed here, before the escape: the markdown one
  // and an inline <a href="...">text</a>. Only http(s) and mailto become anchors; any other
  // target is left as text so the guard still reports it. A code span is matched first and
  // returned untouched, so `[a](b)` written as an example stays an example.
  const links = [];
  const anchor = (url, label) => {
    const text = escapeHtml(label).replace(/`([^`]+)`/g, '<code>$1</code>');
    links.push(`<a href="${escapeHtml(url)}">${text}</a>`);
    return `[[[LINK${links.length - 1}]]]`;
  };
  const LINKABLE = /^(https?:\/\/|mailto:)/i;
  text = text.replace(
    /`[^`\n]*`|\[([^\]\n]+)\]\(([^)\s]+)\)|<a href="([^"\s<>]+)">([^<\n]+)<\/a>/g,
    (match, mdText, mdUrl, aUrl, aText) => {
      if (mdUrl && LINKABLE.test(mdUrl)) return anchor(mdUrl, mdText);
      if (aUrl && LINKABLE.test(aUrl)) return anchor(aUrl.replace(/&amp;/g, '&'), aText);
      return match;
    });

  // Escape HTML in the remaining text before further transformations.
  text = escapeHtml(text);

  // Headings (h2-h4; a work-item body rarely needs deeper nesting).
  text = text.replace(/^## (.*)$/gm, '<h2>$1</h2>');
  text = text.replace(/^### (.*)$/gm, '<h3>$1</h3>');
  text = text.replace(/^#### (.*)$/gm, '<h4>$1</h4>');

  // Inline code (after escaping, backticks are still literal). Stashed until the bold
  // pass is done: `**x**` in a code span is an example, not emphasis.
  const inlineCode = [];
  text = text.replace(/`(.+?)`/g, (m, code) => {
    inlineCode.push(`<code>${code}</code>`);
    return `[[[ICODE${inlineCode.length - 1}]]]`;
  });

  // Bold. The span may be hard-wrapped, so it has to survive a single newline: a body
  // wrapped at ~100 columns splits most emphasis across two lines, and a newline-blind
  // pattern leaves the asterisks visible. It must NOT cross a blank line, or an
  // unmatched `**` would swallow the rest of the document.
  text = text.replace(/\*\*([^*\n]+(?:\n(?!\s*\n)[^*\n]+)*)\*\*/g, `<${BOLD}>$1</${BOLD}>`);

  text = text.replace(/\[\[\[ICODE(\d+)\]\]\]/g, (m, i) => inlineCode[Number(i)]);

  // Horizontal rule.
  text = text.replace(/^---$/gm, '<hr/>');

  // A pipe inside inline code is content, not a table-cell separator. Mask it for the
  // block scan below and restore it at the very end.
  text = text.replace(/<code>([\s\S]*?)<\/code>/g, (m, code) => `<code>${code.replace(/\|/g, PIPE_MARKER)}</code>`);

  // Block scan: groups consecutive lines into tables, lists and quotes. Tables and
  // ordered lists live here because a line-at-a-time regex cannot see the delimiter
  // row (|---|---|) that turns the preceding line into a header.
  const lines = text.split('\n');
  const out = [];
  let list = null;        // the open list, as a tree: { root, stack: [{ indent, node }] }
  let quoting = false;
  let heldBlanks = 0;     // blank lines seen inside a list, replayed once it closes

  // A list is collected as a tree and rendered only when it ends: an item's </li> can be
  // written only once it is known whether indented items follow it. Emitting each line
  // as it came used to flatten a nested item into its parent — "  - sub" read as a
  // hard-wrapped continuation and came out as "parent - sub" in a single <li>.
  const closeList = () => {
    if (list) { out.push(renderList(list.root)); list = null; }
    while (heldBlanks > 0) { out.push(''); heldBlanks--; }
  };
  const closeQuote = () => { if (quoting) { out.push('</blockquote>'); quoting = false; } };
  const lastItem = () => {
    const top = list.stack[list.stack.length - 1].node;
    return top.items[top.items.length - 1];
  };
  // `start` is the number of an ordered list's first item: a list that continues a numbering
  // across a heading ("11." after "10.") must not restart at 1.
  const addItem = (indent, type, content, start) => {
    if (!list) {
      const root = { type, start, items: [] };
      list = { root, stack: [{ indent, node: root }] };
    } else {
      const { stack } = list;
      while (stack.length > 1 && stack[stack.length - 1].indent > indent) stack.pop();
      const top = stack[stack.length - 1];
      if (indent > top.indent) {
        // Deeper than the open level: a new list under the item just above.
        const child = { type, start, items: [] };
        lastItem().children.push(child);
        stack.push({ indent, node: child });
      } else if (top.node.type !== type) {
        // Same level, other marker: at the top it is a new list (as before); nested, it
        // becomes a sibling list under the same parent item.
        if (stack.length === 1) { closeList(); addItem(indent, type, content, start); return; }
        const parentList = stack[stack.length - 2].node;
        const sibling = { type, start, items: [] };
        parentList.items[parentList.items.length - 1].children.push(sibling);
        stack[stack.length - 1] = { indent, node: sibling };
      }
    }
    list.stack[list.stack.length - 1].node.items.push({ text: content, children: [] });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // GFM pipe table — a header row immediately followed by a delimiter row.
    if (isTableRow(line) && isTableDelimiter(lines[i + 1])) {
      closeList();
      closeQuote();
      const header = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map(cellAlign);
      const body = [];
      let j = i + 2;
      while (j < lines.length && isTableRow(lines[j])) {
        body.push(splitTableRow(lines[j]));
        j++;
      }
      out.push(field ? renderTableAsList(header, body, BOLD) : renderTable(header, aligns, body));
      i = j - 1;
      continue;
    }

    const item = line.match(LIST_ITEM);

    // Inside a list, three kinds of line belong to it:
    //   - an indented item, which nests under the item above;
    //   - an indented continuation, because the item is hard-wrapped;
    //   - a blank line, because a loose list is still one list.
    // Treating a continuation or a blank as "the list ended" tears items in half: the
    // tail of the sentence lands after </ol> as loose text, and any **bold** or `code`
    // span straddling the wrap comes out broken.
    if (list) {
      if (!item && /^\s+\S/.test(line)) {
        lastItem().text += ' ' + line.trim();
        continue;
      }
      if (line.trim() === '') { heldBlanks++; continue; }
    }

    const quoted = line.match(/^&gt; ?(.*)$/); // '>' is already escaped at this point

    // A list opens only at column 0; an indented marker outside a list stays text.
    if (item && (list || item[1] === '')) {
      closeQuote();
      heldBlanks = 0; // a blank line between items separates nothing in the output
      addItem(indentWidth(item[1]), item[2] === '-' ? 'ul' : 'ol', item[3], item[2] === '-' ? undefined : parseInt(item[2], 10));
      continue;
    }

    closeList();

    if (quoted) {
      if (!quoting) { out.push('<blockquote>'); quoting = true; }
      out.push(`<p>${quoted[1]}</p>`); // wrapped so the <br/> pass leaves the quote alone
      continue;
    }

    closeQuote();
    out.push(line);
  }
  closeList();
  closeQuote();
  text = out.join('\n');

  // Paragraphs: blank-line-separated blocks that are not already block elements.
  const blocks = text.split(/\n{2,}/).map((block) => {
    const trimmed = block.trim();
    if (!trimmed) return '';
    if (/^(<h[234]|<pre|<ul|<ol|<table|<blockquote|<hr)/i.test(trimmed)) return trimmed;
    return `<p>${trimmed}</p>`;
  });

  text = blocks.filter(Boolean).join('\n');

  // Remaining single newlines become <br/> inside paragraphs — but only for comments.
  // A field body is authored hard-wrapped at ~100 columns and rendered in a narrow form
  // panel: honouring every source newline gives ragged text that breaks mid-sentence at
  // a width the panel does not have. Leaving the newline as plain whitespace lets the
  // paragraph reflow, which is what a markdown renderer does with a single newline.
  if (!field) text = text.replace(/([^>])\n/g, '$1<br/>\n');

  // Restore fenced code blocks, unwrapping any <p> the paragraph pass wrapped the marker in.
  text = text.replace(/<p>\[\[\[CODEBLOCK(\d+)\]\]\]<\/p>/g, (m, i) => codeBlocks[Number(i)]);
  text = text.replace(/\[\[\[CODEBLOCK(\d+)\]\]\]/g, (m, i) => codeBlocks[Number(i)]);

  // Restore images, unwrapping the <p> the paragraph pass put around a standalone one.
  text = text.replace(/<p>\[\[\[IMAGE(\d+)\]\]\]<\/p>/g, (m, i) => images[Number(i)]);
  text = text.replace(/\[\[\[IMAGE(\d+)\]\]\]/g, (m, i) => images[Number(i)]);

  // Restore links (inline, so no <p> unwrapping: a link is part of the sentence around it).
  text = text.replace(/\[\[\[LINK(\d+)\]\]\]/g, (m, i) => links[Number(i)]);

  // Restore pipes masked before the block scan.
  text = text.split(PIPE_MARKER).join('|');

  return text;
}

/** Field profile shorthand — see markdownToHtml. */
function markdownToFieldHtml(md, { format = 'auto' } = {}) {
  return markdownToHtml(md, { profile: 'field', format });
}

const BODY_FORMATS = ['auto', 'html', 'markdown'];

const HTML_COMMENT = /<!--[\s\S]*?-->/g;
// A document, not a fragment. Measured on a live item (2026-12-02): Azure drops <!DOCTYPE>
// and <script> from a comment but keeps <html>, <head> and <style> blocks as written.
const WHOLE_PAGE = /^(?:<!doctype\b|<html\b|<head\b)/i;
const OPENING_TAG = /^<[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/;
// Any tag can close the body: a closing tag (</ol>), a void one (<img ...>, <br>) or a
// self-closing one (<hr/>). The old rule wanted a closing tag, so a body ending in a
// picture was escaped whole.
const CLOSING_ANY_TAG = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>$/;
// Markdown that a human or an agent writes on purpose. Single backticks are left out:
// HTML prose quotes code that way often enough to make them noise.
const MARKDOWN_MARKER = /\*\*[^*\n]+\*\*|!?\[[^\]\n]+\]\([^)\s]+\)|^\s{0,3}(?:#{1,6} |[-*] |\d+\. |\|.*\|\s*$|```)/m;

/**
 * Pure: how a comment body should be read, when no --html / --markdown was given.
 *
 *   'html'      — starts with a tag and ends with a tag (closing, void or self-closing),
 *                 with HTML comments ignored at either end, and carries no Markdown
 *                 (heading, list, table row, fence, **bold**, [link](url)) outside
 *                 <pre>/<code>/<style>/<script>. Stored as written.
 *   'markdown'  — does not start with a tag. Converted.
 *   'ambiguous' — starts with a tag but fails the rest: loose text at the end, or Markdown
 *                 after an opening tag (`<b>x</b> and **y**`). The CLI refuses it and asks
 *                 for --html or --markdown; the library falls back to Markdown.
 *   'page'      — a whole HTML document (<!DOCTYPE>, <html>, <head>). The CLI refuses it
 *                 unless --html; the library falls back to Markdown, as it always did.
 */
function classifyCommentBody(text) {
  const s = String(text == null ? '' : text).replace(HTML_COMMENT, '').trim();
  if (WHOLE_PAGE.test(s)) return 'page';
  if (!OPENING_TAG.test(s)) return 'markdown';
  if (!CLOSING_ANY_TAG.test(s)) return 'ambiguous';
  // Code, CSS and script are not prose: a `* {` selector or a ` * ` doc-comment line there
  // would read as a Markdown bullet.
  const outsideCode = s.replace(/<(pre|code|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  if (MARKDOWN_MARKER.test(outsideCode)) return 'ambiguous';
  return 'html';
}

/**
 * Pure: tag names written as tags in `source` that came back escaped (`&lt;h2`) in the
 * `stored` comment more often than the source itself had them escaped. A non-empty answer
 * means the body was stored as text, not as HTML — the comment shows its own markup.
 */
function findEscapedTags(source, stored) {
  const src = String(source || '');
  const out = String(stored || '');
  if (!out) return [];
  const names = new Set([...src.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1].toLowerCase()));
  const count = (s, re) => (s.match(re) || []).length;
  const hits = [];
  for (const name of names) {
    const re = new RegExp(`&lt;/?${name}\\b`, 'gi');
    if (count(out, re) > count(src, re)) hits.push(name);
  }
  return hits;
}

/**
 * Refuse a long-form field write whose body will not render in the work-item form.
 *
 * This lives in the lib, not in the CLI, on purpose. A one-off script that calls
 * createWorkItem() or setField() directly never touches the CLI, so every
 * CLI-side guard (`--verify`) is bypassed and raw markdown lands in a long-form
 * field with asterisks and pipe rows visible on the board. A guard that only
 * exists one layer above the API is a guard that scripts skip.
 *
 * Only multi-line string values are inspected — a one-line `set-field Custom.Status
 * "Open"` is never a formatting question. Callers that really mean it pass
 * { force: true }.
 */
function assertRenderableFieldValue(field, value, { force = false } = {}) {
  if (force) return;
  if (typeof value !== 'string' || !value.includes('\n')) return;
  const hits = findForbiddenMarkup(value);
  if (!hits.length) return;
  const detail = hits.map((h) => `  - ${h.name}: ${h.fix}`).join('\n');
  throw new Error(
    `Refusing to write "${field}": the body carries markup the work-item form will not render.\n${detail}\n` +
    'Convert it first — markdownToFieldHtml(md) in lib/workitem.js, or `wi set-field … --from-markdown`.\n' +
    'Pass --force (CLI) or { force: true } (lib) if you have decided the body is right as-is.'
  );
}

const PIPE_MARKER = '[[[PIPE]]]';
const CELL_STYLE = 'border:1px solid #ccc;padding:6px';

// A list item: indentation, then "- " or "1. ". The indentation decides the nesting level.
const LIST_ITEM = /^(\s*)(-|\d+\.) (.*)$/;

// A tab counts as four columns, so a tab-indented item nests like a four-space one.
function indentWidth(ws) {
  return ws.replace(/\t/g, '    ').length;
}

// Renders a list tree built by the block scan. A nested list is written on the same line
// as its parent's text, so every output line still ends in '>' and the comment profile's
// newline-to-<br/> pass cannot slip a break between an item and its sub-list. A list with
// no nesting comes out exactly as the flat renderer wrote it.
function renderList(list) {
  const items = list.items.map((it) => `<li>${it.text}${it.children.map(renderList).join('\n')}</li>`);
  const open = list.type === 'ol' && list.start > 1 ? `<ol start="${list.start}">` : `<${list.type}>`;
  return [open, ...items, `</${list.type}>`].join('\n');
}

// A table line starts with '|' — requiring the leading pipe keeps prose that merely
// contains one from being read as a row. Outer-pipe-less GFM tables are not supported.
function isTableRow(line) {
  return typeof line === 'string' && /^\s*\|.*\|\s*$/.test(line);
}

// The |---|:--:|---:| row under the header; also carries per-column alignment.
function isTableDelimiter(line) {
  if (!isTableRow(line)) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)          // a cell may escape a literal pipe as \|
    .map((c) => c.trim().replace(/\\\|/g, '|'));
}

function cellAlign(delimiter) {
  const left = delimiter.startsWith(':');
  const right = delimiter.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  return 'left';
}

// Inline styles, not classes: Azure DevOps renders comment/field HTML without any
// stylesheet of ours, so an unstyled <table> comes out as borderless run-together text.
function renderTable(header, aligns, rows) {
  const cell = (tag, content, i) =>
    `<${tag} style="${CELL_STYLE};text-align:${aligns[i] || 'left'}">${content}</${tag}>`;

  const head = `<tr style="background-color:#f5f5f5">${header.map((c, i) => cell('th', c, i)).join('')}</tr>`;
  const body = rows.map((r) => `<tr>${r.map((c, i) => cell('td', c, i)).join('')}</tr>`).join('\n');

  // No blank line may appear inside the block: the paragraph pass splits on \n{2,}
  // and would tear a header-only table in half.
  return [
    '<table style="border-collapse:collapse;width:100%">',
    '<thead>',
    head,
    '</thead>',
    '<tbody>',
    body,
    '</tbody>',
    '</table>',
  ].filter((part) => part !== '').join('\n');
}

// Field profile: a table becomes a <ul>, one <li> per row. The form strips the inline
// styles that make a <table> readable, so a styled table degrades to run-together text —
// a list degrades to a list. Nothing is dropped: the first cell becomes the row's label
// and every other cell is emitted as "<column header>: <value>" on its own line.
//
// Callers get no say in the shape because the shape is the point: a table that cannot
// survive the form is better authored as the list it degrades into.
function renderTableAsList(header, rows, boldTag = 'b') {
  const b = (s) => `<${boldTag}>${s}</${boldTag}>`;
  const label = (cell) => (header[0] ? `${header[0]}: ${cell}` : cell);

  // Header-only table: no rows to hang the columns off, so keep the header as a line.
  if (!rows.length) return `<p>${b(header.filter(Boolean).join(' · '))}</p>`;

  const items = rows.map((row) => {
    const lines = [b(label(row[0] || ''))];
    for (let i = 1; i < Math.max(row.length, header.length); i++) {
      const value = (row[i] || '').trim();
      if (!value) continue;
      lines.push(header[i] ? `${b(header[i])}: ${value}` : value);
    }
    return `<li>${lines.join('<br/>')}</li>`;
  });

  return ['<ul>', ...items, '</ul>'].join('\n');
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * GET /workItems/{id}
 * $expand=all includes relations, links, and attachments.
 */
async function getWorkItem({ config, org, project, id }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  return request(
    `${base}/${proj}/_apis/wit/workItems/${id}?$expand=all&api-version=${API}`,
    { pat: config.pat }
  );
}

/**
 * Search work items via WIQL, then hydrate the matching ids with the requested
 * fields. WIQL only returns ids, so we batch-fetch fields in chunks of 200
 * (the API's workitemsbatch page-size limit). Returns the raw work item objects
 * ({ id, fields, ... }).
 *
 * - wiql: a full WIQL query string (SELECT [System.Id] FROM WorkItems WHERE ...).
 * - fields: array of field reference names to hydrate (default: id/title/state/type).
 */
async function searchWorkItems({ config, org, project, wiql, fields }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  const wiqlRes = await request(
    `${base}/${proj}/_apis/wit/wiql?api-version=${API}`,
    { method: 'POST', pat: config.pat, body: { query: wiql } }
  );
  const ids = (wiqlRes.workItems || []).map((w) => w.id);
  if (!ids.length) return [];

  const fieldList = (fields && fields.length)
    ? fields
    : ['System.Id', 'System.Title', 'System.State', 'System.WorkItemType'];

  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const batch = await request(
      `${base}/_apis/wit/workitemsbatch?api-version=${API}`,
      { method: 'POST', pat: config.pat, body: { ids: chunk, fields: fieldList } }
    );
    out.push(...(batch.value || []));
  }
  return out;
}

/**
 * GET comments on a work item (uses wit/workItems/{id}/comments endpoint).
 */
async function getComments({ config, org, project, id }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  return request(
    `${base}/${proj}/_apis/wit/workItems/${id}/comments?api-version=${API}-preview.3`,
    { pat: config.pat }
  );
}

// Azure stores at most this many characters of comment HTML. Past it the body is not
// rejected: the oversized attribute is dropped and the rest is saved, so an inline image
// silently becomes <img alt="..."> with no src. Measured on a live item (2026-09-23): a body of
// 65,461 chars kept its data: URI, 65,596 lost it.
const COMMENT_MAX_CHARS = 65536;

/**
 * Refuse a comment body Azure would silently truncate. A loud failure here beats a comment
 * that looks posted and lost its picture.
 */
function assertCommentLength(html) {
  const n = String(html || '').length;
  if (n <= COMMENT_MAX_CHARS) return;
  throw new Error(
    `Comment body is ${n} characters; Azure keeps at most ${COMMENT_MAX_CHARS} and drops the excess `
    + `WITHOUT failing — an inline image comes back as <img> with no src.\n`
    + `Shrink it: crop or palette-reduce an embedded image (a data: URI costs 4/3 of the file), `
    + `or attach the file with "wi attach" and name it in the text instead.`
  );
}

/**
 * Rewrite `![alt](./shot.png)` to `![alt](data:image/png;base64,...)`, reading the file
 * from disk. Remote and data: references are left alone.
 *
 * The default for a Markdown comment body. An attachment url works in a comment too
 * (`wi comment --attach-images`; measured 2026-12-02 with the project name, the project GUID
 * and no project segment, api 7.1-preview.3 and .4 — an older note here said it answered
 * HTTP 400, which came from posting through the wrong project). Base64 costs 4/3 of the file
 * against the 65,536-character comment cap, so a few screenshots need --attach-images.
 * (A long-form FIELD takes the attachment url; base64 usually blows its length limit.)
 *
 * Relative paths resolve against `baseDir`, which callers set to the directory of the
 * body file, so a markdown file can sit next to its screenshots.
 */
function embedLocalImages(md, { baseDir = process.cwd() } = {}) {
  const embedded = [];
  const markdown = String(md == null ? '' : md).replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, ref) => {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)) return match; // http:, https:, data:, anything with a scheme
    const file = path.isAbsolute(ref) ? ref : path.resolve(baseDir, ref);
    const ext = path.extname(file).toLowerCase();
    const mime = IMAGE_MIME[ext];
    if (!mime) {
      throw new Error(`Image "${ref}" is not an embeddable type. Known: ${Object.keys(IMAGE_MIME).join(', ')}.`);
    }
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch (e) {
      throw new Error(`Could not read image "${ref}" (resolved to ${file}): ${e.message}`);
    }
    if (!buf.length) throw new Error(`Image "${ref}" is empty.`);
    const b64 = buf.toString('base64');
    embedded.push({ ref, file, bytes: buf.length, base64: b64.length });
    return `![${alt}](data:${mime};base64,${b64})`;
  });
  return { markdown, embedded };
}

/**
 * GET one comment by id.
 */
async function getComment({ config, org, project, id, commentId }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  return request(
    `${base}/${proj}/_apis/wit/workItems/${id}/comments/${commentId}?api-version=${API}-preview.3`,
    { pat: config.pat }
  );
}

/**
 * Plain-text fingerprint of a comment body, used to answer "did my write land?".
 * A byte comparison never matches: Azure rewrites attachment urls inside the HTML it
 * stores (the project guid is replaced), so tags and entities are dropped first.
 */
function commentFingerprint(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-zA-Z#0-9]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * Find a comment matching `html` that was created after `sinceMs`.
 * Only meaningful right after a failed POST — see addComment.
 */
async function findLandedComment({ config, org, project, id, html, sinceMs }) {
  const wanted = commentFingerprint(html);
  if (!wanted) return null;
  const res = await getComments({ config, org, project, id });
  return (res.comments || []).find((c) => {
    if (c.isDeleted) return false;
    const created = Date.parse(c.createdDate || c.modifiedDate || '');
    if (Number.isFinite(created) && created < sinceMs) return false;
    return commentFingerprint(c.text) === wanted;
  }) || null;
}

/**
 * POST a comment to a work item. Azure DevOps renders HTML; plain markdown is
 * converted to HTML so tags and line breaks do not show literally.
 *
 * Azure can fail this call *after* storing the comment — a body carrying an <img> answers
 * HTTP 400 "Sequence contains no elements" and the comment is on the item anyway. A caller
 * that believes the error and retries posts the same comment twice (seen twice in
 * a row on a live item). So a failure is re-checked against the item and the error says whether it landed.
 */
async function addComment({ config, org, project, id, text, mentions, format = 'auto' }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  const html = applyMentions(markdownToHtml(text, { format }), mentions);
  assertCommentLength(html);
  const sinceMs = Date.now() - 60000; // tolerate clock skew against Azure
  try {
    return await request(
      `${base}/${proj}/_apis/wit/workItems/${id}/comments?api-version=${API}-preview.3`,
      { method: 'POST', pat: config.pat, body: { text: html } }
    );
  } catch (err) {
    const landed = await findLandedComment({ config, org, project, id, html, sinceMs }).catch(() => null);
    if (landed) {
      err.landedCommentId = landed.id;
      err.message += `\n\nThe comment WAS stored anyway (id ${landed.id}) — Azure failed after writing it.`
        + `\nDo NOT retry, that posts a duplicate. Edit it with`
        + ` "wi edit-comment ${id} ${landed.id} --body-file <path>"`
        + ` or remove it with "wi delete-comment ${id} ${landed.id} --yes".`;
    }
    throw err;
  }
}

/**
 * PATCH an existing work-item comment in place. Same HTML conversion as addComment,
 * and the same after-the-fact check: the edit can be applied and still answer an error.
 */
async function editComment({ config, org, project, id, commentId, text, mentions, format = 'auto' }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  const html = applyMentions(markdownToHtml(text, { format }), mentions);
  assertCommentLength(html);
  try {
    return await request(
      `${base}/${proj}/_apis/wit/workItems/${id}/comments/${commentId}?api-version=${API}-preview.3`,
      { method: 'PATCH', pat: config.pat, body: { text: html } }
    );
  } catch (err) {
    const current = await getComment({ config, org, project, id, commentId }).catch(() => null);
    if (current && commentFingerprint(current.text) === commentFingerprint(html)) {
      err.landedCommentId = commentId;
      err.message += `\n\nThe edit WAS applied anyway — comment ${commentId} already holds the new text.`
        + `\nDo NOT retry.`;
    }
    throw err;
  }
}

/**
 * Resolve `--mention` specs (creator, assignee, email or name) to identities.
 * Roles come from the item's own identity fields; anything else is looked up in the
 * organization's identities (vssps), which must return exactly one active match.
 */
async function resolveCommentMentions({ config, org, project, id, specs }) {
  if (!specs || !specs.length) return [];
  const orgName = org || config.org;
  const vssps = String(config.baseUrl).replace('://dev.azure.com', '://vssps.dev.azure.com');
  return resolveMentions(specs, {
    fetchFields: async () => (await getWorkItem({ config, org, project, id })).fields || {},
    searchIdentities: async (term) => {
      const res = await request(
        `${vssps}/${orgName}/_apis/identities?searchFilter=General&filterValue=${encodeURIComponent(term)}`
          + `&queryMembership=None&api-version=${API}`,
        { pat: config.pat }
      );
      return res.value || [];
    },
  });
}

/**
 * DELETE a work-item comment. Azure does a soft-delete (the comment is marked
 * isDeleted and its text cleared); the comment id is freed from the thread view.
 * Returns {} on success (the API responds with an empty body).
 */
async function deleteComment({ config, org, project, id, commentId }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  return request(
    `${base}/${proj}/_apis/wit/workItems/${id}/comments/${commentId}?api-version=${API}-preview.3`,
    { method: 'DELETE', pat: config.pat }
  );
}

/**
 * List attachments on a work item.
 * Relations with rel === "AttachedFile" are the attachments.
 */
async function listAttachments({ config, org, project, id }) {
  const wi = await getWorkItem({ config, org, project, id });
  return listAttachmentsFromRelations(wi.relations || []);
}

/** Pure: the attachments in a relations array, in the order `wi attachments` numbers them. */
function listAttachmentsFromRelations(relations = []) {
  return relations
    .filter((r) => r.rel === 'AttachedFile')
    .map((r) => ({
      name: r.attributes?.name || 'unknown',
      url: r.url,
      comment: r.attributes?.comment || '',
      size: typeof r.attributes?.resourceSize === 'number' ? r.attributes.resourceSize : null,
    }));
}

// ── Local images in a long-form field ────────────────────────────────────────
// A field shows an <img> whose src is an attachment url of the item (a comment takes the
// same url with --attach-images, or base64 by default; see embedLocalImages). A src that points at a file on
// this machine is stored as written and renders as a broken picture with no error, so
// `wi set-field --attach-images` uploads the file, links it to the item, and swaps the
// src for the url.

const FIELD_IMG_SRC = /<img\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1/gi;

function decodeHtmlAttribute(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Pure: the <img> tags of an HTML field body whose src is a local file — relative to
 * `baseDir` (the body file's folder) or absolute. Urls with a scheme (https:, data:)
 * and protocol-relative ones are left out; a Windows drive ("D:\x.png") is local.
 * Returns [{ start, end, ref, file }], where [start, end) is the src value in the text.
 */
function findLocalFieldImages(html, { baseDir = process.cwd() } = {}) {
  const text = String(html == null ? '' : html);
  const refs = [];
  let m;
  FIELD_IMG_SRC.lastIndex = 0;
  while ((m = FIELD_IMG_SRC.exec(text))) {
    let ref = decodeHtmlAttribute(m[2]).trim();
    try { ref = decodeURIComponent(ref); } catch { /* a literal % stays as written */ }
    if (!ref) continue;
    const isDrive = /^[a-zA-Z]:[\\/]/.test(ref);
    if (!isDrive && (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref) || ref.startsWith('//'))) continue;
    const end = m.index + m[0].length - 1; // the closing quote
    refs.push({ start: end - m[2].length, end, ref, file: path.isAbsolute(ref) ? ref : path.resolve(baseDir, ref) });
  }
  return refs;
}

/** Pure: replace each src value found by findLocalFieldImages with urlFor(ref), escaped. */
function rewriteFieldImageSources(html, refs, urlFor) {
  const text = String(html == null ? '' : html);
  let out = '';
  let at = 0;
  for (const r of [...refs].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, r.start) + escapeHtml(urlFor(r));
    at = r.end;
  }
  return out + text.slice(at);
}

/**
 * Pure: what to do with a field image named `name` of `size` bytes, given the item's
 * attachments (from listAttachmentsFromRelations).
 *   upload   — no attachment has that name.
 *   compare  — same name, and the size matches or is unknown: the caller downloads each
 *              candidate and reuses the one with identical bytes. That is what makes a
 *              re-run idempotent instead of piling up copies.
 *   conflict — same name, different size: a different picture. Reusing it would show the
 *              old one; uploading would leave two attachments with one name.
 */
function classifyFieldImage({ name, size, existing = [] }) {
  const key = String(name).toLowerCase();
  const same = existing.filter((a) => String(a.name).toLowerCase() === key);
  if (!same.length) return { action: 'upload' };
  const candidates = same.filter((a) => a.size == null || a.size === size);
  if (candidates.length) return { action: 'compare', candidates };
  return {
    action: 'conflict',
    message: `The work item already has an attachment named "${name}" with different content `
      + `(${same[0].size} bytes; the file has ${size}). Rename the file, or remove the old one with \`wi detach\`.`,
  };
}

// Azure DevOps Services caps a work item attachment at 60 MB and an item at 100
// attachments; neither is raisable. (The 130 MB in the REST reference is the
// chunked-upload threshold, not the cap — it is only reachable on an on-prem
// Server whose max size was raised, where the default is 4 MB.) Refusing here with
// the real number beats spending the upload on a rejection that explains nothing.
const ATTACHMENT_MAX_BYTES = 60 * 1024 * 1024;
const ATTACHMENTS_PER_ITEM = 100;

/**
 * Pure: the upload URL for an attachment blob.
 *
 * `fileName` is what the work item will show, so it has to survive encoding —
 * spaces, accents and "#" all appear in real report names and all break a naive
 * concatenation. The project segment is optional: the org-level endpoint accepts
 * the upload, which lets a caller attach without knowing the project.
 */
/**
 * The url to put in an <img src> so the picture shows inside a comment or a field.
 *
 * Azure answers an upload with the project as a GUID, and that single form is the one it
 * refuses inside a comment body: the call returns HTTP 400 (`Sequence contains no elements`,
 * or `TF401349`) after storing the comment. The very same attachment referenced with the
 * project NAME — or with no project segment at all — is accepted and rendered. Measured on
 * a live work item, 2026-09-23, across api-versions 7.0-preview.3 and 7.1-preview.4 and both values of
 * the `format` query parameter.
 *
 * Fields accept either form; comments do not, so this is what both should use.
 */
function attachmentEmbedUrl({ url, org, project, baseUrl, fileName }) {
  const m = String(url || '').match(/\/_apis\/wit\/attachments\/([0-9a-fA-F-]{36})/);
  if (!m) return url;
  const base = baseUrl || (org ? `https://dev.azure.com/${encodeURIComponent(org)}` : null);
  if (!base || !project) return url;
  const name = fileName || (String(url).match(/[?&]fileName=([^&]+)/) || [])[1];
  const qs = name ? `?fileName=${encodeURIComponent(decodeURIComponent(name))}` : '';
  return `${base}/${encodeURIComponent(project)}/_apis/wit/attachments/${m[1]}${qs}`;
}

function attachmentUploadUrl({ base, project, fileName, apiVersion = API }) {
  const projSeg = project ? `/${encodeURIComponent(project)}` : '';
  return `${base}${projSeg}/_apis/wit/attachments`
    + `?fileName=${encodeURIComponent(fileName)}`
    + `&api-version=${apiVersion}`;
}

/**
 * Pure: the JSON-Patch relation that links an uploaded blob to a work item.
 * Without this second step the blob exists but no work item references it, and
 * Azure garbage-collects it — the upload alone is not an attachment.
 */
function attachmentRelation({ url: blobUrl, name, comment }) {
  const attributes = { name };
  if (comment) attributes.comment = comment;
  return { rel: 'AttachedFile', url: blobUrl, attributes };
}

/**
 * Pure: reject an upload that cannot work, before spending the bytes.
 * Returns { ok } or { ok: false, reason, message }.
 */
function checkAttachment({ fileName, size, existingNames = [], allowDuplicate = false }) {
  if (!fileName) {
    return { ok: false, reason: 'no-name', message: 'An attachment needs a file name.' };
  }
  // Explicit, because both numeric checks below pass on undefined: `undefined === 0`
  // and `undefined > MAX` are each false, so a missing size would sail through the
  // one guard that exists to stop a bad upload.
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    return {
      ok: false,
      reason: 'no-size',
      message: `Cannot check "${fileName}": size is ${JSON.stringify(size)}, not a byte count.`,
    };
  }
  if (size === 0) {
    return {
      ok: false,
      reason: 'empty',
      message: `"${fileName}" is 0 bytes. Azure stores it and the work item shows an attachment that downloads as nothing.`,
    };
  }
  if (size > ATTACHMENT_MAX_BYTES) {
    return {
      ok: false,
      reason: 'too-large',
      message: `"${fileName}" is ${(size / 1024 / 1024).toFixed(1)} MB; Azure DevOps Services rejects a work `
        + `item attachment over ${ATTACHMENT_MAX_BYTES / 1024 / 1024} MB, and the limit is not raisable. `
        + 'Compress or split the file.',
    };
  }
  if (existingNames.length >= ATTACHMENTS_PER_ITEM) {
    return {
      ok: false,
      reason: 'item-full',
      message: `This work item already has ${existingNames.length} attachments; Azure allows `
        + `${ATTACHMENTS_PER_ITEM}. Remove one with \`wi detach\` before attaching another.`,
    };
  }
  // Azure accepts a duplicate name without complaint, and then `wi download <name>`
  // silently resolves to whichever copy comes first in the relations array.
  if (!allowDuplicate && existingNames.includes(fileName)) {
    return {
      ok: false,
      reason: 'duplicate',
      message: `This work item already has an attachment named "${fileName}". Azure would keep both, `
        + 'and `wi download <name>` could not tell them apart. Rename with --name, or pass --allow-duplicate.',
    };
  }
  return { ok: true };
}

/**
 * Pure: the AttachedFile relation a `wi detach` selector names.
 *
 * `selector` is the 1-based index `wi attachments` prints, or an exact file name —
 * the same rule as `wi download`, minus the default: a removal always names its
 * target, even on an item with a single attachment.
 *
 * Returns { ok, index, relationIndex, attachment } or { ok: false, reason, message }.
 * `index` is the attachment's position among attachments; `relationIndex` is its
 * position in item.relations, which is what the PATCH removes. They differ as soon
 * as the item has any other link.
 */
function findAttachmentRelation({ relations = [], selector }) {
  const listed = listAttachmentsFromRelations(relations);
  const relationIndexes = relations.map((r, i) => (r.rel === 'AttachedFile' ? i : -1)).filter((i) => i >= 0);
  const attached = listed.map((attachment, i) => ({ relationIndex: relationIndexes[i], attachment }));

  if (!attached.length) {
    return { ok: false, reason: 'none', message: 'This work item has no attachments.' };
  }
  const sel = (selector === undefined || selector === null || selector === true) ? '' : String(selector);
  if (!sel) {
    return {
      ok: false,
      reason: 'no-selector',
      message: 'Name the attachment to remove: its 1-based index from `wi attachments`, or its exact file name.',
    };
  }

  let match;
  if (/^\d+$/.test(sel)) {
    const idx = parseInt(sel, 10) - 1;
    if (idx < 0 || idx >= attached.length) {
      return { ok: false, reason: 'out-of-range', message: `Index ${sel} is out of range. Valid: 1–${attached.length}.` };
    }
    match = attached[idx];
  } else {
    const named = attached.filter((a) => a.attachment.name === sel);
    if (!named.length) {
      return { ok: false, reason: 'not-found', message: `No attachment named "${sel}".` };
    }
    // `wi attach --allow-duplicate` makes this reachable. Removing the first copy would
    // be a guess about which one the caller meant.
    if (named.length > 1) {
      const indexes = named.map((a) => attached.indexOf(a) + 1).join(', ');
      return {
        ok: false,
        reason: 'ambiguous',
        message: `${named.length} attachments are named "${sel}" (indexes ${indexes}). Pass the index instead.`,
      };
    }
    match = named[0];
  }
  return { ok: true, index: attached.indexOf(match) + 1, ...match };
}

/**
 * Pure: fields whose HTML points at the attachment, e.g. an <img> pasted into a
 * description. Removing the link can stop that picture from showing, and nothing on
 * the form says so. Comments are not scanned — they are not part of the work item.
 */
function fieldsReferencingAttachment({ fields = {}, url }) {
  const m = /\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(url || '');
  if (!m) return [];
  const blobId = m[1].toLowerCase();
  return Object.keys(fields).filter((ref) => typeof fields[ref] === 'string' && fields[ref].toLowerCase().includes(blobId));
}

/**
 * Pure: the PATCH that removes one relation, pinned to the revision it was read at.
 *
 * A relation is removed by position, and positions shift when anyone adds or removes a
 * link. Without the `test`, a write that lands between the read and the PATCH would
 * make this remove a different relation and report success. With it, Azure rejects
 * the whole patch — which also makes a retried PATCH safe: the replay fails the test
 * instead of removing the next relation down.
 */
function detachOps({ rev, relationIndex }) {
  if (!Number.isInteger(rev)) throw new Error(`detachOps needs the revision the item was read at, got ${JSON.stringify(rev)}.`);
  if (!Number.isInteger(relationIndex) || relationIndex < 0) {
    throw new Error(`detachOps needs a relation index, got ${JSON.stringify(relationIndex)}.`);
  }
  return [
    { op: 'test', path: '/rev', value: rev },
    { op: 'remove', path: `/relations/${relationIndex}` },
  ];
}

/**
 * Remove one attachment link from a work item. Returns { rev, remaining } where
 * remaining is the attachment count after the write (null when Azure omits relations).
 *
 * Only the link goes. The file stays in the item's history and at its url, so this
 * does not retract something that should never have been published.
 */
async function detachAttachment({ config, org, project, id, rev, relationIndex }) {
  const ops = detachOps({ rev, relationIndex });
  let updated;
  try {
    updated = await updateWorkItem({ config, org, project, id, ops });
  } catch (err) {
    err.message = `Nothing was removed from #${id}: a JSON patch is all or nothing. If the item changed `
      + `after rev ${rev} was read, read it again and repeat.\n${err.message}`;
    throw err;
  }
  const remaining = Array.isArray(updated.relations)
    ? updated.relations.filter((r) => r.rel === 'AttachedFile').length
    : null;
  return { rev: updated.rev, remaining };
}

/**
 * Delete an attachment's file for good: its url stops serving it, the item's history
 * included. Only the 7.2-preview route takes the DELETE (measured 14/12/2026: 7.1-preview.4
 * answers 404 on the project route and 400 on the org route). The file is read back after,
 * so `served: true` means the delete did not take.
 */
const PURGE_API = '7.2-preview.4';
async function purgeAttachment({ config, org, project, url }) {
  const m = String(url || '').match(/\/_apis\/wit\/attachments\/([0-9a-fA-F-]{36})/);
  if (!m) throw new Error(`Not an attachment url: ${url}`);
  if (!project) throw new Error('purgeAttachment needs the work item\'s project.');
  const blob = `${buildBase(config, org)}/${encodeURIComponent(project)}/_apis/wit/attachments/${m[1]}`;
  await request(`${blob}?api-version=${PURGE_API}`, { method: 'DELETE', pat: config.pat });
  try {
    await request(`${blob}?api-version=${API}`, { pat: config.pat, noRetryStatus: [404], returnResponse: true });
    return { id: m[1], served: true };
  } catch (err) {
    if (err.statusCode === 404) return { id: m[1], served: false };
    throw err;
  }
}

/**
 * Upload a file's bytes and return the blob { id, url }.
 * The blob is not attached to anything yet — see attachFile.
 */
// NOTE: request() retries POSTs on 429/5xx/409 and on transient network errors, and
// this POST is NOT idempotent — each replay mints a new blob. That is bounded: only
// the blob returned by the last attempt gets linked, and the rest are unreferenced
// and collected. The cost is re-sending the body, which matters on a large file over
// a flaky link; set AZURE_MAX_RETRIES=0 if that is the situation.
async function uploadAttachment({ config, org, project, fileName, buffer }) {
  const target = attachmentUploadUrl({ base: buildBase(config, org), project, fileName });
  return request(target, {
    method: 'POST',
    pat: config.pat,
    body: buffer,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

/**
 * Attach a file to a work item: upload the bytes, then link the blob.
 * Returns { id, url, name, relations } where relations is the updated count.
 */
async function attachFile({ config, org, project, id, fileName, buffer, comment }) {
  // The intrinsic guards run here, not only in the CLI, so a script calling the
  // library gets them too. The duplicate-name and item-full checks need the item's
  // current relations, so they stay with the caller that already fetched them.
  //
  // The type check is part of the guard, not paranoia: a string body takes the JSON
  // branch in api.js and lands as a quoted, escape-mangled attachment, and
  // `'ação'.length` is characters, so the size guard would not even catch it.
  if (!Buffer.isBuffer(buffer)) {
    throw new Error(`attachFile needs a Buffer, got ${buffer === null ? 'null' : typeof buffer}. `
      + 'Read the file with fs.readFileSync(path) — with no encoding argument.');
  }
  const check = checkAttachment({ fileName, size: buffer.length });
  if (!check.ok) throw new Error(check.message);

  const blob = await uploadAttachment({ config, org, project, fileName, buffer });

  let updated;
  try {
    updated = await updateWorkItem({
      config,
      org,
      project,
      id,
      ops: [{ op: 'add', path: '/relations/-', value: attachmentRelation({ url: blob.url, name: fileName, comment }) }],
    });
  } catch (err) {
    // The bytes are already in Azure but nothing points at them. Say so: otherwise
    // the caller reads a work-item error and assumes the upload never happened.
    // Retrying is safe — the item has no relation yet, and the orphan blob is
    // unreferenced, so Azure collects it.
    err.message = `The file uploaded but linking it to #${id} failed, so the work item has NO `
      + `attachment. The orphan blob is ${blob.url} — unreferenced, so Azure collects it. `
      + `Retrying is safe.\n${err.message}`;
    throw err;
  }

  // The PATCH response carries relations in practice, but it is requested without
  // $expand, so treat a missing array as "unknown" rather than reporting 0 links on
  // a link that just succeeded.
  const relations = Array.isArray(updated.relations) ? updated.relations.length : null;
  return { id: blob.id, url: blob.url, name: fileName, relations };
}

/**
 * Download an attachment by its REST URL. Returns { buffer, fileName, contentType }.
 */
async function downloadAttachment({ config, url: attachUrl }) {
  const result = await requestBinary(attachUrl, { pat: config.pat });
  const cd = result.headers['content-disposition'] || '';
  const match = cd.match(/filename[^;=\n]*=(['"]?)([^'";\n]+)\1/);
  const fileName = match ? match[2] : 'attachment';
  return { buffer: result.buffer, fileName, contentType: result.headers['content-type'] };
}

/**
 * Normalize a work item's relations into { rel, kind, target, ... } rows.
 * ArtifactLink URLs are vstfs:/// URIs whose id is ONE percent-encoded
 * segment (project%2Frepo%2Fid), so the decode must happen before the split —
 * otherwise every PR/commit link comes back as an opaque string.
 */
function normalizeRelation(r) {
  const rel = r.rel || '';
  const name = (r.attributes && r.attributes.name) || '';
  const comment = (r.attributes && r.attributes.comment) || '';

  if (rel === 'AttachedFile') return { rel, kind: 'attachment', target: name || r.url, name: comment };
  if (rel === 'Hyperlink') return { rel, kind: 'hyperlink', target: r.url, name: comment };

  if (rel === 'ArtifactLink') {
    const m = String(r.url || '').match(/^vstfs:\/\/\/([^/]+)\/([^/]+)\/(.+)$/);
    if (m) {
      const tool = m[1];
      const type = m[2];
      const parts = decodeURIComponent(m[3]).split('/');
      if (tool === 'Git' && type === 'PullRequestId') {
        return { rel, kind: 'pr', target: parts[2], repoId: parts[1], projectId: parts[0], name };
      }
      if (tool === 'Git' && type === 'Commit') {
        return { rel, kind: 'commit', target: parts[2], repoId: parts[1], projectId: parts[0], name };
      }
      if (tool === 'Git' && type === 'Ref') {
        // branch refs carry a GB prefix on the branch name; the name itself may contain slashes
        return { rel, kind: 'branch', target: parts.slice(2).join('/').replace(/^GB/, ''), repoId: parts[1], projectId: parts[0], name };
      }
      if (tool === 'Build' && type === 'Build') return { rel, kind: 'build', target: parts[0], name };
      return { rel, kind: 'artifact', target: decodeURIComponent(m[3]), name: name || tool + '/' + type };
    }
    return { rel, kind: 'artifact', target: r.url, name };
  }

  const kinds = {
    'System.LinkTypes.Hierarchy-Forward': 'child',
    'System.LinkTypes.Hierarchy-Reverse': 'parent',
    'System.LinkTypes.Related': 'related',
    'System.LinkTypes.Duplicate-Forward': 'duplicate',
    'System.LinkTypes.Duplicate-Reverse': 'duplicate-of',
    'System.LinkTypes.Dependency-Forward': 'successor',
    'System.LinkTypes.Dependency-Reverse': 'predecessor',
  };
  const wiMatch = String(r.url || '').match(/\/workItems\/(\d+)$/i);
  return { rel, kind: kinds[rel] || rel || 'unknown', target: wiMatch ? wiMatch[1] : r.url, name };
}

function normalizeRelations(workItem) {
  return ((workItem && workItem.relations) || []).map(normalizeRelation);
}

/**
 * Batch-fetch relations for many ids (200 per call — the workitemsbatch page
 * limit). errorPolicy 'omit' skips deleted/foreign ids instead of failing the
 * whole chunk. Returns raw work item objects ({ id, relations, ... }).
 */
async function getWorkItemsRelationsBatch({ config, org, project, ids }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const batch = await request(
      `${base}/${proj}/_apis/wit/workitemsbatch?api-version=${API}`,
      { method: 'POST', pat: config.pat, body: { ids: chunk, $expand: 'relations', errorPolicy: 'omit' } }
    );
    out.push(...(batch.value || []));
  }
  return out;
}

/**
 * Update work item fields via PATCH /workItems/{id}.
 * ops is an array of { op, path, value } JSON Patch operations.
 */
/**
 * Ask Azure whether an update WOULD be accepted, without writing it.
 *
 * This exists because a state transition can be gated on a field whose own
 * definition reports `alwaysRequired: false` — the requirement is a transition
 * rule, not a field flag, so inspecting the field metadata does not predict the
 * failure. `validateOnly=true` runs the real rule engine and changes nothing.
 */
async function validateUpdate({ config, org, project, id, ops }) {
  const base = buildBase(config, org);
  const projSeg = project ? `/${encodeURIComponent(project)}` : '';
  return request(
    `${base}${projSeg}/_apis/wit/workItems/${id}?validateOnly=true&api-version=${API}`,
    {
      method: 'PATCH',
      pat: config.pat,
      body: ops,
      headers: { 'Content-Type': 'application/json-patch+json' },
    }
  );
}

/** One field's definition for a work item type, with its picklist values. */
async function getFieldDefinition({ config, org, project, type, field }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  return request(
    `${base}/${proj}/_apis/wit/workitemtypes/${encodeURIComponent(type)}/fields/`
    + `${encodeURIComponent(field)}?$expand=allowedValues&api-version=${API}`,
    { pat: config.pat }
  );
}

/** Every field reference name a work item type declares, in one call. */
async function getTypeFields({ config, org, project, type }) {
  const base = buildBase(config, org);
  const data = await request(
    `${base}/${encodeURIComponent(project)}/_apis/wit/workitemtypes/${encodeURIComponent(type)}/fields?api-version=${API}`,
    { pat: config.pat }
  );
  return (data && data.value || []).map((f) => f.referenceName).filter(Boolean);
}

/**
 * Pull the offending field reference names out of an Azure rule-validation error.
 * Pure — hand it the thrown error's message, which carries the raw response body.
 *
 * Azure reports these as TF401320 with the field names embedded in prose, so this
 * scrapes rather than parses a schema. Returns [] when nothing recognisable is
 * found; the caller must still show the original error.
 */
function parseRuleValidationErrors(message) {
  const text = String(message || '');
  const refs = new Set();
  // Explicit reference names: Custom.Foo, Microsoft.VSTS.X.Y, System.Z
  // Each dotted segment is matched separately so a sentence-ending period is not
  // swallowed into the reference name ("...f6ce2. Error code" -> "...f6ce2", not "...f6ce2.").
  for (const m of text.matchAll(/\b((?:Custom|System|Microsoft\.VSTS)(?:\.[A-Za-z0-9_-]+)+)/g)) {
    refs.add(m[1]);
  }
  // Quoted display labels, e.g. ... field 'Product Area' is required ...
  // Azure returns these messages in the org's language, so the trailing cue is matched
  // in more than one locale ('não pode' is the pt-BR wording of "cannot be").
  const labels = [];
  for (const m of text.matchAll(/['"]([^'"]{2,60})['"]\s*(?:field|is required|não pode)/gi)) labels.push(m[1]);
  for (const m of text.matchAll(/field\s+['"]([^'"]{2,60})['"]/gi)) labels.push(m[1]);
  return { referenceNames: [...refs], labels: [...new Set(labels)] };
}

/**
 * The structured form of a rule-validation error: one entry per field Azure refused, with its
 * status flags (`invalidEmpty` = required and not sent; `invalidListValue` = not one of the
 * allowed values). Pure — hand it the thrown error's message ("HTTP 400 …" then the body).
 *
 * Azure puts every refused field in `customProperties.RuleValidationErrors`, but the top-level
 * `message` names only the first, so the structured list is preferred. When the body carries
 * no such list, falls back to the reference names parseRuleValidationErrors() scrapes.
 */
function parseRuleValidationDetails(message) {
  const text = String(message || '');
  let body = null;
  const start = text.indexOf('{');
  if (start >= 0) { try { body = JSON.parse(text.slice(start)); } catch { body = null; } }
  const props = body && body.customProperties;
  const list = props && (props.RuleValidationErrors || props.ruleValidationErrors);
  if (Array.isArray(list) && list.length) {
    return list.filter((e) => e && e.fieldReferenceName).map((e) => ({
      ref: e.fieldReferenceName,
      flags: String(e.fieldStatusFlags || '').split(',').map((s) => s.trim()).filter(Boolean),
      message: e.errorMessage || null,
    }));
  }
  return parseRuleValidationErrors(text).referenceNames.map((ref) => ({ ref, flags: [], message: null }));
}

/** Pure: did Azure refuse this field because it was left empty (as opposed to a bad value)? */
function ruleErrorIsMissing(detail) {
  return (detail.flags || []).some((f) => /^invalidEmpty$/i.test(f));
}

// A field reference name: Custom.Module, Microsoft.VSTS.TCM.ReproSteps, Custom.<guid>.
const FIELD_REF = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)+$/;
const isFieldRef = (ref) => FIELD_REF.test(String(ref || ''));

/**
 * Pure: the `--field <Ref>=<value>` list of `wi create` / `create-task(s)` into a field map.
 * Splits at the FIRST `=`, so a value may contain `=`. Returns { fields, errors } — every
 * problem is collected, so one run names all of them. Reference names are case-insensitive in
 * Azure, so the same field twice in different case is a duplicate too.
 */
function parseFieldAssignments(list) {
  const fields = {};
  const errors = [];
  const seen = new Map();
  for (const raw of [].concat(list == null ? [] : list)) {
    if (raw === true) { errors.push('--field needs a value: --field <Ref>=<value>'); continue; }
    const s = String(raw);
    const i = s.indexOf('=');
    if (i < 0) { errors.push(`--field "${s}": no "=" — use --field <Ref>=<value>`); continue; }
    const ref = s.slice(0, i).trim();
    const value = s.slice(i + 1);
    if (!isFieldRef(ref)) { errors.push(`--field "${s}": "${ref}" is not a field reference name (e.g. Custom.Module, Microsoft.VSTS.Common.Priority)`); continue; }
    if (value === '') { errors.push(`--field ${ref}: empty value`); continue; }
    if (seen.has(ref.toLowerCase())) { errors.push(`--field ${ref}: given more than once`); continue; }
    seen.set(ref.toLowerCase(), ref);
    fields[ref] = value;
  }
  return { fields, errors };
}

/**
 * Pure: check a value against a picklist. No list = free text. An exact match passes; a match
 * that differs only in case passes with the list's own spelling (`normalized`), so what is
 * stored is the value the board shows.
 */
function matchAllowedValue(value, allowed) {
  if (!Array.isArray(allowed) || !allowed.length) return { ok: true, value };
  if (allowed.includes(value)) return { ok: true, value };
  const hit = allowed.find((a) => String(a).toLowerCase() === String(value).toLowerCase());
  return hit != null ? { ok: true, value: hit, normalized: true } : { ok: false, value };
}

async function updateWorkItem({ config, org, project, id, ops }) {
  const base = buildBase(config, org);
  // project is optional — the org-level endpoint works for updates, which lets
  // callers (e.g. linking a PR) touch a work item without knowing its project.
  const projSeg = project ? `/${encodeURIComponent(project)}` : '';
  return request(
    `${base}${projSeg}/_apis/wit/workItems/${id}?api-version=${API}`,
    {
      method: 'PATCH',
      pat: config.pat,
      body: ops,
      headers: { 'Content-Type': 'application/json-patch+json' },
    }
  );
}

/**
 * Set a work item's state (System.State), e.g. 'In Progress', 'Done'.
 */
async function setState({ config, org, project, id, state }) {
  return updateWorkItem({ config, org, project, id, ops: [{ op: 'add', path: '/fields/System.State', value: state }] });
}

/**
 * Set an arbitrary field by its reference name (e.g. 'Custom.RootCause',
 * 'Microsoft.VSTS.TCM.ReproSteps'). HTML/markdown fields take their raw string.
 */
async function setField({ config, org, project, id, field, value, force = false }) {
  assertRenderableFieldValue(field, value, { force });
  return updateWorkItem({ config, org, project, id, ops: [{ op: 'add', path: `/fields/${field}`, value }] });
}

/**
 * Map the work item FORM layout (label -> field reference name) for a given
 * work item type. This is how you discover that a UI section like "Root Cause"
 * is backed by, say, Custom.RootCause — empty fields never show up in getWorkItem,
 * so the layout is the reliable source of truth for custom field names.
 *
 * The form is the PROJECT's process, so pass the project the item lives in (its Area
 * path root), not a saved default: two processes can carry the same field and show it
 * in one form and hide it in the other.
 * Returns { witRefName, processName, controls: [{ label, referenceName, controlType,
 * page, group, visible }] } — see flattenFormLayout.
 */
async function getFormLayout({ config, org, project, type }) {
  const base = buildBase(config, org);
  // 1) project -> process template id
  const proj = await request(
    `${base}/_apis/projects/${encodeURIComponent(project)}?includeCapabilities=true&api-version=${API}`,
    { pat: config.pat }
  );
  const processId = proj.capabilities?.processTemplate?.templateTypeId;
  if (!processId) throw new Error('Could not resolve process template for project ' + project);
  // 2) process work item types -> exact ref name for the requested type
  const wits = await request(
    `${base}/_apis/work/processes/${processId}/workItemTypes?api-version=${API}`,
    { pat: config.pat }
  );
  const want = String(type || 'Bug').toLowerCase();
  const witType =
    (wits.value || []).find((w) => (w.name || '').toLowerCase() === want) ||
    (wits.value || []).find((w) => new RegExp(`(^|\\.)${want}$`, 'i').test(w.referenceName || ''));
  if (!witType) throw new Error(`Work item type "${type}" not found in process`);
  // 3) layout -> walk pages/sections/groups/controls
  const layout = await request(
    `${base}/_apis/work/processes/${processId}/workItemTypes/${witType.referenceName}/layout?api-version=${API}`,
    { pat: config.pat }
  );
  return {
    witRefName: witType.referenceName,
    processName: proj.capabilities?.processTemplate?.templateName || '',
    controls: flattenFormLayout(layout),
  };
}

/**
 * Every control of a process form layout, with where it sits and whether the form
 * shows it. A control is shown only when the control, its group and its page are all
 * visible: the process API keeps hidden controls in the layout (an inherited field the
 * process turned off), and a write to one succeeds without any error while nobody can
 * see it on the item. Header controls (`systemControls`: title, state, area...) count
 * as shown unless flagged otherwise.
 */
function flattenFormLayout(layout) {
  const out = [];
  for (const pg of (layout && layout.pages) || []) {
    for (const sec of pg.sections || []) {
      for (const g of sec.groups || []) {
        for (const c of g.controls || []) {
          if (!c.id) continue;
          out.push({
            label: c.label || '',
            referenceName: c.id,
            controlType: c.controlType || '',
            page: pg.label || '',
            group: g.label || '',
            visible: c.visible !== false && g.visible !== false && pg.visible !== false,
          });
        }
      }
    }
  }
  for (const c of (layout && layout.systemControls) || []) {
    if (!c.id) continue;
    out.push({ label: c.label || '', referenceName: c.id, controlType: c.controlType || '', page: '(header)', group: '', visible: c.visible !== false });
  }
  return out;
}

const LONG_FORM_CONTROLS = new Set(['HtmlFieldControl', 'PlainTextControl']);
const LONG_FORM_FIELD_TYPES = new Set(['html', 'plaintext', 'history']);

/** True for a field definition type (from `_apis/wit/fields/<ref>`) that holds long text. */
function isLongFormFieldType(type) {
  return LONG_FORM_FIELD_TYPES.has(String(type || '').toLowerCase());
}

/**
 * Where a field sits on a work item's form, before writing to it:
 *   'visible' — a control shows it;
 *   'hidden'  — the form has it, but no control that shows it (control, group or page hidden);
 *   'absent'  — the form has no control for it at all.
 * `alternatives` lists the long-form fields the form does show, each with the state of its
 * current value ('empty' | 'placeholder' | 'filled'), so a refusal can name where the text
 * should go instead.
 */
function checkFieldOnForm({ field, controls, values = {} }) {
  const want = String(field || '').toLowerCase();
  const all = controls || [];
  const matches = all.filter((c) => String(c.referenceName || '').toLowerCase() === want);
  const seen = new Set();
  const alternatives = [];
  for (const c of all) {
    const ref = String(c.referenceName || '');
    if (!c.visible || !LONG_FORM_CONTROLS.has(c.controlType) || ref.toLowerCase() === want || seen.has(ref)) continue;
    seen.add(ref);
    alternatives.push({ label: c.label || '', referenceName: ref, page: c.page || '', group: c.group || '', state: classifyFieldValue(values[ref]) });
  }
  const shown = matches.find((c) => c.visible);
  if (shown) return { status: 'visible', control: shown, alternatives };
  if (matches.length) return { status: 'hidden', control: matches[0], alternatives };
  return { status: 'absent', control: null, alternatives };
}

/** Field definition from the organization's field catalog: carries the field `type` (html, plainText, string...), which the per-type definition does not. */
async function getOrgFieldDefinition({ config, org, field }) {
  const base = buildBase(config, org);
  return request(`${base}/_apis/wit/fields/${encodeURIComponent(field)}?api-version=${API}`, { pat: config.pat });
}

/**
 * Discover the "content" custom fields of a work item — the long-form,
 * rich-text/plain-text fields that are the intended home for analysis text
 * (e.g. "Root Cause" -> Custom.RootCause), as opposed to a plain comment.
 *
 * Uses the FORM LAYOUT (so empty custom fields are still found) filtered to
 * long-form controls, cross-referenced with the work item's current values to
 * mark each field empty/filled. Single-line strings, dropdowns and the
 * built-in System./Microsoft. fields are excluded — only Custom. rich/plain
 * text controls qualify.
 *
 * Returns [] on any metadata-fetch failure so a transient process-API hiccup
 * never blocks a legitimate comment. Each entry: { label, referenceName,
 * controlType, empty }.
 */
/**
 * Classify a field value as 'empty', 'placeholder' or 'filled'.
 *
 * The middle case is the one that matters: a field holding `.` or `-` is returned
 * by the API, counts as populated everywhere, and reads as answered on the board —
 * but says nothing. Three such fields passed an audit as filled. Treat them as
 * unanswered and say so, rather than silently agreeing with the board.
 */
function classifyFieldValue(value) {
  if (value == null) return 'empty';
  const text = String(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'empty';
  // Punctuation-only, or one of the conventional "nothing to say" tokens. The list spans
  // locales on purpose: whoever typed the placeholder did it in the board's language.
  if (/^[.\-–—_*·•\s]+$/.test(text)) return 'placeholder';
  if (/^(n\/?a|nao|não|none|nenhum[ao]?|sem|tbd|todo|xx+|\?+)$/i.test(text)) return 'placeholder';
  return 'filled';
}

/**
 * Form layout ⋈ current values, so "which fields are blank?" stops being a manual
 * cross-check. The API omits empty fields entirely, which is why `wi fields` alone
 * cannot answer it.
 *
 * Options widen the default narrow view: `onlyCustom: false` includes System./
 * Microsoft. fields, `longFormOnly: false` includes pickers, dates and the rest.
 */
async function getContentFields({ config, org, project, id, type, onlyCustom = true, longFormOnly = true }) {
  const LONG_FORM = new Set(['HtmlFieldControl', 'PlainTextControl']);
  try {
    const wi = type
      ? null
      : await getWorkItem({ config, org, project, id });
    const witType = type || wi?.fields?.['System.WorkItemType'] || 'Bug';
    const [{ controls }, valuesWi] = await Promise.all([
      getFormLayout({ config, org, project, type: witType }),
      wi ? Promise.resolve(wi) : getWorkItem({ config, org, project, id }),
    ]);
    const values = valuesWi.fields || {};
    const seen = new Set();
    const out = [];
    for (const c of controls) {
      const ref = c.referenceName || '';
      if (!ref) continue;
      if (onlyCustom && !ref.startsWith('Custom.')) continue;
      if (longFormOnly && !LONG_FORM.has(c.controlType)) continue;
      // A hidden control is not a home for text: nobody would see what lands there.
      if (c.visible === false) continue;
      if (seen.has(ref)) continue;
      seen.add(ref);
      const state = classifyFieldValue(values[ref]);
      out.push({
        label: c.label || '',
        referenceName: ref,
        controlType: c.controlType,
        state,
        // Kept for callers written against the old shape: a placeholder is not
        // an answer, so it counts as empty here.
        empty: state !== 'filled',
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Link a pull request to a work item via an ArtifactLink relation.
 * projectId/repoId are the GUIDs of the PR's project and repository.
 */
async function linkPullRequest({ config, org, project, id, projectId, repoId, prId }) {
  const artifactUrl = `vstfs:///Git/PullRequestId/${projectId}%2F${repoId}%2F${prId}`;
  return updateWorkItem({
    config, org, project, id,
    ops: [{ op: 'add', path: '/relations/-', value: { rel: 'ArtifactLink', url: artifactUrl, attributes: { name: 'Pull Request' } } }],
  });
}

/**
 * Create a work item of the given type via POST /workitems/${type}.
 * fields is a map of { referenceName: value } turned into JSON Patch add ops.
 * parentId (optional) links the new item as a child of that work item
 * (System.LinkTypes.Hierarchy-Reverse points to the parent).
 * validateOnly runs Azure's rule engine on the same patch and creates nothing — how a preview
 * learns which required field is missing before anything is written.
 */
async function createWorkItem({ config, org, project, type, fields, parentId, force = false, validateOnly = false }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  for (const [ref, value] of Object.entries(fields)) assertRenderableFieldValue(ref, value, { force });
  const ops = Object.entries(fields).map(([ref, value]) => ({
    op: 'add',
    path: `/fields/${ref}`,
    value,
  }));
  if (parentId) {
    ops.push({
      op: 'add',
      path: '/relations/-',
      value: {
        rel: 'System.LinkTypes.Hierarchy-Reverse',
        url: `${base}/_apis/wit/workItems/${parentId}`,
      },
    });
  }
  return request(
    `${base}/${proj}/_apis/wit/workitems/$${encodeURIComponent(type)}?${validateOnly ? 'validateOnly=true&' : ''}api-version=${API}`,
    {
      method: 'POST',
      pat: config.pat,
      body: ops,
      headers: { 'Content-Type': 'application/json-patch+json' },
    }
  );
}

// ── change history ───────────────────────────────────────────────────────────
// The board's own record of how an item moved. This is what makes cycle-time and
// "when did this reach QA" answerable — the work item itself only carries its
// CURRENT state, so any question about the path it took has to come from here.

// Azure stamps the newest revision with a year-9999 revisedDate meaning "still
// current". Treated as absent, otherwise every open item looks 8000 years old.
const OPEN_ENDED_DATE = /^9999-/;

/**
 * GET /workItems/{id}/updates — the revision feed.
 *
 * Each entry lists only the fields that revision touched, as { oldValue, newValue }.
 * Paginated: a long-lived work item easily passes 200 revisions.
 */
async function getWorkItemUpdates({ config, org, project, id, pageSize = 200 }) {
  const base = buildBase(config, org);
  const proj = encodeURIComponent(project);
  const out = [];
  for (let skip = 0; ; skip += pageSize) {
    const page = await request(
      `${base}/${proj}/_apis/wit/workItems/${id}/updates?$top=${pageSize}&$skip=${skip}&api-version=${API}`,
      { pat: config.pat }
    );
    const rows = (page && page.value) || [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

/**
 * Reduce an update feed to the transitions of ONE field. Pure.
 *
 * Two filters matter for counting: a revision that does not touch the field is
 * skipped, and so is one where oldValue === newValue — Azure records those when a
 * save re-writes the same value, and counting them inflates any transition total.
 *
 * Timestamp: System.ChangedDate is the authoritative edit time, but rule-engine and
 * bulk edits sometimes omit it, so revisedDate is the fallback.
 */
function extractFieldChanges(updates, fieldRef = 'System.State') {
  const out = [];
  for (const u of updates || []) {
    const f = (u && u.fields) || {};
    const change = f[fieldRef];
    if (!change) continue;
    const from = change.oldValue === undefined || change.oldValue === null ? '' : change.oldValue;
    const to = change.newValue === undefined || change.newValue === null ? '' : change.newValue;
    if (from === to) continue;
    let at = (f['System.ChangedDate'] && f['System.ChangedDate'].newValue) || u.revisedDate || null;
    if (at && OPEN_ENDED_DATE.test(String(at))) at = null;
    out.push({
      rev: u.rev,
      at,
      from,
      to,
      by: (u.revisedBy && u.revisedBy.displayName) || '',
    });
  }
  return out;
}

/**
 * Turn transitions into the spans of time the field held each value. Pure.
 *
 * The final span is still open, so it is measured against `now` and flagged
 * `open: true`. `now` is injected rather than read from the clock, which is what
 * lets this be unit-tested and what makes a re-run of an old measurement
 * reproduce the same numbers.
 */
function timeInState(changes, now) {
  const end = now instanceof Date ? now : new Date(now);
  const dated = (changes || []).filter((c) => c.at);
  return dated.map((c, i) => {
    const next = dated[i + 1] || null;
    const from = new Date(c.at);
    const to = next ? new Date(next.at) : end;
    return {
      state: c.to,
      enteredAt: c.at,
      leftAt: next ? next.at : null,
      open: !next,
      days: +((to - from) / 86400000).toFixed(2),
    };
  });
}

/** When the field FIRST took this value (null if it never did). Pure. */
function firstEntry(changes, value) {
  const hit = (changes || []).find((c) => c.to === value);
  return hit ? hit.at : null;
}

/** When the field LAST took this value — the one that matters after a bounce-back. Pure. */
function lastEntry(changes, value) {
  const hits = (changes || []).filter((c) => c.to === value);
  return hits.length ? hits[hits.length - 1].at : null;
}

module.exports = { classifyFieldValue, validateUpdate, getFieldDefinition, getTypeFields, parseRuleValidationErrors, parseRuleValidationDetails, ruleErrorIsMissing, isFieldRef, parseFieldAssignments, matchAllowedValue, markdownToHtml, markdownToFieldHtml, classifyCommentBody, findEscapedTags, BODY_FORMATS, assertRenderableFieldValue, getWorkItem, searchWorkItems, getComments, getComment, commentFingerprint, findLandedComment, assertCommentLength, COMMENT_MAX_CHARS, embedLocalImages, attachmentEmbedUrl, findLocalFieldImages, rewriteFieldImageSources, classifyFieldImage, addComment, editComment, deleteComment, resolveCommentMentions, listAttachments, downloadAttachment, attachmentUploadUrl, attachmentRelation, checkAttachment, uploadAttachment, attachFile, listAttachmentsFromRelations, findAttachmentRelation, fieldsReferencingAttachment, detachOps, detachAttachment, purgeAttachment, ATTACHMENT_MAX_BYTES, ATTACHMENTS_PER_ITEM, updateWorkItem, setState, setField, getFormLayout, flattenFormLayout, checkFieldOnForm, isLongFormFieldType, getOrgFieldDefinition, getContentFields, linkPullRequest, createWorkItem, getWorkItemUpdates, extractFieldChanges, timeInState, firstEntry, lastEntry, normalizeRelations, getWorkItemsRelationsBatch };
