import { describe, expect, it, vi } from 'vitest';
import { emitTsScopeCaptures } from '../../src/core/ingestion/languages/typescript/captures.js';
import {
  collectCommonJsModuleKind,
  isCommonJsCapture,
} from '../../src/core/ingestion/languages/typescript/module-kind.js';
import {
  getTsParser,
  getTsScopeQuery,
} from '../../src/core/ingestion/languages/typescript/query.js';
import { parseFrameworkEvidence } from '../../src/core/graph/framework-evidence.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { typescriptProvider } from '../../src/core/ingestion/languages/typescript.js';
import { typescriptScopeResolver } from '../../src/core/ingestion/languages/typescript/scope-resolver.js';

function extract(source: string, filePath = 'example.tsx') {
  emitTsScopeCaptures(source, filePath);
  const data = collectCommonJsModuleKind(filePath);
  return data && typeof data === 'object'
    ? parseFrameworkEvidence(data.frameworkEvidence)
    : undefined;
}

describe('TypeScript framework evidence in the existing capture flow', () => {
  it('pairs signal handles and preserves distinct read/write occurrences and immutable aliases', () => {
    const evidence = extract(`import { createSignal as signal } from 'solid-js';
      const [count, setCount] = signal(0);
      const write = setCount;
      function render() { count(); count(); write(1); }
    `)!;
    expect(evidence).toMatchObject({
      version: 1,
      coverage: 'file-local',
      coordinateEncoding: 'utf16',
      truncated: false,
    });
    expect(evidence.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ term: 'solid.signal', kind: 'role' }),
        expect.objectContaining({
          term: 'solid.setter-for',
          subject: expect.objectContaining({ name: 'setCount' }),
          target: expect.objectContaining({ name: 'count' }),
        }),
        expect.objectContaining({
          term: 'solid.writes',
          target: expect.objectContaining({ name: 'count' }),
        }),
      ]),
    );
    const reads = evidence.facts.filter((fact) => fact.term === 'solid.reads');
    expect(reads).toHaveLength(2);
    expect(reads[0].range).not.toEqual(reads[1].range);
  });

  it('distinguishes owner cleanup, wrapper cleanup, and effect return contracts', () => {
    const facts = extract(`import { createEffect, onCleanup, onMount } from 'solid-js';
      import { component, onComponentCleanup } from '@fst/components-fst-solid/app/component';
      const Panel = component(() => {
        createEffect(() => () => stop());
        onCleanup(() => stop()); onComponentCleanup(() => release()); onMount(() => start());
        return <div/>;
      }, {name: 'Panel'});`)!.facts;
    expect(
      facts.filter((fact) => fact.term.endsWith('registration-kind')).map((fact) => fact.value),
    ).toEqual(['solid.content-or-effect-cleanup', 'fst.wrapper-cleanup', 'solid.content-mount']);
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          term: 'solid.return-contract',
          value: 'accumulator-not-cleanup',
        }),
        expect.objectContaining({
          term: 'fst-solid.component',
          subject: expect.objectContaining({ name: 'Panel' }),
        }),
        expect.objectContaining({ term: 'fst-solid.name', value: 'Panel' }),
        expect.objectContaining({ term: 'fst-solid.implemented-by', kind: 'relation' }),
      ]),
    );
  });

  it('classifies local FST families, lifecycle declarations, scoped creation and borrowing', () => {
    const facts = extract(`import { State } from '@fst/components-fst-solid/app/state';
      import { Form } from '@fst/components-fst-solid/app/form';
      import { Scope } from '@fst/components-fst-solid/app/scope';
      import { useFieldBinding } from '@fst/components-fst-solid/app/fieldBinding';
      class DraftState extends State { initLoad() {} }
      class DraftForm extends Form { init() {} }
      class DraftScope extends Scope {}
      const owned = DraftState.newScoped();
      const reused = DraftState.useOrNewScoped();
      const form = DraftForm.use();
      const scope = DraftScope.use();
      const title = form.field('title');
      const binding = useFieldBinding(title);
      title(); title(undefined); title('changed'); title(candidate);
    `)!.facts;
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ term: 'fst-solid.state', kind: 'role' }),
        expect.objectContaining({ term: 'fst-solid.form', kind: 'role' }),
        expect.objectContaining({ term: 'fst-solid.scope', kind: 'role' }),
        expect.objectContaining({ term: 'fst-solid.hook-kind', value: 'state.initLoad' }),
        expect.objectContaining({ term: 'fst-solid.hook-kind', value: 'form.init' }),
        expect.objectContaining({ term: 'fst-solid.lifetime-operation', value: 'create-scoped' }),
        expect.objectContaining({
          term: 'fst-solid.lifetime-operation',
          value: 'reuse-or-create-scoped',
        }),
        expect.objectContaining({ term: 'fst-solid.lookup-policy', value: 'scoped-only' }),
        expect.objectContaining({
          term: 'fst-solid.lookup-policy',
          value: 'scoped-with-global-fallback',
        }),
        expect.objectContaining({ term: 'fst-solid.ownership', value: 'borrowed-no-disposal' }),
        expect.objectContaining({ term: 'fst-solid.field-path', value: 'title' }),
      ]),
    );
    expect(
      facts.filter((fact) => fact.term === 'fst-solid.field-operation').map((fact) => fact.value),
    ).toEqual(['read', 'read', 'write-request', 'conditional-read-or-write-request']);
    expect(facts.some((fact) => fact.value === 'owned-disposal')).toBe(false);
  });

  it('recognizes the actual component, field and binding imports used by Funtasia', () => {
    const facts = extract(`import {component} from '@fst/components-fst-solid/app/component';
      import {field} from '@fst/components-fst-solid/app/field';
      import {Form} from '@fst/components-fst-solid/app/form';
      import {useFieldBinding} from '@fst/components-fst-solid/app/fieldBinding';
      import {createSignal, onCleanup} from '@fst/components-fst-solid/solid-js';
      class PreferencesForm extends Form { async init() {} }
      const FieldBindingsExample = component(() => {
        const form = PreferencesForm.newScoped();
        const title = form.field('title');
        const standalone = field('Shared standalone text');
        const binding = useFieldBinding(() => title);
        const [internal, setInternal] = createSignal(false);
        onCleanup(() => standalone.dispose());
        return <input value={internal()} onChange={() => setInternal(true)} />;
      }, {name:'FieldBindingsExample', designName:'fst-disco-ui/catalogue/FieldBindings'});`)!.facts;
    expect(facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          term: 'fst-solid.component',
          provenance: { module: '@fst/components-fst-solid/app/component', name: 'component' },
        }),
        expect.objectContaining({ term: 'fst-solid.form' }),
        expect.objectContaining({ term: 'fst-solid.hook-kind', value: 'form.init' }),
        expect.objectContaining({ term: 'fst-solid.lifetime-operation', value: 'create-scoped' }),
        expect.objectContaining({ term: 'fst-solid.field-path', value: 'title' }),
        expect.objectContaining({
          term: 'fst-solid.field',
          provenance: { module: '@fst/components-fst-solid/app/field', name: 'field' },
        }),
        expect.objectContaining({
          term: 'fst-solid.ownership',
          value: 'borrowed-no-disposal',
          provenance: {
            module: '@fst/components-fst-solid/app/fieldBinding',
            name: 'useFieldBinding',
          },
        }),
        expect.objectContaining({
          term: 'solid.signal',
          provenance: { module: '@fst/components-fst-solid/solid-js', name: 'createSignal' },
        }),
        expect.objectContaining({
          term: 'solid.registration-kind',
          value: 'solid.content-or-effect-cleanup',
        }),
      ]),
    );
  });

  it.each(['app', 'app/index', 'app/component'])(
    'recognizes named and namespace component imports from %s',
    (subpath) => {
      const module = `@fst/components-fst-solid/${subpath}`;
      const facts = extract(`import {component as define} from '${module}';
        import * as fst from '${module}';
        const First = define(() => null);
        const Second = fst.componentWithChildren(() => null);
        fst.onComponentCleanup(stop);`)!.facts;
      expect(facts.filter((fact) => fact.term === 'fst-solid.component')).toHaveLength(2);
      expect(facts).toContainEqual(
        expect.objectContaining({
          term: 'fst-solid.registration-kind',
          value: 'fst.wrapper-cleanup',
          provenance: { module, name: 'onComponentCleanup' },
        }),
      );
    },
  );

  it.each([
    ['State', 'app'],
    ['State', 'app/index'],
    ['State', 'app/state'],
    ['State', 'app/state/index'],
    ['State', 'app/state/state'],
    ['Form', 'app/form'],
    ['Form', 'app/form/index'],
    ['Form', 'app/form/form'],
    ['Scope', 'app/scope'],
    ['Scope', 'app/scope/index'],
    ['Scope', 'app/scope/scope'],
    ['ItemScope', 'app/scope'],
    ['ItemScope', 'app/scope/index'],
    ['ItemScope', 'app/scope/itemScope'],
  ])('recognizes %s from its actual %s export', (family, subpath) => {
    const module = `@fst/components-fst-solid/${subpath}`;
    const facts = extract(`import * as fst from '${module}';
      class Local extends fst.${family} {} const instance = Local.newScoped();`)!.facts;
    expect(facts).toContainEqual(
      expect.objectContaining({
        term: `fst-solid.${family.toLowerCase()}`,
        provenance: { module, name: family },
      }),
    );
    expect(facts).toContainEqual(
      expect.objectContaining({
        term: 'fst-solid.lifetime-operation',
        value: 'create-scoped',
      }),
    );
  });

  it.each(['app', 'app/index', 'app/state', 'app/state/index', 'app/state/onChange'])(
    'recognizes the explicit watch helpers exported by %s',
    (subpath) => {
      const module = `@fst/components-fst-solid/${subpath}`;
      const facts =
        extract(`import {onChange, onChangeDelayed, resolveChildrenOnChange} from '${module}';
        onChange([value], run); onChangeDelayed(100, [value], run); resolveChildrenOnChange([value], run);`)!.facts;
      expect(
        facts
          .filter((fact) => fact.term === 'fst-solid.registration-kind')
          .map((fact) => fact.value),
      ).toEqual([
        'explicit-dependency-watch',
        'explicit-delayed-dependency-watch',
        'explicit-children-dependency-watch',
      ]);
      expect(facts.every((fact) => fact.provenance.module === module)).toBe(true);
    },
  );

  it.each([
    ['field', 'app', 'fst-solid.field'],
    ['field', 'app/index', 'fst-solid.field'],
    ['field', 'app/field', 'fst-solid.field'],
    ['useFieldBinding', 'app', 'fst-solid.field-binding'],
    ['useFieldBinding', 'app/index', 'fst-solid.field-binding'],
    ['useFieldBinding', 'app/fieldBinding', 'fst-solid.field-binding'],
    ['onInit', 'app', 'fst-solid.hook-kind'],
    ['onInit', 'app/index', 'fst-solid.hook-kind'],
    ['onInit', 'app/load', 'fst-solid.hook-kind'],
  ])('recognizes %s from %s', (name, subpath, term) => {
    const module = `@fst/components-fst-solid/${subpath}`;
    const facts = extract(`import * as fst from '${module}'; const {${name}: local} = fst;
      const result = local(() => value);`)!.facts;
    expect(facts).toContainEqual(expect.objectContaining({ term, provenance: { module, name } }));
  });

  it.each(['solid-js', 'solid-js/index'])('recognizes the core wrapper %s', (subpath) => {
    const module = `@fst/components-fst-solid/${subpath}`;
    const facts = extract(`import {createSignal, onCleanup} from '${module}';
        const [read, write] = createSignal(false); onCleanup(stop); read(); write(true);`)!.facts;
    expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.setter-for' }));
    expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.reads' }));
    expect(facts.every((fact) => fact.provenance.module === module)).toBe(true);
  });

  it.each(['solid-js/store', 'solid-js/store/index'])(
    'recognizes store contracts from %s',
    (subpath) => {
      const module = `@fst/components-fst-solid/${subpath}`;
      const facts = extract(`import * as Store from '${module}';
        const [state, setState] = Store.createStore({value:0}); state.value; setState('value', 1);`)!.facts;
      expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.store' }));
      expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.writes' }));
      expect(facts.every((fact) => fact.provenance.module === module)).toBe(true);
    },
  );

  it.each(['solid-js/web', 'solid-js/web/index'])(
    'recognizes only the reviewed runtime web exports from %s',
    (subpath) => {
      const module = `@fst/components-fst-solid/${subpath}`;
      const facts = extract(`import {Dynamic, Portal, render, renderToString} from '${module}';
        const view = () => <Portal><Dynamic component={Component}/></Portal>;
        render(view, container); renderToString(view);`)!.facts;
      expect(facts.filter((fact) => fact.term === 'solid.control-flow')).toHaveLength(2);
      expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.render' }));
      expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.renderToString' }));
      expect(facts.every((fact) => fact.provenance.module === module)).toBe(true);
    },
  );

  it.each(['hydrate', 'renderToStringAsync', 'renderToStream', 'HydrationScript', 'NoHydration'])(
    'does not invent the missing wrapper export %s',
    (name) => {
      for (const module of [
        '@fst/components-fst-solid/solid-js/web',
        '@fst/components-fst-solid/solid-js/web/index',
      ]) {
        expect(
          extract(`import * as web from '${module}'; web.${name}(() => null);`),
        ).toBeUndefined();
      }
      expect(
        extract(`import {${name}} from 'solid-js/web'; ${name}(() => null);`)?.facts.length,
      ).toBeGreaterThan(0);
    },
  );

  it.each([
    ['@fst/components-fst-solid', 'component'],
    ['@fst/components-fst-solid/index', 'component'],
    ['@fst/components-fst-solid/component', 'component'],
    ['@fst/components-fst-solid/state', 'State'],
    ['@fst/components-fst-solid/form', 'Form'],
    ['@fst/components-fst-solid/scope', 'Scope'],
    ['@fst/components-fst-solid/fieldBinding', 'useFieldBinding'],
    ['@fst/components-fst-solid/load', 'onInit'],
    ['@fst/components-fst-solid/field', 'field'],
    ['@fst/components-fst-solid/app', 'Form'],
    ['@fst/components-fst-solid/app/index', 'Scope'],
    ['@fst/components-fst-solid/app/form', 'field'],
    ['@fst/components-fst-solid/app/field', 'Field'],
    ['@fst/components-fst-solid/app/load', 'onReady'],
    ['@fst/components-fst-solid/app/state/state', 'onChange'],
    ['@fst/components-fst-solid/app/state/onChange', 'State'],
    ['@fst/components-fst-solid/app/scope/scope', 'ItemScope'],
    ['@fst/components-fst-solid/app/component/internal', 'component'],
    ['@fst/components-fst-solid/app/component.tsx', 'component'],
    ['@fst/components-fst-solid/constructor', 'component'],
    ['@fst/components-fst-solid-other/app/component', 'component'],
    ['solid-js/web/internal', 'render'],
  ])('does not qualify an unavailable export %s / %s', (module, name) => {
    expect(
      extract(`import * as unknown from '${module}';
      const value = unknown.${name}(() => null); class Local extends unknown.${name} {}`),
    ).toBeUndefined();
  });

  it('records explicit dependencies without claiming transitive reactive execution', () => {
    const facts = extract(`import { onChange as watch } from '@fst/components-fst-solid/app/state';
      watch([first, () => second.value], update);
      watch(dynamic, refresh);`)!.facts;
    expect(facts.filter((fact) => fact.term === 'fst-solid.observes')).toHaveLength(2);
    expect(facts.filter((fact) => fact.term === 'fst-solid.callback')).toHaveLength(2);
    expect(facts).toContainEqual(
      expect.objectContaining({
        term: 'fst-solid.dependency-source',
        target: expect.objectContaining({ name: 'dynamic' }),
      }),
    );
  });

  it('recognizes Form field declarations without crossing rebound this owners', () => {
    const facts = extract(`import {Form} from '@fst/components-fst-solid/app/form';
      class Draft extends Form {
        title = this.field('title');
        init() { this.field('ready'); function unrelated() { this.field('not-a-form'); } }
      }`)!.facts;
    expect(
      facts.filter((fact) => fact.term === 'fst-solid.field-path').map((fact) => fact.value),
    ).toEqual(['title', 'ready']);
  });

  it('recognizes namespace and destructured immutable API aliases', () => {
    const facts = extract(`import * as Solid from 'solid-js';
      const {onCleanup: cleanup} = Solid;
      cleanup(stop);
      Solid.createEffect(run);`)!.facts;
    expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.registration-kind' }));
    expect(facts).toContainEqual(expect.objectContaining({ term: 'solid.effect' }));
  });

  it.each([
    `import { onCleanup } from 'solid-js'; function f(onCleanup) { onCleanup(stop); }`,
    `import { onCleanup } from 'solid-js'; function f() { onCleanup(stop); const onCleanup = other; }`,
    `import { onCleanup } from 'solid-js'; for (const onCleanup of callbacks) { onCleanup(stop); }`,
    `import { onCleanup } from 'solid-js'; for (const {onCleanup} of callbacks) onCleanup(stop);`,
    `import { onCleanup } from 'solid-js'; try {} catch (onCleanup) { onCleanup(stop); }`,
    `import type { onCleanup } from 'solid-js'; onCleanup(stop);`,
    `import { type onCleanup } from 'solid-js'; onCleanup(stop);`,
    `import { onCleanup } from 'unrelated'; onCleanup(stop);`,
    `import { onCleanup } from 'solid-js'; const cleanup = unrelated.onCleanup; cleanup(stop);`,
    `import { onCleanup } from 'solid-js'; onCleanup?.(stop);`,
    `import { DraftState } from './state'; const state = DraftState.newScoped();`,
  ])('does not infer provenance from unsafe or unproven bindings: %s', (source) => {
    expect(extract(source)).toBeUndefined();
  });

  it.each([
    `import * as Solid from 'solid-js'; const alias = Solid; alias.onCleanup = other; Solid.onCleanup(stop);`,
    `import * as Solid from 'solid-js'; Object.assign(Solid, {onCleanup: other}); Solid.onCleanup(stop);`,
    `import * as Solid from 'solid-js'; (Solid as any).onCleanup = other; Solid.onCleanup(stop);`,
    `import { onCleanup } from 'solid-js'; onCleanup(...callbacks);`,
  ])('retains uncertainty without inventing callback or registration targets: %s', (source) => {
    const evidence = extract(source)!;
    expect(
      evidence.facts.some((fact) =>
        ['solid.callback', 'solid.registration-kind'].includes(fact.term),
      ),
    ).toBe(false);
    expect(evidence.diagnostics?.length).toBeGreaterThan(0);
  });

  it('preserves authored metadata uncertainty after a spread', () => {
    const facts = extract(`import {component} from '@fst/components-fst-solid/app/component';
      const View = component(render, {name:'overridden', ...unknown, designName:'known'});`)!.facts;
    expect(facts.some((fact) => fact.term === 'fst-solid.name')).toBe(false);
    expect(facts).toContainEqual(
      expect.objectContaining({ term: 'fst-solid.designName', value: 'known' }),
    );
  });

  it('does not use overridden FST family methods or nonexistent family operations', () => {
    const facts = extract(`import {State} from '@fst/components-fst-solid/app/state';
      import {Form} from '@fst/components-fst-solid/app/form';
      class Custom extends State { static newScoped() { return {}; } }
      class Derived extends Custom {}
      const value = Derived.newScoped(); const form = Form.useOrNull(); form.field('fake');`)!.facts;
    expect(
      facts.some(
        (fact) =>
          fact.term === 'fst-solid.lifetime-operation' || fact.term === 'fst-solid.field-path',
      ),
    ).toBe(false);
  });

  it('does not propagate family identity through arbitrary members or detached methods', () => {
    const facts = extract(`import {State} from '@fst/components-fst-solid/app/state';
      class Draft extends State { static foreign = {newScoped: () => 42}; }
      Draft.foreign.newScoped(); const make = Draft.newScoped; make();`)!.facts;
    expect(facts.some((fact) => fact.term === 'fst-solid.lifetime-operation')).toBe(false);
  });

  it('does not classify a family lookup before the local class declaration', () => {
    const facts = extract(`import {State} from '@fst/components-fst-solid/app/state';
      Draft.newScoped(); class Draft extends State {}`)!.facts;
    expect(facts.some((fact) => fact.term === 'fst-solid.lifetime-operation')).toBe(false);
  });

  it.each([
    `static ['newScoped'] = unrelated`,
    `static [unknownKey] = unrelated`,
    `static ['newScoped']() { return other; }`,
  ])('rejects computed overrides: %s', (override) => {
    const facts = extract(`import {State} from '@fst/components-fst-solid/app/state';
        class Draft extends State { ${override} } Draft.newScoped();`)!.facts;
    expect(facts.some((fact) => fact.term === 'fst-solid.lifetime-operation')).toBe(false);
  });

  it('bounds sparse destructuring by total children, not just named children', () => {
    const evidence = extract(
      `import {createSignal} from 'solid-js'; const [${','.repeat(500)}last] = createSignal(0);`,
    )!;
    expect(evidence.truncated).toBe(true);
    expect(evidence.facts).toContainEqual(expect.objectContaining({ term: 'solid.signal' }));
    expect(evidence.facts.some((fact) => fact.term === 'solid.setter-for')).toBe(false);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'binding-pattern-limit' }),
    );
  });

  it.each([`[key]: 'other'`, 'name', 'get name() { return other; }'])(
    'does not claim metadata overwritten by %s',
    (overwrite) => {
      const facts = extract(`import {component} from '@fst/components-fst-solid/app/component';
        const View = component(render, {name: 'wrong', ${overwrite}});`)!.facts;
      expect(facts.some((fact) => fact.term === 'fst-solid.name')).toBe(false);
    },
  );

  it('treats stores as proxies and preserves resource overload uncertainty', () => {
    const facts = extract(`import {createStore} from 'solid-js/store';
      import {createResource} from 'solid-js';
      const [state, setState] = createStore({value: 0});
      state.value; state(); setState('value', 1);
      const [data] = createResource(fetcher, unknownOptions);
    `)!.facts;
    expect(facts.filter((fact) => fact.term === 'solid.reads')).toHaveLength(1);
    expect(facts.filter((fact) => fact.term === 'solid.writes')).toHaveLength(1);
    expect(facts.some((fact) => fact.term === 'solid.fetcher')).toBe(false);
    expect(facts).toContainEqual(
      expect.objectContaining({ term: 'solid.fetcher-resolution', value: 'expression' }),
    );
  });

  it('qualifies JSX control-flow contracts by import identity', () => {
    const facts = extract(`import {For, Index} from 'solid-js';
      const View = () => <><For each={items}>{render}</For><Index each={items}>{render}</Index></>;`)!.facts;
    expect(
      facts.filter((fact) => fact.term === 'solid.item-contract').map((fact) => fact.value),
    ).toEqual(['value', 'accessor']);
    expect(
      extract(
        `import {For} from 'not-solid'; const View = () => <For each={items}>{render}</For>;`,
      ),
    ).toBeUndefined();
  });

  it('uses UTF16 columns without reading or normalizing source again', () => {
    const source = `import {onCleanup} from 'solid-js'; const marker = '\u{1F600}'; onCleanup(stop);`;
    const fact = extract(source)!.facts.find((fact) => fact.term === 'solid.registration-kind')!;
    expect(fact.range).toMatchObject({
      startLine: 1,
      startColumn: source.lastIndexOf('onCleanup'),
    });
  });

  it('reuses the passed tree and executes only the existing scope query', () => {
    const source = `import {onCleanup} from 'solid-js'; onCleanup(stop);`;
    const parser = getTsParser('reuse.ts');
    const tree = parser.parse(source);
    const parse = vi.spyOn(parser, 'parse');
    const matches = vi.spyOn(getTsScopeQuery('reuse.ts'), 'matches');
    try {
      const captures = emitTsScopeCaptures(source, 'reuse.ts', tree);
      expect(parse).not.toHaveBeenCalled();
      expect(matches).toHaveBeenCalledTimes(1);
      expect(
        captures.some((capture) =>
          Object.keys(capture).some((key) => key.startsWith('@framework.')),
        ),
      ).toBe(false);
    } finally {
      parse.mockRestore();
      matches.mockRestore();
    }
  });

  it('keeps CommonJS classification and bounds oversized evidence', () => {
    emitTsScopeCaptures(
      `import {onCleanup} from 'solid-js'; onCleanup(stop); module.exports.x = x;`,
      'example.cts',
    );
    const channel = collectCommonJsModuleKind('example.cts');
    expect(isCommonJsCapture(channel)).toBe(true);
    expect(
      channel && typeof channel === 'object' && parseFrameworkEvidence(channel.frameworkEvidence),
    ).toBeTruthy();
    const evidence = extract(
      `import {onCleanup} from 'solid-js';\n${'onCleanup(stop);\n'.repeat(2200)}`,
    )!;
    expect(evidence.truncated).toBe(true);
    expect(evidence.facts.length).toBeLessThanOrEqual(1024);
  });

  it('keeps ordinary files and unsupported source languages unannotated', () => {
    expect(extract('export function ordinary() { return 1; }')).toBeUndefined();
    expect(
      extract(`import {onCleanup} from 'solid-js'; onCleanup(stop);`, 'script.js'),
    ).toBeUndefined();
  });
});

