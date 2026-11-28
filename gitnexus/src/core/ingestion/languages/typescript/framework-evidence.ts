import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  MAX_FRAMEWORK_FACTS,
  MAX_FRAMEWORK_EVIDENCE_LENGTH,
  type FrameworkEvidence,
  type FrameworkDiagnostic,
  type FrameworkFact,
  type FrameworkReference,
} from '../../../graph/framework-evidence.js';

const FUNCTIONS = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'generator_function',
  'generator_function_declaration',
  'method_definition',
]);
const SCOPES = new Set([
  ...FUNCTIONS,
  'program',
  'statement_block',
  'for_statement',
  'for_in_statement',
  'catch_clause',
  'class_body',
  'class',
  'internal_module',
]);
const MAX_CANDIDATES = 2048;
const MAX_BINDINGS = 8192;
const MAX_DEPTH = 32;
const MAX_CHILDREN = 128;

const SOLID_CORE = new Set([
  'createSignal',
  'createMemo',
  'createEffect',
  'createComputed',
  'createRenderEffect',
  'createResource',
  'createDeferred',
  'createSelector',
  'createReaction',
  'createRoot',
  'getOwner',
  'runWithOwner',
  'onCleanup',
  'onMount',
  'on',
  'untrack',
  'batch',
  'createContext',
  'useContext',
  'children',
  'mapArray',
  'indexArray',
  'lazy',
  'mergeProps',
  'splitProps',
  'startTransition',
  'useTransition',
  'observable',
  'from',
  'For',
  'Index',
  'Show',
  'Match',
  'Switch',
  'ErrorBoundary',
  'Suspense',
  'SuspenseList',
]);
const SOLID_STORE = new Set([
  'createStore',
  'createMutable',
  'modifyMutable',
  'reconcile',
  'produce',
  'unwrap',
]);
const SOLID_WEB = new Set([
  'render',
  'hydrate',
  'renderToString',
  'renderToStringAsync',
  'renderToStream',
  'Dynamic',
  'Portal',
  'HydrationScript',
  'NoHydration',
]);
interface ModuleContract {
  framework: 'solid' | 'fst-solid';
  exports: ReadonlySet<string>;
}

function moduleGroup(
  framework: ModuleContract['framework'],
  names: Iterable<string>,
  ...paths: string[]
): [string, ModuleContract][] {
  const contract: ModuleContract = { framework, exports: new Set(names) };
  return paths.map((path) => [path, contract]);
}

const FST = '@fst/components-fst-solid';
const FST_COMPONENT = ['component', 'componentWithChildren', 'onComponentCleanup'];
const FST_WATCH = ['onChange', 'onChangeDelayed', 'resolveChildrenOnChange'];
const FST_STATE = ['State', ...FST_WATCH];
const FST_APP = [...FST_COMPONENT, ...FST_STATE, 'field', 'useFieldBinding', 'onInit'];

// Exact public runtime exports. The app barrel excludes Form/Scope, Field is a
// type, and the FST web wrapper deliberately exposes less than solid-js/web.
// This table is initialized once; extraction performs only keyed lookups.
const FRAMEWORK_MODULES: ReadonlyMap<string, ModuleContract> = new Map([
  ...moduleGroup('solid', SOLID_CORE, 'solid-js', `${FST}/solid-js`, `${FST}/solid-js/index`),
  ...moduleGroup(
    'solid',
    SOLID_STORE,
    'solid-js/store',
    `${FST}/solid-js/store`,
    `${FST}/solid-js/store/index`,
  ),
  ...moduleGroup('solid', SOLID_WEB, 'solid-js/web'),
  ...moduleGroup(
    'solid',
    ['Dynamic', 'Portal', 'render', 'renderToString'],
    `${FST}/solid-js/web`,
    `${FST}/solid-js/web/index`,
  ),
  ...moduleGroup('fst-solid', FST_APP, `${FST}/app`, `${FST}/app/index`),
  ...moduleGroup('fst-solid', FST_COMPONENT, `${FST}/app/component`),
  ...moduleGroup('fst-solid', FST_STATE, `${FST}/app/state`, `${FST}/app/state/index`),
  ...moduleGroup('fst-solid', ['State'], `${FST}/app/state/state`),
  ...moduleGroup('fst-solid', FST_WATCH, `${FST}/app/state/onChange`),
  ...moduleGroup(
    'fst-solid',
    ['Form'],
    `${FST}/app/form`,
    `${FST}/app/form/index`,
    `${FST}/app/form/form`,
  ),
  ...moduleGroup('fst-solid', ['field'], `${FST}/app/field`),
  ...moduleGroup('fst-solid', ['Scope', 'ItemScope'], `${FST}/app/scope`, `${FST}/app/scope/index`),
  ...moduleGroup('fst-solid', ['Scope'], `${FST}/app/scope/scope`),
  ...moduleGroup('fst-solid', ['ItemScope'], `${FST}/app/scope/itemScope`),
  ...moduleGroup('fst-solid', ['useFieldBinding'], `${FST}/app/fieldBinding`),
  ...moduleGroup('fst-solid', ['onInit'], `${FST}/app/load`),
]);
const FAMILY_OPERATIONS: Readonly<Record<string, string>> = {
  new: 'create-standalone',
  newScoped: 'create-scoped',
  use: 'require-existing',
  useOrNull: 'optional-existing',
  useOrNewScoped: 'reuse-or-create-scoped',
  useGlobal: 'reuse-or-create-global',
  asScoped: 'provide-existing',
};

interface Binding {
  node: SyntaxNode;
  scope: SyntaxNode;
  initializer?: SyntaxNode;
  imported?: { module: string; name: string };
  path?: readonly (string | number)[];
  tupleTarget?: SyntaxNode;
  mutable?: boolean;
  base?: SyntaxNode;
}

export interface Origin {
  module: string;
  name: string;
  framework: 'solid' | 'fst-solid';
  kind:
    | 'api'
    | 'namespace'
    | 'class'
    | 'instance'
    | 'accessor'
    | 'setter'
    | 'store'
    | 'field'
    | 'resource-actions'
    | 'resource-action'
    | 'tuple'
    | 'transition'
    | 'props';
  family?: string;
  target?: SyntaxNode;
  classes?: readonly number[];
  receiverRequired?: boolean;
  identity?: number;
  path?: readonly (string | number)[];
  call?: SyntaxNode;
  partition?: number;
}

export function familyOperation(origin: Origin): string | undefined {
  if (origin.kind !== 'class') return undefined;
  if (origin.family === 'Form' && origin.name === 'useOrNull') return undefined;
  if (origin.family === 'Scope' && !['newScoped', 'use', 'useOrNewScoped'].includes(origin.name))
    return undefined;
  if (origin.family === 'ItemScope' && !['newScoped', 'use'].includes(origin.name))
    return undefined;
  return Object.hasOwn(FAMILY_OPERATIONS, origin.name) ? FAMILY_OPERATIONS[origin.name] : undefined;
}

export function api(module: string, name: string): Origin | undefined {
  const contract = FRAMEWORK_MODULES.get(module);
  if (!contract?.exports.has(name)) return undefined;
  const family =
    contract.framework === 'fst-solid' && ['State', 'Form', 'Scope', 'ItemScope'].includes(name)
      ? name
      : undefined;
  return { module, name, framework: contract.framework, kind: family ? 'class' : 'api', family };
}

function reference(node: SyntaxNode): FrameworkReference {
  const nameNode = node.childForFieldName('name');
  const name =
    nameNode?.type === 'identifier' || nameNode?.type === 'type_identifier'
      ? nameNode.text
      : [
            'identifier',
            'type_identifier',
            'property_identifier',
            'shorthand_property_identifier_pattern',
          ].includes(node.type)
        ? node.text
        : undefined;
  return {
    startLine: node.startPosition.row + 1,
    startColumn: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column,
    ...(name && name.length <= 512 && !/[\x00-\x1f\x7f]/.test(name) ? { name } : {}),
  };
}

