/** Type surface of `assert-no-output-truncation.mjs` for the unit test that imports it under `tsc`. */
export interface TruncationSite { file: string; line: number; text: string }
export function findSites(file: string, text: string, used?: Set<object>): TruncationSite[];
export function scan(sources: { file: string; text: string }[]): { sites: TruncationSite[]; stale: { file: string; symbol: string }[] };
