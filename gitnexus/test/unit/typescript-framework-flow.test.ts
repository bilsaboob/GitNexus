import { describe, expect, it, vi } from 'vitest';
import { emitTsScopeCaptures } from '../../src/core/ingestion/languages/typescript/captures.js';
import { collectCommonJsModuleKind } from '../../src/core/ingestion/languages/typescript/module-kind.js';
import {
  getTsParser,
  getTsScopeQuery,
} from '../../src/core/ingestion/languages/typescript/query.js';
import {
  parseFrameworkEvidence,
  type FrameworkEvidence,
} from '../../src/core/graph/framework-evidence.js';
import {
  api,
  familyOperation,
  TypeScriptFrameworkCollector,
  type Origin,
} from '../../src/core/ingestion/languages/typescript/framework-evidence.js';

function extract(source: string): FrameworkEvidence {
  emitTsScopeCaptures(source, 'framework-flow.tsx');
  const channel = collectCommonJsModuleKind('framework-flow.tsx');
  const evidence =
    channel && typeof channel === 'object'
      ? parseFrameworkEvidence(channel.frameworkEvidence)
      : undefined;
  expect(evidence).toBeDefined();
  return evidence!;
}

function terms(evidence: FrameworkEvidence, term: string) {
  return evidence.facts.filter((fact) => fact.term === term);
}