function unwrap(node: SyntaxNode | null): SyntaxNode | undefined {
  for (let depth = 0; node && depth < MAX_DEPTH; depth++) {
    if (
      ![
        'parenthesized_expression',
        'as_expression',
        'satisfies_expression',
        'non_null_expression',
      ].includes(node.type)
    )
      return node;
    node = node.firstNamedChild;
  }
  return undefined;
}

/** Consumes the existing scope-query matches; never walks or queries the AST again. */
export class TypeScriptFrameworkCollector {
  private readonly bindings = new Map<number, Map<string, Binding | null>>();
  private readonly declarations = new Set<number>();
  private readonly candidates = new Map<number, SyntaxNode>();
  private readonly mutations = new Map<number, SyntaxNode>();
  private readonly invalid = new Set<Binding>();
  private readonly modified = new Map<number, Set<string>>();
  private readonly uncertainScopes = new Set<number>();
  private readonly uncertainMutationScopes = new Set<number>();
  private readonly suspensions = new Map<number, number>();
  private suspensionIncomplete = false;
  private readonly origins = new Map<Binding, Origin | null>();
  private readonly overrides = new Map<number, Set<string>>();
  private readonly facts: FrameworkFact[] = [];
  private readonly emitted = new Set<string>();
  private readonly diagnostics = new Map<string, FrameworkDiagnostic>();
  private enabled = false;
  private incomplete = false;
  private truncated = false;
  private length = 32 * 1024; // Reserve space for the bounded diagnostics envelope.

  capture(nodes: Readonly<Record<string, SyntaxNode>>): void {
    const imported = nodes['@import.statement'];
    if (imported?.type === 'import_statement') this.imports(imported);
    const variable = nodes['@framework.binding'] ?? nodes['@declaration.name']?.parent;
    if (variable?.type === 'variable_declarator') this.variable(variable);
    const fn = nodes['@scope.function'];
    if (fn && FUNCTIONS.has(fn.type)) {
      const params = fn.childForFieldName('parameters') ?? fn.childForFieldName('parameter');
      if (params) this.pattern(params, { node: params, scope: fn });
      const name = fn.childForFieldName('name');
      if (name && ['function_expression', 'generator_function'].includes(fn.type))
        this.bind(name, { node: name, scope: fn });
    }
    const block = nodes['@scope.block'];
    if (block?.parent?.type === 'catch_clause') {
      const param = block.parent.childForFieldName('parameter');
      if (param) this.pattern(param, { node: param, scope: block });
    }
    const declared = nodes['@declaration.name'];
    if (
      declared &&
      declared.parent &&
      [
        'function_declaration',
        'generator_function_declaration',
        'enum_declaration',
        'internal_module',
      ].includes(declared.parent.type)
    ) {
      const scope = this.scope(declared.parent);
      if (scope) this.bind(declared, { node: declared, scope });
    }
    const cls = nodes['@scope.class'];
    if (cls?.type === 'class') {
      const name = cls.childForFieldName('name');
      if (name) this.bind(name, { node: name, scope: cls });
    }
    if (cls && ['class_declaration', 'abstract_class_declaration'].includes(cls.type)) {
      const name = cls.childForFieldName('name');
      const scope = this.scope(cls);
      const heritage = cls.namedChildren.find((child) => child.type === 'class_heritage');
      const clause = heritage?.namedChildren.find((child) => child.type === 'extends_clause');
      if (name && scope)
        this.bind(name, {
          node: cls,
          scope,
          base: clause?.childForFieldName('value') ?? undefined,
        });
      this.candidate(cls);
    }
    const method = nodes['@declaration.method'];
    if (method?.type === 'method_definition') this.candidate(method);
    const member =
      method ??
      nodes['@declaration.property'] ??
      nodes['@framework.member'] ??
      (fn?.type === 'method_definition' ? fn : undefined);
    if (member?.parent?.type === 'class_body' && member.parent.parent) {
      const name = member.childForFieldName('name');
      if (name) {
        const cls = member.parent.parent.id;
        let methods = this.overrides.get(cls);
        if (!methods) this.overrides.set(cls, (methods = new Set()));
        const key = name.type === 'computed_property_name' ? name.firstNamedChild : name;
        const literal =
          key?.type === 'string' && !key.text.includes('\\')
            ? key.text.slice(1, -1)
            : name.type !== 'computed_property_name' && name.type !== 'string'
              ? name.text
              : '*';
        if (methods.size < MAX_CHILDREN) methods.add(literal);
        else {
          this.incomplete = true;
          methods.add('*');
          this.diagnose('class-member-limit', member);
        }
      }
    }
    const call =
      nodes['@reference.call.free'] ??
      nodes['@reference.call.member'] ??
      nodes['@reference.call.constructor'];
    if (call) {
      this.candidate(call);
      // The generic query deliberately excludes f()(). Observe only the bounded
      // immediate application here; result() still has to prove a Field handle.
      let expression = call;
      for (let depth = 0; expression.parent && depth < MAX_DEPTH; depth++) {
        const parent = expression.parent;
        if (
          [
            'parenthesized_expression',
            'as_expression',
            'satisfies_expression',
            'non_null_expression',
          ].includes(parent.type)
        )
          expression = parent;
        else {
          if (
            parent.type === 'call_expression' &&
            parent.childForFieldName('function')?.id === expression.id
          )
            this.candidate(parent);
          break;
        }
      }
      const callee = call.childForFieldName('function');
      if (
        callee?.type === 'member_expression' &&
        ['Object', 'Reflect'].includes(callee.childForFieldName('object')?.text ?? '') &&
        [
          'assign',
          'defineProperty',
          'defineProperties',
          'setPrototypeOf',
          'set',
          'deleteProperty',
        ].includes(callee.childForFieldName('property')?.text ?? '')
      ) {
        const target = call.childForFieldName('arguments')?.firstNamedChild;
        if (target) this.mutation(target, true);
      }
    }
    const read = nodes['@reference.read.member'];
    if (read) this.candidate(read);
    const mutation = nodes['@framework.mutation'];
    if (mutation) {
      const target = mutation.childForFieldName('left') ?? mutation.childForFieldName('argument');
      if (target) this.mutation(target);
    }
    const loop = nodes['@framework.loop'];
    if (loop) {
      const target = loop.childForFieldName('left');
      const keyword = loop.children.find((child) => ['const', 'let', 'var'].includes(child.type));
      const scope = keyword?.type === 'var' ? this.scope(loop, true) : loop;
      if (target && keyword && scope) this.pattern(target, { node: target, scope });
      else if (target) this.mutation(target);
    }
    const suspension = nodes['@framework.suspension'];
    if (suspension) {
      const fn = this.scope(suspension, true);
      if (fn && this.suspensions.size < MAX_CANDIDATES)
        this.suspensions.set(
          fn.id,
          Math.min(this.suspensions.get(fn.id) ?? Infinity, suspension.startIndex),
        );
      else if (fn) {
        this.suspensionIncomplete = true;
        this.incomplete = true;
        this.diagnose('suspension-limit', suspension);
      }
    }
  }

