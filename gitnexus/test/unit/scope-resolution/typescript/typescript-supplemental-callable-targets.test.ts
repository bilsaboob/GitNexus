import { describe, expect, it, vi } from 'vitest';
import type { CallableFlowOperand } from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../../../src/core/graph/graph.js';
import { typescriptProvider } from '../../../../src/core/ingestion/languages/typescript.js';
import { typescriptScopeResolver } from '../../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { createTypeScriptSupplementalTargetClassifier } from '../../../../src/core/ingestion/languages/typescript/supplemental-callable-targets.js';
import { createSemanticModel } from '../../../../src/core/ingestion/model/semantic-model.js';
import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { runScopeResolution } from '../../../../src/core/ingestion/scope-resolution/pipeline/run.js';
import { buildGraphNodeLookup } from '../../../../src/core/ingestion/scope-resolution/graph-bridge/node-lookup.js';
import { definitionIdPosition } from '../../../../src/core/ingestion/scope-resolution/utils/definition-id.js';
import { MAX_CALLABLE_VALUE_TARGETS } from '../../../../src/core/ingestion/scope-resolution/passes/callable-value-flow.js';
import * as localImports from '../../../../src/core/ingestion/languages/typescript/local-loaders.js';

function fixture(files: Record<string, string>) {
  const graph = createKnowledgeGraph();
  const parsed = Object.entries(files).map(([filePath, source]) => {
    const extracted = extractParsedFile(typescriptProvider, source, filePath)!;
    expect(extracted).toBeDefined();
    const file = {
      ...extracted,
      captureSideChannel: typescriptProvider.collectCaptureSideChannel?.(filePath),
    };
    graph.addNode({
      id: `File:${filePath}`,
      label: 'File',
      properties: { name: filePath, filePath },
    });
    for (const def of file.localDefs) {
      const at = definitionIdPosition(def.nodeId, filePath);
      graph.addNode({
        id: `${def.type}:${def.nodeId}`,
        label: def.type,
        properties: {
          filePath,
          name: def.qualifiedName?.split('.').at(-1) ?? '',
          qualifiedName: def.qualifiedName,
          startLine: at === undefined ? undefined : at.line - 1,
          startColumn: at?.column,
          parameterCount: def.parameterCount,
        },
      });
    }
    return file;
  });
  let indexes: ScopeResolutionIndexes | undefined;
  runScopeResolution(
    {
      graph,
      model: createSemanticModel(),
      files: Object.entries(files).map(([path, content]) => ({ path, content })),
      preExtractedParsedFiles: new Map(parsed.map((file) => [file.filePath, file])),
      onResolved: (result) => {
        indexes = result.indexes;
      },
    },
    { ...typescriptScopeResolver, resolvedFileProperties: undefined },
  );
  expect(indexes).toBeDefined();
  const nodeLookup = buildGraphNodeLookup(graph);
  const classify = createTypeScriptSupplementalTargetClassifier(indexes!, nodeLookup);
  const operands = (spelling: string, filePath = 'main.ts'): CallableFlowOperand[] =>
    (parsed.find((file) => file.filePath === filePath)?.callableFlowSites ?? []).flatMap((site) =>
      site.kind === 'result' && (site.callee.qualifiedName ?? site.callee.name) === spelling
        ? [site.callee]
        : [],
    );
  const target = parsed
    .find((file) => file.filePath === 'api.ts')!
    .localDefs.find((def) => def.qualifiedName === 'invoke')!;
  const targetId = `${target.type}:${target.nodeId}`;
  expect(targetId).not.toBe(target.nodeId);
  const check = (spelling: string, expected: boolean, filePath = 'main.ts') => {
    const matching = operands(spelling, filePath);
    expect(matching, `${filePath}:${spelling}`).toHaveLength(1);
    expect(classify(filePath, matching[0]!, targetId), spelling).toBe(expected);
  };
  return { graph, indexes: indexes!, nodeLookup, classify, operands, targetId, check };
}

const api = 'export function invoke(cb: () => void = () => {}) { cb(); }';
const bridge = `import * as api from './api';
export const { invoke: added } = api;
export { invoke as ordinary } from './api';`;

