/**
 * Tests for src/engine/projectStore.ts
 * Focus: Migration and Serialization (Core Data Integrity)
 */

import { describe, it, expect } from 'vitest';
import {
  addFilterProfileTo,
  createProject,
  migrateProjectStore,
  serializeFilter,
  deserializeFilter,
} from '../../../src/engine/projectStore';
import type {
  DacpacConnection,
  DatabaseConnection,
  FilterProfile,
  ProjectStoreDropReport,
  SerializedFilterState,
} from '../../../src/engine/projectStore';
import type { FilterState } from '../../../src/engine/types';
import {
  HostToUiMsgSchema,
  UiToHostMsgSchema,
  StoredConnectionInfoSchema,
} from '../../../src/engine/shared/bridgeContract';
import { stripSensitiveFields } from '../../../src/engine/connectionManager';


const dacpacConn: DacpacConnection = {
  type: 'dacpac',
  path: '/data/AdventureWorks.dacpac',
  displayName: 'AdventureWorks',
  schemas: ['dbo', 'Sales'],
};

const dbConn: DatabaseConnection = {
  type: 'database',
  connectionInfo: {
    server: 'myserver',
    database: 'SalesDB',
    user: 'sa',
    authenticationType: 'SqlLogin',
    port: 1433,
  },
  sourceName: 'SalesDB (myserver)',
  schemas: ['dbo', 'Sales'],
};


function version1Store(projects: unknown[], lastOpenedId: string | null = null) {
  return { schemaVersion: 1, projects, lastOpenedId };
}

describe('migrateProjectStore', () => {
  it('returns empty store for invalid inputs', () => {
    for (const input of [
      null, undefined, 'string-value',
      { schemaVersion: 99, projects: [], lastOpenedId: null },
      { schemaVersion: 1, projects: 'oops', lastOpenedId: null },
    ]) {
      const s = migrateProjectStore(input);
      expect(s.schemaVersion, `schemaVersion 1 for ${JSON.stringify(input)}`).toBe(1);
      expect(s.projects.length, `no projects for ${JSON.stringify(input)}`).toBe(0);
    }
  });

  it('preserves valid v1 data for both connection types without a drop report', () => {
    const reports: ProjectStoreDropReport[] = [];
    const report = (entry: ProjectStoreDropReport) => reports.push(entry);
    const projD = createProject('AW', dacpacConn);
    const sD = migrateProjectStore(version1Store([projD], projD.id), report);
    expect(sD.projects.length, 'dacpac: one project').toBe(1);
    expect(sD.projects[0].id, 'dacpac: id preserved').toBe(projD.id);
    expect(sD.lastOpenedId, 'dacpac: lastOpenedId preserved').toBe(projD.id);
    const projDb = createProject('DB', dbConn);
    const sDb = migrateProjectStore(version1Store([projDb]), report);
    expect(sDb.projects.length, 'database: one project').toBe(1);
    const c = sDb.projects[0].connection as DatabaseConnection;
    expect(c.sourceName, 'database: sourceName preserved').toBe(dbConn.sourceName);
    expect(reports, 'callback not invoked').toEqual([]);
  });

  it('filters out malformed project entries', () => {
    const valid = createProject('OK', dacpacConn);
    const badNoId = { name: 'Missing id', createdAt: 'x', updatedAt: 'x', connection: dacpacConn };
    const badConnType = { id: 'x', name: 'Bad conn', createdAt: 'x', updatedAt: 'x', connection: { type: 'ftp', host: 'foo' } };
    const badNoPath = { id: 'bad', name: 'Bad', createdAt: 'x', updatedAt: 'x', connection: { type: 'dacpac', displayName: 'AW', schemas: [] } };
    const badInfo = { id: 'bad-ci', name: 'Malformed DB', createdAt: 'x', updatedAt: 'x', connection: { type: 'database', connectionInfo: 'not-an-object', sourceName: 'x', schemas: [] } };
    const raw = version1Store([valid, badNoId, badConnType, badNoPath, badInfo]);
    const s = migrateProjectStore(raw);
    expect(s.projects.length, 'only valid project retained').toBe(1);
    expect(s.projects[0].id, 'valid project preserved').toBe(valid.id);
  });

  const integrated = { server: 'corp-sql', database: 'Warehouse', authenticationType: 'Integrated' };
  const sqlLogin = { server: 'srv', database: 'DB', user: 'sa', authenticationType: 'SqlLogin' };

  it.each<[string, object, object]>([
    ['an Integrated-auth record without user or port', integrated, integrated],
    ['a string-encoded port from older serializations', { ...sqlLogin, port: '1433' }, { ...sqlLogin, port: 1433 }],
    ['the wider fields an older build persisted', { ...dbConn.connectionInfo, applicationName: 'vscode-mssql', connectTimeout: 30, multiSubnetFailover: false, persistSecurityInfo: true }, dbConn.connectionInfo],
  ])('keeps a database project carrying %s', (_case, connectionInfo, expected) => {
    const legacy = {
      id: 'legacy', name: 'Legacy DB', createdAt: 'x', updatedAt: 'x',
      connection: { type: 'database', connectionInfo, sourceName: 'Legacy (srv)', schemas: ['dbo'] },
    };
    const s = migrateProjectStore(version1Store([legacy], 'legacy'));
    expect(s.projects.length, 'the project survives the upgrade').toBe(1);
    expect((s.projects[0].connection as DatabaseConnection).connectionInfo).toEqual(expected);
  });

  it('keeps a project whose saved views carry unknown keys at every nested level', () => {
    const project = createProject('Views', dacpacConn);
    const withViews = {
      ...project,
      filterProfiles: [{
        id: 'view-1',
        name: 'AI View',
        createdAt: '2026-01-01T00:00:00.000Z',
        source: 'ai',
        filter: { ...serializeFilter(sampleFilter), futureFilterFlag: true },
        positions: { '[dbo].[FactSales]': { x: 1, y: 2, z: 3 } },
        viewport: { x: 0, y: 0, zoom: 1, futureViewportField: 'x' },
        aiMetadata: {
          createdAt: '2026-01-01T00:00:00.000Z',
          modelName: 'Test Model',
          highlightGroups: [{ label: 'Sources', color: 'source', nodeIds: ['[dbo].[FactSales]'], futureGroupField: 1 }],
          badges: [{ nodeId: '[dbo].[FactSales]', text: '1 Source', futureBadgeField: 1 }],
          notes: [{ nodeId: '[dbo].[FactSales]', text: 'note', futureNoteField: 1 }],
          columnAspect: {
            edges: [{
              hopNode: '[dbo].[FactSales]',
              fromNode: '[dbo].[DimDate]',
              toNode: '[dbo].[FactSales]',
              fromCol: 'DateKey',
              toCol: 'DateKey',
              futureEdgeField: 1,
            }],
          },
        },
      }],
    };
    const s = migrateProjectStore(version1Store([withViews]));
    expect(s.projects.length, 'project with an unrecognised view field survives').toBe(1);
    const profile = s.projects[0].filterProfiles?.[0];
    expect(profile?.name, 'saved view retained').toBe('AI View');
    expect(profile).not.toHaveProperty('positions');
    expect(profile).not.toHaveProperty('viewport');
    expect(Object.keys(profile?.aiMetadata?.badges[0] ?? {}), 'badge fields stripped').toEqual(['nodeId', 'text']);
    expect(profile?.aiMetadata?.columnAspect?.edges[0].toCol, 'column-trace edge retained').toBe('DateKey');
  });
});