describe('bounded local framework flow contracts', () => {
  it('exports the canonical API catalogue and family operation restrictions', () => {
    const origin: Origin = api('@fst/components-fst-solid/app/form', 'Form')!;
    expect(familyOperation({ ...origin, name: 'newScoped' })).toBe('create-scoped');
    expect(familyOperation({ ...origin, name: 'useOrNull' })).toBeUndefined();
    expect(familyOperation({ ...origin, name: 'toString' })).toBeUndefined();
    expect(familyOperation({ ...origin, name: '__proto__' })).toBeUndefined();
    expect(api('@fst/components-fst-solid/app/field', 'Field')).toBeUndefined();
  });

  it('uses the implemented delayed watcher argument indices without inferring cleanup', () => {
    const evidence =
      extract(`import {onChange, onChangeDelayed, resolveChildrenOnChange} from '@fst/components-fst-solid/app/state';
      onChange([first], update);
      onChangeDelayed(delay, [second, third], delayed, {defer: true});
      resolveChildrenOnChange([children], render);
    `);
    expect(terms(evidence, 'fst-solid.callback').map((fact) => fact.target?.name)).toEqual([
      'update',
      'delayed',
      'render',
    ]);
    expect(terms(evidence, 'fst-solid.observes').map((fact) => fact.target?.name)).toEqual([
      'first',
      'second',
      'third',
      'children',
    ]);
    expect(terms(evidence, 'fst-solid.delay-source')[0]?.target?.name).toBe('delay');
    expect(evidence.facts.some((fact) => String(fact.value).includes('cleanup'))).toBe(false);
  });

  it('limits lookup policy to actual scoped lookup operations while retaining creation facts', () => {
    const evidence = extract(`import {State} from '@fst/components-fst-solid/app/state';
      import {Scope, ItemScope} from '@fst/components-fst-solid/app/scope';
      class Draft extends State {}
      Draft.new(); Draft.newScoped(); Draft.useGlobal(); Draft.asScoped(existing);
      Draft.use(); Draft.useOrNull(); Draft.useOrNewScoped();
      Scope.newScoped(); Scope.use(); Scope.useOrNewScoped(); ItemScope.newScoped(); ItemScope.use();
    `);
    expect(terms(evidence, 'fst-solid.lifetime-operation')).toHaveLength(12);
    expect(terms(evidence, 'fst-solid.lookup-policy').map((fact) => fact.provenance.name)).toEqual([
      'use',
      'useOrNull',
      'useOrNewScoped',
      'use',
      'useOrNewScoped',
      'use',
    ]);
  });

  it('preserves signal and store tuples through immutable and never-reassigned let aliases', () => {
    const evidence = extract(`import {createSignal} from 'solid-js';
      import {createStore} from 'solid-js/store';
      let make = createSignal;
      const pair = make(0); let alias = pair; const [read, write] = alias;
      let get = read; const set = write; get(); set(1);
      const storePair = createStore({value: 0}); const storeAlias = storePair;
      const [state, update] = storeAlias; state.value; update('value', 2);
    `);
    expect(
      terms(evidence, 'solid.setter-for').map((fact) => [fact.subject.name, fact.target?.name]),
    ).toEqual([
      ['write', 'read'],
      ['update', 'state'],
    ]);
    expect(terms(evidence, 'solid.reads').map((fact) => fact.target?.name)).toEqual([
      'read',
      'state',
    ]);
    expect(terms(evidence, 'solid.writes').map((fact) => fact.target?.name)).toEqual([
      'read',
      'state',
    ]);
  });

  it('recognizes nested and intermediate resource action destructuring without a this requirement', () => {
    const evidence = extract(`import {createResource} from 'solid-js';
      const [data, {mutate: put, refetch: reload}] = createResource(fetcher);
      put(1); reload(); data();
      const resource = createResource(fetcher); const alias = resource;
      const [other, actions] = alias; const {mutate, refetch} = actions;
      mutate(2); refetch(); actions.refetch(); other();
    `);
    expect(terms(evidence, 'solid.resource-operation').map((fact) => fact.value)).toEqual([
      'mutate',
      'refetch',
      'mutate',
      'refetch',
      'refetch',
    ]);
    expect(terms(evidence, 'solid.reads').map((fact) => fact.target?.name)).toEqual([
      'data',
      'other',
    ]);
    expect(terms(evidence, 'solid.resource-for').some((fact) => fact.target?.name === 'data')).toBe(
      true,
    );
  });

  it('does not misinterpret invalid tuple slots, defaults, rest, or unknown property projections', () => {
    const evidence = extract(`import {createSignal, createResource} from 'solid-js';
      const pair = createSignal(0); const [, , notASetter] = pair; notASetter(1);
      const [fallback = foreign, ...rest] = pair; fallback(); rest();
      const [data, {unknown}] = createResource(fetcher); unknown(); data();
    `);
    expect(terms(evidence, 'solid.writes')).toHaveLength(0);
    expect(terms(evidence, 'solid.reads').map((fact) => fact.target?.name)).toEqual(['data']);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'tuple-projection' }),
    );
  });

  it('does not invent an accessor pairing from sparse tuple positions', () => {
    const evidence = extract(`import {createSignal} from 'solid-js';
      const [,write, absent] = createSignal(0); write(1); absent();
    `);
    expect(terms(evidence, 'solid.setter-for')).toHaveLength(0);
    expect(terms(evidence, 'solid.writes')).toHaveLength(1);
    expect(terms(evidence, 'solid.writes')[0]?.target?.name).toBeUndefined();
    expect(terms(evidence, 'solid.reads')).toHaveLength(0);
  });

  it('invalidates reassigned aliases without poisoning their original imported API', () => {
    const evidence = extract(`import {onCleanup} from 'solid-js';
      let cleanup = onCleanup; cleanup = unrelated; cleanup(stop);
      onCleanup(real);
    `);
    expect(terms(evidence, 'solid.callback').map((fact) => fact.target?.name)).toEqual(['real']);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'binding-reassigned' }),
    );
  });

  it.each([
    '({cleanup} = foreign)',
    '({cleanup = other} = foreign)',
    '({x: cleanup} = foreign)',
    '({...cleanup} = foreign)',
    '([cleanup] = foreign)',
    '([cleanup = other] = foreign)',
    'for ({cleanup} of foreign) {}',
  ])('does not treat a destructuring reassignment as a stable let alias: %s', (mutation) => {
    const evidence = extract(`import {onCleanup} from 'solid-js';
      let cleanup = onCleanup; ${mutation}; cleanup(fake); onCleanup(real);
    `);
    expect(terms(evidence, 'solid.callback').map((fact) => fact.target?.name)).toEqual(['real']);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'binding-reassigned' }),
    );
  });

  it('retains store and Form evidence after data writes and static data-only Object.assign', () => {
    const evidence = extract(`import {createMutable} from 'solid-js/store';
      import {Form} from '@fst/components-fst-solid/app/form';
      class Draft extends Form {}
      const state = createMutable({value: 0, nested: {value: 0}}); const alias = state;
      alias.value = 1; state.nested.value++; Object.assign(state, {value: 2}); state.value;
      const form = Draft.newScoped(); const draft = form;
      draft.$data.title = 'changed'; form.title = 'changed'; Object.assign(form, {title: 'more'});
      form.field('title')();
    `);
    expect(terms(evidence, 'solid.writes').length).toBeGreaterThanOrEqual(2);
    expect(terms(evidence, 'solid.reads').length).toBeGreaterThanOrEqual(2);
    expect(terms(evidence, 'fst-solid.field-path').map((fact) => fact.value)).toEqual(['title']);
    expect(terms(evidence, 'fst-solid.field-operation').map((fact) => fact.value)).toEqual([
      'read',
    ]);
  });

  it.each([
    'alias.field = other',
    'Object.assign(alias, {field: other})',
    "Object.defineProperty(alias, 'field', {value: other})",
    "Reflect.set(alias, 'field', other)",
    'delete alias.field',
  ])('does not prove replaced Form methods: %s', (mutation) => {
    const evidence = extract(`import {Form} from '@fst/components-fst-solid/app/form';
      const form = Form.newScoped(); const alias = form;
      ${mutation}; form.field('unproven')();
    `);
    expect(terms(evidence, 'fst-solid.lifetime-operation')).toHaveLength(1);
    expect(terms(evidence, 'fst-solid.field-path')).toHaveLength(0);
    expect(terms(evidence, 'fst-solid.field-operation')).toHaveLength(0);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'member-replaced' }),
    );
  });

  it('limits tuple member mutation to the affected handle and diagnoses unsupported observers', () => {
    const evidence = extract(`import {createSignal, createResource} from 'solid-js';
      const pair = createSignal(0); const alias = pair; alias[1] = foreign;
      const [read, write] = pair; read(); write(1);
      const [data, actions] = createResource(fetcher); const other = actions;
      other.refetch = foreign; actions.refetch(); actions.mutate(1); data();
    `);
    expect(terms(evidence, 'solid.reads')).toHaveLength(2);
    expect(terms(evidence, 'solid.writes')).toHaveLength(0);
    expect(terms(evidence, 'solid.resource-operation').map((fact) => fact.value)).toEqual([
      'mutate',
    ]);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'member-replaced' }),
    );
  });

  it('does not propagate resource operations through function members or invocation results', () => {
    const evidence = extract(`import {createResource} from 'solid-js';
      const [data, actions] = createResource(fetcher);
      actions.refetch.mutate(1); actions.refetch().mutate(1);
      const {refetch} = actions; refetch();
    `);
    expect(terms(evidence, 'solid.resource-operation').map((fact) => fact.value)).toEqual([
      'refetch',
      'refetch',
    ]);
  });

  it('guards this and prototype API replacement while keeping unrelated instance data writes', () => {
    const evidence = extract(`import {Form} from '@fst/components-fst-solid/app/form';
      class Draft extends Form {
        replace() { this.$data.title = 'ok'; this.field = unrelated; this.field('fake')(); }
      }
      Form.prototype.field = unrelated;
      const form = Form.newScoped(); form.field('also-fake')();
    `);
    expect(terms(evidence, 'fst-solid.lifetime-operation')).toHaveLength(1);
    expect(terms(evidence, 'fst-solid.field-path')).toHaveLength(0);
    expect(terms(evidence, 'fst-solid.field-operation')).toHaveLength(0);
  });

  it('treats quoted tuple index writes as the same property and preserves an unaffected getter', () => {
    const evidence = extract(`import {createSignal} from 'solid-js';
      const pair = createSignal(0); pair['1'] = unrelated;
      const [read, write] = pair; read(); write(1);
    `);
    expect(terms(evidence, 'solid.reads')).toHaveLength(1);
    expect(terms(evidence, 'solid.writes')).toHaveLength(0);
  });

  it('qualifies only immediate proven Field results, not arbitrary calls or Field values', () => {
    const evidence = extract(`import {field} from '@fst/components-fst-solid/app/field';
      import {Form} from '@fst/components-fst-solid/app/form';
      class Draft extends Form {
        update(key, value) { this.field(key)(); this.field(key)(value); }
      }
      field('seed')(); ((field('seed')))('changed');
      const handle = field('seed'); handle.onChange(observe)('changed');
      handle()(); arbitrary()();
    `);
    expect(terms(evidence, 'fst-solid.field-operation').map((fact) => fact.value)).toEqual([
      'read',
      'conditional-read-or-write-request',
      'read',
      'write-request',
      'write-request',
      'read',
    ]);
    expect(terms(evidence, 'fst-solid.observer-phase').map((fact) => fact.value)).toEqual([
      'pre-commit',
    ]);
  });

  it('does not treat an optional Field factory or optional handle call as proven invocation', () => {
    const evidence = extract(`import {field} from '@fst/components-fst-solid/app/field';
      field?.('seed')(); field('seed')?.();
    `);
    expect(terms(evidence, 'fst-solid.field')).toHaveLength(1);
    expect(terms(evidence, 'fst-solid.field-operation')).toHaveLength(0);
  });

  it('pairs transition pending and start handles through tuple aliases', () => {
    const evidence = extract(`import {useTransition} from 'solid-js';
      const pair = useTransition(); const copy = pair;
      const [pending, start] = copy; let begin = start;
      pending(); begin(work);
    `);
    expect(terms(evidence, 'solid.transition-for')).toContainEqual(
      expect.objectContaining({
        subject: expect.objectContaining({ name: 'start' }),
        target: expect.objectContaining({ name: 'pending' }),
      }),
    );
    expect(terms(evidence, 'solid.reads')[0]?.target?.name).toBe('pending');
    expect(terms(evidence, 'solid.operation').map((fact) => fact.value)).toEqual([
      'transition-request',
    ]);
    expect(terms(evidence, 'solid.callback')[0]?.target?.name).toBe('work');
    expect(terms(evidence, 'solid.writes')).toHaveLength(0);
  });

  it('retains splitProps partition indices, source and first-claimed literal keys', () => {
    const evidence = extract(`import {splitProps} from 'solid-js';
      const pieces = splitProps(props, ['id', 'title'], ['id', 'value']); const copy = pieces;
      const [local, extra, rest] = copy;
    `);
    expect(
      terms(evidence, 'solid.partition-index').map((fact) => [fact.subject.name, fact.value]),
    ).toEqual([
      ['local', 0],
      ['extra', 1],
      ['rest', 2],
    ]);
    expect(terms(evidence, 'solid.props-source').map((fact) => fact.target?.name)).toEqual([
      'props',
      'props',
      'props',
    ]);
    expect(
      terms(evidence, 'solid.included-key').map((fact) => [fact.subject.name, fact.value]),
    ).toEqual([
      ['local', 'id'],
      ['local', 'title'],
      ['extra', 'value'],
    ]);
    expect(terms(evidence, 'solid.excluded-key').map((fact) => fact.value)).toEqual([
      'id',
      'title',
      'value',
    ]);
  });

  it('preserves partial splitProps source observations without guessing dynamic keys', () => {
    const evidence = extract(`import {splitProps, onCleanup} from 'solid-js';
      const [first, second, rest] = splitProps(props, unknownKeys, ['known']); onCleanup(stop);
    `);
    expect(terms(evidence, 'solid.included-key')).toHaveLength(0);
    expect(terms(evidence, 'solid.excluded-key').map((fact) => fact.value)).toEqual(['known']);
    expect(terms(evidence, 'solid.props-source')).toHaveLength(3);
    expect(terms(evidence, 'solid.registration-kind')).toHaveLength(1);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'partition-keys-unresolved' }),
    );
  });

  it('distinguishes direct tracked, untracked and batched reads without claiming batch disables tracking', () => {
    const evidence =
      extract(`import {createSignal, createEffect, untrack, batch, on} from 'solid-js';
      const [read, write] = createSignal(0);
      createEffect(() => { read(); const later = () => read(); untrack(() => read()); });
      untrack(() => { read(); const later = () => read(); });
      batch(() => { read(); write(1); const later = () => read(); });
      on(read, () => read());
    `);
    expect(terms(evidence, 'solid.potential-read')).toHaveLength(1);
    expect(terms(evidence, 'solid.untracked-read')).toHaveLength(3);
    expect(terms(evidence, 'solid.batch-read')).toHaveLength(1);
    expect(terms(evidence, 'solid.batch-write')).toHaveLength(1);
    expect(terms(evidence, 'solid.reads')).toHaveLength(8);
  });

  it('stops contextual reads at await/yield but retains the ordinary source read facts', () => {
    const evidence = extract(`import {createSignal, createEffect, untrack, batch} from 'solid-js';
      const [read, write] = createSignal(0);
      createEffect(async () => { read(); await pause(); read(); });
      untrack(async () => { read(); write(await pause()); read(); });
      batch(async () => { write(1); await pause(); write(2); });
      createEffect(() => { async function nested() { await pause(); } read(); });
      createEffect(function* () { read(); yield 1; read(); });
    `);
    expect(terms(evidence, 'solid.potential-read')).toHaveLength(2);
    expect(terms(evidence, 'solid.untracked-read')).toHaveLength(1);
    expect(terms(evidence, 'solid.batch-write')).toHaveLength(1);
    expect(terms(evidence, 'solid.reads')).toHaveLength(7);
    expect(terms(evidence, 'solid.writes')).toHaveLength(3);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'suspended-callback' }),
    );
  });

  it('does not inherit a surrounding effect context into class field initializers', () => {
    const evidence = extract(`import {createSignal, createEffect} from 'solid-js';
      const [read] = createSignal(0);
      createEffect(() => { class Deferred { value = read(); } const later = () => read(); });
    `);
    expect(terms(evidence, 'solid.reads')).toHaveLength(2);
    expect(terms(evidence, 'solid.potential-read')).toHaveLength(0);
  });

  it('qualifies Show and Match keyed contracts without pretending their children execute unconditionally', () => {
    const evidence = extract(`import {Show, Match} from 'solid-js';
      const view = <><Show keyed when={first}>{render}</Show>
        <Show keyed={false} when={second}>{render}</Show>
        <Match when={third}>{render}</Match>
        <Show keyed={dynamic} when={fourth}>{render}</Show>
        <Match keyed {...props}>{render}</Match>
        <Show {...props} keyed={false} when={last}>{render}</Show></>;
    `);
    expect(terms(evidence, 'solid.child-argument-contract').map((fact) => fact.value)).toEqual([
      'condition-value',
      'guarded-condition-accessor',
      'guarded-condition-accessor',
      'condition-value-or-accessor',
      'condition-value-or-accessor',
      'guarded-condition-accessor',
    ]);
    expect(terms(evidence, 'solid.render-child')).toHaveLength(6);
    expect(terms(evidence, 'solid.callback-dispatch')).toHaveLength(6);
    expect(terms(evidence, 'solid.callback')).toHaveLength(0);
  });

  it('retains ordered Dynamic authored contributions instead of folding unknown spreads', () => {
    const evidence = extract(`import {Dynamic} from 'solid-js/web';
      const view = <Dynamic component={First} title='before' {...props} component={Second}>{child}</Dynamic>;
    `);
    expect(terms(evidence, 'solid.jsx-contribution').map((fact) => fact.value)).toEqual([
      '0:attribute:component',
      '1:attribute:title',
      '2:spread',
      '3:attribute:component',
      '4:nested-child-source',
    ]);
    expect(terms(evidence, 'solid.dynamic-component')).toHaveLength(0);
    expect(
      terms(evidence, 'solid.jsx-contribution-source').map((fact) => fact.target?.name),
    ).toEqual(['First', undefined, 'props', 'Second', 'child']);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'dynamic-props-unresolved' }),
    );
  });

  it('keeps unaffected facts when a binding pattern exceeds its local bound', () => {
    const evidence = extract(`import {createSignal, onCleanup} from 'solid-js';
      const [${','.repeat(500)}last] = createSignal(0);
      onCleanup(real);
      function unsupported({${Array.from({ length: 150 }, (_, i) => `p${i}`).join(',')}, onCleanup}) { onCleanup(fake); }
    `);
    expect(evidence.truncated).toBe(true);
    expect(terms(evidence, 'solid.signal')).toHaveLength(1);
    expect(terms(evidence, 'solid.callback').map((fact) => fact.target?.name)).toEqual(['real']);
    expect(evidence.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'binding-pattern-limit' }),
    );
  });

  it('uses the one existing query and never changes the emitted generic captures', () => {
    const source = `import {createSignal, untrack} from 'solid-js';
      const tuple = createSignal(0); const [read] = tuple; untrack(async () => {read(); await pause(); read();});`;
    const parser = getTsParser('framework-flow.tsx');
    const tree = parser.parse(source);
    const parse = vi.spyOn(parser, 'parse');
    const matches = vi.spyOn(getTsScopeQuery('framework-flow.tsx'), 'matches');
    try {
      const captures = emitTsScopeCaptures(source, 'framework-flow.tsx', tree);
      expect(parse).not.toHaveBeenCalled();
      expect(matches).toHaveBeenCalledTimes(1);
      expect(
        captures.some((capture) =>
          Object.keys(capture).some((key) => key.startsWith('@framework.')),
        ),
      ).toBe(false);
      const capture = vi
        .spyOn(TypeScriptFrameworkCollector.prototype, 'capture')
        .mockImplementation(() => {});
      try {
        expect(emitTsScopeCaptures(source, 'framework-flow.tsx', tree)).toEqual(captures);
      } finally {
        capture.mockRestore();
      }
    } finally {
      parse.mockRestore();
      matches.mockRestore();
    }
  });
});
