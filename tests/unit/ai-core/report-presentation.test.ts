import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveAiOutputTemplates } from '../../../src/ai/prompting/outputTemplates';
import { buildPhasePrompt } from '../../../src/ai/prompting/prompts';
import { resolveStagePrompt } from '../../../src/ai/prompting/templateRenderer';
import { rootPath } from '../helpers/testUtils';

const builtIn = resolveAiOutputTemplates(readFileSync(rootPath('assets', 'aiOutputTemplates.yaml'), 'utf8')).value;

describe('report presentation', () => {
  it.each(['business', 'technical', 'both'] as const)('uses the same %s report template in object and column traces', classification => {
    const render = (columnTrace: boolean) => resolveStagePrompt(
      builtIn.templates, 'synthesis', classification, 5, columnTrace, { scope: 'stable' }, builtIn.sections,
    ).prompt;
    const report = render(false);
    expect(render(true)).toBe(report);
    expect(report).toContain(builtIn.templates.intro);
    expect(report).toContain(builtIn.templates.title);
    expect(report).toContain(builtIn.templates.general.split('{{sections}}')[0]);
    expect(report).not.toContain('{{sections}}');
  });

  it.each(['bb', 'ct'] as const)('captures evidence at the %s hop and offers SQL references only when the report has them', mode => {
    const hop = resolveStagePrompt(
      builtIn.templates, 'active', 'both', 5, mode === 'ct', { scope: 'per_focus' }, builtIn.sections,
    ).prompt;
    expect(hop).toContain(builtIn.templates.shared_capture);
    expect(hop).toContain(builtIn.definitions.capture_recipe);
    expect(hop).not.toContain(builtIn.definitions.synthesis_captured_sql_reuse);
    expect(buildPhasePrompt('synthesis', mode, false, true)).toContain(builtIn.definitions.synthesis_captured_sql_reuse);
    expect(buildPhasePrompt('synthesis', mode, false, false)).not.toContain(builtIn.definitions.synthesis_captured_sql_reuse);
  });

  it.each(['bb', 'ct'] as const)('keeps report edit instructions in the %s presentation contract', mode => {
    const completed = buildPhasePrompt('completed', mode);
    const [chat, editing] = completed.split('## Presentation contract');
    expect(chat).toContain(builtIn.definitions.completed_chat_format);
    expect(chat).not.toContain(builtIn.definitions.completed_report_depth);
    expect(editing).toContain(builtIn.definitions.completed_report_depth);
    expect(buildPhasePrompt('discover', mode)).not.toContain(builtIn.definitions.completed_report_depth);
  });

  it('respects a version-four custom title while inheriting the rest of the report', () => {
    const custom = resolveAiOutputTemplates('schemaVersion: 4\ntitle:\n  instruction: Local report heading', builtIn);
    expect(custom.value.templates.title).toBe('Local report heading');
    expect(custom.value.templates.general).toBe(builtIn.templates.general);
  });
});