  finish(): string | undefined {
    if (!this.enabled) return undefined;
    // Only bounded candidates are drained. No all-node, all-file or AST pass.
    for (const target of this.mutations.values()) {
      const call = target.parent?.type === 'arguments' ? target.parent.parent : undefined;
      if (call?.type === 'call_expression') this.objectMutation(target, call);
      else this.invalidate(target);
    }
    for (const node of this.candidates.values()) {
      if (this.facts.length >= MAX_FRAMEWORK_FACTS) {
        this.truncated = true;
        this.diagnose('fact-limit', node);
        break;
      }
      this.analyze(node);
    }
    if (!this.facts.length && !this.incomplete && !this.truncated && !this.diagnostics.size)
      return undefined;
    const evidence: FrameworkEvidence = {
      version: 1,
      coordinateEncoding: 'utf16',
      coverage: 'file-local',
      truncated: this.truncated || this.incomplete,
      facts: this.facts,
      ...(this.diagnostics.size ? { diagnostics: [...this.diagnostics.values()] } : {}),
    };
    return JSON.stringify(evidence);
  }

  private diagnose(code: string, node: SyntaxNode, detail?: string): void {
    const existing = this.diagnostics.get(code);
    if (existing) existing.count++;
    else if (this.diagnostics.size < 32)
      this.diagnostics.set(code, {
        code,
        count: 1,
        range: reference(node),
        ...(detail ? { detail } : {}),
      });
  }

  private mutation(target: SyntaxNode, objectMutation = false): void {
    if (this.mutations.size < MAX_CANDIDATES) this.mutations.set(target.id, target);
    else {
      this.incomplete = true;
      const scope = this.scope(target);
      if (scope) this.uncertainMutationScopes.add(scope.id);
      this.diagnose('mutation-limit', target);
    }
    // Object/Reflect calls are distinguished by their arguments parent in finish.
    if (objectMutation) this.diagnose('object-mutation', target);
  }

  private objectMutation(target: SyntaxNode, call: SyntaxNode): void {
    const argumentsNode = call.childForFieldName('arguments');
    const method = call.childForFieldName('function')?.childForFieldName('property')?.text;
    if (!argumentsNode || argumentsNode.namedChildCount > MAX_CHILDREN) {
      this.invalidate(target, 0, ['*']);
      return;
    }
    const args = argumentsNode.namedChildren.filter((child) => child.type !== 'comment');
    if (['defineProperty', 'set', 'deleteProperty'].includes(method ?? '')) {
      const key = args[1];
      this.invalidate(target, 0, [
        key?.type === 'string' && !key.text.includes('\\') ? key.text.slice(1, -1) : '*',
      ]);
      return;
    }
    if (method !== 'assign' && method !== 'defineProperties') {
      this.invalidate(target, 0, ['*']);
      return;
    }
    let count = 0;
    for (const source of method === 'assign' ? args.slice(1) : args.slice(1, 2)) {
      if (source.type !== 'object' || source.namedChildCount > MAX_CHILDREN) {
        this.invalidate(target, 0, ['*']);
        return;
      }
      for (const item of source.namedChildren) {
        if (item.type === 'comment') continue;
        const key =
          item.type === 'shorthand_property_identifier'
            ? item
            : (item.childForFieldName('key') ?? item.childForFieldName('name'));
        const name =
          key?.type === 'string' && !key.text.includes('\\')
            ? key.text.slice(1, -1)
            : key && ['property_identifier', 'shorthand_property_identifier'].includes(key.type)
              ? key.text
              : '*';
        if (++count > MAX_CHILDREN) {
          this.diagnose('object-mutation-limit', call);
          this.invalidate(target, 0, ['*']);
          return;
        }
        this.invalidate(target, 0, [name]);
      }
    }
  }

  private scope(node: SyntaxNode, functionOnly = false): SyntaxNode | undefined {
    let parent = node.parent;
    for (let depth = 0; parent && depth < MAX_DEPTH; depth++, parent = parent.parent) {
      if (
        parent.type === 'program' ||
        (functionOnly ? FUNCTIONS.has(parent.type) : SCOPES.has(parent.type))
      )
        return parent;
    }
    return undefined;
  }

  private bind(name: SyntaxNode, binding: Binding): void {
    if (this.declarations.has(name.id)) return;
    if (this.declarations.size >= MAX_BINDINGS) {
      this.incomplete = true;
      this.uncertainScopes.add(binding.scope.id);
      this.diagnose('binding-limit', name);
      return;
    }
    this.declarations.add(name.id);
    let names = this.bindings.get(binding.scope.id);
    if (!names) this.bindings.set(binding.scope.id, (names = new Map()));
    names.set(name.text, names.has(name.text) ? null : binding);
  }

  private pattern(node: SyntaxNode, binding: Binding, depth = 0): void {
    if (depth >= MAX_DEPTH || node.childCount > MAX_CHILDREN) {
      this.incomplete = true;
      this.uncertainScopes.add(binding.scope.id);
      this.diagnose('binding-pattern-limit', node);
      return;
    }
    if (['identifier', 'shorthand_property_identifier_pattern'].includes(node.type)) {
      this.bind(node, { ...binding, node });
    } else if (node.type === 'array_pattern') {
      let slot = 0;
      let tupleTarget: SyntaxNode | undefined;
      for (const child of node.children) {
        if (child.type === ',') slot++;
        else if (child.isNamed && child.type !== 'comment') {
          if (slot === 0 && child.type === 'identifier') tupleTarget = child;
          this.pattern(
            child,
            {
              ...binding,
              path: [...(binding.path ?? []), slot],
              tupleTarget,
            },
            depth + 1,
          );
        }
      }
    } else if (node.type === 'object_pattern') {
      for (const child of node.namedChildren) {
        if (child.type === 'pair_pattern') {
          const value = child.childForFieldName('value');
          const key = child.childForFieldName('key');
          const member =
            key?.type === 'string' && !key.text.includes('\\')
              ? key.text.slice(1, -1)
              : key?.type === 'property_identifier'
                ? key.text
                : undefined;
          if (value)
            this.pattern(
              value,
              { ...binding, path: [...(binding.path ?? []), member ?? '*'] },
              depth + 1,
            );
        } else if (child.type !== 'comment')
          this.pattern(
            child,
            { ...binding, path: [...(binding.path ?? []), child.text] },
            depth + 1,
          );
      }
    } else if (
      [
        'required_parameter',
        'optional_parameter',
        'assignment_pattern',
        'object_assignment_pattern',
        'rest_pattern',
      ].includes(node.type)
    ) {
      const pattern =
        node.childForFieldName('pattern') ?? node.childForFieldName('left') ?? node.firstNamedChild;
      if (pattern) this.pattern(pattern, { ...binding, initializer: undefined }, depth + 1);
    } else if (node.type === 'formal_parameters') {
      for (const child of node.namedChildren) this.pattern(child, binding, depth + 1);
    }
  }

  private variable(node: SyntaxNode): void {
    const name = node.childForFieldName('name');
    // let is stable when the existing mutation captures contain no binding write.
    // var remains conservative because of its hoisting/redeclaration semantics.
    const mutable = node.parent?.type === 'variable_declaration';
    const scope = this.scope(node, node.parent?.type === 'variable_declaration');
    if (name && scope)
      this.pattern(name, {
        node: name,
        scope,
        mutable,
        initializer: node.childForFieldName('value') ?? undefined,
      });
    if (name?.type === 'array_pattern') this.candidate(node);
  }

  private imports(node: SyntaxNode): void {
    const source = node.childForFieldName('source');
    const module = source?.text.slice(1, -1);
    const clause = node.namedChildren.find((child) => child.type === 'import_clause');
    const scope = this.scope(node);
    if (!module || module.length > 512 || module.includes('\\') || !clause || !scope) return;
    const typeOnly = node.children.some((child) => child.type === 'type');
    for (const child of clause.namedChildren) {
      if (child.type === 'named_imports') {
        if (child.namedChildCount > MAX_CHILDREN) {
          this.incomplete = true;
          this.uncertainScopes.add(scope.id);
          this.diagnose('import-binding-limit', child);
          continue;
        }
        for (const specifier of child.namedChildren) {
          const original = specifier.childForFieldName('name');
          const local = specifier.childForFieldName('alias') ?? original;
          if (!local || !original) continue;
          const isType = typeOnly || specifier.children.some((part) => part.type === 'type');
          this.bind(local, {
            node: local,
            scope,
            ...(!isType ? { imported: { module, name: original.text } } : {}),
          });
          if (!isType && api(module, original.text)) this.enabled = true;
        }
      } else if (child.type === 'namespace_import') {
        const local = child.lastNamedChild;
        if (local)
          this.bind(local, {
            node: local,
            scope,
            ...(!typeOnly ? { imported: { module, name: '*' } } : {}),
          });
        if (!typeOnly && FRAMEWORK_MODULES.has(module)) this.enabled = true;
      } else if (child.type === 'identifier') this.bind(child, { node: child, scope });
    }
  }

