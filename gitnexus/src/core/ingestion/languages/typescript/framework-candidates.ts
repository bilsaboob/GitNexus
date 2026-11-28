import { makeScopeId, type ScopeId, type ScopeKind } from 'gitnexus-shared';
import type { FrameworkReference } from '../../../graph/framework-evidence.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

const MAX_CANDIDATES = 2048;
const MAX_EXPRESSIONS = 16384;
const MAX_CHILDREN = 128;
const MAX_DEPTH = 24;
const FUNCTION_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'generator_function',
  'generator_function_declaration',
  'method_definition',
]);
const CLASS_TYPES = new Set(['class_declaration', 'abstract_class_declaration', 'class']);

export interface FrameworkExpression {
  readonly range: FrameworkReference;
  readonly kind: string;
  readonly name?: string;
  readonly base?: FrameworkExpression;
  readonly args?: readonly FrameworkExpression[];
  readonly literal?: string;
}

export interface FrameworkCandidate {
  readonly expression: FrameworkExpression;
  readonly subject: FrameworkReference;
  readonly scopes: readonly ScopeId[];
  readonly slots?: readonly FrameworkReference[];
}

export interface FrameworkVariable {
  readonly name: FrameworkReference;
  readonly initializer?: FrameworkExpression;
  readonly scopes: readonly ScopeId[];
  readonly slot?: number;
  readonly pairTarget?: FrameworkReference;
}

export interface FrameworkClass {
  readonly range: FrameworkReference;
  readonly name: FrameworkReference;
  readonly base?: FrameworkExpression;
  readonly scopes: readonly ScopeId[];
  readonly overrides: string[];
}

/** Capture data only. Workspace conclusions must never enter the parse cache. */
export interface TypeScriptFrameworkCandidates {
  readonly version: 1;
  readonly calls: readonly FrameworkCandidate[];
  readonly variables: Readonly<Record<string, FrameworkVariable>>;
  readonly classes: Readonly<Record<string, FrameworkClass>>;
  readonly mutations: readonly string[];
  readonly truncated: boolean;
}

export function frameworkRangeKey(range: FrameworkReference): string {
  return `${range.startLine}:${range.startColumn}`;
}

