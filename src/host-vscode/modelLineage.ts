/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License.
 *
 *  Adapted from microsoft/vscode:
 *  src/vs/workbench/contrib/chat/browser/widget/input/modelPicker/modelPickerLineage.ts
 *--------------------------------------------------------------------------------------------*/

/** A version token in a model id, e.g. the `5.6` in `example-5.6-sol`. */
const VERSION_TOKEN = /^v?(\d+(?:\.\d+)*)$/;

/** Tokens marking an early-access build, which never leads the list. */
const EARLY_ACCESS_TOKENS: ReadonlySet<string> = new Set(['eap', 'experimental']);

/** Splits an id into its product line and version: `example-5.6-sol` is `example-sol` at 5.6. */
function parseModelLine(id: string): { line: string; version: readonly number[] } {
  const rest: string[] = [];
  let version: readonly number[] | undefined;
  for (const token of id.split('-')) {
    const match = version ? undefined : VERSION_TOKEN.exec(token);
    if (match) version = match[1]!.split('.').map(Number);
    else rest.push(token);
  }
  return { line: rest.join('-'), version: version ?? [] };
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The ids VS Code's picker leads with: the newest of each product line, without early-access
 * builds, the ids in `movedDown` and an `x-fast` beside `x`, which the picker shows as one row.
 * With none left the picker folds nothing away, so every id leads.
 */
export function leadingModelIds(ids: readonly string[], movedDown: ReadonlySet<string>): ReadonlySet<string> {
  const newest = new Map<string, { id: string; version: readonly number[] }>();
  for (const id of ids) {
    if (id.endsWith('-fast') && ids.includes(id.slice(0, -'-fast'.length))) continue;
    const { line, version } = parseModelLine(id);
    const current = newest.get(line);
    if (!current || compareVersions(version, current.version) > 0) newest.set(line, { id, version });
  }
  const leading = [...newest.values()].map(({ id }) => id)
    .filter((id) => !movedDown.has(id) && !id.split('-').some((token) => EARLY_ACCESS_TOKENS.has(token)));
  return new Set(leading.length > 0 ? leading : ids);
}