  private candidate(node: SyntaxNode): void {
    if (this.candidates.size < MAX_CANDIDATES) this.candidates.set(node.id, node);
    else if (!this.candidates.has(node.id)) {
      this.truncated = true;
      this.diagnose('candidate-limit', node);
    }
  }

  private lookup(node: SyntaxNode): Binding | undefined {
    let scope = this.scope(node);
    for (let depth = 0; scope && depth < MAX_DEPTH; depth++, scope = this.scope(scope)) {
      if (this.uncertainMutationScopes.has(scope.id)) return undefined;
      const names = this.bindings.get(scope.id);
      if (names?.has(node.text)) return names.get(node.text) ?? undefined;
      if (this.uncertainScopes.has(scope.id)) return undefined;
    }
    return undefined;
  }

  private invalidate(node: SyntaxNode, depth = 0, path?: readonly (string | number)[]): void {
    if (depth >= MAX_DEPTH) {
      this.incomplete = true;
      const scope = this.scope(node);
      if (scope) this.uncertainMutationScopes.add(scope.id);
      this.diagnose('mutation-depth', node);
      return;
    }
    const unwrapped = unwrap(node);
    if (!unwrapped) {
      this.incomplete = true;
      this.diagnose('mutation-shape', node);
      return;
    }
    node = unwrapped;
    if (node.type === 'member_expression' || node.type === 'subscript_expression') {
      const receiver = node.childForFieldName('object');
      const key = node.childForFieldName(node.type === 'member_expression' ? 'property' : 'index');
      const member =
        key?.type === 'string' && !key.text.includes('\\')
          ? key.text.slice(1, -1)
          : key?.type === 'number' && /^\d+$/.test(key.text)
            ? Number(key.text)
            : node.type === 'member_expression'
              ? key?.text
              : undefined;
      if (receiver) this.invalidate(receiver, depth + 1, [member ?? '*', ...(path ?? [])]);
    } else if (['identifier', 'shorthand_property_identifier_pattern'].includes(node.type)) {
      const binding = this.lookup(node);
      if (!binding) return;
      if (!path) {
        this.invalid.add(binding);
        this.diagnose('binding-reassigned', node);
      } else {
        let changes = this.modified.get(binding.node.id);
        if (!changes) this.modified.set(binding.node.id, (changes = new Set()));
        if (changes.size >= MAX_CHILDREN) {
          path = ['*'];
          this.diagnose('mutation-member-limit', node);
        }
        const key = JSON.stringify(path.map(String));
        if (changes.has(key)) return;
        changes.add(key);
        if (binding.initializer)
          this.invalidate(binding.initializer, depth + 1, [...(binding.path ?? []), ...path]);
      }
    } else if (node.type === 'this' && path) {
      let parent = node.parent;
      for (let hops = 0; parent && hops < MAX_DEPTH; hops++, parent = parent.parent) {
        if (
          FUNCTIONS.has(parent.type) &&
          !['arrow_function', 'method_definition'].includes(parent.type)
        )
          break;
        if (['class_declaration', 'abstract_class_declaration'].includes(parent.type)) {
          let changes = this.modified.get(parent.id);
          if (!changes) this.modified.set(parent.id, (changes = new Set()));
          if (changes.size >= MAX_CHILDREN) {
            path = ['*'];
            this.diagnose('mutation-member-limit', node);
          }
          changes.add(JSON.stringify(path.map(String)));
          break;
        }
      }
    } else if (node.type === 'call_expression' && path) {
      let changes = this.modified.get(node.id);
      if (!changes) this.modified.set(node.id, (changes = new Set()));
      if (changes.size >= MAX_CHILDREN) {
        path = ['*'];
        this.diagnose('mutation-member-limit', node);
      }
      changes.add(JSON.stringify(path.map(String)));
    } else if (
      [
        'array_pattern',
        'object_pattern',
        'pair_pattern',
        'assignment_pattern',
        'object_assignment_pattern',
        'rest_pattern',
      ].includes(node.type)
    ) {
      if (node.namedChildCount > MAX_CHILDREN) {
        this.incomplete = true;
        const scope = this.scope(node);
        if (scope) this.uncertainMutationScopes.add(scope.id);
        this.diagnose('mutation-pattern-limit', node);
        return;
      }
      if (node.type === 'pair_pattern') {
        const value = node.childForFieldName('value');
        if (value) this.invalidate(value, depth + 1);
      } else if (node.type === 'assignment_pattern' || node.type === 'object_assignment_pattern') {
        const left = node.childForFieldName('left');
        if (left) this.invalidate(left, depth + 1);
      } else if (node.type === 'rest_pattern') {
        const target = node.firstNamedChild;
        if (target) this.invalidate(target, depth + 1);
      } else for (const child of node.namedChildren) this.invalidate(child, depth + 1);
    }
  }

  private changed(origin: Origin, member: string | number, node: SyntaxNode): boolean {
    const path = [...(origin.path ?? []), member].map(String);
    for (const id of [origin.identity, ...(origin.classes ?? [])]) {
      if (id === undefined) continue;
      const changes = this.modified.get(id);
      for (let length = 1; changes && length <= path.length; length++) {
        if (
          changes.has(JSON.stringify(path.slice(0, length))) ||
          changes.has(JSON.stringify([...path.slice(0, length - 1), '*'])) ||
          (origin.kind === 'instance' &&
            (changes.has(JSON.stringify(['prototype', ...path.slice(0, length)])) ||
              changes.has(JSON.stringify(['prototype', '*']))))
        ) {
          this.diagnose('member-replaced', node);
          return true;
        }
      }
    }
    return false;
  }

  private project(
    origin: Origin | undefined,
    member: string | number,
    node: SyntaxNode,
  ): Origin | undefined {
    if (!origin || origin.receiverRequired) return undefined;
    // Proxy data writes do not replace the store binding or its factory identity.
    if (origin.kind === 'store') return origin;
    if (this.changed(origin, member, node)) return undefined;
    const path = [...(origin.path ?? []), member];
    if (origin.kind === 'namespace' && typeof member === 'string') {
      const exported = api(origin.module, member);
      return exported ? { ...exported, identity: origin.identity, path } : undefined;
    }
    if (origin.kind === 'tuple' && typeof member === 'number') {
      if (origin.name === 'splitProps') {
        const args = origin.call?.childForFieldName('arguments');
        if (
          args &&
          args.namedChildCount <= MAX_CHILDREN &&
          member >= 0 &&
          member < args.namedChildCount
        )
          return { ...origin, kind: 'props', path, partition: member };
      } else if (member === 0 || member === 1) {
        const kind =
          member === 0
            ? origin.name === 'createStore'
              ? 'store'
              : 'accessor'
            : origin.name === 'createResource'
              ? 'resource-actions'
              : origin.name === 'useTransition'
                ? 'transition'
                : 'setter';
        return { ...origin, kind, path };
      }
      this.diagnose('tuple-projection', node);
      return undefined;
    }
    if (
      origin.classes?.some(
        (id) => this.overrides.get(id)?.has(String(member)) || this.overrides.get(id)?.has('*'),
      )
    )
      return undefined;
    if (typeof member !== 'string') return undefined;
    if (
      (origin.kind === 'class' && familyOperation({ ...origin, name: member })) ||
      (origin.kind === 'instance' && origin.family === 'Form' && member === 'field') ||
      (origin.kind === 'field' && ['onChange', 'onSet'].includes(member)) ||
      (origin.kind === 'resource-actions' && ['mutate', 'refetch'].includes(member))
    )
      return {
        ...origin,
        name: member,
        path,
        kind: origin.kind === 'resource-actions' ? 'resource-action' : origin.kind,
        receiverRequired: origin.kind !== 'resource-actions',
      };
    return undefined;
  }

