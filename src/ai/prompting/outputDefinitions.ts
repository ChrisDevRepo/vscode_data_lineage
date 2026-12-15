import bundledDefinitions from './outputDefinitions.generated.json';

/** Keys accepted by the template overlay's definitions map. */
export type OutputDefinitionKey = keyof typeof bundledDefinitions;

/** Complete wording for one resolved template set. */
export type OutputDefinitions = Readonly<Record<OutputDefinitionKey, string>>;

/** Bundled YAML wording for callers without a resolved template set. */
export const BUNDLED_OUTPUT_DEFINITIONS: OutputDefinitions = Object.freeze(bundledDefinitions);

/** Keys editable in the template overlay. */
export const OUTPUT_DEFINITION_KEYS = Object.freeze(Object.keys(BUNDLED_OUTPUT_DEFINITIONS));