function reference(node: SyntaxNode): FrameworkReference {
  const nameNode = node.childForFieldName('name');
  const name =
    (nameNode && ['identifier', 'type_identifier'].includes(nameNode.type)
      ? nameNode.text
      : undefined) ??
    (['identifier', 'type_identifier', 'property_identifier'].includes(node.type)
      ? node.text
      : undefined);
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

function arrayBindings(pattern: SyntaxNode): { node: SyntaxNode; slot: number }[] {
  const bindings: { node: SyntaxNode; slot: number }[] = [];
  let slot = 0;
  for (const node of pattern.children) {
    if (node.type === ',') slot++;
    else if (node.type === 'identifier') bindings.push({ node, slot });
  }
  return bindings;
}

/** Consumed alongside the local collector, in the same scope-query match loop. */
export class TypeScriptFrameworkCandidateCollector {
  private readonly calls = new Map<number, FrameworkCandidate>();
  private readonly variables: Record<string, FrameworkVariable> = Object.create(null);
  private readonly classes: Record<string, FrameworkClass> = Object.create(null);
  private readonly declarations = new Set<number>();
  private readonly mutations = new Set<string>();
  private expressionCount = 0;
  private variableCount = 0;
  private truncated = false;

  constructor(private readonly filePath: string) {}

  capture(nodes: Readonly<Record<string, SyntaxNode>>): void {
    const variable = nodes['@framework.binding'] ?? nodes['@declaration.name']?.parent;
    if (variable?.type === 'variable_declarator' && !this.declarations.has(variable.id)) {
      if (this.declarations.size >= MAX_CANDIDATES) {
        this.truncated = true;
        return;
      }
      this.declarations.add(variable.id);
      const name = variable.childForFieldName('name');
      const initializer = this.expression(variable.childForFieldName('value'));
      const scopes = this.scopes(variable);
      if (name?.type === 'identifier') this.variable(name, initializer, scopes);
      else if (name?.type === 'array_pattern' && name.childCount <= MAX_CHILDREN) {
        const bindings = arrayBindings(name);
        const first = bindings.find((binding) => binding.slot === 0);
        const pairTarget = first ? reference(first.node) : undefined;
        for (const { node, slot } of bindings)
          this.variable(node, initializer, scopes, slot, pairTarget);
      } else if (name?.type === 'array_pattern') {
        this.truncated = true;
      }
    }
    const cls = nodes['@scope.class'];
    if (cls && CLASS_TYPES.has(cls.type)) this.classCandidate(cls);
    const member =
      nodes['@framework.member'] ?? nodes['@declaration.method'] ?? nodes['@declaration.property'];
    if (member?.parent?.type === 'class_body' && member.parent.parent) {
      const owner = this.classCandidate(member.parent.parent);
      const name = member.childForFieldName('name');
      if (owner && name) {
        const key = name.type === 'computed_property_name' ? name.firstNamedChild : name;
        const text =
          key?.type === 'string' && !key.text.includes('\\')
            ? key.text.slice(1, -1)
            : name.type !== 'computed_property_name'
              ? name.text
              : '*';
        if (!owner.overrides.includes(text)) {
          if (owner.overrides.length < MAX_CHILDREN) owner.overrides.push(text);
          else if (!owner.overrides.includes('*')) owner.overrides.push('*');
        }
      }
    }
    const call =
      nodes['@reference.call.free'] ??
      nodes['@reference.call.member'] ??
      nodes['@reference.call.constructor'];
    if (call) {
      this.call(call);
      // A returned Field is callable. Inspect only the already captured call's parent.
      if (
        call.parent?.type === 'call_expression' &&
        call.parent.childForFieldName('function')?.id === call.id
      )
        this.call(call.parent);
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
        this.mutation(call.childForFieldName('arguments')?.firstNamedChild ?? null);
      }
    }
    const mutation = nodes['@framework.mutation'];
    if (mutation)
      this.mutation(mutation.childForFieldName('left') ?? mutation.childForFieldName('argument'));
    const loop = nodes['@framework.loop'];
    if (loop) this.mutation(loop.childForFieldName('left'));
  }

  finish(): TypeScriptFrameworkCandidates | undefined {
    if (!this.calls.size && !this.declarations.size && !Object.keys(this.classes).length)
      return undefined;
    return {
      version: 1,
      calls: [...this.calls.values()],
      variables: this.variables,
      classes: this.classes,
      mutations: [...this.mutations],
      truncated: this.truncated,
    };
  }

  private variable(
    name: SyntaxNode,
    initializer: FrameworkExpression | undefined,
    scopes: readonly ScopeId[],
    slot?: number,
    pairTarget?: FrameworkReference,
  ): void {
    if (++this.variableCount > MAX_CANDIDATES) {
      this.truncated = true;
      return;
    }
    const range = reference(name);
    this.variables[frameworkRangeKey(range)] = {
      name: range,
      initializer,
      scopes,
      ...(slot === undefined ? {} : { slot }),
      ...(pairTarget ? { pairTarget } : {}),
    };
  }

  private classCandidate(node: SyntaxNode): FrameworkClass | undefined {
    const range = reference(node);
    const key = frameworkRangeKey(range);
    if (this.classes[key]) return this.classes[key];
    if (this.declarations.size >= MAX_CANDIDATES) {
      this.truncated = true;
      return undefined;
    }
    this.declarations.add(node.id);
    const name = node.childForFieldName('name');
    if (!name || node.namedChildCount > MAX_CHILDREN) return undefined;
    const heritage = node.namedChildren.find((child) => child.type === 'class_heritage');
    const clause =
      heritage && heritage.namedChildCount <= MAX_CHILDREN
        ? heritage.namedChildren.find((child) => child.type === 'extends_clause')
        : undefined;
    return (this.classes[key] = {
      range,
      name: reference(name),
      base: this.expression(clause?.childForFieldName('value') ?? null),
      scopes: this.scopes(node),
      overrides: [],
    });
  }

  private call(node: SyntaxNode): void {
    if (this.calls.has(node.id)) return;
    if (this.calls.size >= MAX_CANDIDATES) {
      this.truncated = true;
      return;
    }
    const expression = this.expression(node);
    if (!expression || !['call_expression', 'new_expression'].includes(expression.kind)) return;
    let subject = node;
    for (
      let parent = node.parent, depth = 0;
      parent && depth < MAX_DEPTH;
      parent = parent.parent, depth++
    ) {
      if (parent.type === 'variable_declarator' || FUNCTION_TYPES.has(parent.type)) {
        subject = parent;
        break;
      }
    }
    const pattern =
      node.parent?.type === 'variable_declarator'
        ? node.parent.childForFieldName('name')
        : undefined;
    const bindings =
      pattern?.type === 'array_pattern' && pattern.childCount <= MAX_CHILDREN
        ? arrayBindings(pattern)
        : undefined;
    const slots =
      bindings?.length === 2 && bindings[0].slot === 0 && bindings[1].slot === 1
        ? bindings.map(({ node }) => reference(node))
        : undefined;
    this.calls.set(node.id, {
      expression,
      subject: reference(subject),
      scopes: this.scopes(node),
      ...(slots ? { slots } : {}),
    });
  }

  private mutation(node: SyntaxNode | null, nesting = 0): void {
    if (nesting >= MAX_DEPTH || this.mutations.size >= MAX_CANDIDATES) {
      this.truncated = true;
      this.mutations.add('*');
      return;
    }
    let target = unwrap(node);
    if (
      target &&
      [
        'array_pattern',
        'object_pattern',
        'pair_pattern',
        'rest_pattern',
        'assignment_pattern',
      ].includes(target.type)
    ) {
      if (target.namedChildCount > MAX_CHILDREN) {
        this.truncated = true;
        this.mutations.add('*');
        return;
      }
      for (const child of target.namedChildren) this.mutation(child, nesting + 1);
      return;
    }
    for (let depth = 0; target && depth < MAX_DEPTH; depth++) {
      if (
        [
          'identifier',
          'shorthand_property_identifier_pattern',
          'shorthand_property_identifier',
          'this',
        ].includes(target.type)
      ) {
        this.mutations.add(target.text);
        return;
      }
      if (!['member_expression', 'subscript_expression'].includes(target.type)) return;
      target = unwrap(target.childForFieldName('object'));
    }
  }

  private expression(raw: SyntaxNode | null, depth = 0): FrameworkExpression | undefined {
    const node = unwrap(raw);
    if (!node) return undefined;
    if (depth >= MAX_DEPTH || ++this.expressionCount > MAX_EXPRESSIONS) {
      this.truncated = true;
      return undefined;
    }
    const range = reference(node);
    const result = { range, kind: node.type };
    if (['identifier', 'type_identifier', 'this'].includes(node.type))
      return node.text.length <= 512 ? { ...result, name: node.text } : result;
    if (node.type === 'string' && node.text.length <= 514 && !node.text.includes('\\'))
      return { ...result, literal: node.text.slice(1, -1) };
    if (node.type === 'member_expression' || node.type === 'subscript_expression') {
      if (
        node.childCount > MAX_CHILDREN ||
        node.children.some((child) => child.type === 'optional_chain')
      )
        return result;
      const property = node.childForFieldName(
        node.type === 'member_expression' ? 'property' : 'index',
      );
      const name =
        property?.type === 'string' && !property.text.includes('\\')
          ? property.text.slice(1, -1)
          : node.type === 'member_expression'
            ? property?.text
            : undefined;
      return {
        ...result,
        name: name && name.length <= 512 ? name : undefined,
        base: this.expression(node.childForFieldName('object'), depth + 1),
      };
    }
    if (
      node.type === 'call_expression' ||
      node.type === 'new_expression' ||
      node.type === 'array'
    ) {
      const args = node.type === 'array' ? node : node.childForFieldName('arguments');
      if ((args?.namedChildCount ?? 0) > MAX_CHILDREN || node.childCount > MAX_CHILDREN) {
        this.truncated = true;
        return result;
      }
      if (node.children.some((child) => child.type === 'optional_chain')) return result;
      return {
        ...result,
        ...(node.type === 'array'
          ? {}
          : {
              base: this.expression(
                node.childForFieldName(node.type === 'new_expression' ? 'constructor' : 'function'),
                depth + 1,
              ),
            }),
        args:
          args?.namedChildren
            .filter((child) => child.type !== 'comment')
            .map(
              (child) =>
                this.expression(child, depth + 1) ?? { range: reference(child), kind: 'unknown' },
            ) ?? [],
      };
    }
    return result;
  }

  private scopes(node: SyntaxNode): ScopeId[] {
    const result: ScopeId[] = [];
    let parent = node.parent;
    for (let depth = 0; parent && depth < MAX_DEPTH; parent = parent.parent, depth++) {
      const kind: ScopeKind | undefined = FUNCTION_TYPES.has(parent.type)
        ? 'Function'
        : CLASS_TYPES.has(parent.type)
          ? 'Class'
          : parent.type === 'program'
            ? 'Module'
            : ['statement_block', 'for_statement', 'for_in_statement', 'catch_clause'].includes(
                  parent.type,
                )
              ? 'Block'
              : parent.type === 'internal_module'
                ? 'Namespace'
                : parent.type === 'object'
                  ? 'Object'
                  : undefined;
      if (kind) {
        const r = reference(parent);
        result.push(
          makeScopeId({
            filePath: this.filePath,
            kind,
            range: {
              startLine: r.startLine,
              startCol: r.startColumn,
              endLine: r.endLine,
              endCol: r.endColumn,
            },
          }),
        );
      }
    }
    if (parent) this.truncated = true;
    return result;
  }
}
