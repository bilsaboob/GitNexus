import { describe, expect, it, vi } from 'vitest';
import { createKnowledgeGraph } from '../../../../src/core/graph/graph.js';
import { typescriptProvider } from '../../../../src/core/ingestion/languages/typescript.js';
import { typescriptScopeResolver } from '../../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { createSemanticModel } from '../../../../src/core/ingestion/model/semantic-model.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { runScopeResolution } from '../../../../src/core/ingestion/scope-resolution/pipeline/run.js';
import { definitionIdPosition } from '../../../../src/core/ingestion/scope-resolution/utils/definition-id.js';
import { FUNCTION_NODE_TYPES } from '../../../../src/core/ingestion/languages/typescript/captures.js';
import { getTsParser } from '../../../../src/core/ingestion/languages/typescript/query.js';
import { synthesizeCallableFlowCaptures } from '../../../../src/core/ingestion/utils/callable-flow-captures.js';
import { MAX_CALLABLE_VALUE_TARGETS } from '../../../../src/core/ingestion/scope-resolution/passes/callable-value-flow.js';
import * as callableFlow from '../../../../src/core/ingestion/scope-resolution/passes/callable-value-flow.js';
import * as localImports from '../../../../src/core/ingestion/languages/typescript/local-loaders.js';

