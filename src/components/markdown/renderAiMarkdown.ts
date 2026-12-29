import DOMPurify, { type DOMPurify as DOMPurifyInstance } from 'dompurify';
import katex from 'katex';
import { Marked, Renderer, type Token, type Tokens } from 'marked';
import { AI_REPORT_MARKDOWN_MAX_CHARS, FOCUS_NODE_HREF_PREFIX } from '../../engine/shared/bridgeContract';
import { markedKatexExtension } from './markedKatexExtension';
import { separateReportFormulas } from './reportFormulaLines';
import { separateSqlWarningPair } from './reportSqlWarningPair';

/** Opener of the engine-assembled object line; `<small>` keeps it below `##` titles. */
const OBJECT_LINE_PREFIX = '<small>Objects:';

/** Unnumbered heading of the engine-assembled CT column chain, collapsed as supporting evidence. */
const COLUMN_CHAIN_HEADING = 'Column Chain';

function columnEvidenceSummary(rows: Tokens.TableCell[][]): string {
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const outputs = rows.filter(row => row[0]?.text).length;
  const links = rows.filter(row => row[1]?.text).length; // a row without a source links nothing
  return `Column evidence: ${count(outputs, 'output')}, ${count(links, 'link')}`;
}

/** `id` prefix the section-chip navigation scrolls to; the engine numbers `## N` sections. */
export const AI_SECTION_ID_PREFIX = 'ln-ai-sec-';

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

/** A SQL line holding only a `--` comment (an omission marker or a recap). */
const SQL_COMMENT_LINE = /^\s*--/;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/**
 * Removes the indentation shared by the code lines of a quoted SQL excerpt. Comment-only lines take
 * the indentation of the nearest code line. Text and line order are kept. @internal
 */
export function alignSqlExcerpt(sql: string): string {
  const lines = sql.split('\n');
  const isCode = (line: string): boolean => line.trim() !== '' && !SQL_COMMENT_LINE.test(line);
  const codeIndents = lines.filter(isCode).map(indentOf);
  if (codeIndents.length === 0) return sql;
  const shared = Math.min(...codeIndents);
  const aligned = lines.map(line => (isCode(line) ? line.slice(shared) : line));
  return aligned.map((line, index) => {
    if (!SQL_COMMENT_LINE.test(line)) return line;
    const anchor = aligned.slice(index + 1).find(isCode) ?? aligned.slice(0, index).reverse().find(isCode) ?? '';
    return ' '.repeat(indentOf(anchor)) + line.trimStart();
  }).join('\n');
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);

// A report warning starts its block with the visible marker, optionally in emphasis.
const WARNING_START = /^(?:\*{1,2}|_{1,2})?⚠\uFE0F?(?=\s|$|\*|_)/u;

const marked = new Marked({ gfm: true, breaks: false })
  .use(markedKatexExtension(katex))
  .use({
    hooks: {
      // The chain section (up to the next `#`/`##` heading) becomes one closed evidence token.
      processAllTokens(tokens: Token[]): Token[] {
        const at = tokens.findIndex(t => t.type === 'heading' && t.depth === 2 && t.text === COLUMN_CHAIN_HEADING);
        if (at < 0) return tokens;
        const next = tokens.findIndex((t, i) => i > at && t.type === 'heading' && t.depth <= 2);
        const end = next < 0 ? tokens.length : next;
        const raw = tokens.slice(at, end).map(t => t.raw).join('');
        tokens.splice(at, end - at, { type: 'columnEvidence', raw, tokens: tokens.slice(at + 1, end) });
        return tokens;
      },
    },
    extensions: [{
      name: 'columnEvidence',
      renderer(token: Tokens.Generic): string {
        const rows: Tokens.TableCell[][] = (token.tokens ?? []).flatMap(t => (t.type === 'table' ? t.rows : []));
        for (const row of rows) {
          for (const cell of row.slice(0, 2)) {
            cell.tokens = cell.tokens.map(t => t.type === 'codespan' ? { ...t, type: 'columnReference' } : t);
          }
        }
        return `<details class="ln-ai-column-evidence"><summary>${columnEvidenceSummary(rows)}</summary>\n${this.parser.parse(token.tokens ?? [])}</details>\n`;
      },
    }, {
      name: 'columnReference',
      renderer(token: Tokens.Generic): string {
        return `<code>${escapeHtml(token.text).replaceAll('].', '].<wbr>')}</code>`;
      },
    }],
    renderer: {
      table(token: Tokens.Table): string {
        const table = Renderer.prototype.table.call(this, token);
        return `<div class="ln-ai-table-scroll">${table}</div>\n`;
      },
      html(token: Tokens.HTML | Tokens.Tag): string {
        // Only bare small tags pass through (object line size); other tags, including small with
        // attributes, stay literal text.
        if (token.text === '<small>' || token.text === '</small>') return token.text;
        return escapeHtml(token.text);
      },
      // A SQL block is aligned and marked for the overlay's Monaco colorizer (`colorizeSql.ts`);
      // other blocks keep the default.
      code(token: Tokens.Code): string | false {
        if (token.lang?.trim().toLowerCase() !== 'sql') return false;
        return `<pre><code class="language-sql" data-lang="sql">${escapeHtml(alignSqlExcerpt(token.text))}</code></pre>\n`;
      },
      paragraph(token: Tokens.Paragraph): string | false {
        if (WARNING_START.test(token.text))
          return `<p class="ln-ai-report-warning">${this.parser.parseInline(token.tokens)}</p>\n`;
        if (!token.raw.startsWith(OBJECT_LINE_PREFIX)) return false;
        return `<p class="ln-ai-objects">${this.parser.parseInline(token.tokens)}</p>\n`;
      },
      listitem(token: Tokens.ListItem): string | false {
        if (token.task || !WARNING_START.test(token.text)) return false;
        return Renderer.prototype.listitem.call(this, token).replace(/^<li>/, '<li class="ln-ai-report-warning">');
      },
      heading(token: Tokens.Heading): string {
        const body = this.parser.parseInline(token.tokens);
        if (token.depth === 2) {
          const sectionNumber = /^\s*(\d+)\s/.exec(token.text ?? '');
          if (sectionNumber) return `<h2 id="${AI_SECTION_ID_PREFIX}${sectionNumber[1]}">${body}</h2>\n`;
        }
        return `<h${token.depth}>${body}</h${token.depth}>\n`;
      },
    },
  });

