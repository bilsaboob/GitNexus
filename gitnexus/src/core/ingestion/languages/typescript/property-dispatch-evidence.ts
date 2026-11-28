import {
  makeScopeId,
  type ParsedFile,
  type Range,
  type ScopeId,
  type ScopeKind,
} from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { PropertyDispatchEvidence } from '../../scope-resolution/passes/property-dispatch.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { readPropertyDispatchCandidates } from './module-kind.js';

const MAX_CANDIDATES = 512;
const MAX_PROPERTIES = 128;
const MAX_DEPTH = 32;

interface ObjectCandidate {
  readonly key: string;
  readonly properties: readonly { name: string; value: string }[];
  readonly ambiguous: readonly string[];
  readonly unknown: boolean;
}

interface BindingCandidate {
  readonly name: string;
  readonly range: Range;
  readonly scopes: readonly ScopeId[];
  readonly immutable: boolean;
  readonly object?: string;
  readonly alias?: string;
  readonly aliasRange?: Range;
}

interface MemberReturnCandidate {
  readonly nameRange: Range;
  readonly rawName: string;
  readonly scopes: readonly ScopeId[];
}

export interface TypeScriptPropertyDispatchCandidates {
  readonly version: 1;
  readonly objects: readonly ObjectCandidate[];
  readonly bindings: readonly BindingCandidate[];
  readonly memberReturns?: readonly MemberReturnCandidate[];
  readonly directReceivers?: readonly { site: string; allocation: string }[];
  /** Fixed-size conservative name filter, including mutations through aliases. */
  readonly invalidated: readonly number[];
  readonly observations: number;
  readonly omitted: number;
}

function rangeOf(node: SyntaxNode): Range {
  return {
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  };
}

function rangeKey(range: Range): string {
  return `${range.startLine}:${range.startCol}:${range.endLine}:${range.endCol}`;
}

function unwrap(node: SyntaxNode | null): SyntaxNode | null {
  for (let depth = 0; node !== null && depth < MAX_DEPTH; depth++) {
    if (
      ![
        'parenthesized_expression',
        'as_expression',
        'satisfies_expression',
        'non_null_expression',
        'type_assertion',
      ].includes(node.type)
    )
      return node;
    node = node.type === 'type_assertion' ? node.lastNamedChild : node.firstNamedChild;
  }
  return null;
}

function rootName(input: SyntaxNode | null): string | undefined {
  let node = unwrap(input);
  for (let depth = 0; node !== null && depth < MAX_DEPTH; depth++) {
    if (node.type === 'identifier') return node.text;
    if (node.type !== 'member_expression' && node.type !== 'subscript_expression') return undefined;
    node = unwrap(node.childForFieldName('object'));
  }
  return undefined;
}

function nameBit(name: string): number {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619);
  return (hash >>> 0) & 4095;
}

/** Fed only existing scope-query matches; no AST walk or second query. */
export class TypeScriptPropertyDispatchCollector {
  private readonly objects = new Map<string, ObjectCandidate>();
  private readonly bindings = new Map<string, BindingCandidate>();
  private readonly memberReturns = new Map<string, MemberReturnCandidate>();
  private readonly directReceivers = new Map<string, string>();
  private readonly invalidated = new Array<number>(128).fill(0);
  private observations = 0;
  private omitted = 0;

  constructor(private readonly filePath: string) {}

  private invalidate(node: SyntaxNode | null): void {
    const name = rootName(node);
    if (name === undefined) return;
    const bit = nameBit(name);
    this.invalidated[bit >>> 5]! |= 1 << (bit & 31);
  }

  private scopesAt(node: SyntaxNode): ScopeId[] {
    const scopes: ScopeId[] = [];
    let current: SyntaxNode | null = node.parent;
    for (let depth = 0; current !== null && depth < MAX_DEPTH; depth++, current = current.parent) {
      let kind: ScopeKind | undefined;
      if (current.type === 'program') kind = 'Module';
      else if (current.type === 'statement_block') kind = 'Block';
      else if (current.type === 'object') kind = 'Object';
      else if (current.type === 'internal_module') kind = 'Namespace';
      else if (
        [
          'class',
          'class_declaration',
          'abstract_class_declaration',
          'interface_declaration',
        ].includes(current.type)
      )
        kind = 'Class';
      else if (
        [
          'function_declaration',
          'function_expression',
          'generator_function',
          'generator_function_declaration',
          'arrow_function',
          'method_definition',
          'method_signature',
          'abstract_method_signature',
        ].includes(current.type)
      )
        kind = 'Function';
      if (kind !== undefined)
        scopes.push(makeScopeId({ filePath: this.filePath, kind, range: rangeOf(current) }));
    }
    if (current !== null) this.omitted++;
    return scopes;
  }

