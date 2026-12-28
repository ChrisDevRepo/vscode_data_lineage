#!/usr/bin/env node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** Root walked for `.ts`/`.tsx` sources. */
const SRC_ROOT = 'src';
/** Lines of continuation scanned after a cut call for an ellipsis in the same expression. */
const EXPRESSION_LOOKAHEAD = 2;

const CUT_CALL = /\.(?:slice|substring)\(\s*0\s*,|\.substr\(\s*0\s*,/;
const ELLIPSIS = /…|\\u2026|\.\.\.['"`]/;
const CUT_MARKERS = /truncated to|\[truncated|…\[\+|\\u2026 ?\[\+|\bcapRejectionText\b|\bcapUtf8Text\b|\bcapPreviewProse\b/;
const TRUNC_CALL = /\btrunc(?:AtWordBoundary)?\(/;
const TRUNC_DEFINITION = /\bfunction\s+trunc(?:AtWordBoundary)?\(/;
const LOG_CALL = /\.(?:debug|info|warn|error|trace|log)\(|\b(?:log|debugLog|debugLogger)\??\(/;

/**
 * Visible elisions accepted as intentional, plus the log helper file. One entry per line: file, a
 * substring that must appear in the offending line, and the reason. Never widened without a
 * register row; an entry that suppresses no site fails the gate, so a stale exemption cannot linger.
 */
const ALLOWLIST = [
  { file: 'src/ai/agent/graph.ts', symbol: "const display = truncAtWordBoundary(committedFinding.value.summary.replace(/\\s+/g, ' ').trim(), 135);", reason: 'chat-preview-display-exception: display only, complete summary stays in memory and model context' },
  { file: 'src/ai/support/text.ts', symbol: 'PROVIDER_ERROR_MAX', reason: 'provider error shown with visible "…", full text in the log' },
  { file: 'src/ai/support/text.ts', symbol: 'slice(0, max - 1)', reason: 'trunc definition; call sites are policed here' },
  { file: 'src/ai/sm/smBase.ts', symbol: 'const excludeNodeIdsLine', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/ai/tools/toolProvider.ts', symbol: 'const preview = trunc(', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/ai/tools/toolProvider.ts', symbol: 'const inputJson = trunc(', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/ai/tools/toolProvider.ts', symbol: 'const hintPart = rejection.hint', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/bridge/debugDumpScreenState.ts', symbol: 'return trunc([...ids], cap);', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/bridge/handlers/settings.ts', symbol: 'trunc(sanitizeForLog(redactSecrets(msg.componentStack))', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/bridge/handlers/settings.ts', symbol: 'trunc(sanitizeForLog(redactSecrets(msg.stack))', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/bridge/handlers/settings.ts', symbol: 'trunc(redactSecrets(JSON.stringify(e.context))', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/engine/renderConnectivity.ts', symbol: 'members.slice(0, MAX_MEMBERS_PER_COMPONENT)', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/utils/notifications.ts', symbol: 'return trunc(value.map(', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/utils/notifications.ts', symbol: 'value instanceof Error) return trunc(', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/utils/notifications.ts', symbol: 'return trunc(sanitizeForLog(redactSecrets(String(value)))', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/utils/notifications.ts', symbol: '${trunc(parts.join(', reason: 'log-only: value reaches a log line, trace or debug dump, never a user or model surface' },
  { file: 'src/utils/log.ts', symbol: '', reason: 'log helper: logs may truncate' },
];

/**
 * @param {string} dir - Directory to walk.
 * @returns {string[]} POSIX-style repo-relative `.ts`/`.tsx` paths.
 */
function listSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) out.push(full.split(path.sep).join('/'));
  }
  return out;
}

/**
 * Counts the parentheses each line leaves open, from the parser's own tokens: one inside a comment,
 * string, template or regular expression is text.
 *
 * @param {string} file - Repo-relative path; its extension selects the grammar.
 * @param {string} text - Source text.
 * @returns {number[]} Per line index: opened minus closed parentheses, holes for lines without one.
 */
function parenBalance(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const balance = [];
  const visit = (node) => {
    if (ts.isJSDoc(node)) return;
    const step = node.kind === ts.SyntaxKind.OpenParenToken ? 1 : node.kind === ts.SyntaxKind.CloseParenToken ? -1 : 0;
    if (step) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      balance[line] = (balance[line] ?? 0) + step;
    }
    node.getChildren(source).forEach(visit);
  };
  visit(source);
  return balance;
}

/**
 * Maps each line to the statement it opens or continues: a call whose parentheses span several
 * lines reads as one line, so wrapping it does not change the verdict.
 *
 * @param {string[]} lines - Source lines.
 * @param {number[]} balance - Open parentheses per line, from {@link parenBalance}.
 * @returns {{start: number, joined: string}[]} Per line: the index of the statement's first line
 *   and the statement as one line.
 */
function statements(lines, balance) {
  const out = [];
  let start = 0;
  let depth = 0;
  lines.forEach((_, i) => {
    if (depth === 0) start = i;
    depth = Math.max(0, depth + (balance[i] ?? 0));
    out.push({ start, joined: '' });
    if (depth === 0) {
      const joined = lines.slice(start, i + 1).map((l, k) => (k ? l.trim() : l)).join(' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')');
      for (let k = start; k <= i; k++) out[k].joined = joined;
    }
  });
  for (let k = out.length - 1; k >= 0 && !out[k].joined; k--) out[k].joined = lines.slice(out[k].start).join(' ');
  return out;
}

/**
 * Finds cut sites in one source text.
 *
 * @param {string} file - Repo-relative path, used for the allowlist and the report.
 * @param {string} text - Source text.
 * @param {Set<object>} [used] - Receives each allowlist entry that suppressed a site.
 * @returns {{file: string, line: number, text: string}[]} Offending sites, allowlist applied.
 */
export function findSites(file, text, used = new Set()) {
  if (file.startsWith('src/components/')) return [];
  const lines = text.split('\n');
  const owner = statements(lines, parenBalance(file, text));
  const sites = [];
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) return;
    const { start, joined } = owner[i];
    const marker = CUT_MARKERS.test(line) && !/^(?:async\s+)?function\s/.test(line);
    let statementHit = false;
    if (start === i) {
      const expr = [joined, ...lines.slice(i + 1, i + 1 + EXPRESSION_LOOKAHEAD)].join('\n').split(';')[0];
      statementHit = (CUT_CALL.test(joined) && ELLIPSIS.test(expr))
        || (TRUNC_CALL.test(joined) && !TRUNC_DEFINITION.test(joined) && !/^import\s/.test(joined) && !LOG_CALL.test(joined));
    }
    const allowed = (where) => {
      const entries = ALLOWLIST.filter((a) => a.file === file && where.includes(a.symbol));
      for (const entry of entries) used.add(entry);
      return entries.length > 0;
    };
    if ((marker && !allowed(raw)) || (statementHit && !allowed(joined))) sites.push({ file, line: i + 1, text: line });
  });
  return sites;
}

/**
 * Scans sources and reports both cut sites and allowlist entries that suppressed none of them.
 *
 * @param {{file: string, text: string}[]} sources - Repo-relative paths with their text.
 * @returns {{sites: {file: string, line: number, text: string}[], stale: {file: string, symbol: string}[]}} Verdict inputs.
 */
export function scan(sources) {
  const used = new Set();
  const sites = sources.flatMap(({ file, text }) => findSites(file, text, used));
  return { sites, stale: ALLOWLIST.filter((entry) => !used.has(entry)) };
}

function main() {
  const { sites, stale } = scan(listSourceFiles(SRC_ROOT).map((file) => ({ file, text: readFileSync(file, 'utf8') })));
  for (const s of sites) console.error(`FAIL  ${s.file}:${s.line}  new output truncation: ${s.text}`);
  for (const a of stale) console.error(`FAIL  ${a.file}  allowlist entry suppresses no site, remove it: ${a.symbol}`);
  if (sites.length + stale.length > 0) process.exit(1);
  console.log('PASS  no output truncation sites in src/ outside the allowlist.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
