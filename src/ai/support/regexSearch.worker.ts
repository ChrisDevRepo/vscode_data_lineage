import { parentPort, workerData } from 'node:worker_threads';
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

const job = workerData as RegexSearchJob;
const compiled = compileSearchRegex(job.pattern);
const result: RegexSearchReply = compiled.ok
  ? { ok: true, scan: scanBodyMatches(job.nodes, compiled.regex, job.types ? new Set(job.types) : undefined) }
  : { ok: false, error: 'Pattern failed to compile in the search worker.' };
parentPort?.postMessage(result);
