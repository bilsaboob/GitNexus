import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ParsedFile } from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import type { KnowledgeGraph } from '../../src/core/graph/types.js';
import { MAX_CALLABLE_VALUE_TARGETS } from '../../src/core/ingestion/scope-resolution/passes/callable-value-flow.js';
import { parseFrameworkEvidence } from '../../src/core/graph/framework-evidence.js';
import { typescriptProvider } from '../../src/core/ingestion/languages/typescript.js';
import { typescriptScopeResolver } from '../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { createSemanticModel } from '../../src/core/ingestion/model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../src/core/ingestion/model/scope-resolution-indexes.js';
import * as bridge from '../../src/core/ingestion/scope-extractor-bridge.js';
import { runScopeResolution } from '../../src/core/ingestion/scope-resolution/pipeline/run.js';
import { definitionIdPosition } from '../../src/core/ingestion/scope-resolution/utils/definition-id.js';
import { buildGraphNodeLookup } from '../../src/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import {
  releaseTypeScriptFrameworkResolution,
  resolveTypeScriptFrameworkFile,
} from '../../src/core/ingestion/languages/typescript/framework-resolution.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';
import { createFileResultsFixture } from '../helpers/file-results-fixture.js';

const FST = '@fst/components-fst-solid/app';
const files = {
  'bridge.ts': `export { component as make, onComponentCleanup as wrapperCleanup } from '${FST}/component';
export { createSignal as signal, onCleanup as cleanup } from 'solid-js';
export { onChange as watch, onChangeDelayed as delayed } from '${FST}/state';`,
  'barrel.ts': `export * from './bridge'; export { Draft, Preferences, LocalScope } from './models';`,
  'models.ts': `import { State } from '${FST}/state'; import { Form } from '${FST}/form'; import { Scope } from '${FST}/scope';
export class Draft extends State {} export class Preferences extends Form {} export class LocalScope extends Scope {}`,
  'callbacks.ts':
    'export function stop() {} export function react() {} export function render() { return 1; }',
  'entry.ts': `import { make, wrapperCleanup, signal, cleanup, watch, delayed, Draft, Preferences, LocalScope } from './barrel';
import { stop, react, render } from './callbacks';
export const View = make(render);
export function setup() {
  const [read, write] = signal(0);
  cleanup(stop); wrapperCleanup(stop); watch([read], react); delayed(20, [read], react);
  Draft.newScoped(); Draft.use(); LocalScope.useOrNewScoped();
  const form = Preferences.newScoped(); const title = form.field('title'); title(); title('next');
  write(1); read();
}
export function ordinary() { return render(); }`,
};

/** Source extraction and actual scope pipeline, without compiled worker code. */
function sourceRun(
  sources: Record<string, string>,
  previous?: ReadonlyMap<string, ParsedFile>,
  fallback = false,
) {
  const graph = createKnowledgeGraph();
  const model = createSemanticModel();
  const parsed = new Map<string, ParsedFile>();
  let indexes: ScopeResolutionIndexes | undefined;
  for (const [filePath, source] of Object.entries(sources)) {
    let file = previous?.get(filePath);
    if (!file) {
      const extracted = bridge.extractParsedFile(typescriptProvider, source, filePath);
      expect(extracted, filePath).toBeDefined();
      file = {
        ...extracted!,
        captureSideChannel: typescriptProvider.collectCaptureSideChannel?.(filePath),
      };
    }
    parsed.set(filePath, file);
    graph.addNode({
      id: `File:${filePath}`,
      label: 'File',
      properties: { name: filePath, filePath },
    });
    for (const def of file.localDefs) {
      const at = definitionIdPosition(def.nodeId, filePath);
      graph.addNode({
        id: def.nodeId,
        label: def.type,
        properties: {
          name: def.qualifiedName?.split('.').at(-1) ?? '',
          qualifiedName: def.qualifiedName,
          filePath,
          startLine: at ? at.line - 1 : undefined,
          startColumn: at?.column,
          parameterCount: def.parameterCount,
        },
      });
    }
  }
  runScopeResolution(
    {
      graph,
      model,
      files: Object.entries(sources).map(([path, content]) => ({ path, content })),
      preExtractedParsedFiles: fallback ? undefined : parsed,
      onResolved: (result) => {
        indexes = result.indexes;
      },
    },
    fallback
      ? typescriptScopeResolver
      : { ...typescriptScopeResolver, resolvedFileProperties: undefined },
  );
  const legacyNodes = [...graph.iterNodes()].map((node) => ({
    ...node,
    properties: { ...node.properties },
  }));
  const legacyEdges = [...graph.iterRelationships()];
  if (!fallback) {
    const lookup = buildGraphNodeLookup(graph);
    const paths = new Set(parsed.keys());
    for (const file of parsed.values()) {
      const properties = resolveTypeScriptFrameworkFile(file, indexes!, lookup, {
        getParsedFile: (filePath) => parsed.get(filePath),
        resolveImportTarget: (raw, from) => {
          const target = typescriptScopeResolver.resolveImportTarget(raw, from, paths);
          return typeof target === 'string' ? target : null;
        },
      });
      if (properties) Object.assign(graph.getNode(`File:${file.filePath}`)!.properties, properties);
    }
    releaseTypeScriptFrameworkResolution(indexes!);
  }
  return { graph, parsed, legacyNodes, legacyEdges };
}

