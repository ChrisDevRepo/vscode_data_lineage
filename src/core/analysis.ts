export { compileParseRules, parseSqlBody, type CompiledParseRules } from '../engine/sqlBodyParser';
export { buildGraphologyGraph } from '../engine/graphBuilder';
export { runAnalysis } from '../engine/graphAnalysis';
export type { AnalysisConfig, AnalysisResult, AnalysisType, DatabaseModel } from '../engine/types';

import bundledRules from '../../assets/defaultParseRules.yaml?raw';
import { parseParseRulesYaml } from '../configCore';
import { compileParseRules } from '../engine/sqlBodyParser';

/** The shipped rule list: empty, as the SQL reader needs none. A host adds its user's own rules. */
export function defaultParseRules() {
  const { rules } = parseParseRulesYaml(bundledRules);
  return compileParseRules({ rules: rules ?? [] });
}
