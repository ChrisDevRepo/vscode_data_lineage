export { compileParseRules, parseSqlBody, type CompiledParseRules } from '../engine/sqlBodyParser';
export { buildGraphologyGraph } from '../engine/graphBuilder';
export { runAnalysis } from '../engine/graphAnalysis';
export type { AnalysisConfig, AnalysisResult, AnalysisType, DatabaseModel } from '../engine/types';

import bundledRules from '../../assets/defaultParseRules.yaml?raw';
import { parseParseRulesYaml } from '../configCore';
import { compileParseRules } from '../engine/sqlBodyParser';

/** Compile the built-in rules that accompany this version of the SQL reader. */
export function defaultParseRules() {
  const { rules } = parseParseRulesYaml(bundledRules);
  return compileParseRules({ rules: rules ?? [] });
}
