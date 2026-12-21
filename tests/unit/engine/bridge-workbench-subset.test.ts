/** A second host validates the messages LoadedWorkbench posts; desktop-only ones stay out. */
import { describe, expect, it } from 'vitest';
import {
  BRIDGE_PROTOCOL_VERSION,
  HostToUiMsgSchema,
  ProjectShellToHostMsgSchema,
  SaveViewResultMsgSchema,
  UiToHostMsgSchema,
  ViewPersistenceScopeSchema,
  WorkbenchToHostMsgSchema,
  validateBridgeFrame,
} from '../../../src/engine/shared/bridgeContract';

/** Every `host.post` type reachable from LoadedWorkbench: App, GraphCanvas, chat, links. */
const WORKBENCH_TYPES = [
  'show-detail', 'update-detail', 'filter-changed', 'render-state', 'view-render-result',
  'save-view', 'delete-view', 'export-file', 'ai-report', 'open-external',
  'log', 'error', 'show-warning', 'reload',
  'chat.ready', 'chat.send', 'chat.followup', 'chat.cancel', 'chat.gate', 'chat.newChat', 'chat.modelCommand', 'chat.selectModel',
];

const SHELL_ONLY_TYPES = [
  'ready', 'open-dacpac', 'load-project', 'save-project', 'delete-project', 'load-demo', 'dacpac-visualize',
  'db-visualize', 'db-connect', 'cancel-load', 'save-wizard-view', 'rebuild', 'request-projects', 'open-settings',
];

const typesOf = (schema: { options: readonly { shape: { type: { value: string } } }[] }) =>
  schema.options.map(option => option.shape.type.value);

describe('workbench-to-host subset', () => {
  it('holds exactly the types LoadedWorkbench posts', () => {
    expect(typesOf(WorkbenchToHostMsgSchema).sort()).toEqual([...WORKBENCH_TYPES].sort());
  });

  it('rejects desktop-only messages', () => {
    for (const type of ['load-demo', 'open-dacpac', 'db-connect', 'save-project']) {
      expect(WorkbenchToHostMsgSchema.safeParse({ type }).success).toBe(false);
    }
  });

  it('keeps the desktop union equal to the workbench set plus the project shell set', () => {
    expect(typesOf(ProjectShellToHostMsgSchema).sort()).toEqual([...SHELL_ONLY_TYPES].sort());
    expect(typesOf(UiToHostMsgSchema).sort()).toEqual([...WORKBENCH_TYPES, ...SHELL_ONLY_TYPES].sort());
    expect(UiToHostMsgSchema.safeParse({ type: 'open-dacpac' }).success).toBe(true);
  });

  it('accepts optional scope and requestId on save-view', () => {
    const profile = {
      id: 'p1',
      name: 'Saved',
      createdAt: '2026-12-20T00:00:00Z',
      filter: {
        schemas: ['dbo'],
        types: ['table'],
        hideIsolated: true,
        focusSchemas: [],
        showExternalRefs: true,
        externalRefTypes: ['file', 'db'],
      },
    };
    expect(WorkbenchToHostMsgSchema.safeParse({
      type: 'save-view',
      projectId: 'catalog',
      profile,
    }).success).toBe(true);
    expect(WorkbenchToHostMsgSchema.safeParse({
      type: 'save-view',
      projectId: 'catalog',
      profile,
      requestId: 'req-1',
      sessionKey: 'viewer',
      sourceId: 'catalog',
      revision: 'v1',
    }).success).toBe(true);
    expect(WorkbenchToHostMsgSchema.safeParse({
      type: 'save-view',
      projectId: 'catalog',
      profile,
      requestId: '',
    }).success).toBe(false);
  });

  it('validates save-view-result with required scope fields', () => {
    expect(ViewPersistenceScopeSchema.safeParse({
      sessionKey: 'viewer',
      sourceId: 'catalog',
      revision: 'v1',
    }).success).toBe(true);
    expect(ViewPersistenceScopeSchema.safeParse({
      sessionKey: '',
      sourceId: 'catalog',
      revision: 'v1',
    }).success).toBe(false);

    const saved = {
      type: 'save-view-result',
      requestId: 'req-1',
      sessionKey: 'viewer',
      sourceId: 'catalog',
      revision: 'v1',
      profileId: 'p1',
      status: 'saved',
    };
    const failed = { ...saved, status: 'failed', error: 'Disk full' };
    expect(SaveViewResultMsgSchema.safeParse(saved).success).toBe(true);
    expect(SaveViewResultMsgSchema.safeParse(failed).success).toBe(true);
    expect(validateBridgeFrame(HostToUiMsgSchema, {
      ...saved,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
    })).toMatchObject({ ok: true, data: saved });
    expect(SaveViewResultMsgSchema.safeParse({ ...saved, revision: '' }).success).toBe(false);
    expect(SaveViewResultMsgSchema.safeParse({ ...saved, status: 'pending' }).success).toBe(false);
  });
});
