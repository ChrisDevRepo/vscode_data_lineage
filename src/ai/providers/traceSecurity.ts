import { redactCredentialLiterals } from '../../utils/redact';

const FORBIDDEN_KEY = /(?:^|_)(?:authorization|api_?key|subscription_?key|credential|password|secret|private_?key|(?:request|response)_?headers?|headers?|endpoint|base_?url|uri|access_?token|refresh_?token|auth_?token|id_?token|session_?token|set_?cookie|cookie)$/i;
const SECRET_ENV_KEY = /(?:^|_)(?:api|api_?key|secret|password|token|credential)$/i;

/**
 * Credential assignments refused beside the {@link redactCredentialLiterals} shapes. Precision over
 * recall, deliberately: a false positive omits legitimate lineage evidence from the model's next
 * attempt (see `toolAttempt`), so the trace refuses only these two assignments, not every
 * credential-named `key=value` that the log redaction removes. Every quantifier is bounded and
 * none nested, so matching stays linear on adversarial input.
 */
const SECRET_ASSIGNMENT_PATTERNS: readonly RegExp[] = [
  /https?:\/\/\S{0,4096}(?:api[_-]?key|token|secret|password|authorization)=\S{1,4096}/i,
  /\b(?:password|pwd)\s*=\s*[^;&"'\s]{4,512}/i,
];

/**
 * Minimum base64 run length treated as a possible encoded secret: 64 characters is 48 decoded
 * bytes, longer than any object, column or schema-qualified name the traces carry, so the bound
 * separates key material from ordinary catalog text.
 */
const MIN_BASE64_SECRET_CHARS = 64;

/**
 * Maximum `/` density tolerated inside a base64 run, one slash per N characters. Random base64 is
 * about 1.6% slashes and a POSIX path or URL an order of magnitude denser; 1-in-16 (6.25%) sits
 * between, so long paths are not mistaken for key material.
 */
const MAX_BASE64_SLASH_RATIO = 16;

const BASE64_RUN = new RegExp(`[A-Za-z0-9+/]{${MIN_BASE64_SECRET_CHARS},}={0,2}`, 'g');

/**
 * Recognizes long, high-entropy base64 blobs (encoded keys, certificates, serialized credentials).
 * With no vendor prefix to anchor on, the test is narrowed three ways: a length floor, all three
 * character classes present (excluding single-case hex digests), and a slash-density ceiling
 * (excluding paths and URLs). Classes are checked in code, not lookahead, so the scan stays one
 * linear pass per run.
 */
function looksLikeBase64Secret(value: string): boolean {
  BASE64_RUN.lastIndex = 0;
  for (let match = BASE64_RUN.exec(value); match; match = BASE64_RUN.exec(value)) {
    const run = match[0];
    const slashes = run.length - run.replace(/\//g, '').length;
    if (slashes * MAX_BASE64_SLASH_RATIO > run.length) continue;
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run)) return true;
  }
  return false;
}

function looksLikeSecretValue(value: string): boolean {
  return redactCredentialLiterals(value) !== value
    || SECRET_ASSIGNMENT_PATTERNS.some(pattern => pattern.test(value))
    || looksLikeBase64Secret(value);
}

function normalizedKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_');
}

const EXTERNAL_TRACING_FLAGS = [
  'LANGSMITH_TRACING',
  'LANGSMITH_TRACING_V2',
  'LANGCHAIN_TRACING',
  'LANGCHAIN_TRACING_V2',
] as const;

/** Host security hooks evaluated at the point of use so changes take effect during a session. */
export interface RuntimeSecurity {
  readonly configuredSecrets?: () => readonly string[];
  readonly assertExternalTracingDisabled?: () => void;
}

/** Applies the runtime's security policy to a host-owned environment reader. */
export function runtimeSecurityFromEnvironment(
  read: () => Readonly<Record<string, string | undefined>>,
): RuntimeSecurity {
  return {
    configuredSecrets: () => Object.entries(read()).flatMap(([key, value]) => (
      value !== undefined && value.length >= 8 && SECRET_ENV_KEY.test(normalizedKey(key))
        ? [value] : []
    )),
    assertExternalTracingDisabled() {
      const environment = read();
      const enabled = EXTERNAL_TRACING_FLAGS.filter((name) => {
        const value = environment[name];
        return value !== undefined
          && (name === 'LANGCHAIN_TRACING' || value.toLowerCase() === 'true');
      });
      if (enabled.length > 0) {
        throw new Error(
          `External LangChain tracing is not supported by Data Lineage; unset ${enabled.join(', ')}.`,
        );
      }
    },
  };
}

/** Returns a stable refusal reason without returning or serializing the sensitive value. */
export function sensitiveTraceReason(
  value: unknown, secrets: readonly string[] = [],
): 'forbidden_key' | 'secret_value' | undefined {
  const seen = new WeakSet<object>();
  const visit = (item: unknown): 'forbidden_key' | 'secret_value' | undefined => {
    if (typeof item === 'string') {
      return looksLikeSecretValue(item) || secrets.some(secret => item.includes(secret)) ? 'secret_value' : undefined;
    }
    if (!item || typeof item !== 'object') return undefined;
    if (seen.has(item)) return undefined;
    seen.add(item);
    if (item instanceof Error) {
      const msgReason = visit(item.message);
      if (msgReason) return msgReason;
    }
    if (Array.isArray(item)) {
      for (const child of item) {
        const reason = visit(child);
        if (reason) return reason;
      }
      return undefined;
    }
    for (const [key, child] of Object.entries(item as Record<string, unknown>)) {
      if (FORBIDDEN_KEY.test(normalizedKey(key))) return 'forbidden_key';
      const reason = visit(child);
      if (reason) return reason;
    }
    return undefined;
  };
  return visit(value);
}
