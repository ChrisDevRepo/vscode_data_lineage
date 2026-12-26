// Exit-status contract between gate steps and the gate summary.

/**
 * Exit status a gate step uses when it could not run its comparison and reports SKIP.
 *
 * @remarks
 * Distinct from 0 so the gate summary shows SKIP instead of PASS. 77 is the conventional
 * "test skipped" status of Automake-style harnesses.
 */
export const SKIP_EXIT_CODE = 77;

/**
 * Whether the process runs under continuous integration, where a skipped comparison is a
 * checkout defect rather than a local limitation.
 *
 * @param env - Environment to read; defaults to the process environment.
 * @returns `true` when `CI` is set to anything other than empty, `false` or `0`.
 */
export function isCi(env = process.env) {
  const value = (env.CI ?? '').trim().toLowerCase();
  return value !== '' && value !== 'false' && value !== '0';
}

/**
 * Classifies a finished gate step by its exit status.
 *
 * @param status - Exit status; `null` when the step was killed by a signal.
 * @returns `PASS` for 0, `SKIP` for {@link SKIP_EXIT_CODE}, otherwise `FAIL`.
 */
export function stepOutcome(status) {
  if (status === 0) return 'PASS';
  if (status === SKIP_EXIT_CODE) return 'SKIP';
  return 'FAIL';
}

const FULL_GATE_PATTERNS = [
  /^package(?:-lock)?\.json$/,
  /^tsconfig.*\.json$/,
  /^eslint\.config\./,
  /^vitest\.config\./,
  /^esbuild\.config\./,
  /^vite\.config\./,
  /^knip\./,
  /^src\/engine\/types\.ts$/,
  /^src\/engine\/shared\/[^/]+Contract\.ts$/,
  /^src\/configCore\.ts$/,
  /^src\/engine\/shared\/(?:modelSchemas|modelFilters|columnFacts|graphNodeAttributes|lineageTrace|nodeIdResolution|objectDetail|sqlSpans|sqlRegex|sqlIdentifier)\.ts$/,
  /^src\/ports\.ts$/,
  /^src\/utils\//,
  /^tests\/tools\//,
  /^scripts\//,
  /^patches\//,
  /^\.github\//,
];

const LINTABLE = /\.(?:[cm]?js|ts|tsx)$/;

/**
 * Classifies changed files into affected product domains for the fast gate.
 * Falls back to `full: true` whenever a shared contract, shared util, build config, gate tool, or unknown code path changes.
 *
 * @param changedFiles - Repo-relative POSIX paths changed since the base ref.
 * @returns Routing decision with sorted unique domain names and lintable paths.
 */
export function classifyFastGate(changedFiles) {
  const files = [...new Set(changedFiles.map((f) => f.replaceAll('\\', '/').trim()).filter(Boolean))].sort();
  if (files.length === 0) return { full: false, domains: [], lintFiles: [], reason: 'no changed files' };
  const lintFiles = files.filter((f) => LINTABLE.test(f));
  const fullTrigger = files.find((f) => FULL_GATE_PATTERNS.some((re) => re.test(f)));
  if (fullTrigger) {
    return { full: true, domains: ['all'], lintFiles, reason: `shared contract or build config changed: ${fullTrigger}` };
  }
  const domains = new Set();
  for (const file of files) {
    if (
      /^src\/engine\/(?:sqlBodyParser|modelBuilder|dacpacExtractor|dmvExtractor)\.ts$/.test(file)
      || /^src\/engine\/shared\/sql/.test(file)
      || /^assets\/(?:defaultParseRules|dmvQueries)\.yaml$/.test(file)
      || /^tests\/unit\/parser\//.test(file)
    ) domains.add('parser');
    else if (/^src\/engine\//.test(file) || /^tests\/unit\/engine\//.test(file)) domains.add('bfs');
    else if (
      /^src\/ai\//.test(file)
      || file === 'assets/aiOutputTemplates.yaml'
      || /^tests\/(?:unit\/ai-core|harness)\//.test(file)
    ) domains.add('ai');
    else if (/^src\/host-vscode\/webview\//.test(file)) { domains.add('webview'); domains.add('host'); }
    else if (
      /^src\/(?:components|hooks|webview|styles)\//.test(file)
      || /^tests\/unit\/webview\//.test(file)
    ) domains.add('webview');
    else if (
      /^src\/(?:host-vscode|bridge)\//.test(file)
      || file === 'src/extension.ts'
      || /^tests\/integration\//.test(file)
    ) domains.add('host');
    else if (
      /\.md$/i.test(file)
      || /^(?:docs|images)\//.test(file)
      || /^(?:CHANGELOG\.md|LICENSE|THIRD_PARTY_NOTICES\.md)$/i.test(file)
    ) domains.add('docs');
    else {
      return { full: true, domains: ['all'], lintFiles, reason: `unmapped path changed: ${file}` };
    }
  }
  return { full: false, domains: [...domains].sort(), lintFiles, reason: 'domain-scoped fast gate' };
}