/** Exercise source captures and resolution directly, never compiled workers. */
function resolve(
  files: Record<string, string>,
  legacyCallableFlow = false,
  legacyStaticCalls = false,
) {
  const graph = createKnowledgeGraph();
  const parsed = Object.entries(files).map(([filePath, source]) => {
    const provider =
      legacyCallableFlow || legacyStaticCalls
        ? {
            ...typescriptProvider,
            emitScopeCaptures: (text: string, path: string) => {
              let captures = typescriptProvider.emitScopeCaptures!(text, path);
              if (legacyStaticCalls) {
                const lines = text.split('\n');
                captures = captures.filter((match) => {
                  const key = match['@reference.name'];
                  return (
                    !match['@reference.call.member'] ||
                    key === undefined ||
                    !["'", '"', '`'].includes(
                      lines[key.range.startLine - 1]?.[key.range.startCol] ?? '',
                    )
                  );
                });
              }
              if (!legacyCallableFlow) return captures;
              const tree = getTsParser(path).parse(text)!;
              const legacy = synthesizeCallableFlowCaptures(tree.rootNode, {
                functionNodeTypes: new Set(FUNCTION_NODE_TYPES),
                callNodeTypes: new Set(['call_expression']),
                parameterListNodeTypes: new Set(['formal_parameters', 'arguments']),
                parameterNodeTypes: new Set([
                  'required_parameter',
                  'optional_parameter',
                  'rest_pattern',
                  'identifier',
                ]),
                bindingNodeTypes: new Set(['variable_declarator']),
                assignmentNodeTypes: new Set([
                  'assignment_expression',
                  'augmented_assignment_expression',
                ]),
                identifierNodeTypes: new Set([
                  'identifier',
                  'property_identifier',
                  'shorthand_property_identifier_pattern',
                  'private_property_identifier',
                ]),
              });
              return [
                ...captures.filter(
                  (match) => !Object.keys(match).some((key) => key.startsWith('@callable-flow.')),
                ),
                ...legacy,
              ];
            },
          }
        : typescriptProvider;
    const file = extractParsedFile(provider, source, filePath);
    expect(file, filePath).toBeDefined();
    graph.addNode({
      id: `File:${filePath}`,
      label: 'File',
      properties: { name: filePath, filePath },
    });
    for (const def of file!.localDefs) {
      const at = definitionIdPosition(def.nodeId, filePath);
      graph.addNode({
        id: def.nodeId,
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
    return file!;
  });
  const warnings: callableFlow.CallableValueFlowWarning[] = [];
  const emit = callableFlow.emitCallableValueFlow;
  const captureWarnings = vi
    .spyOn(callableFlow, 'emitCallableValueFlow')
    .mockImplementation((input) => emit({ ...input, onWarn: (warning) => warnings.push(warning) }));
  try {
    runScopeResolution(
      {
        graph,
        model: createSemanticModel(),
        files: Object.entries(files).map(([path, content]) => ({ path, content })),
        preExtractedParsedFiles: new Map(parsed.map((file) => [file.filePath, file])),
      },
      typescriptScopeResolver,
    );
  } finally {
    captureWarnings.mockRestore();
  }
  const calls = [...graph.iterRelationshipsByType('CALLS')].map((edge) => ({
    source: graph.getNode(edge.sourceId)?.properties.name,
    target: graph.getNode(edge.targetId)?.properties.name,
    targetFile: graph.getNode(edge.targetId)?.properties.filePath,
    reason: edge.reason,
  }));
  return { graph, parsed, calls, warnings };
}

describe('TypeScript returned callable continuity', () => {
  it.each([false, true])(
    'retains every legacy edge when a returned target crosses the cap (returned first: %s)',
    (returnedFirst) => {
      const targets = Array.from(
        { length: MAX_CALLABLE_VALUE_TARGETS },
        (_, index) => `old${index}`,
      );
      const assignments = targets.map((name) => `callback = ${name};`).join('\n');
      const extra = 'callback = factory();';
      const files = {
        'main.ts': `
${targets.map((name) => `function ${name}() {}`).join('\n')}
function added() {}
function factory() { return added; }
function invoke(cb: () => void) { const forwarded = cb; forwarded(); }
let callback: () => void;
${returnedFirst ? `${extra}\n${assignments}` : `${assignments}\n${extra}`}
callback(); invoke(callback);
`,
      };
      const old = resolve(files, true);
      const augmented = resolve(files);
      expect(old.calls.filter((edge) => edge.source === 'invoke')).toHaveLength(
        MAX_CALLABLE_VALUE_TARGETS,
      );
      expect([...augmented.graph.iterNodes()]).toEqual([...old.graph.iterNodes()]);
      const relationships = new Map(
        [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
      );
      for (const edge of old.graph.iterRelationships())
        expect(relationships.get(edge.id)).toEqual(edge);
      expect(augmented.calls).toContainEqual(
        expect.objectContaining({ source: 'invoke', target: 'added' }),
      );
    },
  );

  it('does not replace ordinary call attribution when only the new returned assignment introduces flow', () => {
    const files = {
      'main.ts': `
function existing() {}
function added() {}
function factory() { return added; }
existing = factory(); existing();
`,
    };
    const old = resolve(files, true);
    const augmented = resolve(files);
    const relationships = new Map(
      [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
    );
    for (const edge of old.graph.iterRelationships())
      expect(relationships.get(edge.id)).toEqual(edge);
    expect(augmented.calls).toContainEqual(
      expect.objectContaining({ source: 'main.ts', target: 'added' }),
    );
  });

  it.each([1, MAX_CALLABLE_VALUE_TARGETS + 1])(
    'keeps the original %s-target lane and its confidence/cap behavior unchanged',
    (count) => {
      const targets = Array.from({ length: count }, (_, index) => `old${index}`);
      const files = {
        'main.ts': `
${targets.map((name) => `function ${name}() {}`).join('\n')}
function added() {}
function factory() { return added; }
function invoke(cb: () => void) { cb(); }
${targets.map((name) => `invoke(${name});`).join('\n')}
invoke(factory());
`,
      };
      const old = resolve(files, true);
      const augmented = resolve(files);
      const relationships = new Map(
        [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
      );
      for (const edge of old.graph.iterRelationships())
        expect(relationships.get(edge.id)).toEqual(edge);
      const legacyCalls = augmented.calls.filter(
        (edge) => edge.source === 'invoke' && edge.target?.startsWith('old'),
      );
      expect(legacyCalls).toHaveLength(count > MAX_CALLABLE_VALUE_TARGETS ? 0 : count);
      expect(augmented.calls).toContainEqual(
        expect.objectContaining({ source: 'invoke', target: 'added' }),
      );
      if (count > MAX_CALLABLE_VALUE_TARGETS) {
        expect(
          augmented.warnings.some((warning) => !warning.context.startsWith('supplemental-')),
        ).toBe(true);
      }
    },
  );

  it('reports supplemental overflow without erasing legacy calls after aliases and formals', () => {
    const returned = Array.from(
      { length: MAX_CALLABLE_VALUE_TARGETS + 1 },
      (_, index) => `extra${index}`,
    );
    const files = {
      'main.ts': `
function existing() {}
${returned.map((name) => `function ${name}() {}`).join('\n')}
function factory(flag: number) {
${returned.map((name, index) => `if (flag === ${index}) return ${name};`).join('\n')}
}
function invoke(cb: () => void) { const copied = cb; copied(); }
let callback = existing;
callback = factory(0);
const forwarded = callback;
invoke(forwarded);
`,
    };
    const old = resolve(files, true);
    const augmented = resolve(files);
    const relationships = new Map(
      [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
    );
    for (const edge of old.graph.iterRelationships())
      expect(relationships.get(edge.id)).toEqual(edge);
    expect(augmented.calls).toContainEqual(
      expect.objectContaining({ source: 'invoke', target: 'existing' }),
    );
    expect(augmented.calls.some((edge) => edge.target?.startsWith('extra'))).toBe(false);
    expect(augmented.warnings).toContainEqual(
      expect.objectContaining({
        filePath: 'main.ts',
        context: expect.stringMatching(/^supplemental-site:/),
        candidateCount: MAX_CALLABLE_VALUE_TARGETS + 1,
        cap: MAX_CALLABLE_VALUE_TARGETS,
      }),
    );
    expect(augmented.warnings.every((warning) => warning.context.startsWith('supplemental-'))).toBe(
      true,
    );
  });

  it('does not revive an overflowed legacy declaration merely because its call result was observed', () => {
    const targets = Array.from({ length: MAX_CALLABLE_VALUE_TARGETS }, (_, index) => `old${index}`);
    const files = {
      'main.ts': `
function callback() {}
${targets.map((name) => `function ${name}() {}`).join('\n')}
${targets.map((name) => `callback = ${name};`).join('\n')}
callback();
`,
    };
    const old = resolve(files, true);
    const augmented = resolve(files);
    expect(old.calls).toEqual([]);
    expect([...augmented.graph.iterRelationships()]).toEqual([...old.graph.iterRelationships()]);
    expect(augmented.calls).toEqual([]);
  });

  it('retains all prior nodes and relationships, including conservative callable-binding alternatives', () => {
    const files = {
      'main.ts': `
function target() {}
const factory = () => target;
function invoke(callback: () => void) { callback(); }
const first = target;
first(); invoke(first); invoke(factory()); factory()();
`,
    };
    const old = resolve(files, true);
    const augmented = resolve(files);
    expect([...augmented.graph.iterNodes()]).toEqual([...old.graph.iterNodes()]);
    const relationships = new Map(
      [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
    );
    for (const edge of old.graph.iterRelationships())
      expect(relationships.get(edge.id)).toEqual(edge);
    expect(
      augmented.calls.filter((edge) => edge.source === 'main.ts' && edge.target === 'target')
        .length,
    ).toBeGreaterThan(
      old.calls.filter((edge) => edge.source === 'main.ts' && edge.target === 'target').length,
    );
  });

  it('keeps factory invocation separate from its returned target passed to an invoker', () => {
    const { calls } = resolve({
      'main.ts': `
function target() {}
function factory() { return target; }
function invoke(callback: () => void) { callback(); }
invoke(factory());
`,
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'main.ts', target: 'factory' }),
        expect.objectContaining({ source: 'main.ts', target: 'invoke' }),
        expect.objectContaining({
          source: 'invoke',
          target: 'target',
          reason: 'callable-value-flow',
        }),
      ]),
    );
    expect(calls.some((edge) => edge.source === 'invoke' && edge.target === 'factory')).toBe(false);
    expect(calls.some((edge) => edge.source === 'factory' && edge.target === 'target')).toBe(false);
  });

  it('propagates return aliases and chained direct returned invocations without suppressing factories', () => {
    const { calls } = resolve({
      'main.ts': `
function target() {}
function factory() { const alias = target; return alias; }
function second() { return factory; }
function entry() { const alias = factory(); const copied = alias; copied(); factory()(); second()()(); }
entry();
`,
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'entry', target: 'factory' }),
        expect.objectContaining({ source: 'entry', target: 'second' }),
        expect.objectContaining({
          source: 'entry',
          target: 'target',
          reason: 'callable-value-flow',
        }),
      ]),
    );
    expect(
      calls.filter((edge) => edge.source === 'entry' && edge.target === 'target'),
    ).toHaveLength(3);
  });

  it('joins imported factories to their own returned targets rather than same-name decoys', () => {
    const { calls } = resolve({
      'target.ts': 'export function target() {}',
      'factory.ts': `import { target } from './target'; export function factory() { return target; }`,
      'decoy.ts': 'export function target() {}',
      'main.ts': `import { factory } from './factory'; function invoke(cb: () => void) { cb(); } invoke(factory()); factory()();`,
    });
    expect(calls).toContainEqual(
      expect.objectContaining({ source: 'invoke', target: 'target', targetFile: 'target.ts' }),
    );
    expect(calls).toContainEqual(
      expect.objectContaining({ source: 'main.ts', target: 'target', targetFile: 'target.ts' }),
    );
    expect(calls.some((edge) => edge.targetFile === 'decoy.ts')).toBe(false);
  });

  it('leaves unknown, async and generator results unresolved and registrations uninvoked', () => {
    const { calls } = resolve({
      'main.ts': `
function target() {}
function unknown() { return missing; }
async function promised() { return target; }
function* iterated() { return target; }
function factory() { return target; }
function register(callback: () => void) {}
unknown()(); promised()(); iterated()(); register(target); register(factory());
`,
    });
    expect(calls.some((edge) => edge.target === 'target')).toBe(false);
    expect(calls).toEqual(
      expect.arrayContaining(
        ['unknown', 'promised', 'iterated', 'factory', 'register'].map((target) =>
          expect.objectContaining({ source: 'main.ts', target }),
        ),
      ),
    );
  });

  it('uses nearest existing callable owners and includes possible return alternatives', () => {
    const { calls } = resolve({
      'main.ts': `
function first() {}
function second() {}
function decoy() {}
function factory(flag: boolean) { function nested() { return decoy; } return flag ? first : second; }
factory(true)();
`,
    });
    expect(calls).toEqual(
      expect.arrayContaining(
        ['factory', 'first', 'second'].map((target) =>
          expect.objectContaining({ source: 'main.ts', target }),
        ),
      ),
    );
    expect(calls.some((edge) => edge.target === 'decoy')).toBe(false);
  });

  it('binds arguments to the returned callable instead of the inner factory', () => {
    const { calls } = resolve({
      'main.ts': `
function target() {}
function invoke(callback: () => void) { callback(); }
function factory(unused?: () => void) { return /* exact returned value */ invoke; }
factory()(target);
`,
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'main.ts', target: 'factory' }),
        expect.objectContaining({ source: 'main.ts', target: 'invoke' }),
        expect.objectContaining({ source: 'invoke', target: 'target' }),
      ]),
    );
    expect(calls.some((edge) => edge.source === 'factory' && edge.target === 'target')).toBe(false);
  });

  it('converges recursive return summaries without adding an invocation to the return itself', () => {
    const { calls } = resolve({
      'main.ts': `
function target() {}
function factory(flag: boolean) { if (flag) return target; return factory(true); }
factory(false)();
`,
    });
    expect(calls).toContainEqual(expect.objectContaining({ source: 'main.ts', target: 'target' }));
    expect(calls.some((edge) => edge.source === 'factory' && edge.target === 'target')).toBe(false);
  });

  it('supports implicit arrow returns and parameter-return summaries in the same worklist', () => {
    const { calls } = resolve({
      'main.ts': `
function target() {}
const factory = () => target;
function identity(cb: () => void) { return cb; }
function invoke(cb: () => void) { cb(); }
invoke(identity(factory()));
`,
    });
    expect(calls).toContainEqual(expect.objectContaining({ source: 'invoke', target: 'target' }));
    expect(
      calls.some(
        (edge) => edge.source === 'invoke' && ['factory', 'identity'].includes(edge.target ?? ''),
      ),
    ).toBe(false);
  });
});