describe('TypeScript supplemental callable provenance', () => {
  it.each([false, true])(
    'preserves the complete legacy callback lane for namespace dispatch (new first: %s)',
    (newFirst) => {
      const targets = Array.from({ length: MAX_CALLABLE_VALUE_TARGETS }, (_, i) => `old${i}`);
      const ordinary = targets.map((name) => `existing(${name});`).join('\n');
      const added = 'ns.added(addedCallback);';
      const files = {
        'api.ts': 'export function invoke(cb: () => void) { cb(); }',
        'bridge.ts': bridge,
        'barrel.ts': `export * from './bridge';`,
        'main.ts': `import { ordinary as existing } from './barrel'; import * as ns from './barrel';
${targets.map((name) => `function ${name}() {}`).join('\n')}
function addedCallback() {}
${newFirst ? `${added}\n${ordinary}` : `${ordinary}\n${added}`}`,
      };
      const original = localImports.synthesizeTsLocalImports;
      const disabled = vi
        .spyOn(localImports, 'synthesizeTsLocalImports')
        .mockImplementation((root, filePath, out) => original(root, filePath, out, false));
      let legacy: ReturnType<typeof fixture>;
      try {
        legacy = fixture(files);
      } finally {
        disabled.mockRestore();
      }
      const augmented = fixture(files);
      expect(
        [...legacy.graph.iterRelationshipsByType('CALLS')].filter(
          (edge) => edge.sourceId === legacy.targetId,
        ),
      ).toHaveLength(MAX_CALLABLE_VALUE_TARGETS);
      const edges = new Map(
        [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
      );
      for (const edge of legacy.graph.iterRelationships())
        expect(edges.get(edge.id), edge.id).toEqual(edge);
      expect(
        [...augmented.graph.iterRelationshipsByType('CALLS')].some(
          (edge) =>
            edge.sourceId === augmented.targetId &&
            augmented.graph.getNode(edge.targetId)?.properties.name === 'addedCallback',
        ),
      ).toBe(true);
    },
  );

  it('distinguishes new and ordinary named aliases of the same graph target', () => {
    const result = fixture({
      'api.ts': `${api}\ninvoke();`,
      'bridge.ts': `${bridge}\nadded();`,
      'main.ts': `import { added, ordinary } from './bridge'; import { invoke } from './api';
added(); ordinary(); invoke();`,
    });
    result.check('added', true);
    result.check('ordinary', false);
    result.check('invoke', false);
    result.check('added', true, 'bridge.ts');
    result.check('invoke', false, 'api.ts');
  });

  it('uses each export name through chained and star reexports, not shared via files', () => {
    const result = fixture({
      'api.ts': api,
      'bridge.ts': bridge,
      'named.ts': `export { added as forwarded, ordinary as existing } from './bridge';`,
      'barrel.ts': `export * from './named';`,
      'main.ts': `import { forwarded, existing } from './barrel'; forwarded(); existing();`,
    });
    result.check('forwarded', true);
    result.check('existing', false);
    expect(result.indexes.moduleExports?.get('barrel.ts', 'forwarded')?.supplemental).toBe(true);
    expect(result.indexes.moduleExports?.get('barrel.ts', 'existing')?.supplemental).not.toBe(true);
  });

  it('classifies namespace members by indexed publication metadata', () => {
    const result = fixture({
      'api.ts': api,
      'bridge.ts': bridge,
      'main.ts': `import * as ns from './bridge'; ns.added(); ns.ordinary();`,
    });
    result.check('ns.added', true);
    result.check('ns.ordinary', false);
  });

  it('follows bounded forwarded namespace segments without enumerating exports', () => {
    const result = fixture({
      'api.ts': api,
      'bridge.ts': bridge,
      'barrel.ts': `export * as forwarded from './bridge';`,
      'main.ts': `import * as outer from './barrel'; import { forwarded } from './barrel';
outer.forwarded.added(); outer.forwarded.ordinary(); forwarded.added(); forwarded.ordinary();`,
    });
    result.check('outer.forwarded.added', true);
    result.check('outer.forwarded.ordinary', false);
    result.check('forwarded.added', true);
    result.check('forwarded.ordinary', false);
  });

  it.each([false, true])(
    'keeps mixed same-definition publication routes legacy (new first: %s)',
    (newFirst) => {
      const routes = [
        `export { added as run } from './bridge';`,
        `export { ordinary as run } from './bridge';`,
      ];
      const result = fixture({
        'api.ts': api,
        'bridge.ts': bridge,
        'new.ts': routes[0]!,
        'old.ts': routes[1]!,
        'barrel.ts': newFirst
          ? `export * from './new'; export * from './old';`
          : `export * from './old'; export * from './new';`,
        'main.ts': `import { run } from './barrel'; import * as ns from './barrel'; run(); ns.run();`,
      });
      result.check('run', false);
      result.check('ns.run', false);
      expect(result.indexes.moduleExports?.get('barrel.ts', 'run')?.supplemental).not.toBe(true);
    },
  );

  it.each([false, true])(
    'retains a legacy star export when a new projection conflicts (new first: %s)',
    (newFirst) => {
      const files = {
        'api.ts': api,
        'other.ts': 'export function replacement() {}',
        'projected.ts': `import * as other from './other'; export const { replacement: invoke } = other;`,
        'barrel.ts': newFirst
          ? `export * from './projected'; export * from './api';`
          : `export * from './api'; export * from './projected';`,
        'main.ts': `import { invoke } from './barrel'; import * as ns from './barrel'; invoke(); ns.invoke();`,
      };
      const original = localImports.synthesizeTsLocalImports;
      const disabled = vi
        .spyOn(localImports, 'synthesizeTsLocalImports')
        .mockImplementation((root, filePath, out) => original(root, filePath, out, false));
      let legacy: ReturnType<typeof fixture>;
      try {
        legacy = fixture(files);
      } finally {
        disabled.mockRestore();
      }
      const augmented = fixture(files);
      augmented.check('invoke', false);
      augmented.check('ns.invoke', false);
      expect(augmented.indexes.moduleExports?.get('barrel.ts', 'invoke')?.def.filePath).toBe(
        'api.ts',
      );
      const edges = new Map(
        [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
      );
      for (const edge of legacy.graph.iterRelationships())
        expect(edges.get(edge.id), edge.id).toEqual(edge);
    },
  );

  it('does not borrow provenance through a shadow or type-only source', () => {
    const result = fixture({
      'api.ts': api,
      'bridge.ts': bridge,
      'main.ts': `import { added } from './bridge'; import * as ns from './bridge';
import type { added as erased } from './bridge'; import type * as types from './bridge';
function shadow(added: () => void, ns: { added(): void }) { added(); ns.added(); }
added(); ns.added(); erased(); types.added();`,
    });
    expect(
      result
        .operands('added')
        .map((operand) => result.classify('main.ts', operand, result.targetId)),
    ).toEqual([false, true]);
    expect(
      result
        .operands('ns.added')
        .map((operand) => result.classify('main.ts', operand, result.targetId)),
    ).toEqual([false, true]);
    result.check('erased', false);
    result.check('types.added', false);
  });

  it('memoizes exact operand/target lookups without mutating bindings or scanning exports', () => {
    const result = fixture({
      'api.ts': api,
      'bridge.ts': bridge,
      'main.ts': `import * as ns from './bridge'; ns.added();`,
    });
    const publication = result.indexes.moduleExports!;
    const get = vi.fn((file: string, name: string) => publication.get(file, name));
    const indexes: ScopeResolutionIndexes = {
      ...result.indexes,
      moduleExports: {
        ...publication,
        get,
        values: () => {
          throw new Error('Classifier must not enumerate exports');
        },
      },
    };
    const bindingsBefore = JSON.stringify(
      [...indexes.bindings].map(([scope, names]) => [scope, [...names]]),
    );
    const relationshipsBefore = [...result.graph.iterRelationships()];
    const classify = createTypeScriptSupplementalTargetClassifier(indexes, result.nodeLookup);
    expect(get).not.toHaveBeenCalled();
    const operand = result.operands('ns.added')[0]!;
    expect(classify('main.ts', operand, result.targetId)).toBe(true);
    const calls = get.mock.calls.length;
    for (let i = 0; i < 100; i++)
      expect(classify('main.ts', { ...operand }, result.targetId)).toBe(true);
    expect(get).toHaveBeenCalledTimes(calls);
    expect(classify('main.ts', operand, 'Function:unrelated')).toBe(false);
    expect(
      classify(
        'main.ts',
        { ...operand, qualifiedName: Array(20).fill('ns').join('.') },
        result.targetId,
      ),
    ).toBe(false);
    expect(JSON.stringify([...indexes.bindings].map(([scope, names]) => [scope, [...names]]))).toBe(
      bindingsBefore,
    );
    expect([...result.graph.iterRelationships()]).toEqual(relationshipsBefore);
  });

  it('does not reroute proven namespace provenance through a smaller new depth budget', () => {
    const files: Record<string, string> = { 'api.ts': api, 'bridge.ts': bridge };
    for (let i = 0; i < 10; i++)
      files[`layer${i}.ts`] =
        `export * as nested from './${i === 0 ? 'bridge' : `layer${i - 1}`}';`;
    const spelling = `outer.${Array(10).fill('nested').join('.')}.added`;
    files['main.ts'] = `import * as outer from './layer9'; ${spelling}();`;
    const result = fixture(files);
    result.check(spelling, true);
  });

  it('defaults to ordinary for absent, local, result and unsupported operand targets', () => {
    const result = fixture({
      'api.ts': api,
      'bridge.ts': bridge,
      'main.ts': `import { added } from './bridge'; function local() {} local(); added(); missing();`,
    });
    result.check('local', false);
    result.check('missing', false);
    const operand = result.operands('added')[0]!;
    expect(
      result.classify('main.ts', { ...operand, expressionKind: 'call-result' }, result.targetId),
    ).toBe(false);
    expect(result.classify('main.ts', { ...operand, indirection: 1 }, result.targetId)).toBe(false);
    expect(result.classify('main.ts', { ...operand, addressOf: true }, result.targetId)).toBe(
      false,
    );
  });
});