describe('migrateProjectStore drop reporting', () => {
  it('reports the dropped count and offending field paths', () => {
    const valid = createProject('OK', dacpacConn);
    const badNoId = { name: 'Missing id', createdAt: 'x', updatedAt: 'x', connection: dacpacConn };
    const project = createProject('Unsafe', dbConn);
    const leaked = {
      ...project,
      connection: {
        ...project.connection,
        connectionInfo: { ...dbConn.connectionInfo, password: 'secret' },
      },
    };
    const reports: ProjectStoreDropReport[] = [];
    const s = migrateProjectStore(
      version1Store([valid, badNoId, leaked]),
      (report) => reports.push(report),
    );

    expect(s.projects.length, 'valid and strippable projects retained').toBe(2);
    expect(reports.length, 'reported once for the whole store').toBe(1);
    expect(reports[0].dropped, 'only the record missing a required field counted').toBe(1);
    expect(reports[0].issuePaths, 'missing id reported by path').toContain('id');
    expect(reports[0].issuePaths.join('|'), 'no field values leaked').not.toContain('secret');
    const stripped = s.projects.find((p) => p.name === 'Unsafe');
    expect(
      Object.keys((stripped!.connection as DatabaseConnection).connectionInfo),
      'credential stripped from the retained record',
    ).not.toContain('password');
  });

  it('reports records abandoned by an unknown schema version', () => {
    const reports: ProjectStoreDropReport[] = [];
    const s = migrateProjectStore(
      { schemaVersion: 99, projects: [createProject('A', dacpacConn)], lastOpenedId: null },
      (report) => reports.push(report),
    );

    expect(s.projects.length, 'store reset').toBe(0);
    expect(reports.length, 'abandonment reported').toBe(1);
    expect(reports[0].dropped, 'abandoned record counted').toBe(1);
    expect(reports[0].issuePaths, 'cause identified').toEqual(['schemaVersion']);
  });
});

