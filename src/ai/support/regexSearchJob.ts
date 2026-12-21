import { compileSearchRegex, scanBodyMatches, type BodyScanResult, type SearchableNode } from '../../utils/modelSearch';

/** Structured input to isolated native-regexp execution; patterns are data, never worker code. */
export type RegexSearchJob = {
  readonly pattern: string;
  readonly nodes: SearchableNode[];
  readonly types?: SearchableNode['type'][];
};

/** One matching body line in an isolated reply, referencing the owning node by id. */
type RegexSearchMatch = Omit<BodyScanResult['matches'][number], 'node'> & { readonly nodeId: string };

/** One oversized matching line group in an isolated reply, referencing the owning node by id. */
type RegexSearchOversized = Omit<BodyScanResult['oversized'][number], 'node'> & { readonly nodeId: string };

/** Compact scan result: at most one match per line, no cloned node bodies. */
interface RegexSearchScan {
  readonly matches: RegexSearchMatch[];
  readonly total: number;
  readonly objects: number;
  readonly oversized: RegexSearchOversized[];
}

/** Complete isolated result, returned only after the entire requested search finishes. */
export type RegexSearchReply =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly scan: RegexSearchScan };

/** Worker notifications consumed by the shared execution watchdog. */
export interface SearchWorkerEvents {
  online(): void;
  result(reply: RegexSearchReply): void;
  failed(message: string): void;
}

/** Runs only inside a dedicated worker, so the caller can terminate a slow native regex. */
export function runRegexSearch(job: RegexSearchJob): RegexSearchReply {
  const compiled = compileSearchRegex(job.pattern);
  if (!compiled.ok) return { ok: false, error: 'Pattern failed to compile in the search worker.' };
  const raw = scanBodyMatches(job.nodes, compiled.regex, job.types ? new Set(job.types) : undefined);
  const seenByNode = new Map<string, Set<number>>();
  const matches: RegexSearchMatch[] = [];
  for (const { node, ...rest } of raw.matches) {
    let lines = seenByNode.get(node.id);
    if (!lines) {
      lines = new Set();
      seenByNode.set(node.id, lines);
    }
    if (lines.has(rest.line)) continue;
    lines.add(rest.line);
    matches.push({ ...rest, nodeId: node.id });
  }
  const oversized: RegexSearchOversized[] = raw.oversized.map(({ node, lines }) => ({ nodeId: node.id, lines }));
  return { ok: true, scan: { matches, total: matches.length, objects: raw.objects, oversized } };
}
