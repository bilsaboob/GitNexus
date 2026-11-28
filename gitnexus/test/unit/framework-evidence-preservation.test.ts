import { describe, expect, it, vi } from 'vitest';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import {
  appendFrameworkFacts,
  flushFrameworkFacts,
  parseFrameworkEvidence,
  type FrameworkEvidence,
  type FrameworkFact,
} from '../../src/core/graph/framework-evidence.js';
import { TypeScriptFrameworkCollector } from '../../src/core/ingestion/languages/typescript/framework-evidence.js';
import { emitTsScopeCaptures } from '../../src/core/ingestion/languages/typescript/captures.js';
import { collectCommonJsModuleKind } from '../../src/core/ingestion/languages/typescript/module-kind.js';

const RANGE = { startLine: 1, startColumn: 0, endLine: 1, endColumn: 10 };
const FACT: FrameworkFact = {
  kind: 'role',
  term: 'solid.effect',
  subject: { ...RANGE, name: 'effect' },
  range: RANGE,
  provenance: { module: 'solid-js', name: 'createEffect' },
};
const EVIDENCE: FrameworkEvidence = {
  version: 1,
  coordinateEncoding: 'utf16',
  coverage: 'file-local',
  truncated: false,
  facts: [FACT],
};

describe('additive evidence preservation', () => {
  it('keeps valid siblings and the original text of an unfamiliar record', () => {
    const unfamiliar = { kind: 'future-contract', payload: { original: true } };
    const result = parseFrameworkEvidence(
      JSON.stringify({ ...EVIDENCE, facts: [FACT, unfamiliar] }),
    )!;
    expect(result.facts).toEqual([FACT]);
    expect(result.unparsedFacts).toEqual([JSON.stringify(unfamiliar)]);
    expect(result.diagnostics).toContainEqual({ code: 'uninterpreted-facts', count: 1 });
  });

  it('does not discard a fact because an optional display name is unusable', () => {
    const source = { ...FACT, subject: { ...RANGE, name: 'original\u0000name' } };
    const result = parseFrameworkEvidence(JSON.stringify({ ...EVIDENCE, facts: [source, FACT] }))!;
    expect(result.facts).toHaveLength(2);
    expect(result.facts[0].subject).toEqual(RANGE);
    expect(result.unparsedFacts).toEqual([JSON.stringify(source)]);
    expect(result.diagnostics).toContainEqual({ code: 'unusable-display-fields', count: 1 });
  });

  it('retains workspace identities, provenance and unresolved observations', () => {
    const fact: FrameworkFact = {
      ...FACT,
      kind: 'relation',
      term: 'solid.resolved-callback',
      target: {
        ...RANGE,
        name: 'cleanup',
        filePath: 'other.ts',
        nodeId: 'Function:other.ts:cleanup',
        resolution: 'resolved',
      },
      provenance: { ...FACT.provenance, basis: 'resolved-symbol', rule: 'callback-identity' },
    };
    const evidence: FrameworkEvidence = {
      ...EVIDENCE,
      facts: [fact],
      resolution: 'workspace',
      diagnostics: [
        {
          code: 'unresolved-framework-import',
          count: 2,
          detail: 'Source references retained.',
          range: RANGE,
        },
      ],
    };
    expect(parseFrameworkEvidence(JSON.stringify(evidence))).toEqual(evidence);
  });

  it('does not treat the old inference fact budget as a decoding rejection limit', () => {
    const facts = Array.from({ length: 1100 }, (_, i) => ({ ...FACT, term: `fixture.fact-${i}` }));
    expect(parseFrameworkEvidence(JSON.stringify({ ...EVIDENCE, facts }))?.facts).toEqual(facts);
  });

  it('buffers per-site additions and serializes only when the known file is flushed', () => {
    const graph = createKnowledgeGraph();
    let value = JSON.stringify({
      ...EVIDENCE,
      extension: { preserved: true },
      facts: [FACT, { unknown: 'kept' }],
    });
    let reads = 0;
    let writes = 0;
    const properties = { name: 'file.ts', filePath: 'file.ts' };
    Object.defineProperty(properties, 'frameworkEvidence', {
      enumerable: true,
      configurable: true,
      get: () => {
        reads++;
        return value;
      },
      set: (next: string) => {
        writes++;
        value = next;
      },
    });
    graph.addNode({ id: 'File:file.ts', label: 'File', properties });
    graph.addNode({
      id: 'Function:file.ts:existing',
      label: 'Function',
      properties: { name: 'existing', filePath: 'file.ts' },
    });
    graph.addRelationship({
      id: 'legacy',
      type: 'CONTAINS',
      sourceId: 'File:file.ts',
      targetId: 'Function:file.ts:existing',
      confidence: 1,
      reason: 'existing',
    });
    const edges = [...graph.relationships];
    const added = { ...FACT, term: 'typescript.owner-qualified-target' };
    appendFrameworkFacts(graph, 'file.ts', [added]);
    appendFrameworkFacts(graph, 'file.ts', [added], {
      resolution: 'workspace',
      diagnostics: [{ code: 'ambiguous-target', count: 1 }],
    });
    expect(reads).toBe(0);
    expect(writes).toBe(0);
    flushFrameworkFacts(graph, 'file.ts');
    expect(reads).toBe(1);
    expect(writes).toBe(1);
    expect(JSON.parse(value)).toEqual({
      ...EVIDENCE,
      extension: { preserved: true },
      facts: [FACT, { unknown: 'kept' }, added],
      resolution: 'workspace',
      diagnostics: [{ code: 'ambiguous-target', count: 1 }],
    });
    expect(graph.relationships).toEqual(edges);
    expect(graph.nodeCount).toBe(2);
    flushFrameworkFacts(graph, 'file.ts');
    expect(writes).toBe(1);
  });

  it('retains an uninterpretable stored envelope when adding usable evidence', () => {
    const graph = createKnowledgeGraph();
    const original = '{original damaged metadata';
    graph.addNode({
      id: 'File:file.ts',
      label: 'File',
      properties: { name: 'file.ts', filePath: 'file.ts', frameworkEvidence: original },
    });
    appendFrameworkFacts(graph, 'file.ts', [FACT]);
    flushFrameworkFacts(graph, 'file.ts');
    const evidence = parseFrameworkEvidence(
      graph.getNode('File:file.ts')!.properties.frameworkEvidence,
    )!;
    expect(evidence.facts).toEqual([FACT]);
    expect(evidence.unparsedFacts).toEqual([original]);
    expect(evidence.diagnostics).toContainEqual({ code: 'uninterpreted-envelope', count: 1 });
  });

  it.each(['capture', 'finish'] as const)(
    'retains structural captures after an optional %s failure',
    (method) => {
      const failure = vi
        .spyOn(TypeScriptFrameworkCollector.prototype, method)
        .mockImplementation(() => {
          throw new Error('fixture optional annotation failure');
        });
      try {
        const captures = emitTsScopeCaptures(
          `import {onCleanup} from 'solid-js';
        export function cleanup() {} export function run() { onCleanup(cleanup); cleanup(); }`,
          'failure.ts',
        );
        expect(captures.some((capture) => capture['@declaration.function'] !== undefined)).toBe(
          true,
        );
        expect(captures.some((capture) => capture['@reference.call.free'] !== undefined)).toBe(
          true,
        );
        const channel = collectCommonJsModuleKind('failure.ts');
        const evidence =
          channel && typeof channel === 'object'
            ? parseFrameworkEvidence(channel.frameworkEvidence)
            : undefined;
        expect(evidence?.diagnostics).toContainEqual(
          expect.objectContaining({ code: 'local-annotation-failed' }),
        );
      } finally {
        failure.mockRestore();
      }
    },
  );
});
