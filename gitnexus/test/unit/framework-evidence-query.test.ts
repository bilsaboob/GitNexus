import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FrameworkEvidence,
  FrameworkFact,
  FrameworkRange,
} from '../../src/core/graph/framework-evidence.js';

const db = vi.hoisted(() => ({ executeQuery: vi.fn(), executeParameterized: vi.fn() }));
vi.mock('../../src/core/lbug/pool-adapter.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/lbug/pool-adapter.js')>()),
  ...db,
}));

import {
  enrichFrameworkEvidence,
  FRAMEWORK_EVIDENCE_FACT_LIMIT,
} from '../../src/mcp/local/framework-evidence.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { LBUG_QUERY_BATCH_SIZE } from '../../src/core/lbug/query-batch.js';

const SOURCE = [
  'import { createSignal, onCleanup } from "solid-js";',
  'export function Panel() {',
  '  const marker = "\u{1f9ed}"; const [count] = createSignal(0);',
  '  onCleanup(() => release());',
  '  return count;',
  '}',
  'export function Neighbor() {',
  '  return createSignal(1);',
  '}',
];

function range(line: number, text: string): FrameworkRange {
  const startColumn = SOURCE[line - 1].indexOf(text);
  if (startColumn < 0) throw new Error(`Missing fixture text: ${text}`);
  return { startLine: line, startColumn, endLine: line, endColumn: startColumn + text.length };
}

const SIGNAL: FrameworkFact = {
  kind: 'role',
  term: 'solid.signal',
  subject: { ...range(3, 'count'), name: 'count' },
  range: range(3, 'createSignal(0)'),
  provenance: { module: 'solid-js', name: 'createSignal' },
};
const CLEANUP: FrameworkFact = {
  kind: 'relation',
  term: 'solid.cleanup-registration',
  subject: range(4, 'onCleanup(() => release())'),
  target: range(4, '() => release()'),
  range: range(4, 'onCleanup(() => release())'),
  provenance: { module: 'solid-js', name: 'onCleanup' },
};
const NEIGHBOR: FrameworkFact = {
  ...SIGNAL,
  subject: range(8, 'createSignal(1)'),
  range: range(8, 'createSignal(1)'),
};
const EVIDENCE: FrameworkEvidence = {
  version: 1,
  coordinateEncoding: 'utf16',
  coverage: 'file-local',
  truncated: false,
  facts: [SIGNAL, CLEANUP, NEIGHBOR],
};
const PANEL = {
  id: 'Function:src/panel.tsx:Panel',
  name: 'Panel',
  type: 'Function',
  filePath: 'src/panel.tsx',
  startLine: 1,
  endLine: 5,
  content: SOURCE.slice(1, 6).join('\n'),
};
const COLUMNS = [{ name: 'frameworkEvidence', type: 'STRING' }];

function target() {
  return {
    id: PANEL.id,
    name: PANEL.name,
    type: PANEL.type,
    filePath: PANEL.filePath,
    startLine: 2,
    endLine: 6,
  };
}

function metadataReads() {
  return db.executeParameterized.mock.calls.filter(([, query]) =>
    query.includes('frameworkEvidence'),
  );
}

function makeBackend() {
  const backend = new LocalBackend();
  vi.spyOn(backend as any, 'selectToolRepository').mockResolvedValue({
    id: 'fixture',
    name: 'fixture',
    lbugPath: 'fixture-db',
    repoPath: '/fixture',
  });
  vi.spyOn(backend as any, 'ensureInitialized').mockResolvedValue(undefined);
  vi.spyOn(backend as any, 'readToolMetadata').mockResolvedValue(null);
  vi.spyOn(backend as any, 'withToolStaleness').mockImplementation(async (_repo, result) => result);
  vi.spyOn(backend as any, 'computeEpistemicBoundary').mockResolvedValue({ epistemic: 'exact' });
  vi.spyOn(backend as any, 'resolveSymbolCandidates').mockResolvedValue({
    kind: 'ok',
    symbol: PANEL,
    resolvedLabel: PANEL.type,
  });
  vi.spyOn(backend as any, 'bm25Search').mockResolvedValue({ results: [], ftsUsed: true });
  vi.spyOn(backend as any, 'semanticSearch').mockResolvedValue([]);
  return backend;
}

