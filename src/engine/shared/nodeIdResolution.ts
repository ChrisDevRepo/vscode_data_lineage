/**
 * Canonical node-id resolution shared by the engine, AI tools and webview.
 */
import { normalizeName } from './sqlIdentifier';
import { quoteIdentifier, schemaKey, splitSqlName, stripBrackets } from '../../utils/sql';
import type { DatabaseModel } from '../types';

/** Makes formatting characters and outer whitespace insignificant to node reference matching. */
export function normalizeNodeReferenceText(raw: string): string {
  return raw.replace(/\p{Cf}/gu, '').trim();
}

/**
 * Resolves a user/model-supplied node id against a canonical node map. Accepts equivalent
 * identifier delimiters and CI case variants; CS requires exact catalog casing. Returns the
 * canonical id present in `nodeMap` or `null`.
 *
 * @param identifierCaseSensitive - Checked source catalog policy; true forbids guessed identifier
 *   casing.
 */
export function resolveModelNodeId(raw: string, nodeMap: Map<string, unknown>, identifierCaseSensitive = false): string | null {
  const input = normalizeNodeReferenceText(raw ?? '');
  if (!input) return null;

  if (identifierCaseSensitive) {
    if (nodeMap.has(input)) return input;
    const canonical = normalizeName(input, true);
    return nodeMap.has(canonical) ? canonical : fileSourceNamed(input, nodeMap, true);
  }

  const candidates = new Set<string>([input, input.toLowerCase(), normalizeName(input)]);

  for (const candidate of candidates) {
    if (nodeMap.has(candidate)) return candidate;
  }

  for (const key of nodeMap.keys()) {
    if (candidates.has(key.toLowerCase())) return key;
  }

  return fileSourceNamed(input, nodeMap, false);
}

/** A file source id is a hash: the `[].[file]` name shown for it resolves when one file owns it. */
function fileSourceNamed(input: string, nodeMap: Map<string, unknown>, identifierCaseSensitive: boolean): string | null {
  if (!input.startsWith('[].[')) return null;
  const wanted = schemaKey(input, identifierCaseSensitive);
  const owners = [...nodeMap].filter(([, value]) => {
    const node = value as { name: string; externalType?: string } | null;
    return node?.externalType === 'file' && schemaKey(`[].${quoteIdentifier(node.name)}`, identifierCaseSensitive) === wanted;
  });
  return owners.length === 1 ? owners[0][0] : null;
}

/** Legacy short key used only to resolve saved external-file references. */
export function legacyExternalFileId(url: string): string {
  let hash = 0;
  for (let i = 0; i < url.length; i++) {
    hash = (hash << 5) - hash + url.charCodeAt(i);
    hash |= 0;
  }
  return `[__ext__].[${Math.abs(hash).toString(16).padStart(8, '0').slice(0, 8)}]`;
}

/**
 * Resolves persisted references by unique ownership, including legacy delimiter/URL aliases.
 * Current tool/SQL inputs must use {@link resolveModelNodeId}, never this legacy recovery path.
 * The legacy aliases cannot be dropped after one migration pass: a view with a reference the loaded
 * model lacks stays unversioned until a model holding that reference loads.
 */
export function createSavedReferenceResolver(
  model: Pick<DatabaseModel, 'nodes' | 'schemas' | 'identifierCaseSensitive'>,
  nodeIdEncodingVersion?: 2,
): {
  nodeId: (raw: string) => string | null;
  schema: (raw: string) => string | null;
} {
  const ids = new Map<string, string | null>();
  const schemas = new Map<string, string | null>();
  const cs = model.identifierCaseSensitive === true;
  const own = (map: Map<string, string | null>, key: string, owner: string): void => {
    map.set(key, map.has(key) && map.get(key) !== owner ? null : owner);
  };
  for (const node of model.nodes) {
    own(ids, node.id, node.id);
    if (node.externalType === 'file') {
      if (node.externalUrl !== undefined) own(ids, legacyExternalFileId(node.externalUrl), node.id);
      for (const alias of node.externalFileIdAliases ?? []) own(ids, alias, node.id);
    }
  }
  for (const schema of model.schemas) {
    own(schemas, schemaKey(schema.name, cs), schema.name);
  }
  if (nodeIdEncodingVersion !== 2) {
    const exactIds = new Set(model.nodes.map(node => node.id));
    for (const node of model.nodes) {
      if (node.externalUrl !== undefined) {
        continue;
      }
      // Reproduce only the prior saved spelling, from the source's actual delimiters.
      const parts = splitSqlName(node.fullName).map((part) => {
        const decoded = stripBrackets(part);
        return part.startsWith('[')
          ? decoded.replace(/""/g, '"')
          : part.startsWith('"')
            ? decoded.replace(/\]\]/g, ']')
            : decoded;
      });
      const quote = (part: string): string => (cs ? quoteIdentifier(part) : `[${part.toLowerCase()}]`);
      const alias =
        parts.length >= 4
          ? `[__external__].${quote(parts[parts.length - 1])}`
          : parts.map(quote).join('.');
      own(ids, alias, node.id);
      // Earlier releases saved a four-part name as its last three parts; an object of that exact
      // id keeps it.
      const lastThree = parts.length === 4 ? parts.slice(1).map(quote).join('.') : undefined;
      if (lastThree && !exactIds.has(lastThree)) own(ids, lastThree, node.id);
      // Reconstructed virtual names lost delimiters: metadata had 1/2 quote reductions, bodies 2/3.
      if (node.externalType === 'db') {
        for (const sites of [2, 3]) {
          let aliases = [''];
          for (const raw of splitSqlName(node.fullName).map(stripBrackets)) {
            const variants = new Set<string>();
            let part = raw;
            for (let stage = 1; stage <= sites; stage++) {
              part = part.replace(/""/g, '"');
              if (stage >= sites - 1) {
                variants.add(quote(part));
                variants.add(quote(part.replace(/\]\]/g, ']')));
              }
            }
            aliases = aliases.flatMap(prefix => [...variants].map(part => (prefix ? `${prefix}.${part}` : part)));
          }
          for (const alias of aliases) own(ids, alias, node.id);
        }
      }
      if (node.schema && parts.length === 2) own(schemas, schemaKey(parts[0], cs), node.schema);
    }
  }
  return {
    nodeId: (raw) => ids.get(raw) ?? null,
    schema: (raw) => schemas.get(schemaKey(raw, cs)) ?? null,
  };
}