describe('stripSensitiveFields → persisted shape', () => {
  const liveShapedConnection = {
    server: 'sql.example.net',
    database: 'AdventureWorks',
    authenticationType: 'Integrated',
    port: 1433,
    password: 'hunter2',
    connectionString: 'Server=sql.example.net;Password=hunter2',
    applicationName: 'vscode-mssql',
    connectTimeout: 30,
    persistSecurityInfo: true,
    multipleActiveResultSets: false,
  } as unknown as Record<string, unknown>;

  it('drops secrets and unknown runtime fields, keeping the fields worth keeping', () => {
    const stored = stripSensitiveFields(liveShapedConnection) as Record<string, unknown>;
    expect(stored.password).toBeUndefined();
    expect(stored.connectionString).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('hunter2');
    for (const key of ['applicationName', 'connectTimeout', 'persistSecurityInfo', 'multipleActiveResultSets']) {
      expect(stored[key], `${key} must not be persisted`).toBeUndefined();
    }
    expect(stored).toMatchObject({ server: 'sql.example.net', database: 'AdventureWorks', authenticationType: 'Integrated', port: 1433 });
  });

  it('survives a full save-then-load cycle without dropping the project', () => {
    const project = createProject('Live', {
      type: 'database',
      connectionInfo: stripSensitiveFields(liveShapedConnection),
      sourceName: 'sql.example.net / AdventureWorks',
      schemas: ['dbo'],
    });
    let report: ProjectStoreDropReport | undefined;
    const store = migrateProjectStore(
      version1Store([project], project.id),
      (r) => { report = r; },
    );
    expect(report, 'no project may be dropped').toBeUndefined();
    expect(store.projects).toHaveLength(1);
  });

  it('fails at save time on a record the strict read side would drop', () => {
    const serverScoped = {
      server: 'sql.example.net',
      authenticationType: 'Integrated',
    } as unknown as Record<string, unknown>;
    expect(() => stripSensitiveFields(serverScoped)).toThrow();
  });
});

describe('stored connection provider fields', () => {
  const base = { server: 'sql.example.net', database: 'AdventureWorks' };

  it('a record written before provider selection reads as valid and carries no provider', () => {
    const parsed = StoredConnectionInfoSchema.parse({ ...base, authenticationType: 'SqlLogin', user: 'sa' });
    expect(parsed.provider).toBeUndefined();
    expect(parsed.connectionId).toBeUndefined();
  });

  it('a built-in record round-trips through a full save-then-load cycle', () => {
    const project = createProject('Built-in', {
      type: 'database',
      connectionInfo: { ...base, authenticationType: 'sqlLogin', user: 'sa', provider: 'builtIn', connectionId: 'c-1' },
      sourceName: 'sql.example.net / AdventureWorks',
      schemas: ['dbo'],
    });
    const store = migrateProjectStore(version1Store([project], project.id));
    const connection = store.projects[0].connection;
    expect(connection.type === 'database' && connection.connectionInfo).toMatchObject({ provider: 'builtIn', connectionId: 'c-1' });
  });

  it('rejects an unknown provider and still rejects a password key', () => {
    expect(StoredConnectionInfoSchema.safeParse({ ...base, provider: 'carrierPigeon' }).success).toBe(false);
    expect(StoredConnectionInfoSchema.safeParse({ ...base, provider: 'builtIn', password: 'x' }).success).toBe(false);
  });
});

describe('project bridge contract', () => {
  it('preserves the complete current project shape in projects-list messages', () => {
    const project = createProject('AW', dacpacConn);
    const parsed = HostToUiMsgSchema.parse({
      type: 'projects-list',
      projects: [project],
      lastOpenedId: project.id,
      lastWizardView: 'projects',
    });

    expect(parsed.type).toBe('projects-list');
    if (parsed.type !== 'projects-list') throw new Error('Expected projects-list message');
    expect(parsed.projects[0]).toEqual(project);
  });

  const unsafe = createProject('Unsafe', dacpacConn);

  it.each<[string, object, boolean]>([
    ['accepts a dacpac project', createProject('AW', dacpacConn), true],
    ['rejects unknown connection fields', { ...unsafe, connection: { ...unsafe.connection, password: 'secret' } }, false],
    ['rejects a database connection, since the host alone writes connection records,', createProject('Live', dbConn), false],
  ])('%s in a save-project message', (_case, project, accepted) => {
    expect(UiToHostMsgSchema.safeParse({ type: 'save-project', project }).success).toBe(accepted);
  });
});


