/** SQL connection failures are classified in the engine, so any host reuses one rule set. */
import { describe, expect, it } from 'vitest';
import { MicrosoftSignInError } from '../../../src/engine/db/dbSession';
import {
  classifyConnectionError,
  errorCode,
  isDriverError,
  isSignInCancelled,
  isTransientConnectionError,
} from '../../../src/engine/db/connectionErrorKind';

const driver = (message: string, fields: { number?: number; code?: string } = {}) =>
  Object.assign(new Error(message), fields);

describe('classifyConnectionError', () => {
  it.each([
    [driver('Login failed for user "a".', { number: 18456 }), 'loginFailed'],
    [driver('Cannot open database "d" requested by the login. The login failed.', { number: 4060 }), 'cannotOpenDatabase'],
    [driver('Database is not currently available', { number: 40613 }), 'unavailable'],
    [driver('self-signed certificate'), 'certificate'],
    [driver('The SELECT permission was denied', { number: 229 }), 'permission'],
    [driver('getaddrinfo ENOTFOUND host', { code: 'ENOTFOUND' }), 'network'],
    [driver('Login not currently configured to accept this token'), 'tokenRejected'],
    [new MicrosoftSignInError('closed'), 'signInCancelled'],
    [new Error('anything else'), 'other'],
  ])('%s is %s', (err, kind) => {
    expect(classifyConnectionError(err)).toBe(kind);
  });
});

describe('connection error predicates', () => {
  it('treats an unavailable server and a dropped connect as transient, a failed login as not', () => {
    expect(isTransientConnectionError(driver('busy', { number: 40501 }))).toBe(true);
    expect(isTransientConnectionError(driver('timeout', { code: 'ETIMEOUT' }))).toBe(true);
    expect(isTransientConnectionError(driver('unknown host', { code: 'ENOTFOUND' }))).toBe(false);
    expect(isTransientConnectionError(driver('Login failed', { number: 18456 }))).toBe(false);
  });

  it('knows a cancelled sign-in and a driver error', () => {
    expect(isSignInCancelled(new MicrosoftSignInError('closed'))).toBe(true);
    expect(isSignInCancelled(new Error('x'))).toBe(false);
    expect(isDriverError(driver('x', { number: 1 }))).toBe(true);
    expect(isDriverError(driver('x', { code: 'ELOGIN' }))).toBe(true);
    expect(isDriverError(new Error('x'))).toBe(false);
  });

  it('unwraps AggregateError wrappers with empty messages', () => {
    const refused = new AggregateError([driver('connect refused', { code: 'ECONNREFUSED' })], '');
    const timedOut = new AggregateError([driver('connect timeout', { code: 'ETIMEDOUT' })], '');
    const tediousTimeout = new AggregateError([driver('timeout', { code: 'ETIMEOUT' })], '');
    const fedAuth = new AggregateError([driver('fedauth failed', { code: 'EFEDAUTH' })], '');
    expect(errorCode(refused)).toBe('ECONNREFUSED');
    expect(classifyConnectionError(refused)).toBe('network');
    expect(isDriverError(refused)).toBe(true);
    expect(isTransientConnectionError(refused)).toBe(false);
    expect(errorCode(timedOut)).toBe('ETIMEDOUT');
    expect(classifyConnectionError(timedOut)).toBe('network');
    expect(isTransientConnectionError(tediousTimeout)).toBe(true);
    expect(errorCode(fedAuth)).toBe('EFEDAUTH');
    expect(isDriverError(fedAuth)).toBe(true);
  });
});