function evidence(graph: KnowledgeGraph, filePath = 'entry.ts') {
  return parseFrameworkEvidence(graph.getNode(`File:${filePath}`)?.properties.frameworkEvidence);
}

describe('source-level framework workspace resolution', () => {
  it('carries canonical identity through aliases and star barrels with callback declaration identities', () => {
    const result = sourceRun(files);
    const entry = evidence(result.graph)!;
    expect(entry).toMatchObject({
      coverage: 'file-local',
      resolution: 'workspace',
      truncated: false,
    });
    expect(entry.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          term: 'fst-solid.component',
          provenance: expect.objectContaining({ module: `${FST}/component`, name: 'component' }),
        }),
        expect.objectContaining({ term: 'solid.signal' }),
        expect.objectContaining({ term: 'solid.reads' }),
        expect.objectContaining({ term: 'solid.writes' }),
        expect.objectContaining({
          term: 'solid.registration-kind',
          value: 'solid.content-or-effect-cleanup',
        }),
        expect.objectContaining({
          term: 'fst-solid.registration-kind',
          value: 'fst.wrapper-cleanup',
        }),
        expect.objectContaining({
          term: 'fst-solid.registration-kind',
          value: 'explicit-delayed-dependency-watch',
        }),
        expect.objectContaining({
          term: 'solid.resolved-callback',
          target: expect.objectContaining({ filePath: 'callbacks.ts', resolution: 'resolved' }),
        }),
      ]),
    );
    const occurrence = entry.facts.find((fact) => fact.term === 'solid.callback')!;
    const declaration = entry.facts.find((fact) => fact.term === 'solid.resolved-callback')!;
    expect(occurrence.target).toMatchObject({ name: 'stop', startLine: 6 });
    expect(declaration.target?.nodeId).toBeDefined();
    expect(result.graph.getNode(declaration.target!.nodeId!)?.properties.name).toBe('stop');
    expect(declaration.target?.startLine).toBe(1);
    expect([...result.graph.iterRelationships()]).toEqual(result.legacyEdges);
    for (const node of result.legacyNodes) {
      const enriched = result.graph.getNode(node.id)!;
      expect(enriched).toBeDefined();
      for (const [key, value] of Object.entries(node.properties)) {
        if (key === 'frameworkEvidence') {
          const original = parseFrameworkEvidence(value);
          if (original)
            expect(evidence(result.graph, node.properties.filePath!)?.facts).toEqual(
              expect.arrayContaining(original.facts),
            );
        } else expect(enriched.properties[key]).toEqual(value);
      }
    }
    expect(
      result.legacyEdges.filter(
        (edge) =>
          edge.type === 'CALLS' && result.graph.getNode(edge.targetId)?.properties.name === 'stop',
      ),
    ).toEqual([]);
  });

  it('proves imported family lifetime/field contracts without claiming automatic cleanup', () => {
    const result = sourceRun(files);
    const facts = evidence(result.graph)!.facts;
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ term: 'fst-solid.lifetime-operation', value: 'create-scoped' }),
        expect.objectContaining({
          term: 'fst-solid.lifetime-operation',
          value: 'require-existing',
        }),
        expect.objectContaining({
          term: 'fst-solid.resolved-lifetime-target',
          target: expect.objectContaining({ filePath: 'models.ts', resolution: 'resolved' }),
        }),
        expect.objectContaining({ term: 'fst-solid.field-path', value: 'title' }),
        expect.objectContaining({ term: 'fst-solid.field-operation', value: 'read' }),
        expect.objectContaining({ term: 'fst-solid.field-operation', value: 'write-request' }),
      ]),
    );
    expect(facts.some((fact) => fact.term.includes('dispose'))).toBe(false);
    const creation = facts.find(
      (fact) => fact.term === 'fst-solid.lifetime-operation' && fact.value === 'create-scoped',
    )!;
    expect(
      facts.some(
        (fact) =>
          fact.term.endsWith('lookup-policy') &&
          JSON.stringify(fact.range) === JSON.stringify(creation.range),
      ),
    ).toBe(false);
  });

  it('refuses type-only, ambiguous, shadowed, and overridden contracts', () => {
    const result = sourceRun({
      'api.ts': `export { onCleanup as run } from 'solid-js';`,
      'other.ts': 'export function run() {}',
      'ambiguous.ts': `export * from './api'; export * from './other';`,
      'types.ts': `export type { onCleanup as run } from 'solid-js';`,
      'base.ts': `import { State } from '${FST}/state'; export class Draft extends State { static newScoped() {} }`,
      'entry.ts': `import { run as conflict } from './ambiguous'; import { run as erased } from './types';
import type { run as typed } from './api'; import { Draft } from './base';
import { onCleanup } from 'solid-js'; function stop() {}
conflict(stop); erased(stop); typed(stop); Draft.newScoped();
function shadow(onCleanup: any) { onCleanup(stop); }`,
    });
    const entry = evidence(result.graph)!;
    expect(
      entry.facts.filter(
        (fact) =>
          fact.term.endsWith('registration-kind') || fact.term.endsWith('lifetime-operation'),
      ),
    ).toEqual([]);
    expect(entry.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'framework-ambiguous' }),
        expect.objectContaining({ code: 'framework-type-only' }),
      ]),
    );
    expect([...result.graph.iterRelationships()]).toEqual(result.legacyEdges);
  });

  it('re-resolves cloned captures after barrel and superclass edits with no entry reparse', () => {
    const cold = sourceRun(files);
    const cached = structuredClone(cold.parsed);
    const extract = vi.spyOn(bridge, 'extractParsedFile');
    try {
      const warm = sourceRun(files, cached);
      expect(extract).not.toHaveBeenCalled();
      expect(evidence(warm.graph)).toEqual(evidence(cold.graph));
      expect(cached.get('entry.ts')?.captureSideChannel).toEqual(
        cold.parsed.get('entry.ts')?.captureSideChannel,
      );
      const changed = {
        ...files,
        'bridge.ts':
          'export function make(callback: unknown) {} export function cleanup(callback: unknown) {}',
        'models.ts': 'export class Draft {} export class Preferences {} export class LocalScope {}',
      };
      cached.delete('bridge.ts');
      cached.delete('models.ts');
      const edited = sourceRun(changed, cached);
      expect(extract.mock.calls.map((call) => call[2]).sort()).toEqual(['bridge.ts', 'models.ts']);
      expect(
        evidence(edited.graph)?.facts.some((fact) =>
          [
            'fst-solid.component',
            'solid.registration-kind',
            'fst-solid.lifetime-operation',
          ].includes(fact.term),
        ) ?? false,
      ).toBe(false);
      expect(edited.parsed.get('entry.ts')).toBe(cached.get('entry.ts'));
      expect([...edited.graph.iterRelationships()]).toEqual(edited.legacyEdges);
    } finally {
      extract.mockRestore();
    }
  });

  it('supports imported-then-reexported bindings, default aliases, namespaces and cycles', () => {
    const result = sourceRun({
      'bridge.ts': `import { component as wrapper } from '${FST}/component'; export { wrapper as default, wrapper as component };
export * as owner from 'solid-js';`,
      'cycle-a.ts': `export * from './cycle-b'; export { default as make } from './bridge';`,
      'cycle-b.ts': `export * from './cycle-a'; export { owner } from './bridge';`,
      'entry.ts': `import { make, owner } from './cycle-b'; import * as ns from './cycle-b';
function stop() {} function body() { return 1; }
export const View = make(body); owner.onCleanup(stop); ns.owner.onCleanup(stop);`,
    });
    const facts = evidence(result.graph)!.facts;
    expect(facts.filter((fact) => fact.term === 'fst-solid.component')).toHaveLength(1);
    expect(facts.filter((fact) => fact.term === 'solid.resolved-callback')).toHaveLength(2);
    expect([...result.graph.iterRelationships()]).toEqual(result.legacyEdges);
  });

  it('follows transitive imported heritage and instance this without trusting unrelated same-name classes', () => {
    const result = sourceRun({
      'base.ts': `export { Form as Base } from '${FST}/form';`,
      'middle.ts': `import { Base } from './base'; export class Middle extends Base {}`,
      'leaf.ts': `import { Middle } from './middle'; export class Leaf extends Middle {
  read() { return this.field('title')(); }
  write() { return this.field('title')('next'); }
  nested() { function unbound() { return this.field('wrong')(); } }
}`,
      'decoy.ts': `import { State } from '${FST}/state'; export class Missing extends State {}`,
      'entry.ts': `import { Leaf } from './leaf'; class Broken extends Missing {}
Leaf.newScoped(); Broken.newScoped();`,
    });
    expect(evidence(result.graph, 'leaf.ts')?.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ term: 'fst-solid.form' }),
        expect.objectContaining({ term: 'fst-solid.field-operation', value: 'read' }),
        expect.objectContaining({ term: 'fst-solid.field-operation', value: 'write-request' }),
      ]),
    );
    expect(evidence(result.graph, 'leaf.ts')?.facts.some((fact) => fact.value === 'wrong')).toBe(
      false,
    );
    expect(
      evidence(result.graph)?.facts.filter((fact) => fact.term === 'fst-solid.lifetime-operation'),
    ).toHaveLength(1);
  });

  it('keeps CommonJS and all opaque legacy evidence while appending resolved metadata', () => {
    const source = {
      'entry.cts': `import { onCleanup } from 'solid-js'; function stop() {} onCleanup(stop); module.exports = stop;`,
    };
    const first = sourceRun(source);
    const cached = structuredClone(first.parsed);
    const captured = cached.get('entry.cts')!.captureSideChannel as {
      commonJs: boolean;
      frameworkEvidence: string;
    };
    expect(captured.commonJs).toBe(true);
    const original = JSON.parse(captured.frameworkEvidence);
    const unknown = { kind: 'future-fact', nested: { preserve: true } };
    captured.frameworkEvidence = JSON.stringify({
      ...original,
      extension: { preserve: true },
      facts: [...original.facts, unknown],
    });
    const replay = sourceRun(source, cached);
    const enriched = JSON.parse(
      replay.graph.getNode('File:entry.cts')!.properties.frameworkEvidence!,
    );
    expect(enriched.extension).toEqual({ preserve: true });
    expect(enriched.facts).toEqual(expect.arrayContaining([...original.facts, unknown]));
    expect(
      evidence(replay.graph, 'entry.cts')?.facts.some(
        (fact) => fact.term === 'solid.resolved-callback',
      ),
    ).toBe(true);
    expect(captured.commonJs).toBe(true);
  });

  it('uses the existing main-thread fallback hook without an extra extraction', () => {
    const baseline = sourceRun(files);
    const extract = vi.spyOn(bridge, 'extractParsedFile');
    try {
      const fallback = sourceRun(files, baseline.parsed, true);
      expect(extract).toHaveBeenCalledTimes(Object.keys(files).length);
      expect(evidence(fallback.graph)).toEqual(evidence(baseline.graph));
      expect([...fallback.graph.iterRelationships()]).toEqual(baseline.legacyEdges);
    } finally {
      extract.mockRestore();
    }
  });

  it('declines unresolved export competitors, receiver detachment and mutations without losing structural edges', () => {
    const result = sourceRun({
      'known.ts': `export { onCleanup as cleanup } from 'solid-js';`,
      'unknown.ts': `export * from './known'; export * from './not-in-workspace';`,
      'models.ts': `import { State } from '${FST}/state'; export class Draft extends State {}`,
      'entry.ts': `import { cleanup as maybe } from './unknown'; import { cleanup } from './known'; import { Draft } from './models';
function stop() {} function custom() {} const detached = Draft.newScoped; detached();
let changed = cleanup; changed = custom; changed(stop); maybe(stop); cleanup(...callbacks);
function nested(cleanup: unknown) { cleanup(stop); }`,
    });
    const entry = evidence(result.graph)!;
    expect(
      entry.facts.filter(
        (fact) =>
          fact.term.endsWith('registration-kind') || fact.term.endsWith('lifetime-operation'),
      ),
    ).toEqual([]);
    expect(entry.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'framework-detached-receiver' }),
        expect.objectContaining({ code: 'framework-mutated-binding' }),
        expect.objectContaining({ code: 'framework-spread-arguments' }),
        expect.objectContaining({ code: 'framework-unresolved-export' }),
      ]),
    );
    expect([...result.graph.iterRelationships()]).toEqual(result.legacyEdges);
  });

  it('does not fall back through a truncated lexical scope chain', () => {
    const result = sourceRun({
      'entry.ts': `import { onCleanup } from 'solid-js'; function stop() {}
function nested(onCleanup: unknown) { ${'{'.repeat(40)} onCleanup(stop); ${'}'.repeat(40)} }`,
    });
    const entry = evidence(result.graph)!;
    expect(entry.facts.some((fact) => fact.term === 'solid.registration-kind')).toBe(false);
    expect(entry).toMatchObject({ truncated: true });
    expect(entry.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'framework-resolution-budget' })]),
    );
    expect([...result.graph.iterRelationships()]).toEqual(result.legacyEdges);
  });

  it('keeps real tuple slots and invalidates destructuring writes', () => {
    const result = sourceRun({
      'barrel.ts': `export { createSignal as signal, onCleanup as cleanup } from 'solid-js';`,
      'entry.ts': `import { signal, cleanup } from './barrel'; function stop() {}
const [, setter, absent] = signal(0); setter(1); absent();
let alias = cleanup; ({ alias } = replacements); alias(stop);`,
    });
    const entry = evidence(result.graph)!;
    expect(
      entry.facts.filter((fact) =>
        ['solid.setter-for', 'solid.reads', 'solid.registration-kind'].includes(fact.term),
      ),
    ).toEqual([]);
    const writes = entry.facts.filter((fact) => fact.term === 'solid.writes');
    expect(writes).toHaveLength(1);
    expect(writes[0].target?.name).toBeUndefined();
    expect(entry.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'framework-mutated-binding' })]),
    );
  });
});