describe('framework evidence decoding', () => {
  it('materializes the same metadata for direct scope extraction and cloned worker data', () => {
    const source = `import {onCleanup} from 'solid-js'; onCleanup(stop);`;
    const parsed = extractParsedFile(typescriptProvider, source, 'fallback.ts', () => {});
    expect(parsed).toBeDefined();
    const captureSideChannel = typescriptProvider.collectCaptureSideChannel!('fallback.ts');
    const direct = { ...parsed!, captureSideChannel };
    const properties = typescriptScopeResolver.fileProperties!(direct);
    expect(parseFrameworkEvidence(properties?.frameworkEvidence)?.facts.length).toBeGreaterThan(0);
    expect(typescriptScopeResolver.fileProperties!(structuredClone(direct))).toEqual(properties);
    expect(
      typescriptScopeResolver.fileProperties!({ ...direct, captureSideChannel: false }),
    ).toEqual({ frameworkEvidence: undefined });
  });

  it('handles malformed envelopes while retaining interpretable facts and raw display data', () => {
    expect(parseFrameworkEvidence('{')).toBeUndefined();
    const evidence = extract(`import {onCleanup} from 'solid-js'; onCleanup(stop);`)!;
    expect(parseFrameworkEvidence(JSON.stringify({ ...evidence, version: 2 }))).toBeUndefined();
    const fact = evidence.facts[0];
    const original = { ...fact, subject: { ...fact.subject, name: 'bad\u0000name' } };
    const recovered = parseFrameworkEvidence(JSON.stringify({ ...evidence, facts: [original] }));
    expect(recovered?.facts).toHaveLength(1);
    expect(recovered?.unparsedFacts).toEqual([JSON.stringify(original)]);
    expect(
      parseFrameworkEvidence(JSON.stringify({ ...evidence, injected: { kind: 'bad\u0000kind' } })),
    ).toEqual(evidence);
  });
});