  private resolve(node: SyntaxNode | null | undefined, depth = 0): Origin | undefined {
    if (!node) return undefined;
    if (depth >= MAX_DEPTH) {
      this.diagnose('origin-depth', node);
      return undefined;
    }
    node = unwrap(node);
    if (!node) return undefined;
    if (node.type === 'this') {
      let parent = node.parent;
      let isStatic = false;
      for (let hops = 0; parent && hops < MAX_DEPTH; hops++, parent = parent.parent) {
        if (
          FUNCTIONS.has(parent.type) &&
          !['arrow_function', 'method_definition'].includes(parent.type)
        )
          return undefined;
        if (parent.type === 'method_definition' || parent.type === 'public_field_definition')
          isStatic = parent.children.some((child) => child.type === 'static');
        if (parent.type === 'class_declaration' || parent.type === 'abstract_class_declaration') {
          const origin = this.resolve(parent.childForFieldName('name'), depth + 1);
          return origin?.kind === 'class'
            ? { ...origin, kind: isStatic ? 'class' : 'instance' }
            : undefined;
        }
      }
      return undefined;
    }
    if (node.type === 'identifier' || node.type === 'type_identifier') {
      const binding = this.lookup(node);
      if (!binding || binding.mutable || this.invalid.has(binding)) return undefined;
      if (binding.initializer && binding.node.endIndex > node.startIndex) return undefined;
      if (binding.base && binding.node.startIndex > node.startIndex) return undefined;
      if (this.origins.has(binding)) return this.origins.get(binding) ?? undefined;
      this.origins.set(binding, null);
      let origin: Origin | undefined;
      if (binding.imported) {
        const contract = FRAMEWORK_MODULES.get(binding.imported.module);
        origin =
          binding.imported.name === '*' && contract
            ? { ...binding.imported, framework: contract.framework, kind: 'namespace' }
            : api(binding.imported.module, binding.imported.name);
        if (origin) origin = { ...origin, identity: binding.node.id };
      } else if (binding.base) {
        const base = this.resolve(binding.base, depth + 1);
        if (base?.kind === 'class')
          origin = {
            ...base,
            target: binding.node,
            classes: [...(base.classes ?? []), binding.node.id],
          };
      } else if (binding.initializer) {
        const initializer = unwrap(binding.initializer);
        if (initializer?.type === 'call_expression')
          origin = this.result(initializer, binding, depth + 1);
        else origin = this.resolve(initializer, depth + 1);
        if (origin?.kind === 'tuple' && binding.tupleTarget)
          origin = { ...origin, target: binding.tupleTarget };
        for (const member of binding.path ?? [])
          origin = this.project(origin, member, binding.node);
      }
      this.origins.set(binding, origin ?? null);
      return origin;
    }
    if (node.type === 'member_expression' || node.type === 'subscript_expression') {
      if (node.children.some((child) => child.type === 'optional_chain' || child.type === '?.'))
        return undefined;
      const origin = this.resolve(node.childForFieldName('object'), depth + 1);
      const key = node.childForFieldName(node.type === 'member_expression' ? 'property' : 'index');
      const member =
        node.type === 'member_expression'
          ? key?.text
          : key?.type === 'number' && /^\d+$/.test(key.text)
            ? Number(key.text)
            : key?.type === 'string' && !key.text.includes('\\')
              ? key.text.slice(1, -1)
              : undefined;
      if (member !== undefined) return this.project(origin, member, node);
    }
    if (node.type === 'call_expression') return this.result(node, undefined, depth + 1);
    return undefined;
  }

  private result(call: SyntaxNode, binding?: Binding, depth = 0): Origin | undefined {
    if (call.children.some((child) => child.type === 'optional_chain' || child.type === '?.'))
      return undefined;
    const callee = call.childForFieldName('function');
    const origin = this.resolve(callee, depth + 1);
    if (
      !origin ||
      (origin.receiverRequired &&
        !['member_expression', 'subscript_expression'].includes(callee?.type ?? ''))
    )
      return undefined;
    if (familyOperation(origin))
      return {
        ...origin,
        kind: 'instance',
        receiverRequired: false,
        identity: call.id,
        path: [],
        classes: [
          ...(origin.classes ?? []),
          ...(origin.identity === undefined ? [] : [origin.identity]),
        ],
      };
    if (
      (origin.kind === 'instance' && origin.family === 'Form' && origin.name === 'field') ||
      (origin.kind === 'api' && origin.framework === 'fst-solid' && origin.name === 'field')
    )
      return {
        ...origin,
        kind: 'field',
        receiverRequired: false,
        target: binding?.node ?? call,
        identity: call.id,
        path: [],
      };
    if (origin.kind === 'field' && ['onChange', 'onSet'].includes(origin.name))
      return {
        ...origin,
        name: 'field',
        receiverRequired: false,
        target: binding?.node ?? origin.target,
        path: [],
      };
    if (origin.framework !== 'solid' || origin.kind !== 'api') return undefined;
    if (
      ['createSignal', 'createStore', 'createResource', 'useTransition', 'splitProps'].includes(
        origin.name,
      )
    ) {
      return {
        ...origin,
        kind: 'tuple',
        target: binding && !binding.path?.length ? binding.node : call,
        identity: call.id,
        path: [],
        call,
      };
    }
    if (origin.name === 'createMutable')
      return {
        ...origin,
        kind: 'store',
        target: binding?.node ?? call,
        identity: call.id,
        path: [],
      };
    if (
      ['createMemo', 'createDeferred', 'createSelector', 'children', 'from'].includes(origin.name)
    )
      return {
        ...origin,
        kind: 'accessor',
        target: binding?.node ?? call,
        identity: call.id,
        path: [],
      };
    return undefined;
  }

  private owner(node: SyntaxNode): SyntaxNode {
    let parent: SyntaxNode | null = node;
    for (let depth = 0; parent && depth < MAX_DEPTH; depth++, parent = parent.parent) {
      if (
        parent.type === 'variable_declarator' ||
        FUNCTIONS.has(parent.type) ||
        parent.type === 'class_declaration'
      )
        return parent;
    }
    return node;
  }

  private emit(
    origin: Origin,
    node: SyntaxNode,
    kind: FrameworkFact['kind'],
    term: string,
    value?: FrameworkFact['value'],
    target?: SyntaxNode,
    subject = this.owner(node),
  ): void {
    const fact: FrameworkFact = {
      kind,
      term: `${origin.framework}.${term}`,
      subject: reference(subject),
      range: reference(node),
      provenance: { module: origin.module, name: origin.name },
      ...(value !== undefined ? { value } : {}),
      ...(target ? { target: reference(target) } : {}),
    };
    const encoded = JSON.stringify(fact);
    if (this.emitted.has(encoded)) return;
    if (
      this.facts.length >= MAX_FRAMEWORK_FACTS ||
      this.length + encoded.length >= MAX_FRAMEWORK_EVIDENCE_LENGTH
    ) {
      this.truncated = true;
      return;
    }
    this.length += encoded.length + 1;
    this.emitted.add(encoded);
    this.facts.push(fact);
  }

