/**
 * Mutating tool handlers keep object ids and model-authored text off info-level log lines; counts
 * stay at info. The Logger removes credential-shaped text for every caller at every level, so no
 * call site has to.
 */
import { describe, expect, it, vi } from 'vitest';
import { AiSession } from '../../../src/ai/session/session';
import { NavigationEngine } from '../../../src/ai/sm/smBase';
import type { DepthIntent } from '../../../src/ai/sm/smTypes';
import { executePresentResult } from '../../../src/ai/tools/handlers/presentResult';
import { Logger } from '../../../src/utils/log';
import { redactSecrets } from '../../../src/utils/redact';
import { directionFromDepth } from '../../../src/engine/shared/explorationDepthContract';
import { buildModel } from './helpers/engineFixture';
import { stubToolServices } from './helpers/toolServices';
import { shippedTurnBudget } from '../../harness/turnBudget';

const BOTH: DepthIntent = { upstream: { levels: 'all', exactness: 'approximate' }, downstream: { levels: 'all', exactness: 'approximate' } };
const node = (id: string, type: 'table' | 'view') => ({ id, type, columns: [] as string[] });

function channel() {
  return { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), trace: vi.fn() };
}

const SECRET = 'hunter2-Zk93';

function completedWorld() {
  const built = buildModel({
    nodes: [node('dbo.O', 'view')], edges: [], origin: 'dbo.O',
  });
  const engine = new NavigationEngine(built.model, built.graph, undefined, {});
  expect(engine.init({ question: 'q', origin: 'dbo.O', analysisMode: 'bb', direction: directionFromDepth(BOTH), depthIntent: BOTH })).toMatchObject({ ok: true });
  engine.getHopContext();
  expect(engine.submitFindings({ verdict: 'analyze', summary: 'S', sections: [{ angle: 'technical', text: 'a' }] }))
    .toMatchObject({ ok: true });
  expect(engine.getHopContext().done).toBe(true);
  const session = new AiSession();
  session.model = built.model; session.graph = built.graph;
  session.stateMachine = engine;
  session.enterCompleted();
  const lines = { info: [] as string[], debug: [] as string[] };
  const { services } = stubToolServices({ session, model: built.model, graph: built.graph });
  (services as { logger: unknown }).logger = {
    info: (line: string) => lines.info.push(line), debug: (line: string) => lines.debug.push(line), warn: () => {}, error: () => {},
  };
  return { session, services, lines };
}

describe('tool handler info-log redaction', () => {
  it('keeps the model-authored view name and title off info lines of a present_result', async () => {
    const { session, services, lines } = completedWorld();
    session.resultGraph = { nodeIds: ['dbo.O'], edges: [], source: 'blackboard', originNodeId: 'dbo.O' };
    (services as { deliverPreview: unknown }).deliverPreview = vi.fn().mockResolvedValue('delivered');
    const { data: result } = await executePresentResult({
      name: 'Confidential payroll view', title: 'Payroll heading secret', summary: 'Origin only.',
      intro: '', closing: '', layout_direction: null, prune_node_ids: [], add_node_ids: [], remove_sections: [], notes: [{ node_id: 'dbo.O', caption: 'The origin note.' }],
      sections: [{ index: null, label: 'Origin', node_ids: ['dbo.O'], text: 'The origin view.' }],
      highlight_groups: [{ index: null, label: 'Origin', color: 'target', node_ids: ['dbo.O'] }],
    }, services);
    expect(result).toEqual({});
    const info = lines.info.join('\n');
    expect(info).toContain('nodes=1');
    expect(info).toContain('sections=1');
    expect(info).not.toContain('Confidential payroll view');
    expect(info).not.toContain('Payroll heading secret');
    const debug = lines.debug.join('\n');
    expect(debug).toContain('Confidential payroll view');
    expect(debug).toContain('Payroll heading secret');
  });
});