const pool = createTempDirPool('gn-framework-resolution-');

describe('compiled-worker framework workspace resolution', () => {
  it('keeps legacy callback targets after cached namespace-projection enrichment', async () => {
    const names = Array.from({ length: MAX_CALLABLE_VALUE_TARGETS }, (_, i) => `old${i}`);
    const fixture = await createFileResultsFixture(pool.dir(), {
      'api.ts': 'export function invoke(callback: () => void) { callback(); }',
      'projection.ts': "import * as api from './api'; export const {invoke: extra} = api;",
      'barrel.ts': "export * from './projection';",
      'entry.ts': `import {invoke} from './api'; import {extra} from './barrel';
        ${names.map((name) => `function ${name}() {}`).join('\n')}
        function added() {} extra(added);
        ${names.map((name) => `invoke(${name});`).join('\n')}`,
    });
    const extract = vi.spyOn(bridge, 'extractParsedFile');
    const targets = (graph: KnowledgeGraph) => {
      const caller = graph.nodes.find(
        (node) =>
          node.label === 'Function' &&
          node.properties.filePath === 'api.ts' &&
          node.properties.name === 'invoke',
      )!;
      expect(caller).toBeDefined();
      return [...graph.iterRelationshipsByType('CALLS')]
        .filter((edge) => edge.sourceId === caller.id)
        .map((edge) => graph.getNode(edge.targetId)?.properties.name)
        .sort();
    };
    try {
      const cold = await fixture.run('cold');
      expect(targets(cold.graph)).toEqual([...names, 'added'].sort());
      const warm = await fixture.run('reuse');
      expect(warm.reparsedFileCount).toBe(0);
      expect(targets(warm.graph)).toEqual(targets(cold.graph));
      expect(extract).not.toHaveBeenCalled();
    } finally {
      extract.mockRestore();
    }
  }, 120000);

  it('replays durable candidates and refreshes unchanged importers after dependency edits', async () => {
    const fixture = await createFileResultsFixture(pool.dir(), files);
    const extract = vi.spyOn(bridge, 'extractParsedFile');
    try {
      const cold = await fixture.run('cold');
      expect(cold.usedWorkerPool).toBe(true);
      expect(
        evidence(cold.graph)?.facts.some(
          (fact) => fact.term === 'fst-solid.resolved-lifetime-target',
        ),
      ).toBe(true);
      const warm = await fixture.run('reuse');
      expect(warm.reparsedFileCount).toBe(0);
      expect(evidence(warm.graph)).toEqual(evidence(cold.graph));
      expect(extract).not.toHaveBeenCalled();
      await fs.writeFile(
        path.join(fixture.repo, 'bridge.ts'),
        'export function make(callback: unknown) {} export function cleanup(callback: unknown) {}',
      );
      await fs.writeFile(
        path.join(fixture.repo, 'models.ts'),
        'export class Draft {} export class Preferences {} export class LocalScope {}',
      );
      const edited = await fixture.run('reuse');
      expect(edited.reparsedFileCount).toBe(2);
      expect(edited.parseCacheHitFileCount).toBe(3);
      expect(
        evidence(edited.graph)?.facts.some((fact) =>
          [
            'fst-solid.component',
            'solid.registration-kind',
            'fst-solid.lifetime-operation',
          ].includes(fact.term),
        ) ?? false,
      ).toBe(false);
      expect(extract).not.toHaveBeenCalled();
    } finally {
      extract.mockRestore();
    }
  }, 120000);
});