describe('bookmark view-shape fields', () => {
  const baseProfile = (extra: Partial<FilterProfile>): FilterProfile => ({
    id: 'view-1',
    name: 'Sales focus',
    createdAt: '2026-08-20T12:00:00.000Z',
    filter: {
      schemas: ['Sales'],
      types: ['table'],
      searchTerm: '',
      hideIsolated: false,
      focusSchemas: [],
      showExternalRefs: true,
      externalRefTypes: [],
    },
    ...extra,
  });

  it('a profile carrying the view shape round-trips through save, persistence read, and projects-list', () => {
    const profile = baseProfile({
      graphMode: 'overview',
      expandedSchemaView: { focusNodeId: null, expandedSchemas: ['Sales', 'dbo'] },
      showExpandedSchemaClusters: false,
    });

    const saved = UiToHostMsgSchema.safeParse({ type: 'save-view', projectId: 'p1', profile });
    expect(saved.success).toBe(true);

    const project = createProject('AW', dacpacConn);
    const store = {
      schemaVersion: 1 as const,
      projects: addFilterProfileTo([project], project.id, profile),
      lastOpenedId: project.id,
    };
    const reloaded = migrateProjectStore(JSON.parse(JSON.stringify(store)));
    expect(reloaded.projects[0].filterProfiles?.[0]).toEqual(profile);

    const outbound = HostToUiMsgSchema.safeParse({
      type: 'projects-list',
      projects: reloaded.projects,
      lastOpenedId: reloaded.lastOpenedId,
    });
    expect(outbound.success).toBe(true);
  });

  it('a 1.0.3-shaped profile without view-shape fields loads and re-saves unchanged', () => {
    const legacy = baseProfile({});
    const project = { ...createProject('AW', dacpacConn), filterProfiles: [legacy] };

    const reloaded = migrateProjectStore(version1Store([project], project.id));
    const restored = reloaded.projects[0].filterProfiles?.[0];
    expect(restored).toEqual(legacy);
    expect(restored).not.toHaveProperty('graphMode');
    expect(restored).not.toHaveProperty('expandedSchemaView');
    expect(restored).not.toHaveProperty('showExpandedSchemaClusters');

    const resaved = UiToHostMsgSchema.safeParse({ type: 'save-view', projectId: project.id, profile: restored });
    expect(resaved.success).toBe(true);
  });
});


const sampleFilter: FilterState = {
  schemas: new Set(['dbo', 'Sales']),
  types: new Set(['table', 'view']),
  searchTerm: 'Order',
  hideIsolated: false,
  focusSchemas: new Set(['dbo']),
  showExternalRefs: true,
  externalRefTypes: new Set(['file']),
  exclusionPatterns: ['%tmp%', '^etl\\.'],
};

describe('serializeFilter / deserializeFilter', () => {
  it('roundtrip: serialize then deserialize preserves all fields', () => {
    const s = serializeFilter(sampleFilter);
    expect(Array.isArray(s.schemas), 'schemas is array').toBe(true);
    expect(Array.isArray(s.types), 'types is array').toBe(true);
    const restored = deserializeFilter(s);
    expect(restored.schemas instanceof Set, 'schemas restored to Set').toBe(true);
    expect(restored.types instanceof Set, 'types restored to Set').toBe(true);
    expect(restored.schemas.has('dbo'), 'dbo in schemas').toBe(true);
    expect(restored.schemas.has('Sales'), 'Sales in schemas').toBe(true);
    expect(restored.types.has('table'), 'table in types').toBe(true);
    expect(restored.searchTerm, 'searchTerm roundtrip').toBe('Order');
    expect(restored.hideIsolated, 'hideIsolated roundtrip').toBe(false);
    expect(restored.focusSchemas.has('dbo'), 'dbo in focusSchemas').toBe(true);
    expect(restored.showExternalRefs, 'showExternalRefs roundtrip').toBe(true);
    expect(restored.externalRefTypes.has('file'), 'file in externalRefTypes').toBe(true);
    expect(restored.exclusionPatterns.length, 'exclusionPatterns count').toBe(2);
    expect(restored.exclusionPatterns[0], 'first exclusionPattern').toBe('%tmp%');
  });

  it('deserializeFilter defaults exclusionPatterns when absent', () => {
    const s: SerializedFilterState = {
      schemas: ['dbo'], types: ['table'], searchTerm: '', hideIsolated: false,
      focusSchemas: [], showExternalRefs: true, externalRefTypes: [],
    };
    const restored = deserializeFilter(s);
    expect(restored.exclusionPatterns.length, 'defaults to empty array').toBe(0);
  });
});
