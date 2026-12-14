/**
 * Classifies SQL connection and query failures from driver numbers, codes and text. The remedy a
 * host offers for each kind (buttons, commands, wording) stays with the host.
 */

import { errorMessage } from '../../utils/errorMessage';
import { MicrosoftSignInError, sqlErrorNumber } from './dbSession';

/** What kind of failure a connection or query error is; remedies are the host's to choose. */
export type ConnectionErrorKind =
  | 'tokenRejected' | 'loginFailed' | 'cannotOpenDatabase' | 'unavailable' | 'certificate' | 'network'
  | 'signInCancelled' | 'permission' | 'other';

const UNAVAILABLE_NUMBERS: ReadonlySet<number> = new Set([40613, 40197, 40501, 40532, 10928, 10929]);
/** Codes of a connect that timed out or dropped, as a server that is still starting also causes. */
const STARTING_CODES: ReadonlySet<string> = new Set(['ETIMEOUT', 'ESOCKET']);
const PERMISSION_NUMBERS: ReadonlySet<number> = new Set([229, 297, 300]);
const NETWORK_CODES: ReadonlySet<string> = new Set(['ETIMEOUT', 'ESOCKET', 'ENOTFOUND', 'ECONNREFUSED']);

const CERTIFICATE_TEXT = /self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate chain|certificate (?:is not trusted|has expired)|CERT_[A-Z_]+/i;
const NETWORK_TEXT = /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|Failed to connect to .+ in \d+ms/i;
const UNAVAILABLE_TEXT = /is not currently available|service is currently busy|encountered an error processing your request|requested by the login\.\s+The login failed/i;
const PERMISSION_TEXT = /permission was denied|permission denied|does not have permission to perform this action/i;
const TOKEN_REJECTED_TEXT = /not currently configured to accept this token/i;
const SIGN_IN_TEXT = /Microsoft sign-in did not complete|User did not consent to login/i;
const CANNOT_OPEN_DATABASE_TEXT = /Cannot open database\s+["'].+["']\s+requested by the login|not able to access the database/i;

/** The driver's string error code, e.g. `ETIMEOUT`, or `undefined`. */
export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Whether an error came from the SQL driver rather than this extension's own logic: driver errors
 * carry a numeric SQL Server error number or an `E…` code (`ELOGIN`, `ETIMEOUT`, `ESOCKET`,
 * `EREQUEST`).
 * @internal
 */
export function isDriverError(err: unknown): boolean {
  return sqlErrorNumber(err) !== undefined || /^E[A-Z]+$/.test(errorCode(err) ?? '');
}

/**
 * Whether the error is the user cancelling a Microsoft sign-in (including declining consent), not a
 * failure.
 */
export function isSignInCancelled(err: unknown): boolean {
  return classifyConnectionError(err) === 'signInCancelled';
}

/**
 * Whether the connect failure is transient, so one automatic retry can succeed: the server is
 * unavailable or still starting (an `unavailable` error, or a connect that timed out or dropped).
 * A failed login, a missing permission, an unknown host and any other error are not.
 */
export function isTransientConnectionError(err: unknown): boolean {
  const kind = classifyConnectionError(err);
  return kind === 'unavailable' || (kind === 'network' && STARTING_CODES.has(errorCode(err) ?? ''));
}

/** Classifies a connection or query error from its SQL number, driver code and text. */
export function classifyConnectionError(err: unknown): ConnectionErrorKind {
  const text = errorMessage(err);
  const number = sqlErrorNumber(err);
  const code = errorCode(err);
  if (err instanceof MicrosoftSignInError || SIGN_IN_TEXT.test(text)) return 'signInCancelled';
  if (TOKEN_REJECTED_TEXT.test(text)) return 'tokenRejected';
  if (number === 18456 || /Login failed for user/i.test(text)) return 'loginFailed';
  if (number === 4060 || number === 916 || CANNOT_OPEN_DATABASE_TEXT.test(text)) return 'cannotOpenDatabase';
  if ((number !== undefined && UNAVAILABLE_NUMBERS.has(number)) || UNAVAILABLE_TEXT.test(text)) return 'unavailable';
  if (CERTIFICATE_TEXT.test(text)) return 'certificate';
  if ((number !== undefined && PERMISSION_NUMBERS.has(number)) || PERMISSION_TEXT.test(text)) return 'permission';
  if ((code !== undefined && NETWORK_CODES.has(code)) || NETWORK_TEXT.test(text)) return 'network';
  return 'other';
}
