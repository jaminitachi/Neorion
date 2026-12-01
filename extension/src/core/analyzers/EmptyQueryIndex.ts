import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { GRAPH_INDEX_REVISION, INDEX_SCHEMA, QUERY_INDEX_REVISION, VERSION, WRAPPER_INDEX_REVISION, type QueryIndex } from '../../mcp/Index';

export function fingerprint(file: string) {
  const { size, mtimeMs } = statSync(file);
  return { size, mtimeMs, sha1: createHash('sha1').update(readFileSync(file)).digest('hex') };
}

export function emptyQueryIndex(): QueryIndex {
  return {
      schema: INDEX_SCHEMA, coverage: 2, generator: VERSION, generatedAt: new Date().toISOString(), root: '.',
      wrapperRevision: WRAPPER_INDEX_REVISION, queryRevision: QUERY_INDEX_REVISION,
      files: Object.create(null), symbols: [], routes: [], renderEdges: [], wrapChains: Object.create(null),
      routeWrap: {}, branches: {}, references: [], fetches: [], serverActions: [], mentions: Object.create(null),
      graphRevision: GRAPH_INDEX_REVISION, graphReferences: {}, graphNames: [], externalCalls: [], externalModules: [],
      unresolvedCalls: {}, fileSymbols: [],
      defaultSymbols: Object.create(null), exportSymbols: {}, runtimeExports: {}, moduleImports: {},
      routeFiles: Object.create(null), layoutStyles: Object.create(null), trpcFiles: []
    };
}
