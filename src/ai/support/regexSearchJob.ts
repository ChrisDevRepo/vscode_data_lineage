import { compileSearchRegex, scanBodyMatches, type SearchableNode } from '../../utils/modelSearch';

/** Structured input to isolated native-regexp execution; patterns are data, never worker code. */
export type RegexSearchJob = {
  readonly pattern: string;
  readonly nodes: SearchableNode[];
  readonly types?: SearchableNode['type'][];
};

/** Complete isolated result, returned only after the entire requested search finishes. */
export type RegexSearchReply =
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly scan: ReturnType<typeof scanBodyMatches> };

/** Worker notifications consumed by the shared execution watchdog. */
export interface SearchWorkerEvents {
  online(): void;
  result(reply: RegexSearchReply): void;
  failed(message: string): void;
}

/** Execute only inside a dedicated worker. The caller can terminate a slow native regex. */
export function runRegexSearch(job: RegexSearchJob): RegexSearchReply {
  const compiled = compileSearchRegex(job.pattern);
  return compiled.ok
    ? { ok: true, scan: scanBodyMatches(job.nodes, compiled.regex, job.types ? new Set(job.types) : undefined) }
    : { ok: false, error: 'Pattern failed to compile in the search worker.' };
}