/** Link targets the sanitizer keeps: object focus links only, or also web links. */
const FOCUS_ONLY_URI = new RegExp(`^${FOCUS_NODE_HREF_PREFIX}`, 'i');
const WEB_OR_FOCUS_URI = new RegExp(`^(?:https?://|${FOCUS_NODE_HREF_PREFIX})`, 'i');

const SANITIZE_CONFIG = {
  FORBID_TAGS: ['img'],
  FORBID_ATTR: ['name', 'target', 'poster', 'background', 'srcset', 'cite'],
};

/**
 * Attributes that hold a link target. The option `ALLOWED_URI_REGEXP` tests other attributes too
 * and drops `d`, `viewBox`, `start` or `align`.
 */
const LINK_ATTRIBUTES = ['href', 'xlink:href', 'src', 'action'];

/**
 * Private sanitizer, so its hook does not touch the shared `DOMPurify`. Keeps numbered section
 * ids when `keepSectionIds`, otherwise strips every id. Drops link targets that `links` rejects.
 */
function createPurifier(keepSectionIds: boolean, links: RegExp): DOMPurifyInstance {
  const purifier = DOMPurify(window);
  purifier.addHook('afterSanitizeAttributes', (node) => {
    if (!(node instanceof Element)) return;
    for (const name of LINK_ATTRIBUTES) {
      const target = node.getAttribute(name);
      if (target !== null && !links.test(target)) node.removeAttribute(name);
    }
    if (node.tagName === 'A') {
      node.setAttribute('rel', 'noopener noreferrer');
    }
    const id = node.getAttribute('id');
    if (!id) return;
    if (keepSectionIds && node.tagName === 'H2' && id.startsWith(AI_SECTION_ID_PREFIX)) return;
    node.removeAttribute('id');
  });
  return purifier;
}

/** The sanitizers, created on first use: with or without section ids, with or without web links. */
const purifiers: Record<string, DOMPurifyInstance> = {};

/** The description for a Markdown viewer that would load its images and run its HTML. */
export function withoutEmbeds(description: string): string {
  const tokens = marked.lexer(description);
  const safe = tokens.map(token => (token.type === 'code' && token.codeBlockStyle !== 'indented' ? token.raw
    : token.raw.replaceAll('![', '&#33;[').replace(/<(?!\/?small>)(?=[a-z/!?])/gi, '&lt;')));
  // The CT assembler inserts this exact heading and table before its first numbered section.
  const heading = tokens.findIndex(token => token.type === 'heading' && token.depth === 2);
  const table = tokens[heading + 2];
  if (tokens[heading]?.raw === `## ${COLUMN_CHAIN_HEADING}` && table?.type === 'table'
    && table.raw.startsWith('| Output | Source | Role |\n| --- | --- | --- |\n')) {
    const opening = `<details><summary>${columnEvidenceSummary(table.rows)}</summary>`;
    const closing = '\n\n</details>';
    const extra = opening.length + closing.length - safe[heading].length;
    if (safe.reduce((length, part) => length + part.length, extra) <= AI_REPORT_MARKDOWN_MAX_CHARS) {
      safe[heading] = opening;
      safe[heading + 2] += closing;
    }
  }
  return safe.join('');
}

/**
 * Renders an engine-assembled AI description to sanitized HTML. Math uses `$…$` and `$$…$$`,
 * with surrounding-character guards that exclude prose amounts. Unparseable expressions display
 * as source text.
 */
export function renderAiMarkdown(description: string, options?: { sectionIds?: boolean; openExternal?: boolean }): string {
  const keepSectionIds = options?.sectionIds !== false, openExternal = options?.openExternal !== false;
  const purifier = purifiers[`${keepSectionIds} ${openExternal}`] ??= createPurifier(keepSectionIds, openExternal ? WEB_OR_FOCUS_URI : FOCUS_ONLY_URI);
  const html = marked.parse(description, { async: false });
  if (!keepSectionIds) return purifier.sanitize(html, SANITIZE_CONFIG);
  const report = purifier.sanitize(html, { ...SANITIZE_CONFIG, RETURN_DOM: true });
  if (!report) return '';
  separateSqlWarningPair(report);
  separateReportFormulas(report);
  return report.innerHTML;
}