beforeEach(() => {
  vi.restoreAllMocks();
  db.executeQuery.mockReset().mockResolvedValue(COLUMNS);
  db.executeParameterized.mockReset().mockImplementation(async (_db, query, params) =>
    query.includes('frameworkEvidence')
      ? params.fileIds.map((fileId: string) => ({
          fileId,
          frameworkEvidence: JSON.stringify(EVIDENCE),
        }))
      : [],
  );
});

describe('bounded framework evidence reads', () => {
  it('scopes facts to the symbol while preserving source spans and file-level facts', async () => {
    const symbol = target();
    const file = { type: 'File', filePath: PANEL.filePath };
    await enrichFrameworkEvidence('fixture-db', [symbol, file]);

    expect(symbol).toEqual({
      ...target(),
      frameworkEvidence: { ...EVIDENCE, facts: [SIGNAL, CLEANUP] },
    });
    expect(file).toEqual({ type: 'File', filePath: PANEL.filePath, frameworkEvidence: EVIDENCE });
    const { startLine, startColumn, endColumn } = (symbol as any).frameworkEvidence.facts[0].range;
    expect(SOURCE[startLine - 1].slice(startColumn, endColumn)).toBe('createSignal(0)');
    expect(startColumn).toBeGreaterThan([...SOURCE[startLine - 1].slice(0, startColumn)].length);
    expect(metadataReads()).toHaveLength(1);
    const [, query, params] = metadataReads()[0];
    expect(query).toContain('MATCH (f:File) WHERE f.id IN $fileIds');
    expect(params).toEqual({ fileIds: ['File:src/panel.tsx'] });
  });

  it.each([
    undefined,
    null,
    '',
    '{broken',
    '{}',
    JSON.stringify({ ...EVIDENCE, version: 2 }),
    JSON.stringify({ ...EVIDENCE, facts: [] }),
  ])('omits absent, invalid, forward-version, or empty metadata (%#)', async (value) => {
    db.executeParameterized.mockResolvedValue([
      { fileId: 'File:src/panel.tsx', frameworkEvidence: value },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toEqual(target());
    expect(symbol).not.toHaveProperty('frameworkEvidence');
  });

  it('probes old schemas without binding the missing column, and rechecks on the next request', async () => {
    db.executeQuery.mockResolvedValueOnce([{ name: 'content', type: 'STRING' }]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toEqual(target());
    expect(db.executeParameterized).not.toHaveBeenCalled();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toHaveProperty('frameworkEvidence');
    expect(db.executeQuery).toHaveBeenCalledTimes(2);
  });

  it('preserves truncation even when no facts could safely be emitted', async () => {
    const evidence = { ...EVIDENCE, facts: [], truncated: true };
    db.executeParameterized.mockResolvedValue([
      { fileId: 'File:src/panel.tsx', frameworkEvidence: JSON.stringify(evidence) },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toEqual({ ...target(), frameworkEvidence: evidence });
  });

  it.each(['catalog', 'metadata'])(
    'keeps ordinary results intact on a failed %s read',
    async (lane) => {
      if (lane === 'catalog') db.executeQuery.mockRejectedValue(new Error('read unavailable'));
      else db.executeParameterized.mockRejectedValue(new Error('read unavailable'));
      const symbol = target();
      await enrichFrameworkEvidence('fixture-db', [symbol]);
      expect(symbol).toEqual(target());
    },
  );

  it('does no reads for an empty page or unknown symbol bounds', async () => {
    await enrichFrameworkEvidence('fixture-db', []);
    const symbols = [
      { ...target(), startLine: undefined },
      { ...target(), endLine: undefined },
      { ...target(), startLine: 0 },
      { ...target(), endLine: 1 },
    ];
    await enrichFrameworkEvidence('fixture-db', symbols);
    expect(symbols.every((symbol) => !('frameworkEvidence' in symbol))).toBe(true);
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(db.executeParameterized).not.toHaveBeenCalled();
  });

  it('retains a relation targeting the symbol without inventing an executable edge', async () => {
    const relation = { ...CLEANUP, subject: NEIGHBOR.subject, range: NEIGHBOR.range };
    db.executeParameterized.mockResolvedValue([
      ['File:src/panel.tsx', JSON.stringify({ ...EVIDENCE, facts: [relation] })],
    ]);
    db.executeQuery.mockResolvedValue([['frameworkEvidence', 'STRING']]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toEqual({ ...target(), frameworkEvidence: { ...EVIDENCE, facts: [relation] } });
  });

  it('caps facts in stored order and preserves ingestion truncation', async () => {
    const facts = Array.from({ length: FRAMEWORK_EVIDENCE_FACT_LIMIT + 1 }, (_, i) => ({
      ...SIGNAL,
      term: `fixture.role-${i}`,
    }));
    db.executeParameterized.mockResolvedValue([
      { fileId: 'File:src/panel.tsx', frameworkEvidence: JSON.stringify({ ...EVIDENCE, facts }) },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect((symbol as any).frameworkEvidence).toEqual({
      ...EVIDENCE,
      facts: facts.slice(0, FRAMEWORK_EVIDENCE_FACT_LIMIT),
      truncated: true,
      diagnostics: [
        {
          code: 'response-fact-limit',
          count: 1,
          detail: 'Additional facts remain stored on the indexed File row.',
        },
      ],
    });
    db.executeParameterized.mockResolvedValue([
      {
        fileId: 'File:src/panel.tsx',
        frameworkEvidence: JSON.stringify({ ...EVIDENCE, facts: [SIGNAL], truncated: true }),
      },
    ]);
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect((symbol as any).frameworkEvidence).toEqual({
      ...EVIDENCE,
      facts: [SIGNAL],
      truncated: true,
    });
  });

  it('deduplicates and chunks exact IDs without interpolating paths into Cypher', async () => {
    const symbols = Array.from({ length: LBUG_QUERY_BATCH_SIZE + 1 }, (_, i) => ({
      ...target(),
      filePath: `src/quote'${i}.tsx`,
    }));
    await enrichFrameworkEvidence('fixture-db', [...symbols, symbols[0]]);
    const reads = metadataReads();
    expect(reads).toHaveLength(2);
    expect(reads.map(([, , params]) => params.fileIds.length)).toEqual([LBUG_QUERY_BATCH_SIZE, 1]);
    expect(reads.flatMap(([, , params]) => params.fileIds)).toEqual(
      symbols.map((symbol) => `File:${symbol.filePath}`),
    );
    expect(reads.every(([, query]) => !query.includes("quote'"))).toBe(true);
  });

  it('preserves usable facts and raw observations when one record is unfamiliar', async () => {
    const unfamiliar = { kind: 'future-contract', payload: 'source observation' };
    db.executeParameterized.mockResolvedValue([
      {
        fileId: 'File:src/panel.tsx',
        frameworkEvidence: JSON.stringify({ ...EVIDENCE, facts: [SIGNAL, unfamiliar] }),
      },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect((symbol as any).frameworkEvidence).toMatchObject({
      facts: [SIGNAL],
      unparsedFacts: [JSON.stringify(unfamiliar)],
      diagnostics: [{ code: 'uninterpreted-facts', count: 1 }],
    });
  });

  it('retains source data without promoting an unsafe display name to a symbol identity', async () => {
    const fact = { ...SIGNAL, subject: { ...SIGNAL.subject, name: 'bad\0name' } };
    db.executeParameterized.mockResolvedValue([
      {
        fileId: 'File:src/panel.tsx',
        frameworkEvidence: JSON.stringify({ ...EVIDENCE, facts: [fact] }),
      },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    const evidence = (symbol as any).frameworkEvidence;
    expect(evidence.facts).toHaveLength(1);
    expect(evidence.facts[0].subject).not.toHaveProperty('name');
    expect(evidence.unparsedFacts).toEqual([JSON.stringify(fact)]);
    expect(evidence.diagnostics).toContainEqual({ code: 'unusable-display-fields', count: 1 });
  });

  it('does not confuse foreign declaration coordinates with a local symbol window', async () => {
    const foreign = {
      ...CLEANUP,
      subject: NEIGHBOR.subject,
      range: NEIGHBOR.range,
      target: {
        ...CLEANUP.target,
        filePath: 'src/elsewhere.ts',
        nodeId: 'Function:src/elsewhere.ts:cleanup',
        resolution: 'resolved',
      },
    };
    db.executeParameterized.mockResolvedValue([
      {
        fileId: 'File:src/panel.tsx',
        frameworkEvidence: JSON.stringify({
          ...EVIDENCE,
          resolution: 'workspace',
          facts: [foreign],
        }),
      },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toEqual(target());
  });

  it('exposes unresolved diagnostics even when no qualified fact fits the symbol', async () => {
    const evidence = {
      ...EVIDENCE,
      facts: [],
      diagnostics: [{ code: 'returned-handle-unresolved', count: 1 }],
    };
    db.executeParameterized.mockResolvedValue([
      { fileId: 'File:src/panel.tsx', frameworkEvidence: JSON.stringify(evidence) },
    ]);
    const symbol = target();
    await enrichFrameworkEvidence('fixture-db', [symbol]);
    expect(symbol).toEqual({ ...target(), frameworkEvidence: evidence });
  });
});

describe('context/query framework enrichment compatibility', () => {
  it('adds only context.symbol.frameworkEvidence after display-line conversion', async () => {
    const backend = makeBackend();
    const caller = {
      uid: 'Function:src/app.ts:App',
      name: 'App',
      filePath: 'src/app.ts',
      kind: 'Function',
    };
    const metadata = db.executeParameterized.getMockImplementation()!;
    db.executeParameterized.mockImplementation(async (dbPath, query, params) => {
      if (query.includes('RETURN DISTINCT r.type AS relType, caller.id')) {
        return query.includes('ADVISED_BY') ? [] : [{ relType: 'CALLS', ...caller }];
      }
      if (query.includes('RETURN n.visibility')) return [{ isAsync: false, parameterCount: 0 }];
      return metadata(dbPath, query, params);
    });
    db.executeQuery.mockResolvedValueOnce([]);
    const before = await backend.callTool('context', { uid: PANEL.id, include_content: true });
    const result = await backend.callTool('context', { uid: PANEL.id, include_content: true });
    expect(result).toEqual({
      ...before,
      symbol: { ...before.symbol, frameworkEvidence: { ...EVIDENCE, facts: [SIGNAL, CLEANUP] } },
    });
    expect(result.symbol).toMatchObject({ startLine: 2, endLine: 6, content: PANEL.content });
    expect(result.symbol.methodMetadata).toEqual({ isAsync: false, parameterCount: 0 });
    expect(result.incoming).toEqual({ calls: [caller] });
    expect(result.outgoing).toEqual({});
    expect(result.processes).toEqual([]);
  });

  it('leaves context unchanged when metadata is malformed or missing', async () => {
    const backend = makeBackend();
    db.executeQuery.mockResolvedValueOnce([]);
    const before = await backend.callTool('context', { uid: PANEL.id });
    db.executeParameterized.mockImplementation(async (_db, query) =>
      query.includes('frameworkEvidence')
        ? [{ fileId: 'File:src/panel.tsx', frameworkEvidence: 'invalid' }]
        : [],
    );
    expect(await backend.callTool('context', { uid: PANEL.id })).toEqual(before);
  });

  it('does not enrich an unresolved context', async () => {
    const backend = makeBackend();
    vi.mocked((backend as any).resolveSymbolCandidates).mockResolvedValue({ kind: 'not_found' });
    expect(await backend.callTool('context', { name: 'missing' })).toEqual({
      error: "Symbol 'missing' not found",
    });
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(metadataReads()).toEqual([]);
  });

  it('preserves empty search output without a metadata query', async () => {
    const result = await makeBackend().callTool('query', { search_query: 'nothing' });
    const { timing, ...body } = result;
    expect(timing).toBeDefined();
    expect(body).toEqual({ processes: [], process_symbols: [], definitions: [] });
    expect(db.executeQuery).not.toHaveBeenCalled();
    expect(metadataReads()).toEqual([]);
  });

  it('enriches only the returned definition page, preserving all fields, order, and limits', async () => {
    const backend = makeBackend();
    const hits = Array.from({ length: 25 }, (_, i) => ({
      nodeId: `Function:src/panel${i}.tsx:Panel`,
      name: 'Panel',
      type: 'Function',
      filePath: `src/panel${i}.tsx`,
      startLine: 1,
      endLine: 5,
    }));
    vi.mocked((backend as any).bm25Search).mockResolvedValue({ results: hits, ftsUsed: true });
    db.executeQuery.mockResolvedValueOnce([]);
    const { timing: beforeTiming, ...before } = await backend.callTool('query', {
      search_query: 'Panel',
    });
    const { timing, ...result } = await backend.callTool('query', { search_query: 'Panel' });
    expect(Object.keys(timing)).toEqual(Object.keys(beforeTiming));
    expect(result).toEqual({
      ...before,
      definitions: before.definitions.map((symbol: any) => ({
        ...symbol,
        frameworkEvidence: { ...EVIDENCE, facts: [SIGNAL, CLEANUP] },
      })),
    });
    expect(result.definitions).toHaveLength(20);
    expect(metadataReads()).toHaveLength(1);
    expect(metadataReads()[0][2].fileIds).toEqual(
      hits.slice(0, 20).map((hit) => `File:${hit.filePath}`),
    );
  });

  it('enriches process attachments after max_symbols, without changing processes', async () => {
    const backend = makeBackend();
    const hits = [
      PANEL,
      { ...PANEL, id: 'Function:src/other.tsx:Panel', filePath: 'src/other.tsx' },
    ].map(({ id, ...rest }) => ({ ...rest, nodeId: id }));
    vi.mocked((backend as any).bm25Search).mockResolvedValue({ results: hits, ftsUsed: true });
    const metadata = db.executeParameterized.getMockImplementation()!;
    db.executeParameterized.mockImplementation(async (dbPath, query, params) => {
      if (query.includes('STEP_IN_PROCESS'))
        return hits.map((hit) => ({
          nodeId: hit.nodeId,
          pid: 'Process:render',
          label: 'Render',
          heuristicLabel: 'Render',
          processType: 'intra_community',
          stepCount: 2,
          step: 1,
          entryPointId: PANEL.id,
        }));
      return metadata(dbPath, query, params);
    });
    db.executeQuery.mockResolvedValueOnce([]);
    const params = { search_query: 'Panel', limit: 2, max_symbols: 1 };
    const { timing: _beforeTiming, ...before } = await backend.callTool('query', params);
    const { timing: _timing, ...result } = await backend.callTool('query', params);
    expect(result).toEqual({
      ...before,
      process_symbols: before.process_symbols.map((symbol: any) => ({
        ...symbol,
        frameworkEvidence: { ...EVIDENCE, facts: [SIGNAL, CLEANUP] },
      })),
    });
    expect(result.process_symbols).toHaveLength(1);
    expect(result.processes[0].symbol_count).toBe(1);
    expect(metadataReads()).toHaveLength(1);
    expect(metadataReads()[0][2].fileIds).toEqual(['File:src/panel.tsx']);
  });
});
