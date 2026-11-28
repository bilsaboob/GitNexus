import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKnowledgeGraph } from '../../../../src/core/graph/graph.js';
import type { KnowledgeGraph } from '../../../../src/core/graph/types.js';
import {
  flushFrameworkFacts,
  parseFrameworkEvidence,
} from '../../../../src/core/graph/framework-evidence.js';
import { GraphEmitSink, RETAINED_REL_TYPES } from '../../../../src/core/lbug/graph-emit-sink.js';
import { buildRelRow } from '../../../../src/core/lbug/csv-generator.js';
import { typescriptProvider } from '../../../../src/core/ingestion/languages/typescript.js';
import { typescriptScopeResolver } from '../../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { createSemanticModel } from '../../../../src/core/ingestion/model/semantic-model.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { runScopeResolution } from '../../../../src/core/ingestion/scope-resolution/pipeline/run.js';
import { definitionIdPosition } from '../../../../src/core/ingestion/scope-resolution/utils/definition-id.js';
import { MAX_PROPERTY_DISPATCH_FANOUT } from '../../../../src/core/ingestion/scope-resolution/passes/property-dispatch.js';
import { readPropertyDispatchCandidates } from '../../../../src/core/ingestion/languages/typescript/module-kind.js';
import * as calleeCapture from '../../../../src/core/ingestion/scope-resolution/graph-bridge/callee-id-sink.js';

/** Real source captures and all resolution passes, without compiled workers. */
function resolve(
  source: string | Record<string, string>,
  augmented = true,
  graph: KnowledgeGraph = createKnowledgeGraph(),
  pdg = false,
) {
  const files = typeof source === 'string' ? { 'dispatch.ts': source } : source;
  const graphIdByDefinition = new Map<string, string>();
  const streamed = new Map<string, (typeof graph.relationships)[number]>();
  const addRelationship = graph.addRelationship.bind(graph);
  graph.addRelationship = (edge) => {
    if (!streamed.has(edge.id)) streamed.set(edge.id, { ...edge });
    addRelationship(edge);
  };
  const parsedFiles = Object.entries(files).map(([filePath, content]) => {
    const extracted = extractParsedFile(typescriptProvider, content, filePath)!;
    expect(extracted).toBeDefined();
    const parsed = {
      ...extracted,
      captureSideChannel: typescriptProvider.collectCaptureSideChannel?.(filePath),
    };
    graph.addNode({
      id: `File:${filePath}`,
      label: 'File',
      properties: { name: filePath, filePath },
    });
    for (const def of parsed.localDefs) {
      const at = definitionIdPosition(def.nodeId, filePath);
      const id = `${def.type}:${def.nodeId}`;
      graphIdByDefinition.set(def.nodeId, id);
      graph.addNode({
        id,
        label: def.type,
        properties: {
          name: def.qualifiedName?.split('.').at(-1) ?? '',
          qualifiedName: def.qualifiedName,
          filePath,
          startLine: at === undefined ? undefined : at.line - 1,
          parameterCount: def.parameterCount,
        },
      });
    }
    return parsed;
  });
  runScopeResolution(
    {
      graph,
      model: createSemanticModel(),
      files: Object.entries(files).map(([path, content]) => ({ path, content })),
      preExtractedParsedFiles: new Map(parsedFiles.map((parsed) => [parsed.filePath, parsed])),
      pdg,
    },
    augmented
      ? typescriptScopeResolver
      : {
          ...typescriptScopeResolver,
          supplementalReceiverEvidence: undefined,
          propertyDispatchEvidence: undefined,
        },
  );
  for (const filePath of Object.keys(files)) flushFrameworkFacts(graph, filePath);
  const evidence = parseFrameworkEvidence(
    graph.getNode('File:dispatch.ts')?.properties.frameworkEvidence,
  );
  const calls = [...graph.iterRelationshipsByType('CALLS')];
  const id = (qualifiedName: string, filePath = 'dispatch.ts') => {
    const matches = parsedFiles
      .find((parsed) => parsed.filePath === filePath)!
      .localDefs.filter((def) => def.qualifiedName === qualifiedName);
    expect(matches, qualifiedName).toHaveLength(1);
    return graphIdByDefinition.get(matches[0]!.nodeId)!;
  };
  return { graph, streamed, parsed: parsedFiles[0]!, calls, evidence, id };
}

function assertLegacySubset(source: string | Record<string, string>) {
  const legacy = resolve(source, false);
  const augmented = resolve(source);
  const relationships = new Map(augmented.graph.relationships.map((edge) => [edge.id, edge]));
  for (const edge of legacy.graph.relationships)
    expect(relationships.get(edge.id), edge.id).toEqual(edge);
  for (const [id, edge] of legacy.streamed)
    expect(augmented.streamed.get(id), `streamed ${id}`).toEqual(edge);
  for (const node of legacy.graph.nodes) {
    expect(augmented.graph.getNode(node.id)?.label, node.id).toBe(node.label);
    const { frameworkEvidence: ignored, ...properties } = node.properties;
    expect(augmented.graph.getNode(node.id)?.properties, node.id).toMatchObject(properties);
  }
  expect(new Set(augmented.calls.map((edge) => edge.id)).size).toBe(augmented.calls.length);
  return { legacy, augmented };
}

