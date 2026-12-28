import type { NamedModelEntry } from './modelEntries';

export const AZURE_V1_PATH = '/openai/v1';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

/** The method and full URL pathname the host may receive for the entry. */
export function hostRoutes(entry: NamedModelEntry): readonly string[] {
  switch (entry.provider) {
    case 'azure': return [`POST ${AZURE_V1_PATH}/responses`];
    case 'openai': return [`POST ${new URL(OPENAI_BASE_URL).pathname}/responses`];
    case 'anthropic': {
      const modelPath = `/v1/models/${encodeURIComponent(entry.model)}`;
      return new URL(modelPath, ANTHROPIC_BASE_URL).pathname === modelPath
        ? ['POST /v1/messages', `GET ${modelPath}`]
        : ['POST /v1/messages'];
    }
  }
}