describe('Logger redaction', () => {
  it.each(['info', 'debug', 'warn'] as const)('removes a credential from a %s line', (level) => {
    const ch = channel();
    Logger.create(ch as never, 'DB')[level](`Connect failed: Server=x;Password=${SECRET};Database=y`);
    const line = String(ch[level].mock.calls[0][0]);
    expect(line).toContain('Server=x');
    expect(line).not.toContain(SECRET);
  });

  it('states the message on the error line and the stack on the debug line, both redacted', () => {
    const ch = channel();
    const err = Object.assign(new TypeError(`login: Password=${SECRET}`), { code: 'ELOGIN', diagnostic: 'a.b, c' });
    err.stack = `TypeError: login: Password=${SECRET}\n    at connect (db.js:1:1)`;
    Logger.create(ch as never, 'DB').error(`Open Pwd=${SECRET}`, err);
    const errorLines = ch.error.mock.calls.map(([l]) => String(l));
    const debugLines = ch.debug.mock.calls.map(([l]) => String(l));
    expect(errorLines).toEqual(['[DB] FAILED: Open Pwd=[removed] — TypeError code=ELOGIN: login: Password=[removed]']);
    expect(debugLines).toHaveLength(1);
    expect(debugLines[0]).toContain('login: Password=[removed]');
    expect(debugLines[0]).toContain('diagnostic=a.b, c');
    expect(debugLines[0]).toContain('at connect (db.js:1:1)');
    expect([...errorLines, ...debugLines].join('\n')).not.toContain(SECRET);
  });

  it('states a thrown non-Error value on the error line, its credential redacted', () => {
    const ch = channel();
    const log = Logger.create(ch as never, 'DB');
    log.error('Open', `rejected Password=${SECRET}`);
    log.error('Open', 'dbo.Orders');
    log.error('Load', { code: 'no-config' });
    expect(ch.error.mock.calls.map(([l]) => String(l)))
      .toEqual(['[DB] FAILED: Open — NonError: rejected Password=[removed]', '[DB] FAILED: Open — NonError: dbo.Orders', '[DB] FAILED: Load — code=no-config']);
    expect(String(ch.debug.mock.calls[0][0])).toContain('Password=[removed]');
    expect(String(ch.debug.mock.calls[0][0])).not.toContain(SECRET);
  });

  it('redacts escaped quotes, URL passwords containing @, and Cookie headers', () => {
    for (const message of [
      "Invalid object name 'dbo.api_customers'.",
      "Could not find stored procedure 'dbo.api_customers'.",
      "Cannot find the object 'dbo.api_customers', because it does not exist.",
    ]) expect(redactSecrets(message)).toBe(message);
    expect(redactSecrets('password: "abc\\"def123"')).toBe('password: [removed]');
    expect(redactSecrets("client_secret: 'it\\'sMySecret'")).toBe('client_secret: [removed]');
    const urlOut = redactSecrets('https://user:p@ssw0rd123@db.example.com/path');
    expect(urlOut).not.toContain('ssw0rd123');
    expect(urlOut).toBe('https://[removed]@db.example.com/path');
    const tokenUrlOut = redactSecrets('https://alice:sk-proj-secret1234567890@api.example.com/v1');
    expect(tokenUrlOut).toBe('https://[removed]@api.example.com/v1');
    expect(redactSecrets('Cookie: session=MyVal123')).toBe('Cookie: [removed]');
    expect(redactSecrets('Set-Cookie: sid=MyVal123; HttpOnly')).toBe('Set-Cookie: [removed]');
    expect(redactSecrets('"Cookie": "sid=MyVal123"')).toBe('"Cookie": "[removed]"');
    expect(redactSecrets('"Set-Cookie": "sid=MyVal123; HttpOnly"')).toBe('"Set-Cookie": "[removed]"');
    expect(redactSecrets('cookie=MyVal123; path=/')).toBe('cookie=[removed]; path=/');
  });

  it('sanitizes line breaks in Logger.forTurn identifiers', () => {
    const ch = channel();
    Logger.create(ch as never, 'AI').forTurn('t1\nforged', 'r1\r\nforged').info('ok');
    const line = String(ch.info.mock.calls[0][0]);
    expect(line).not.toContain('\n');
    expect(line).not.toContain('\r');
    expect(line).toContain('turn=t1 forged requestId=r1 forged');
  });
});

describe('exact active API key masking in provider errors', () => {
  it('removes a short word-like key from port error, log line, diagnostic, nested cause, and ProviderModelPort failures', async () => {
    const { ProviderModelPort, providerErrorLine, toPortError } = await import('../../../src/ai/model/providerModelPort');
    const { sanitizeProviderError, sanitizeProviderErrorDiagnostic } = await import('../../../src/ai/support/text');
    const shortKey = 'dev123';
    const raw = Object.assign(new Error(`401 Invalid API key provided: ${shortKey}`), {
      status: 401,
      code: `bad_${shortKey}`,
      cause: new Error(`upstream rejected ${shortKey}`),
    });

    expect(sanitizeProviderError(raw.message, shortKey)).not.toContain(shortKey);
    expect(sanitizeProviderErrorDiagnostic(raw, 'turn', shortKey).message).not.toContain(shortKey);
    expect(JSON.stringify(sanitizeProviderErrorDiagnostic(raw, 'turn', shortKey))).not.toContain(shortKey);

    const failure = toPortError(raw, undefined, undefined, undefined, shortKey);
    expect(failure.message).not.toContain(shortKey);
    expect(providerErrorLine('openai-compatible', failure, 'local', shortKey)).not.toContain(shortKey);
    // Downstream callers without the key still receive a scrubbed cause chain.
    expect(JSON.stringify(sanitizeProviderErrorDiagnostic(failure, 'turn'))).not.toContain(shortKey);
    expect(JSON.stringify(sanitizeProviderErrorDiagnostic(failure.cause, 'turn'))).not.toContain(shortKey);

    const errorCodeOnly = toPortError(Object.assign(new Error('denied'), { errorCode: shortKey, type: `err_${shortKey}` }), undefined, undefined, undefined, shortKey);
    expect(providerErrorLine('openai-compatible', errorCodeOnly, 'local')).not.toContain(shortKey);
    expect(JSON.stringify(errorCodeOnly.cause)).not.toContain(shortKey);

    const logged: string[] = [];
    const wireErrors: string[] = [];
    const fakeModel = {
      bindTools: () => fakeModel,
      invoke: vi.fn().mockRejectedValue(raw),
      stream: vi.fn().mockRejectedValue(raw),
    };
    const port = new ProviderModelPort({
      id: 'provider:local',
      identity: { id: 'local', name: 'Local', vendor: 'openai-compatible', family: 'm', version: 'chat' },
      apiKey: shortKey,
      request: (messages) => ({ model: fakeModel as never, messages: [...messages], toolChoice: undefined }),
    }, {
      budget: shippedTurnBudget(0),
      logger: { info: () => {}, debug: () => {}, warn: () => {}, error: (line: string) => logged.push(line) } as never,
      wireLog: (rec) => { if (rec.type === 'wire-error') wireErrors.push(JSON.stringify(rec.diagnostic)); },
    });

    await expect(port.completeText({ messages: [], phase: 'test' })).rejects.toSatisfy(
      (err: Error) => !err.message.includes(shortKey) && !JSON.stringify(sanitizeProviderErrorDiagnostic(err, 'test')).includes(shortKey),
    );
    expect(logged.join('\n')).not.toContain(shortKey);
    expect(wireErrors.join('\n')).not.toContain(shortKey);
  });
});
