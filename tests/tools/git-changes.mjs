import { execFileSync } from 'node:child_process';

function tryGit(repo, ...args) {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
}

export function defaultRemoteBase(repo) {
  const branch = tryGit(repo, 'symbolic-ref', '--short', 'HEAD')?.trim();
  if (!branch) return undefined;
  const candidate = `origin/${branch}`;
  return tryGit(repo, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`) !== null ? candidate : undefined;
}

/** Collects repo-relative changed files (including both paths of renames/copies). Returns `null` when a Git read fails. */
export function changedIn(repo, baseRef = defaultRemoteBase(repo)) {
  if (!baseRef) return null;
  const diff = tryGit(repo, 'diff', '--name-only', '--no-renames', '-z', '--end-of-options', `${baseRef}...HEAD`, '--');
  const status = tryGit(repo, 'status', '--porcelain', '-z', '--untracked-files=all');
  if (diff === null || status === null) return null;
  const committed = diff.split('\0');
  const statusTokens = status.split('\0');
  const dirty = [];
  for (let i = 0; i < statusTokens.length; i += 1) {
    const entry = statusTokens[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    dirty.push(entry.slice(3));
    if ((code.includes('R') || code.includes('C')) && statusTokens[i + 1]) {
      dirty.push(statusTokens[++i]);
    }
  }
  return [...new Set([...committed, ...dirty].filter(Boolean))].sort();
}