  private callback(
    origin: Origin,
    node: SyntaxNode,
    args: readonly SyntaxNode[],
    index: number,
    term = 'callback',
  ): void {
    const target = args[index];
    if (target && target.type !== 'spread_element')
      this.emit(origin, node, 'relation', term, undefined, target);
  }

  private analyze(node: SyntaxNode): void {
    if (node.type === 'variable_declarator') {
      this.tupleBinding(node);
      return;
    }
    if (node.type === 'member_expression') {
      const origin = this.resolve(node.childForFieldName('object'));
      if (origin?.kind === 'store' && origin.target) {
        const parent = node.parent;
        const write =
          parent &&
          ((['assignment_expression', 'augmented_assignment_expression'].includes(parent.type) &&
            parent.childForFieldName('left')?.id === node.id) ||
            parent.type === 'update_expression' ||
            (parent.type === 'unary_expression' && parent.firstChild?.type === 'delete'));
        if (
          !write ||
          ['augmented_assignment_expression', 'update_expression'].includes(parent!.type)
        ) {
          this.emit(origin, node, 'relation', 'reads', undefined, origin.target);
          this.readContext(origin, node, false);
        }
        if (write) {
          this.emit(origin, node, 'relation', 'writes', undefined, origin.target);
          this.readContext(origin, node, true);
        }
      }
      return;
    }
    if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration') {
      const name = node.childForFieldName('name');
      const origin = this.resolve(name);
      if (origin?.kind === 'class')
        this.emit(origin, node, 'role', origin.family!.toLowerCase(), undefined, undefined, node);
      return;
    }
    if (node.type === 'method_definition') {
      const cls = node.parent?.parent;
      const origin = this.resolve(cls?.childForFieldName('name'));
      const name = node.childForFieldName('name')?.text;
      if (
        origin?.kind === 'class' &&
        name &&
        (name === 'initLoad' ||
          (origin.family === 'Form' &&
            ['init', 'save', 'submit', 'validate', 'errors'].includes(name)))
      ) {
        this.emit(origin, node, 'role', 'lifecycle-hook');
        this.emit(origin, node, 'property', 'hook-kind', `${origin.family!.toLowerCase()}.${name}`);
      }
      return;
    }
    const jsx = node.type === 'jsx_opening_element' || node.type === 'jsx_self_closing_element';
    const callee = node.childForFieldName(
      jsx ? 'name' : node.type === 'new_expression' ? 'constructor' : 'function',
    );
    if (
      !callee ||
      node.children.some((child) => child.type === 'optional_chain' || child.type === '?.')
    )
      return;
    const origin = this.resolve(callee);
    if (
      !origin ||
      (origin.receiverRequired &&
        !['member_expression', 'subscript_expression'].includes(callee.type))
    )
      return;
    const argumentsNode = node.childForFieldName('arguments');
    if ((argumentsNode?.namedChildCount ?? 0) > MAX_CHILDREN) {
      this.truncated = true;
      this.diagnose('argument-limit', node);
      this.emit(origin, node, 'property', 'argument-resolution', 'bounded-source-observation');
      return;
    }
    const args = argumentsNode?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
    if (args.some((arg) => arg.type === 'spread_element')) {
      this.diagnose('spread-arguments', node);
      this.emit(origin, node, 'property', 'argument-resolution', 'spread-source-observation');
      return;
    }
    if (jsx) {
      if (origin.framework === 'solid' && origin.kind === 'api') {
        this.emit(origin, node, 'role', 'control-flow');
        if (origin.name === 'For' || origin.name === 'Index') {
          this.emit(
            origin,
            node,
            'property',
            'item-contract',
            origin.name === 'For' ? 'value' : 'accessor',
          );
          this.emit(
            origin,
            node,
            'property',
            'index-contract',
            origin.name === 'For' ? 'accessor' : 'value',
          );
        }
        if (['Show', 'Match', 'Dynamic'].includes(origin.name)) this.jsx(origin, node);
      }
      return;
    }
    if (origin.kind === 'accessor' || origin.kind === 'setter') {
      if (origin.target)
        this.emit(
          origin,
          node,
          'relation',
          origin.kind === 'accessor' ? 'reads' : 'writes',
          undefined,
          origin.target,
        );
      if (origin.kind === 'setter')
        this.emit(origin, node, 'property', 'operation', 'write-request');
      this.readContext(origin, node, origin.kind === 'setter');
      return;
    }
    if (origin.kind === 'class') {
      if (node.type === 'new_expression')
        this.emit(origin, node, 'property', 'instance-kind', 'raw-constructor');
      else if (familyOperation(origin)) {
        const scopeOnly = origin.family === 'Scope' || origin.family === 'ItemScope';
        this.emit(origin, node, 'property', 'lifetime-operation', familyOperation(origin));
        if (['use', 'useOrNull', 'useOrNewScoped'].includes(origin.name))
          this.emit(
            origin,
            node,
            'property',
            'lookup-policy',
            scopeOnly ? 'scoped-only' : 'scoped-with-global-fallback',
          );
        if (origin.target)
          this.emit(origin, node, 'relation', 'lifetime-target', undefined, origin.target);
      }
      return;
    }
    if (origin.kind === 'field') {
      if (['onChange', 'onSet'].includes(origin.name)) {
        this.emit(
          origin,
          node,
          'property',
          'observer-phase',
          origin.name === 'onChange' ? 'pre-commit' : 'post-commit',
        );
        this.callback(origin, node, args, 0);
      } else if (
        [
          'identifier',
          'call_expression',
          'parenthesized_expression',
          'as_expression',
          'non_null_expression',
        ].includes(callee.type)
      ) {
        const arg = args[0];
        const isUndefined =
          arg?.type === 'undefined' ||
          (arg?.type === 'identifier' && arg.text === 'undefined' && !this.lookup(arg));
        const literal =
          arg &&
          [
            'string',
            'number',
            'true',
            'false',
            'null',
            'object',
            'array',
            'arrow_function',
            'function_expression',
          ].includes(arg.type);
        this.emit(
          origin,
          node,
          'property',
          'field-operation',
          !arg || isUndefined
            ? 'read'
            : literal
              ? 'write-request'
              : 'conditional-read-or-write-request',
        );
        if (origin.target)
          this.emit(origin, node, 'relation', 'field-target', undefined, origin.target);
      }
      return;
    }
    if (origin.kind === 'instance' && origin.family === 'Form' && origin.name === 'field') {
      this.emit(origin, node, 'role', 'field');
      const receiver = callee.childForFieldName('object');
      if (receiver) this.emit(origin, node, 'relation', 'form-origin', undefined, receiver);
      const path = args[0];
      if (path?.type === 'string' && path.text.length <= 514 && !path.text.includes('\\'))
        this.emit(origin, node, 'property', 'field-path', path.text.slice(1, -1));
      else if (path) this.emit(origin, node, 'relation', 'field-path-expression', undefined, path);
      return;
    }
    if (origin.kind === 'resource-action') {
      if (['mutate', 'refetch'].includes(origin.name)) {
        this.emit(origin, node, 'property', 'resource-operation', origin.name);
        if (origin.target)
          this.emit(origin, node, 'relation', 'resource-for', undefined, origin.target);
      }
      return;
    }
    if (origin.kind === 'transition') {
      this.emit(origin, node, 'property', 'operation', 'transition-request');
      this.callback(origin, node, args, 0);
      if (origin.target)
        this.emit(origin, node, 'relation', 'transition-for', undefined, origin.target);
      return;
    }
    if (origin.kind !== 'api') return;
    if (origin.framework === 'fst-solid') this.fst(origin, node, args);
    else this.solid(origin, node, args);
  }

  private tupleBinding(node: SyntaxNode): void {
    const pattern = node.childForFieldName('name');
    const value = node.childForFieldName('value');
    if (!pattern || !value || pattern.childCount > MAX_CHILDREN) return;
    const origin = this.resolve(value);
    if (origin?.kind !== 'tuple') return;
    const slots = new Map<number, SyntaxNode>();
    let slot = 0;
    for (const child of pattern.children) {
      if (child.type === ',') slot++;
      else if (child.type === 'identifier' && !this.changed(origin, slot, child))
        slots.set(slot, child);
    }
    if (origin.name !== 'splitProps') {
      const first = slots.get(0);
      const second = slots.get(1);
      if (first && second)
        this.emit(
          origin,
          value,
          'relation',
          origin.name === 'useTransition'
            ? 'transition-for'
            : origin.name === 'createResource'
              ? 'resource-for'
              : 'setter-for',
          undefined,
          first,
          second,
        );
      return;
    }
    const argumentsNode = origin.call?.childForFieldName('arguments');
    if (!argumentsNode || argumentsNode.namedChildCount > MAX_CHILDREN) return;
    const args = argumentsNode.namedChildren.filter((child) => child.type !== 'comment');
    if (!args[0]) return;
    if (args.some((arg) => arg.type === 'spread_element')) {
      this.diagnose('partition-arguments', value);
      return;
    }
    const claimed = new Set<string>();
    let unknown = false;
    let keyCount = 0;
    for (let index = 0; index < args.length; index++) {
      const subject = slots.get(index);
      const keys = args[index + 1];
      const included: string[] = [];
      const priorUnknown = unknown;
      if (keys) {
        if (keys.type !== 'array' || keys.childCount > MAX_CHILDREN) unknown = true;
        else {
          for (const key of keys.namedChildren) {
            if (key.type === 'comment') continue;
            if (++keyCount > MAX_CHILDREN) {
              unknown = true;
              this.truncated = true;
              this.diagnose('partition-key-limit', key);
              break;
            }
            if (key.type !== 'string' || key.text.includes('\\') || key.text.length > 514) {
              unknown = true;
              continue;
            }
            const name = key.text.slice(1, -1);
            if (!claimed.has(name)) included.push(name);
            claimed.add(name);
          }
        }
      }
      if (!subject) continue;
      this.emit(
        origin,
        value,
        'role',
        keys ? 'props-partition' : 'props-remainder',
        undefined,
        undefined,
        subject,
      );
      this.emit(origin, value, 'property', 'partition-index', index, undefined, subject);
      this.emit(origin, value, 'relation', 'props-source', undefined, args[0], subject);
      if (keys)
        this.emit(origin, value, 'relation', 'partition-key-source', undefined, keys, subject);
      if (unknown) {
        this.diagnose('partition-keys-unresolved', keys ?? value);
        this.emit(
          origin,
          value,
          'property',
          'partition-resolution',
          'partial-source-keys',
          undefined,
          subject,
        );
      }
      if (!keys || !priorUnknown)
        for (const key of keys ? included : claimed)
          this.emit(
            origin,
            value,
            'property',
            keys ? 'included-key' : 'excluded-key',
            key,
            undefined,
            subject,
          );
    }
  }

  private readContext(origin: Origin, node: SyntaxNode, write: boolean): void {
    if (!origin.target || this.suspensionIncomplete) return;
    let fn = node.parent;
    for (let depth = 0; fn && depth < MAX_DEPTH; depth++, fn = fn.parent) {
      if (['class', 'class_declaration', 'abstract_class_declaration'].includes(fn.type)) return;
      if (FUNCTIONS.has(fn.type)) break;
    }
    if (!fn || !FUNCTIONS.has(fn.type) || fn.type.includes('generator')) return;
    if ((this.suspensions.get(fn.id) ?? Infinity) < node.endIndex) {
      this.diagnose('suspended-callback', node);
      return;
    }
    let expression = fn;
    for (let depth = 0; expression.parent && depth < MAX_DEPTH; depth++) {
      const parent = expression.parent;
      if (
        [
          'parenthesized_expression',
          'as_expression',
          'satisfies_expression',
          'non_null_expression',
        ].includes(parent.type)
      )
        expression = parent;
      else break;
    }
    const argumentsNode = expression.parent;
    const call = argumentsNode?.parent;
    if (
      argumentsNode?.type !== 'arguments' ||
      call?.type !== 'call_expression' ||
      argumentsNode.namedChildCount > MAX_CHILDREN
    )
      return;
    const apiOrigin = this.resolve(call.childForFieldName('function'));
    if (apiOrigin?.kind !== 'api' || apiOrigin.framework !== 'solid') return;
    const args = argumentsNode.namedChildren.filter((child) => child.type !== 'comment');
    if (args.some((arg) => arg.type === 'spread_element')) return;
    const index = args.findIndex((arg) => arg.id === expression.id);
    let term: string | undefined;
    if (index === 0 && apiOrigin.name === 'batch') term = write ? 'batch-write' : 'batch-read';
    else if (
      !write &&
      ((index === 0 && ['untrack', 'onMount', 'createReaction'].includes(apiOrigin.name)) ||
        (index === 1 && apiOrigin.name === 'on'))
    )
      term = 'untracked-read';
    else if (
      !write &&
      index === 0 &&
      [
        'createMemo',
        'createEffect',
        'createComputed',
        'createRenderEffect',
        'createSelector',
        'children',
      ].includes(apiOrigin.name)
    )
      term = 'potential-read';
    if (term) this.emit(origin, node, 'relation', term, undefined, origin.target);
  }

  private jsx(origin: Origin, node: SyntaxNode): void {
    if (node.namedChildCount > MAX_CHILDREN) {
      this.truncated = true;
      this.diagnose('jsx-attribute-limit', node);
      return;
    }
    const attributes = new Map<string, SyntaxNode | undefined>();
    let spreads = false;
    let ordinal = 0;
    const contribution = (item: SyntaxNode, kind: string, source: SyntaxNode) => {
      this.emit(origin, item, 'property', 'jsx-contribution', `${ordinal++}:${kind}`);
      this.emit(origin, item, 'relation', 'jsx-contribution-source', undefined, source);
      this.emit(origin, item, 'relation', 'jsx-element', undefined, node);
    };
    for (const item of node.namedChildren) {
      if (item.type === 'jsx_attribute') {
        const key = item.firstNamedChild?.text;
        if (!key || key.length > 256) continue;
        const value = item.namedChildCount > 1 ? (item.lastNamedChild ?? undefined) : undefined;
        const expression =
          value?.type === 'jsx_expression' ? (value.firstNamedChild ?? undefined) : value;
        if (attributes.has(key)) this.diagnose('jsx-duplicate-attribute', item);
        attributes.set(key, expression);
        if (origin.name === 'Dynamic') contribution(item, `attribute:${key}`, expression ?? item);
      } else if (
        item.type === 'jsx_expression' &&
        item.firstNamedChild?.type === 'spread_element'
      ) {
        attributes.clear();
        spreads = true;
        if (origin.name === 'Dynamic')
          contribution(item, 'spread', item.firstNamedChild.firstNamedChild ?? item);
      }
    }
    if (origin.name === 'Show' || origin.name === 'Match') {
      const keyed = unwrap(attributes.get('keyed') ?? null);
      const mode =
        attributes.has('keyed') && (!keyed || keyed.type === 'true')
          ? 'condition-value'
          : keyed?.type === 'false' || (!attributes.has('keyed') && !spreads)
            ? 'guarded-condition-accessor'
            : 'condition-value-or-accessor';
      this.emit(origin, node, 'property', 'child-argument-contract', mode);
      this.emit(
        origin,
        node,
        'property',
        'callback-dispatch',
        'selected positive-arity function child is invoked untracked; otherwise rendered as a value',
      );
      const when = attributes.get('when');
      if (when) this.emit(origin, node, 'relation', 'condition-source', undefined, when);
      if (mode === 'condition-value-or-accessor') this.diagnose('jsx-keyed-unresolved', node);
    } else {
      this.emit(
        origin,
        node,
        'property',
        'jsx-props-contract',
        'authored contributions only; lazy spreads and non-undefined precedence are not folded',
      );
      this.emit(
        origin,
        node,
        'property',
        'dynamic-dispatch',
        'effective component is excluded from forwarded props; function or string selects rendering, execution unproven',
      );
      const component = attributes.get('component');
      if (component && !spreads)
        this.emit(origin, node, 'relation', 'dynamic-component', undefined, component);
      if (spreads) this.diagnose('dynamic-props-unresolved', node);
    }
    const element = node.type === 'jsx_opening_element' ? node.parent : undefined;
    if (element?.type === 'jsx_element') {
      if (element.namedChildCount > MAX_CHILDREN) {
        this.truncated = true;
        this.diagnose('jsx-child-limit', element);
        return;
      }
      for (const child of element.namedChildren) {
        if (['jsx_opening_element', 'jsx_closing_element', 'comment'].includes(child.type))
          continue;
        const source = child.type === 'jsx_expression' ? child.firstNamedChild : child;
        if (!source || source.type === 'comment') continue;
        if (origin.name === 'Dynamic') contribution(child, 'nested-child-source', source);
        else this.emit(origin, node, 'relation', 'render-child', undefined, source);
      }
    } else if (attributes.get('children'))
      this.emit(origin, node, 'relation', 'render-child', undefined, attributes.get('children'));
  }

  private fst(origin: Origin, node: SyntaxNode, args: readonly SyntaxNode[]): void {
    if (origin.name === 'component' || origin.name === 'componentWithChildren') {
      this.emit(origin, node, 'role', 'component');
      this.callback(origin, node, args, 0, 'implemented-by');
      const options = args[1];
      if (options?.type === 'object' && options.namedChildCount <= MAX_CHILDREN) {
        const properties = new Map<string, SyntaxNode>();
        for (const item of options.namedChildren) {
          if (item.type === 'spread_element') properties.clear();
          else if (item.type === 'pair') {
            const key = item.childForFieldName('key');
            const value = item.childForFieldName('value');
            if (key?.type === 'computed_property_name') properties.clear();
            else if (key && value)
              properties.set(key.type === 'string' ? key.text.slice(1, -1) : key.text, value);
          } else if (item.type === 'shorthand_property_identifier') properties.delete(item.text);
          else if (item.type === 'method_definition') {
            const key = item.childForFieldName('name');
            if (key?.type === 'computed_property_name') properties.clear();
            else if (key)
              properties.delete(key.type === 'string' ? key.text.slice(1, -1) : key.text);
          }
        }
        for (const key of ['name', 'designName', 'designConcept']) {
          const value = properties.get(key);
          if (
            value?.type === 'string' &&
            value.text.length <= 514 &&
            !value.text.includes('\\') &&
            value.text.length > 2
          )
            this.emit(origin, node, 'property', key, value.text.slice(1, -1));
        }
      }
    } else if (origin.name === 'onComponentCleanup') {
      this.emit(origin, node, 'property', 'registration-kind', 'fst.wrapper-cleanup');
      this.callback(origin, node, args, 0);
    } else if (['onChange', 'onChangeDelayed', 'resolveChildrenOnChange'].includes(origin.name)) {
      this.emit(
        origin,
        node,
        'property',
        'registration-kind',
        origin.name === 'onChange'
          ? 'explicit-dependency-watch'
          : origin.name === 'onChangeDelayed'
            ? 'explicit-delayed-dependency-watch'
            : 'explicit-children-dependency-watch',
      );
      const delayed = origin.name === 'onChangeDelayed';
      this.callback(origin, node, args, delayed ? 2 : 1);
      this.dependencies(origin, node, args[delayed ? 1 : 0]);
      if (delayed) this.callback(origin, node, args, 0, 'delay-source');
    } else if (origin.name === 'useFieldBinding') {
      this.emit(origin, node, 'role', 'field-binding');
      this.emit(origin, node, 'property', 'ownership', 'borrowed-no-disposal');
      this.callback(origin, node, args, 0, 'field-target');
    } else if (origin.name === 'field') this.emit(origin, node, 'role', 'field');
    else if (origin.name === 'onInit') {
      this.emit(origin, node, 'property', 'hook-kind', 'init-configuration');
      this.callback(origin, node, args, 0);
    }
  }

  private dependencies(origin: Origin, node: SyntaxNode, expression?: SyntaxNode): void {
    if (!expression) return;
    if (expression.type === 'array' && expression.namedChildCount <= MAX_CHILDREN) {
      for (const dependency of expression.namedChildren) {
        if (dependency.type === 'comment') continue;
        if (dependency.type === 'spread_element')
          this.emit(origin, node, 'property', 'dependency-resolution', 'expression');
        else this.emit(origin, node, 'relation', 'observes', undefined, dependency);
      }
    } else this.emit(origin, node, 'relation', 'dependency-source', undefined, expression);
  }

  private solid(origin: Origin, node: SyntaxNode, args: readonly SyntaxNode[]): void {
    const name = origin.name;
    if (name === 'createSignal' || name === 'createStore') {
      this.emit(origin, node, 'role', name === 'createSignal' ? 'signal' : 'store');
    } else if (
      ['createEffect', 'createComputed', 'createRenderEffect', 'createMemo'].includes(name)
    ) {
      this.emit(origin, node, 'role', name === 'createMemo' ? 'memo' : 'effect');
      this.emit(origin, node, 'property', 'return-contract', 'accumulator-not-cleanup');
      this.callback(origin, node, args, 0);
    } else if (name === 'onCleanup' || name === 'onMount') {
      this.emit(
        origin,
        node,
        'property',
        'registration-kind',
        name === 'onCleanup' ? 'solid.content-or-effect-cleanup' : 'solid.content-mount',
      );
      this.callback(origin, node, args, 0);
    } else if (name === 'on') {
      this.emit(origin, node, 'role', 'explicit-dependency-wrapper');
      this.dependencies(origin, node, args[0]);
      this.callback(origin, node, args, 1);
    } else if (name === 'createResource') {
      this.emit(origin, node, 'role', 'resource');
      // Two nonliteral arguments do not prove which overload was selected.
      const fetcher =
        args.length === 1 || args[1]?.type === 'object'
          ? 0
          : args.length >= 3 ||
              ['arrow_function', 'function_expression'].includes(args[1]?.type ?? '')
            ? 1
            : undefined;
      if (fetcher !== undefined) {
        this.callback(origin, node, args, fetcher, 'fetcher');
        if (fetcher === 1) this.callback(origin, node, args, 0, 'resource-source');
      } else this.emit(origin, node, 'property', 'fetcher-resolution', 'expression');
    } else if (name === 'createContext' || name === 'useContext') {
      this.emit(origin, node, 'role', name === 'createContext' ? 'context' : 'context-lookup');
      if (name === 'useContext') this.callback(origin, node, args, 0, 'context-target');
    } else if (
      [
        'createRoot',
        'runWithOwner',
        'batch',
        'untrack',
        'startTransition',
        'createReaction',
        'mapArray',
        'indexArray',
        'children',
        'lazy',
        'produce',
        'render',
        'hydrate',
        'renderToString',
        'renderToStringAsync',
        'renderToStream',
      ].includes(name)
    ) {
      this.emit(origin, node, 'role', name);
      const index = ['runWithOwner', 'mapArray', 'indexArray'].includes(name) ? 1 : 0;
      this.callback(origin, node, args, index);
      if (name === 'runWithOwner') this.callback(origin, node, args, 0, 'owner');
    } else this.emit(origin, node, 'role', name);
  }
}