describe('TypeScript static projections', () => {
  it('preserves legacy callback targets when one new static subscript call crosses the cap', () => {
    const targets = Array.from({ length: MAX_CALLABLE_VALUE_TARGETS }, (_, index) => `old${index}`);
    const files = {
      'main.ts': `
${targets.map((name) => `function ${name}() {}`).join('\n')}
function added() {}
class Service { invoke(cb: () => void) { cb(); } }
function entry(service: Service) {
${targets.map((name) => `service.invoke(${name});`).join('\n')}
service['invoke'](added);
}
`,
    };
    const old = resolve(files, false, true);
    const augmented = resolve(files);
    expect(old.calls.filter((edge) => edge.source === 'invoke')).toHaveLength(
      MAX_CALLABLE_VALUE_TARGETS,
    );
    const relationships = new Map(
      [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
    );
    for (const edge of old.graph.iterRelationships())
      expect(relationships.get(edge.id)).toEqual(edge);
  });

  it('preserves legacy callback targets when a namespace-forwarded call crosses the cap', () => {
    const targets = Array.from({ length: MAX_CALLABLE_VALUE_TARGETS }, (_, index) => `old${index}`);
    const files = {
      'api.ts': 'export function invoke(cb: () => void) { cb(); }',
      'forward.ts': `import * as api from './api'; export const { invoke: start } = api;`,
      'main.ts': `import { invoke } from './api'; import { start } from './forward';
${targets.map((name) => `function ${name}() {}`).join('\n')}
function added() {}
${targets.map((name) => `invoke(${name});`).join('\n')}
start(added);
`,
    };
    const original = localImports.synthesizeTsLocalImports;
    const disabled = vi
      .spyOn(localImports, 'synthesizeTsLocalImports')
      .mockImplementation((root, filePath, out) => original(root, filePath, out, false));
    let old: ReturnType<typeof resolve>;
    try {
      old = resolve(files);
    } finally {
      disabled.mockRestore();
    }
    const augmented = resolve(files);
    expect(old.calls.filter((edge) => edge.source === 'invoke')).toHaveLength(
      MAX_CALLABLE_VALUE_TARGETS,
    );
    const relationships = new Map(
      [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
    );
    for (const edge of old.graph.iterRelationships())
      expect(relationships.get(edge.id)).toEqual(edge);
  });

  it('preserves namespace-destructuring legacy edges and same-name global decoys', () => {
    const files = {
      'api.ts': 'export function run() {}',
      'decoy.ts': 'export function start() {} export function baseline() { start(); }',
      'forward.ts': `import * as api from './api'; export const { run: start } = api; start();`,
      'main.ts': `import { start } from './forward'; start();`,
    };
    const original = localImports.synthesizeTsLocalImports;
    const disabled = vi
      .spyOn(localImports, 'synthesizeTsLocalImports')
      .mockImplementation((root, filePath, out) => original(root, filePath, out, false));
    let old: ReturnType<typeof resolve>;
    try {
      old = resolve(files);
    } finally {
      disabled.mockRestore();
    }
    const augmented = resolve(files);
    expect(old.calls).toContainEqual(
      expect.objectContaining({ source: 'baseline', target: 'start', targetFile: 'decoy.ts' }),
    );
    expect(old.calls.some((edge) => edge.source === 'main.ts' && edge.target === 'run')).toBe(
      false,
    );
    expect([...augmented.graph.iterNodes()]).toEqual([...old.graph.iterNodes()]);
    const relationships = new Map(
      [...augmented.graph.iterRelationships()].map((edge) => [edge.id, edge]),
    );
    for (const edge of old.graph.iterRelationships())
      expect(relationships.get(edge.id)).toEqual(edge);
    expect(augmented.calls).toContainEqual(
      expect.objectContaining({ source: 'main.ts', target: 'run', targetFile: 'api.ts' }),
    );
  });

  it('captures exact static string keys, including escapes, but not dynamic keys', () => {
    const { parsed, calls } = resolve({
      'main.ts': String.raw`
class Service { run() {} }
function entry(service: Service, key: string) { service['run'](); service['r\u0075n'](); service[key](); }
`,
    });
    expect(
      parsed[0].referenceSites.filter((site) => site.kind === 'call' && site.name === 'run'),
    ).toHaveLength(2);
    expect(calls.filter((edge) => edge.source === 'entry' && edge.target === 'run')).toHaveLength(
      2,
    );
  });

  it('forwards an exported destructured namespace member without fabricating a callback definition', () => {
    const { parsed, calls } = resolve({
      'api.ts': 'export function run() {}',
      'forward.ts': `import * as api from './api'; export const { run: start } = api; start();`,
      'main.ts': `import { start } from './forward'; start();`,
    });
    expect(calls).toEqual(
      expect.arrayContaining(
        ['forward.ts', 'main.ts'].map((source) =>
          expect.objectContaining({ source, target: 'run', targetFile: 'api.ts' }),
        ),
      ),
    );
    expect(
      parsed
        .flatMap((file) => file.localDefs)
        .some((def) => def.type === 'Function' && def.qualifiedName === 'start'),
    ).toBe(false);
  });

  it('does not project dynamic keys, type-only namespaces, defaults or a shadowed namespace', () => {
    const { parsed } = resolve({
      'api.ts': 'export function run() {}',
      'main.ts': `import * as api from './api'; import type * as types from './api';
const { [key]: dynamic, run: defaulted = other } = api;
const { run: erased } = types;
function shadow(api: unknown) { const { run: local } = api; }
`,
    });
    expect(parsed[1].parsedImports.filter((entry) => entry.kind === 'alias')).toEqual([]);
  });
});
