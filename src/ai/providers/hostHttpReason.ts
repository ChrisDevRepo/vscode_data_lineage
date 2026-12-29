import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { isRecord } from '../../utils/isRecord';

/** The host's HTTP reason before the SDK adds diagnostic text. */
export function hostHttpReason(error: unknown): string | undefined {
  if (!(error instanceof Anthropic.APIError || error instanceof OpenAI.APIError) || !error.status) return;
  const reason = error instanceof Anthropic.APIError ? error.apiMessage
    : isRecord(error.error) ? error.error.message : undefined;
  return typeof reason === 'string' && reason.trim() ? `${error.status} ${reason}` : undefined;
}