describe('additive owner-qualified receiver dispatch', () => {
  it.each([false, true])(
    'isolates supplemental targets from legacy flow budgets (pdg=%s)',
    (pdg) => {
      const writes: string[] = [];
      const create = calleeCapture.createCalleeIdAccumulator;
      const spy = vi
        .spyOn(calleeCapture, 'createCalleeIdAccumulator')
        .mockImplementation((filter) => {
          const sink = create(filter);
          return {
            ...sink,
            add: (...entry) => {
              writes.push(entry[3]);
              sink.add(...entry);
            },
          };
        });
      try {
        const result = resolve(
          `class First { compute() {} }
        class Second { compute() {} }
        class Left { get(): First { return new First(); } }
        class Right { get(): Second { return new Second(); } }
        function target() {} function invoke(callback: () => void) { callback(); } invoke(target);
        function run(a: Left, b: Right) { a.get().compute(); b.get().compute(); }`,
          true,
          createKnowledgeGraph(),
          pdg,
        );
        expect(result.calls).toContainEqual(
          expect.objectContaining({
            targetId: result.id('First.compute'),
            reason: 'owner-qualified-dispatch',
          }),
        );
        expect(spy).toHaveBeenCalled();
        expect(result.calls).toContainEqual(
          expect.objectContaining({ targetId: result.id('Second.compute') }),
        );
        if (pdg) expect(writes).toContain(result.id('Second.compute'));
        // Qualified targets are visible in the graph in both modes, but only join
        // the callee accumulator after legacy flow and when a CFG consumer needs it.
        expect(writes.includes(result.id('First.compute'))).toBe(pdg);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('persists legacy reasons/confidences and missing precise targets through the streaming sink', () => {
    const source = `
class First { compute() {} }
class Second { compute() {} }
class Left { get(): First { return new First(); } }
class Right { get(): Second { return new Second(); } }
function first() {}
function second() {}
const left = { run: first };
const right = { run: second };
function invoke(a: Left, b: Right) { a.get().compute(); b.get().compute(); left.run(); right.run(); }
`;
    const legacy = resolve(source, false);
    const expected = resolve(source);
    const root = mkdtempSync(join(tmpdir(), 'dispatch-augmentation-'));
    try {
      const sink = new GraphEmitSink(createKnowledgeGraph(), join(root, 'streamed'), 1);
      sink.beginStreaming();
      resolve(source, true, sink);
      const manifest = sink.finalize();
      const rows = [...manifest.relsByPair.values()].flatMap(({ csvPath }) =>
        readFileSync(csvPath, 'utf8').trim().split('\n').slice(1),
      );
      const emittedRows = (result: typeof expected) =>
        [...result.streamed.values()]
          .filter((edge) => !RETAINED_REL_TYPES.has(edge.type))
          .map(buildRelRow);
      expect(rows.sort()).toEqual(emittedRows(expected).sort());
      for (const row of emittedRows(legacy)) expect(rows).toContain(row);
      expect(rows.filter((row) => row.includes('owner-qualified-dispatch'))).toHaveLength(1);
      expect(rows.some((row) => row.includes('allocation-qualified-dispatch'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves all legacy edges and adds the missing unrelated-owner target', () => {
    const source = `
class First { compute() {} }
class Second { compute() {} }
class Left { get(): First { return new First(); } }
class Right { get(): Second { return new Second(); } }
function left(left: Left) { left.get().compute(); }
function right(right: Right) { right.get().compute(); }
`;
    const { augmented: result } = assertLegacySubset(source);
    const facts = result.evidence?.facts.filter(
      (fact) => fact.term === 'typescript.owner-qualified-dispatch',
    );
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.objectContaining({
            nodeId: result.id('First.compute'),
            resolution: 'resolved',
          }),
        }),
        expect.objectContaining({
          target: expect.objectContaining({
            nodeId: result.id('Second.compute'),
            resolution: 'resolved',
          }),
        }),
      ]),
    );
    const leftCalls = result.calls.filter((edge) => edge.sourceId === result.id('left'));
    expect(leftCalls).toContainEqual(
      expect.objectContaining({
        targetId: result.id('First.compute'),
        reason: 'owner-qualified-dispatch',
      }),
    );
    expect(leftCalls).toContainEqual(
      expect.objectContaining({ targetId: result.id('Second.compute') }),
    );
    expect(
      result.calls.filter(
        (edge) =>
          edge.sourceId === result.id('right') && edge.targetId === result.id('Second.compute'),
      ),
    ).toHaveLength(1);
  });

  it('retains a legacy missing-member heuristic without qualifying it', () => {
    const { augmented: result } = assertLegacySubset(`
class Inner { compute() {} }
class Outer { inner(): Inner { return new Inner(); } }
class Mismatch {}
function run(value: Mismatch) { value.inner().compute(); }
`);
    expect(result.calls).toContainEqual(
      expect.objectContaining({ sourceId: result.id('run'), targetId: result.id('Inner.compute') }),
    );
    expect(
      result.evidence?.facts.filter((fact) => fact.term === 'typescript.owner-qualified-dispatch'),
    ).toEqual([
      expect.objectContaining({
        kind: 'property',
        value: 'unresolved',
        provenance: expect.objectContaining({ basis: 'heuristic' }),
      }),
    ]);
  });

  it('anchors same-named returned types and methods to their declaring files', () => {
    const { augmented: result } = assertLegacySubset({
      'dispatch.ts': `import { Left } from './left'; import { Right } from './right';
function left(value: Left) { value.get().compute(); }
function right(value: Right) { value.get().compute(); }`,
      'left.ts':
        'export class Leaf { compute() {} } export class Left { get(): Leaf { return new Leaf(); } }',
      'right.ts':
        'export class Leaf { compute() {} } export class Right { get(): Leaf { return new Leaf(); } }',
    });
    const facts =
      result.evidence?.facts.filter(
        (fact) => fact.term === 'typescript.owner-qualified-dispatch',
      ) ?? [];
    expect(facts.map((fact) => [fact.target?.filePath, fact.target?.nodeId])).toEqual([
      ['left.ts', result.id('Leaf.compute', 'left.ts')],
      ['right.ts', result.id('Leaf.compute', 'right.ts')],
    ]);
  });

  it('does not invent certainty for same-arity overload declarations', () => {
    const { augmented: result } = assertLegacySubset(`
class First { compute() {} }
class Second { compute() {} }
class Overloaded {
  get(value: string): First;
  get(value: number): Second;
  get(value: unknown): First | Second { return new First(); }
}
function run(value: Overloaded) { value.get(1).compute(); }
`);
    const facts =
      result.evidence?.facts.filter(
        (fact) => fact.term === 'typescript.owner-qualified-dispatch',
      ) ?? [];
    expect(facts.length).toBeGreaterThan(0);
    expect(
      facts.every(
        (fact) => fact.target === undefined && fact.provenance.basis !== 'resolved-symbol',
      ),
    ).toBe(true);
  });

  it('does not qualify an overloaded final member through an exact return owner', () => {
    const { augmented: result } = assertLegacySubset(`
class Product {
  compute(value: string): void;
  compute(value: number): void;
  compute(value: unknown) {}
}
class Factory { get(): Product { return new Product(); } }
function run(factory: Factory) { factory.get().compute(1); }
`);
    expect(
      result.evidence?.facts.filter((fact) => fact.term === 'typescript.owner-qualified-dispatch'),
    ).toEqual([expect.objectContaining({ kind: 'property', value: 'ambiguous' })]);
  });
});

describe('allocation-qualified property evidence', () => {
  it('qualifies an immediately invoked object literal without dropping same-key guesses', () => {
    const { augmented: result } = assertLegacySubset(`
function first() {}
function second() {}
const decoy = { run: second };
function invoke() { ({ run: first }).run(); }
`);
    expect(result.evidence?.facts).toContainEqual(
      expect.objectContaining({
        term: 'typescript.allocation-qualified-dispatch',
        target: expect.objectContaining({ nodeId: result.id('first') }),
      }),
    );
    expect(result.calls.filter((edge) => edge.sourceId === result.id('invoke'))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetId: result.id('first'), reason: 'property-dispatch' }),
        expect.objectContaining({ targetId: result.id('second'), reason: 'property-dispatch' }),
      ]),
    );
  });

  it('qualifies same-named properties and immutable aliases without removing alternatives', () => {
    const { augmented: result } = assertLegacySubset(`
function first() {}
function second() {}
const left = { run: first };
const right = { run: second };
function invoke() { left.run(); right.run(); const alias = left; alias.run(); }
`);
    const facts =
      result.evidence?.facts.filter(
        (fact) => fact.term === 'typescript.allocation-qualified-dispatch',
      ) ?? [];
    expect(facts.map((fact) => fact.target?.nodeId)).toEqual([
      result.id('first'),
      result.id('second'),
      result.id('first'),
    ]);
    expect(
      facts.every(
        (fact) =>
          fact.provenance.basis === 'resolved-symbol' && fact.target?.filePath === 'dispatch.ts',
      ),
    ).toBe(true);
    const calls = result.calls.filter(
      (edge) =>
        edge.sourceId === result.id('invoke') &&
        [result.id('first'), result.id('second')].includes(edge.targetId),
    );
    expect(calls).toHaveLength(6);
    expect(
      calls.every((edge) => edge.reason === 'property-dispatch' && edge.confidence === 0.7),
    ).toBe(true);
  });

  it('does not qualify shadowed, mutable, duplicate-key, spread or escaped allocations', () => {
    const { augmented: result } = assertLegacySubset(`
function first() {}
function second() {}
function escape(value: unknown) {}
const outer = { run: first };
function shadow(outer: unknown) { outer.run(); }
const changed = { run: first };
const alias = changed;
alias.run = second;
changed.run();
const duplicate = { run: first, run: second };
duplicate.run();
const spread = { run: first, ...unknown };
spread.run();
let mutable = { run: first };
mutable.run();
const escaped = { run: first };
escape(escaped);
escaped.run();
const stored = { run: first };
const container = { nested: stored };
container.nested.run = second;
stored.run();
`);
    const facts =
      result.evidence?.facts.filter(
        (fact) => fact.term === 'typescript.allocation-qualified-dispatch',
      ) ?? [];
    expect(facts.length).toBeGreaterThan(0);
    expect(
      facts.filter((fact) => fact.target !== undefined || fact.provenance.basis !== 'heuristic'),
    ).toEqual([]);
  });

  it('adds only the qualified target when a legacy property key exceeds its fanout cap', () => {
    const registrations = Array.from(
      { length: MAX_PROPERTY_DISPATCH_FANOUT + 1 },
      (_, i) => `function target${i}() {}\nconst holder${i} = { run: target${i} };`,
    ).join('\n');
    const { legacy, augmented } = assertLegacySubset(
      `${registrations}\nfunction invoke() { holder0.run(); }`,
    );
    expect(legacy.calls.filter((edge) => edge.sourceId === legacy.id('invoke'))).toEqual([]);
    expect(augmented.calls.filter((edge) => edge.sourceId === augmented.id('invoke'))).toEqual([
      expect.objectContaining({
        targetId: augmented.id('target0'),
        reason: 'allocation-qualified-dispatch',
      }),
    ]);
  });

  it('retains earlier observations and diagnostics when allocation capture reaches its budget', () => {
    const source =
      `function first() {}\nconst kept = { run: first };\n` +
      Array.from({ length: 520 }, (_, i) => `const holder${i} = { run: first };`).join('\n') +
      '\nkept.run();';
    const { augmented: result } = assertLegacySubset(source);
    const candidates = readPropertyDispatchCandidates(result.parsed)!;
    expect(candidates.objects).toHaveLength(512);
    expect(candidates.bindings.length).toBeLessThanOrEqual(512);
    expect(candidates.observations).toBeGreaterThan(512);
    expect(candidates.omitted).toBeGreaterThan(0);
    expect(result.evidence?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'typescript.property-dispatch-budget',
        count: candidates.omitted,
      }),
    );
    expect(result.evidence?.facts).toContainEqual(
      expect.objectContaining({ target: expect.objectContaining({ nodeId: result.id('first') }) }),
    );
    const clone = JSON.parse(JSON.stringify(result.parsed.captureSideChannel));
    expect(readPropertyDispatchCandidates({ ...result.parsed, captureSideChannel: clone })).toEqual(
      candidates,
    );
  });

  it('bounds supplemental sites without losing legacy calls or omitted-site counts', () => {
    const { augmented: result } = assertLegacySubset(
      'function first() {}\nconst kept = { run: first };\n' +
        Array.from({ length: 1030 }, () => 'kept.run();').join('\n'),
    );
    expect(result.calls.filter((edge) => edge.targetId === result.id('first'))).toHaveLength(1030);
    expect(
      result.evidence?.facts.filter(
        (fact) => fact.term === 'typescript.allocation-qualified-dispatch',
      ),
    ).toHaveLength(1024);
    expect(result.evidence?.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'typescript.dispatch-site-budget', count: 6 }),
    );
  });

  it('still invalidates a retained allocation when its alias is beyond the capture budget', () => {
    const source =
      'function first() {}\nfunction second() {}\nconst kept = { run: first };\n' +
      Array.from({ length: 512 }, (_, i) => `const filler${i} = 0;`).join('\n') +
      '\nconst omittedAlias = kept; omittedAlias.run = second; kept.run();';
    const { augmented: result } = assertLegacySubset(source);
    expect(
      result.evidence?.facts.filter(
        (fact) => fact.term === 'typescript.allocation-qualified-dispatch',
      ),
    ).toEqual([expect.objectContaining({ kind: 'property', value: 'unresolved' })]);
    expect(result.evidence?.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'typescript.property-dispatch-budget' }),
    );
  });
});