  capture(nodes: Readonly<Record<string, SyntaxNode>>): void {
    const returnName = nodes['@type-binding.name'];
    const returnType = nodes['@type-binding.type'];
    if (
      nodes['@type-binding.return'] !== undefined &&
      returnName !== undefined &&
      returnType !== undefined
    ) {
      this.observations++;
      const nameRange = rangeOf(returnName);
      const key = rangeKey(nameRange);
      if (!this.memberReturns.has(key) && this.memberReturns.size >= MAX_CANDIDATES) this.omitted++;
      else if (!this.memberReturns.has(key))
        this.memberReturns.set(key, {
          nameRange,
          rawName: returnType.text,
          scopes: this.scopesAt(returnName),
        });
    }
    const object = nodes['@scope.object'];
    if (object !== undefined) {
      this.observations++;
      const key = `${this.filePath}:${rangeKey(rangeOf(object))}`;
      if (!this.objects.has(key) && this.objects.size >= MAX_CANDIDATES) this.omitted++;
      else if (!this.objects.has(key)) {
        const values = new Map<string, string>();
        const keys = new Set<string>();
        const ambiguous = new Set<string>();
        let unknown = object.namedChildCount > MAX_PROPERTIES;
        if (unknown) this.omitted += object.namedChildCount - MAX_PROPERTIES;
        for (let i = 0; i < Math.min(object.namedChildCount, MAX_PROPERTIES); i++) {
          const child = object.namedChild(i)!;
          if (child.type === 'comment') continue;
          const keyNode =
            child.type === 'shorthand_property_identifier'
              ? child
              : (child.childForFieldName('key') ?? child.childForFieldName('name'));
          if (
            keyNode === null ||
            !['property_identifier', 'shorthand_property_identifier'].includes(keyNode.type)
          ) {
            unknown = true;
            continue;
          }
          const name = keyNode.text;
          if (keys.has(name)) ambiguous.add(name);
          keys.add(name);
          const value =
            child.type === 'shorthand_property_identifier'
              ? child
              : child.childForFieldName('value');
          if (
            value !== null &&
            ['identifier', 'shorthand_property_identifier'].includes(value.type)
          ) {
            values.set(name, rangeKey(rangeOf(value)));
          }
        }
        this.objects.set(key, {
          key,
          properties: [...values].map(([name, value]) => ({ name, value })),
          ambiguous: [...ambiguous],
          unknown,
        });
      }
    }

    const name = nodes['@declaration.name'];
    const variable = name?.parent;
    if (name?.type === 'identifier' && variable?.type === 'variable_declarator') {
      this.observations++;
      const range = rangeOf(name);
      const key = rangeKey(range);
      const value = unwrap(variable.childForFieldName('value'));
      const declaration = variable.parent;
      const immutable =
        declaration?.type === 'lexical_declaration' &&
        declaration.childForFieldName('kind')?.text === 'const';
      if (!this.bindings.has(key) && this.bindings.size >= MAX_CANDIDATES) {
        this.omitted++;
        // An omitted alias can still mutate its retained source allocation.
        if (value?.type === 'identifier') this.invalidate(value);
      } else if (!this.bindings.has(key)) {
        this.bindings.set(key, {
          name: name.text,
          range,
          scopes: this.scopesAt(name),
          immutable,
          ...(value?.type === 'object'
            ? { object: `${this.filePath}:${rangeKey(rangeOf(value))}` }
            : {}),
          ...(value?.type === 'identifier'
            ? { alias: value.text, aliasRange: rangeOf(value) }
            : {}),
        });
        // A mutable alias can escape this closed allocation proof even if its
        // later assignments are outside the retained candidate budget.
        if (!immutable && value?.type === 'identifier') this.invalidate(value);
      }
    }

    const mutation = nodes['@framework.mutation'];
    if (mutation !== undefined) {
      this.observations++;
      this.invalidate(mutation.childForFieldName('left') ?? mutation.childForFieldName('argument'));
      const assigned = unwrap(mutation.childForFieldName('right'));
      if (assigned?.type === 'identifier') this.invalidate(assigned);
    }
    // Storing a value in another object/array or returning it is an escape,
    // not an immutable binding alias. Observe it even after candidate limits.
    this.invalidate(nodes['@reference.value-ref'] ?? null);
    const read = nodes['@reference.read'];
    if (
      read?.type === 'identifier' &&
      ['array', 'return_statement', 'yield_expression'].includes(read.parent?.type ?? '')
    ) {
      this.invalidate(read);
    }
    const call =
      nodes['@reference.call.free'] ??
      nodes['@reference.call.member'] ??
      nodes['@reference.call.constructor'];
    const callee = call?.childForFieldName('function');
    const receiver =
      callee?.type === 'member_expression' ? unwrap(callee.childForFieldName('object')) : undefined;
    if (call !== undefined && receiver?.type === 'object') {
      this.observations++;
      const site = rangeKey(rangeOf(call));
      if (!this.directReceivers.has(site) && this.directReceivers.size >= MAX_CANDIDATES)
        this.omitted++;
      else this.directReceivers.set(site, `${this.filePath}:${rangeKey(rangeOf(receiver))}`);
    }
    const args = call?.childForFieldName('arguments');
    if (args !== undefined && args !== null) {
      for (let i = 0; i < args.namedChildCount; i++) {
        // Constant work per argument, no retained candidate list. Escaped
        // objects may be changed by an unknown callee.
        const argument = unwrap(args.namedChild(i));
        if (argument?.type === 'identifier') this.invalidate(argument);
      }
    }
  }

  finish(): TypeScriptPropertyDispatchCandidates {
    return {
      version: 1,
      objects: [...this.objects.values()],
      bindings: [...this.bindings.values()],
      memberReturns: [...this.memberReturns.values()],
      directReceivers: [...this.directReceivers].map(([site, allocation]) => ({
        site,
        allocation,
      })),
      invalidated: this.invalidated,
      observations: this.observations,
      omitted: this.omitted,
    };
  }
}

/** Bind candidate occurrences through the finalized lexical model, not names. */
export function createTypeScriptPropertyDispatchEvidence(
  parsed: ParsedFile,
  scopes: ScopeResolutionIndexes,
): PropertyDispatchEvidence | undefined {
  const data = readPropertyDispatchCandidates(parsed);
  if (data === undefined) return undefined;
  const filePath = parsed.filePath;
  const objects = new Map(data.objects.map((object) => [object.key, object]));
  const bindings = new Map(data.bindings.map((binding) => [rangeKey(binding.range), binding]));
  const memberReturns = new Map(
    (data.memberReturns ?? []).map((member) => [rangeKey(member.nameRange), member]),
  );
  const directReceivers = new Map(
    (data.directReceivers ?? []).map((receiver) => [receiver.site, receiver.allocation]),
  );
  const invalidAllocations = new Set<string>();
  const registrations = new Map<string, string>();
  for (const object of data.objects) {
    if (object.unknown) continue;
    for (const property of object.properties) {
      if (!object.ambiguous.includes(property.name)) registrations.set(property.value, object.key);
    }
  }
  const resolve = (name: string, inScope: ScopeId, range: Range, depth = 0): string | undefined => {
    if (depth >= 8) return undefined;
    const claim = lookupNameClaim(inScope, name, scopes, { position: range, purpose: 'value' });
    const def = claim.bindings[0]?.def;
    if (
      def?.filePath !== filePath ||
      def.nameRange === undefined ||
      claim.bindings.some((candidate) => candidate.def.nodeId !== def.nodeId)
    )
      return undefined;
    const binding = bindings.get(rangeKey(def.nameRange));
    if (binding === undefined || !binding.immutable) return undefined;
    if (binding.object !== undefined)
      return objects.has(binding.object) ? binding.object : undefined;
    const scope = binding.scopes.find((id) => scopes.scopeTree.has(id));
    return binding.alias !== undefined && binding.aliasRange !== undefined && scope !== undefined
      ? resolve(binding.alias, scope, binding.aliasRange, depth + 1)
      : undefined;
  };
  for (const binding of data.bindings) {
    const bit = nameBit(binding.name);
    if (((data.invalidated[bit >>> 5] ?? 0) & (1 << (bit & 31))) === 0) continue;
    const scope = binding.scopes.find((id) => scopes.scopeTree.has(id));
    // A const name is not visible at its own declaration position. Follow the
    // captured initializer, rather than accidentally querying that TDZ slot.
    const allocation =
      binding.object ??
      (scope !== undefined && binding.alias !== undefined && binding.aliasRange !== undefined
        ? resolve(binding.alias, scope, binding.aliasRange)
        : undefined);
    if (allocation !== undefined) invalidAllocations.add(allocation);
  }
  return {
    namespace: 'typescript',
    memberReturnType: (member) => {
      const nameRange = member.nameRange ?? scopes.defs.get(member.nodeId)?.nameRange;
      const annotation =
        nameRange === undefined ? undefined : memberReturns.get(rangeKey(nameRange));
      const scope = annotation?.scopes.find((id) => scopes.scopeTree.has(id));
      return annotation === undefined || scope === undefined
        ? undefined
        : {
            rawName: annotation.rawName,
            declaredAtScope: scope,
            source: 'return-annotation',
          };
    },
    diagnostics:
      data.omitted === 0
        ? undefined
        : [
            {
              code: 'typescript.property-dispatch-budget',
              count: data.omitted,
              detail: `Observed ${data.observations} allocation/binding/mutation captures`,
            },
          ],
    registration: (site) => registrations.get(rangeKey(site.atRange)),
    receiver: (site) => {
      const name = site.explicitReceiver?.name;
      const allocation =
        directReceivers.get(rangeKey(site.atRange)) ??
        (name !== undefined && /^[A-Za-z_$][\w$]*$/.test(name)
          ? resolve(name, site.inScope, site.atRange)
          : undefined);
      if (allocation === undefined) return undefined;
      const object = objects.get(allocation);
      if (object === undefined) return { resolution: 'unresolved' };
      if (invalidAllocations.has(allocation)) return { resolution: 'unresolved' };
      if (object.unknown || object.ambiguous.includes(site.name))
        return { resolution: 'ambiguous' };
      return { allocation, resolution: 'resolved' };
    },
  };
}
