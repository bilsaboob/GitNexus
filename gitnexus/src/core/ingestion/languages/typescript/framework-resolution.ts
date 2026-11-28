import type {
  NodeProperties,
  ParsedFile,
  ParsedImport,
  Range,
  ScopeId,
  SymbolDefinition,
} from 'gitnexus-shared';
import {
  MAX_FRAMEWORK_EVIDENCE_LENGTH,
  MAX_FRAMEWORK_FACTS,
  parseFrameworkEvidence,
  type FrameworkDiagnostic,
  type FrameworkEvidence,
  type FrameworkFact,
  type FrameworkReference,
} from '../../../graph/framework-evidence.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findReceiverTypeBinding, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import {
  exactPositionKey,
  type GraphNodeLookup,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { api, familyOperation, type Origin } from './framework-evidence.js';
import {
  frameworkRangeKey,
  type FrameworkExpression,
  type FrameworkVariable,
  type TypeScriptFrameworkCandidates,
} from './framework-candidates.js';

export { TypeScriptFrameworkCandidateCollector } from './framework-candidates.js';

export interface FrameworkResolutionContext {
  readonly getParsedFile: (filePath: string) => ParsedFile | undefined;
  /** The provider's existing resolver, with this run's config/path set. */
  readonly resolveImportTarget?: (targetRaw: string, fromFile: string) => string | null;
}

type CanonicalOrigin = Pick<Origin, 'module' | 'name' | 'framework' | 'kind' | 'family'>;
interface Resolved {
  readonly origin?: CanonicalOrigin;
  readonly def?: SymbolDefinition;
  readonly namespace?: { readonly file?: string; readonly module?: string };
  readonly state?: 'unresolved' | 'ambiguous' | 'type-only';
  readonly target?: FrameworkReference;
  readonly classes?: readonly { filePath: string; key: string }[];
  readonly tuple?: string;
  readonly reason?: string;
}
interface FileData {
  readonly filePath: string;
  readonly moduleScope: ScopeId;
  readonly candidates?: TypeScriptFrameworkCandidates;
  readonly imports: ReadonlyMap<string, readonly ParsedImport[]>;
  readonly exports: ReadonlyMap<string, readonly ParsedImport[]>;
  readonly stars: readonly ParsedImport[];
  readonly mutations: ReadonlySet<string>;
  readonly variables: ReadonlyMap<string, readonly FrameworkVariable[]>;
  readonly complete: boolean;
}
const EMPTY: Resolved = {};
const UNRESOLVED: Resolved = { state: 'unresolved' };
const MAX_DEPTH = 32;
const MAX_IMPORTS = 2048;
const MAX_LOOKUPS = 16384;
const FAMILY_METHODS = new Set([
  'new',
  'newScoped',
  'use',
  'useOrNull',
  'useOrNewScoped',
  'useGlobal',
  'asScoped',
]);

function candidatesOf(parsed: ParsedFile): TypeScriptFrameworkCandidates | undefined {
  const data = parsed.captureSideChannel as
    | { frameworkCandidates?: TypeScriptFrameworkCandidates }
    | undefined;
  const candidates = data && typeof data === 'object' ? data.frameworkCandidates : undefined;
  return candidates?.version === 1 &&
    Array.isArray(candidates.calls) &&
    candidates.variables &&
    candidates.classes &&
    Array.isArray(candidates.mutations)
    ? candidates
    : undefined;
}

function sourceRange(range: Range, name?: string): FrameworkReference {
  return {
    startLine: range.startLine,
    startColumn: range.startCol,
    endLine: range.endLine,
    endColumn: range.endCol,
    ...(name ? { name } : {}),
  };
}

function sameRange(a: Range | undefined, b: Range | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.startLine === b.startLine &&
    a.startCol === b.startCol &&
    a.endLine === b.endLine &&
    a.endCol === b.endCol
  );
}

function identity(value: Resolved): string {
  if (value.def) return `def:${value.def.nodeId}`;
  if (value.namespace) return `namespace:${value.namespace.file ?? value.namespace.module}`;
  return value.origin
    ? `${value.origin.framework}:${value.origin.module}:${value.origin.name}`
    : '';
}

function combine(values: readonly Resolved[]): Resolved {
  const present = values.filter((value) => identity(value) || value.state === 'ambiguous');
  if (
    present.some((value) => value.state === 'ambiguous') ||
    new Set(present.map(identity)).size > 1
  )
    return { state: 'ambiguous' };
  if (present.length && values.some((value) => value.state === 'unresolved'))
    return { state: 'unresolved', reason: 'unresolved-export' };
  return present[0] ?? values.find((value) => value.state !== undefined) ?? EMPTY;
}

/** One memo per finalized workspace, never shared with a later warm-cache run. */
class FrameworkResolver {
  private readonly files = new Map<string, FileData | null>();
  private readonly exports = new Map<string, Resolved>();
  private readonly resolvingExports = new Set<string>();
  private readonly definitions = new Map<string, Resolved>();
  private readonly variableValues = new Map<string, Resolved>();
  private readonly paths = new Map<string, string | null>();
  private lookups = 0;
  private budget = false;

  constructor(
    private readonly indexes: ScopeResolutionIndexes,
    private readonly nodeLookup: GraphNodeLookup,
    private readonly ctx: FrameworkResolutionContext,
  ) {}

  private file(filePath: string): FileData | undefined {
    if (this.files.has(filePath)) {
      const file = this.files.get(filePath);
      if (file && !file.complete) this.budget = true;
      return file ?? undefined;
    }
    const parsed = this.ctx.getParsedFile(filePath);
    if (!parsed) {
      this.files.set(filePath, null);
      return undefined;
    }
    const candidates = candidatesOf(parsed);
    const imports = new Map<string, ParsedImport[]>();
    const exports = new Map<string, ParsedImport[]>();
    const stars: ParsedImport[] = [];
    const add = (map: Map<string, ParsedImport[]>, key: string, value: ParsedImport) => {
      const bucket = map.get(key);
      if (bucket) bucket.push(value);
      else map.set(key, [value]);
    };
    if (parsed.parsedImports.length > MAX_IMPORTS) this.budget = true;
    for (const imported of parsed.parsedImports.slice(0, MAX_IMPORTS)) {
      if (imported.kind === 'reexport' || (imported.kind === 'namespace' && imported.exportsOnly))
        add(exports, imported.localName, imported);
      else if (imported.kind === 'wildcard') stars.push(imported);
      else if ('localName' in imported) add(imports, imported.localName, imported);
    }
    const variables = new Map<string, FrameworkVariable[]>();
    for (const variable of Object.values(candidates?.variables ?? {})) {
      const name = variable.name.name;
      if (!name) continue;
      const bucket = variables.get(name);
      if (bucket) bucket.push(variable);
      else variables.set(name, [variable]);
    }
    const data: FileData = {
      filePath,
      moduleScope: parsed.moduleScope,
      candidates,
      imports,
      exports,
      stars,
      variables,
      complete: parsed.parsedImports.length <= MAX_IMPORTS,
      mutations: new Set(candidates?.mutations ?? []),
    };
    this.files.set(filePath, data);
    return data;
  }

  private scope(anchors: readonly ScopeId[]): ScopeId | undefined {
    return anchors.find((id) => this.indexes.scopeTree.has(id));
  }

  private path(data: FileData, imported: ParsedImport): string | undefined {
    if (imported.targetRaw === null) return undefined;
    const key = `${data.filePath}\0${imported.targetRaw}`;
    if (this.paths.has(key)) return this.paths.get(key) ?? undefined;
    const edges = this.indexes.imports.edgesAt(imported.declaredAtScope ?? data.moduleScope);
    const targets = new Set(
      edges.length <= MAX_IMPORTS
        ? edges
            .filter((edge) => sameRange(edge.atRange, imported.atRange) && edge.targetFile !== null)
            .map((edge) => edge.targetFile!)
        : [],
    );
    const target =
      targets.size === 1
        ? [...targets][0]
        : (this.ctx.resolveImportTarget?.(imported.targetRaw, data.filePath) ?? null);
    this.paths.set(key, target);
    return target ?? undefined;
  }

  private imported(
    data: FileData,
    imported: ParsedImport,
    depth: number,
    exportedName?: string,
  ): Resolved {
    if ('typeOnly' in imported && imported.typeOnly) return { state: 'type-only' };
    if (imported.targetRaw === null) return UNRESOLVED;
    if (imported.kind === 'namespace') {
      const file = this.path(data, imported);
      return { namespace: file ? { file } : { module: imported.targetRaw } };
    }
    const name = exportedName ?? ('importedName' in imported ? imported.importedName : undefined);
    if (!name) return EMPTY;
    const canonical = api(imported.targetRaw, name);
    if (canonical) return { origin: canonical };
    const path = this.path(data, imported);
    return path ? this.exported(path, name, depth + 1) : UNRESOLVED;
  }

  private exported(filePath: string, name: string, depth: number): Resolved {
    if (!this.allow(depth)) return UNRESOLVED;
    const key = `${filePath}\0${name}`;
    if (this.exports.has(key)) return this.exports.get(key)!;
    // Cycle guard. A cycle without an independent export cannot establish identity.
    if (this.resolvingExports.has(key)) return EMPTY;
    this.resolvingExports.add(key);
    const data = this.file(filePath);
    if (!data || !data.complete) {
      this.resolvingExports.delete(key);
      return UNRESOLVED;
    }
    let result: Resolved;
    const explicit = data.exports.get(name);
    const publication = this.indexes.moduleExports?.get(filePath, name);
    const published = publication?.def;
    if (explicit?.length)
      result = combine(explicit.map((entry) => this.imported(data, entry, depth + 1)));
    else if (publication?.typeOnly || published?.typeOnlyExports?.includes(name))
      result = { state: 'type-only' };
    else if (publication?.namespaceTargetFile)
      result = { namespace: { file: publication.namespaceTargetFile } };
    else if (published && published.filePath === filePath) {
      const namespaces =
        published.type === 'Namespace'
          ? data.imports.get(name)?.filter((entry) => entry.kind === 'namespace')
          : undefined;
      result = namespaces?.length
        ? combine(namespaces.map((entry) => this.imported(data, entry, depth + 1)))
        : this.definition(published, depth + 1);
    } else {
      const stars =
        name === 'default'
          ? []
          : data.stars.filter((entry) => !('typeOnly' in entry && entry.typeOnly));
      const values = stars.map((entry) => this.imported(data, entry, depth + 1, name));
      result = values.length
        ? combine(values)
        : published
          ? this.definition(published, depth + 1)
          : EMPTY;
    }
    this.resolvingExports.delete(key);
    if (
      !this.budget &&
      (identity(result) || result.state === 'ambiguous' || result.state === 'type-only')
    )
      this.exports.set(key, result);
    return result;
  }

  private allow(depth: number): boolean {
    if (depth >= MAX_DEPTH || ++this.lookups > MAX_LOOKUPS) {
      this.budget = true;
      return false;
    }
    return true;
  }

  private definition(def: SymbolDefinition, depth: number): Resolved {
    if (!this.allow(depth)) return UNRESOLVED;
    const cached = this.definitions.get(def.nodeId);
    if (cached) return cached;
    this.definitions.set(def.nodeId, { def });
    const data = this.file(def.filePath);
    if (!data || !data.complete) return { def };
    const range = def.declarationRange ?? def.nameRange;
    const cls = range && data.candidates?.classes[`${range.startLine}:${range.startCol}`];
    let result: Resolved = { def };
    if (cls) {
      const scope = this.scope(cls.scopes);
      // Prefer the finalized heritage identity. External catalogue bases have no
      // workspace def, so retain the exact captured extends expression as fallback.
      const parents = this.indexes.methodDispatch.mroFor(def.nodeId);
      const parent = parents.length ? this.indexes.defs.get(parents[0]) : undefined;
      const capturedBase = this.expression(data, cls.base, scope, depth + 1);
      const base =
        parent && capturedBase.def?.nodeId === parent.nodeId
          ? this.definition(parent, depth + 1)
          : capturedBase;
      if (base.origin?.kind === 'class')
        result = {
          ...base,
          def,
          classes: [
            { filePath: def.filePath, key: frameworkRangeKey(cls.range) },
            ...(base.classes ?? []),
          ],
        };
    } else {
      const nameRange = def.nameRange;
      const variable =
        nameRange && data.candidates?.variables[`${nameRange.startLine}:${nameRange.startCol}`];
      if (variable && !data.mutations.has(variable.name.name ?? '')) {
        const value = this.variable(data, variable, depth + 1);
        result = { ...value, def: value.def ?? def };
      }
    }
    if (this.budget) this.definitions.delete(def.nodeId);
    else this.definitions.set(def.nodeId, result);
    return result;
  }

  private variable(data: FileData, variable: FrameworkVariable, depth: number): Resolved {
    const key = `${data.filePath}\0${frameworkRangeKey(variable.name)}`;
    const cached = this.variableValues.get(key);
    if (cached) return cached;
    this.variableValues.set(key, EMPTY);
    const value = this.expression(
      data,
      variable.initializer,
      this.scope(variable.scopes),
      depth + 1,
    );
    const result =
      variable.slot === undefined
        ? value
        : value.tuple && value.origin && variable.slot < 2
          ? {
              ...value,
              origin: {
                ...value.origin,
                kind: variable.slot === 0 ? ('accessor' as const) : ('setter' as const),
              },
              tuple: undefined,
              target: variable.pairTarget
                ? { ...variable.pairTarget, filePath: data.filePath }
                : value.target,
            }
          : EMPTY;
    if (this.budget) this.variableValues.delete(key);
    else this.variableValues.set(key, result);
    return result;
  }

  private named(
    data: FileData,
    name: string,
    scope: ScopeId | undefined,
    range: FrameworkReference,
    depth: number,
  ): Resolved {
    if (!scope) return { state: 'unresolved', reason: 'scope-budget' };
    if (!data.complete || data.mutations.has('*')) return { state: 'unresolved', reason: 'budget' };
    if (data.mutations.has(name)) return { state: 'unresolved', reason: 'mutated-binding' };
    const claim = lookupNameClaim(scope, name, this.indexes, {
      purpose: 'value',
      position: { startLine: range.startLine, startCol: range.startColumn },
    });
    const rawImports = data.imports
      .get(name)
      ?.filter(
        (entry) =>
          (entry.declaredAtScope ?? data.moduleScope) === claim.scope?.id &&
          (claim.claims.length === 0 ||
            claim.claims.some(
              (owner) => owner.kind === 'import' && sameRange(owner.range, entry.atRange),
            )),
      );
    if (rawImports?.length)
      return combine(rawImports.map((entry) => this.imported(data, entry, depth + 1)));
    const defs = [
      ...new Map(
        claim.bindings
          .filter((binding) => !binding.via?.typeOnly)
          .map((binding) => [binding.def.nodeId, binding.def]),
      ).values(),
    ];
    if (defs.length === 1) return this.definition(defs[0], depth + 1);
    if (defs.length === 0) {
      const variables = data.variables
        .get(name)
        ?.filter(
          (variable) =>
            this.scope(variable.scopes) === claim.scope?.id &&
            claim.claims.some(
              (owner) =>
                owner.kind === 'binding' &&
                (owner.range.startLine < variable.name.startLine ||
                  (owner.range.startLine === variable.name.startLine &&
                    owner.range.startCol <= variable.name.startColumn)) &&
                (owner.range.endLine > variable.name.endLine ||
                  (owner.range.endLine === variable.name.endLine &&
                    owner.range.endCol >= variable.name.endColumn)) &&
                (!owner.availableFrom ||
                  owner.availableFrom.startLine < range.startLine ||
                  (owner.availableFrom.startLine === range.startLine &&
                    owner.availableFrom.startCol <= range.startColumn)),
            ),
        );
      if (variables?.length === 1) return this.variable(data, variables[0], depth + 1);
    }
    return defs.length > 1
      ? { state: 'ambiguous' }
      : claim.status === 'blocked'
        ? UNRESOLVED
        : EMPTY;
  }

  private overridden(value: Resolved, name: string): boolean {
    return (value.classes ?? []).some((owner) => {
      const data = this.file(owner.filePath);
      const cls = data?.candidates?.classes[owner.key];
      return (
        cls &&
        (cls.overrides.includes(name) ||
          cls.overrides.includes('*') ||
          data!.mutations.has(cls.name.name ?? ''))
      );
    });
  }

  private expression(
    data: FileData,
    expression: FrameworkExpression | undefined,
    scope: ScopeId | undefined,
    depth = 0,
  ): Resolved {
    if (!expression || !this.allow(depth)) return EMPTY;
    if (!scope) return { state: 'unresolved', reason: 'scope-budget' };
    if (expression.kind === 'this') {
      if (data.mutations.has('this') || data.mutations.has('*'))
        return { state: 'unresolved', reason: 'mutated-binding' };
      const binding = findReceiverTypeBinding(scope, 'this', this.indexes);
      if (binding?.source !== 'self') return EMPTY;
      const owner = this.named(
        data,
        binding.rawName,
        binding.declaredAtScope,
        expression.range,
        depth + 1,
      );
      return owner.origin?.kind === 'class'
        ? { ...owner, origin: { ...owner.origin, kind: 'instance' } }
        : EMPTY;
    }
    if (expression.name && ['identifier', 'type_identifier'].includes(expression.kind))
      return this.named(data, expression.name, scope, expression.range, depth + 1);
    if (expression.kind === 'member_expression' || expression.kind === 'subscript_expression') {
      const base = this.expression(data, expression.base, scope, depth + 1);
      const name = expression.name;
      if (!name) return EMPTY;
      if (base.namespace)
        return base.namespace.file
          ? this.exported(base.namespace.file, name, depth + 1)
          : { origin: api(base.namespace.module!, name) };
      if (!base.origin) return base.state ? base : EMPTY;
      if (this.overridden(base, name)) return { state: 'unresolved', reason: 'overridden-member' };
      if (base.origin.kind === 'class' && FAMILY_METHODS.has(name))
        return { ...base, origin: { ...base.origin, name } };
      if (base.origin.kind === 'instance' && base.origin.family === 'Form' && name === 'field')
        return { ...base, origin: { ...base.origin, name } };
      if (base.origin.kind === 'field' && ['onChange', 'onSet'].includes(name))
        return { ...base, origin: { ...base.origin, name } };
      return EMPTY;
    }
    if (expression.kind === 'call_expression' || expression.kind === 'new_expression') {
      const callee = this.expression(data, expression.base, scope, depth + 1);
      const origin = callee.origin;
      if (!origin) return callee.state ? callee : EMPTY;
      const target = { ...expression.range, filePath: data.filePath };
      if (
        origin.kind === 'class' &&
        ((expression.kind === 'new_expression' && !FAMILY_METHODS.has(origin.name)) ||
          (expression.kind === 'call_expression' && familyOperation(origin)))
      )
        return { ...callee, origin: { ...origin, kind: 'instance' } };
      if (
        (origin.kind === 'instance' && origin.family === 'Form' && origin.name === 'field') ||
        (origin.kind === 'api' && origin.framework === 'fst-solid' && origin.name === 'field')
      )
        return { ...callee, origin: { ...origin, kind: 'field' }, target };
      if (origin.kind === 'api' && origin.framework === 'solid' && origin.name === 'createSignal')
        return { origin, tuple: 'signal', target };
      return EMPTY;
    }
    return EMPTY;
  }

  private declared(value: Resolved): FrameworkReference | undefined {
    if (!value.def) return undefined;
    const range = value.def.nameRange ?? value.def.declarationRange;
    const nodeId = resolveDefGraphId(value.def.filePath, value.def, this.nodeLookup);
    return range && nodeId
      ? { ...sourceRange(range), filePath: value.def.filePath, nodeId, resolution: 'resolved' }
      : undefined;
  }

  resolve(parsed: ParsedFile): Pick<NodeProperties, 'frameworkEvidence'> | undefined {
    this.lookups = 0;
    this.budget = false;
    const data = this.file(parsed.filePath);
    if (!data?.candidates) return undefined;
    const captured = parsed.captureSideChannel as { frameworkEvidence?: string };
    const previous = parseFrameworkEvidence(captured.frameworkEvidence);
    let raw: Record<string, unknown> | undefined;
    if (captured.frameworkEvidence) {
      try {
        const value: unknown = JSON.parse(captured.frameworkEvidence);
        if (value !== null && typeof value === 'object' && !Array.isArray(value))
          raw = value as Record<string, unknown>;
      } catch {
        /* Malformed original data is retained as unparsedFacts below. */
      }
    }
    const evidence: FrameworkEvidence = previous ?? {
      version: 1,
      coordinateEncoding: 'utf16',
      coverage: 'file-local',
      truncated: false,
      facts: [],
      ...(captured.frameworkEvidence ? { unparsedFacts: [captured.frameworkEvidence] } : {}),
    };
    const facts = evidence.facts;
    const originalFactCount = facts.length;
    const keys = new Set(
      facts.map((fact) =>
        JSON.stringify([fact.kind, fact.term, fact.subject, fact.range, fact.value, fact.target]),
      ),
    );
    const diagnostics: FrameworkDiagnostic[] = [...(evidence.diagnostics ?? [])];
    let additions = 0;
    let length =
      Math.max(JSON.stringify(evidence).length, captured.frameworkEvidence?.length ?? 0) + 1024;
    const diagnose = (code: string, range?: FrameworkReference) => {
      const existing = diagnostics.find((entry) => entry.code === code);
      if (existing) existing.count++;
      else diagnostics.push({ code, count: 1, ...(range ? { range } : {}) });
    };
    const append = (fact: FrameworkFact) => {
      const key = JSON.stringify([
        fact.kind,
        fact.term,
        fact.subject,
        fact.range,
        fact.value,
        fact.target,
      ]);
      if (keys.has(key)) return;
      const encoded = JSON.stringify(fact);
      if (
        facts.length >= MAX_FRAMEWORK_FACTS ||
        length + encoded.length >= MAX_FRAMEWORK_EVIDENCE_LENGTH
      ) {
        evidence.truncated = true;
        return;
      }
      keys.add(key);
      facts.push(fact);
      length += encoded.length + 1;
      additions++;
    };
    for (const candidate of data.candidates.calls) {
      const scope = this.scope(candidate.scopes);
      const callee = this.expression(data, candidate.expression.base, scope);
      const origin = callee.origin;
      if (!origin) {
        if (
          callee.reason ||
          callee.state === 'ambiguous' ||
          callee.state === 'type-only' ||
          (callee.state && FAMILY_METHODS.has(candidate.expression.base?.name ?? ''))
        )
          diagnose(`framework-${callee.reason ?? callee.state}`, candidate.expression.range);
        continue;
      }
      if (candidate.expression.args?.some((arg) => arg.kind === 'spread_element')) {
        diagnose('framework-spread-arguments', candidate.expression.range);
        continue;
      }
      if (
        ((origin.kind === 'class' && familyOperation(origin)) ||
          (origin.kind === 'instance' && origin.name === 'field') ||
          (origin.kind === 'field' && ['onChange', 'onSet'].includes(origin.name))) &&
        !['member_expression', 'subscript_expression'].includes(
          candidate.expression.base?.kind ?? '',
        )
      ) {
        diagnose('framework-detached-receiver', candidate.expression.range);
        continue;
      }
      const emit = (
        kind: FrameworkFact['kind'],
        term: string,
        value?: FrameworkFact['value'],
        target?: FrameworkReference,
        subject = candidate.subject,
      ) => {
        const fact: FrameworkFact = {
          kind,
          term: `${origin.framework}.${term}`,
          range: candidate.expression.range,
          subject,
          provenance: {
            module: origin.module,
            name: origin.name,
            basis: target?.nodeId ? 'resolved-symbol' : 'import-bound',
            rule: 'typescript.workspace-framework.v1',
          },
          ...(value === undefined ? {} : { value }),
          ...(target ? { target } : {}),
        };
        append(fact);
      };
      const args = candidate.expression.args ?? [];
      const callback = (index: number, term = 'callback') => {
        const expression = args[index];
        if (!expression) return;
        emit('relation', term, undefined, expression.range);
        const resolved = this.expression(data, expression, scope);
        let declaration = this.declared(resolved);
        if (
          !declaration &&
          ['arrow_function', 'function_expression', 'function_declaration'].includes(
            expression.kind,
          )
        ) {
          const nodeId = this.nodeLookup.get(
            exactPositionKey(
              parsed.filePath,
              'Function',
              expression.range.startLine - 1,
              expression.range.startColumn,
            ),
          );
          if (nodeId)
            declaration = {
              ...expression.range,
              filePath: parsed.filePath,
              nodeId,
              resolution: 'resolved',
            };
        }
        if (declaration) emit('relation', `resolved-${term}`, undefined, declaration);
        else diagnose('framework-unresolved-callback', expression.range);
      };
      const dependencies = (index: number) => {
        const dependency = args[index];
        if (!dependency) return;
        if (dependency.kind === 'array')
          for (const item of dependency.args ?? [])
            emit('relation', 'observes', undefined, item.range);
        else emit('relation', 'dependency-source', undefined, dependency.range);
      };
      const name = origin.name;
      if (origin.kind === 'class') {
        if (candidate.expression.kind === 'new_expression' && !FAMILY_METHODS.has(name))
          emit('property', 'instance-kind', 'raw-constructor');
        else if (candidate.expression.kind === 'call_expression') {
          const operation = familyOperation(origin);
          if (operation) {
            emit('property', 'lifetime-operation', operation);
            if (['use', 'useOrNull', 'useOrNewScoped'].includes(name))
              emit(
                'property',
                'lookup-policy',
                ['Scope', 'ItemScope'].includes(origin.family ?? '')
                  ? 'scoped-only'
                  : 'scoped-with-global-fallback',
              );
            const target = this.declared(callee);
            if (candidate.expression.base?.base)
              emit('relation', 'lifetime-target', undefined, candidate.expression.base.base.range);
            if (target) emit('relation', 'resolved-lifetime-target', undefined, target);
          }
        }
      } else if (origin.kind === 'instance' && origin.family === 'Form' && name === 'field') {
        emit('role', 'field');
        if (candidate.expression.base?.base)
          emit('relation', 'form-origin', undefined, candidate.expression.base.base.range);
        if (args[0]?.literal !== undefined) emit('property', 'field-path', args[0].literal);
        const target = this.declared(callee);
        if (target) emit('relation', 'resolved-form-origin', undefined, target);
      } else if (origin.kind === 'field') {
        if (['onChange', 'onSet'].includes(name)) {
          emit('property', 'observer-phase', name === 'onChange' ? 'pre-commit' : 'post-commit');
          callback(0);
        } else {
          const arg = args[0];
          emit(
            'property',
            'field-operation',
            !arg
              ? 'read'
              : [
                    'string',
                    'number',
                    'true',
                    'false',
                    'null',
                    'object',
                    'array',
                    'arrow_function',
                  ].includes(arg.kind)
                ? 'write-request'
                : 'conditional-read-or-write-request',
          );
          if (callee.target) emit('relation', 'field-target', undefined, callee.target);
        }
      } else if (origin.kind === 'accessor' || origin.kind === 'setter') {
        if (callee.target)
          emit(
            'relation',
            origin.kind === 'accessor' ? 'reads' : 'writes',
            undefined,
            callee.target,
          );
        if (origin.kind === 'setter') emit('property', 'operation', 'write-request');
      } else if (origin.kind === 'api') {
        if (name === 'component' || name === 'componentWithChildren') {
          emit('role', 'component');
          callback(0, 'implemented-by');
        } else if (name === 'onCleanup' || name === 'onComponentCleanup' || name === 'onMount') {
          emit(
            'property',
            'registration-kind',
            name === 'onCleanup'
              ? 'solid.content-or-effect-cleanup'
              : name === 'onMount'
                ? 'solid.content-mount'
                : 'fst.wrapper-cleanup',
          );
          callback(0);
        } else if (['onChange', 'onChangeDelayed', 'resolveChildrenOnChange'].includes(name)) {
          emit(
            'property',
            'registration-kind',
            name === 'onChange'
              ? 'explicit-dependency-watch'
              : name === 'onChangeDelayed'
                ? 'explicit-delayed-dependency-watch'
                : 'explicit-children-dependency-watch',
          );
          callback(name === 'onChangeDelayed' ? 2 : 1);
          dependencies(name === 'onChangeDelayed' ? 1 : 0);
        } else if (name === 'createSignal') {
          emit('role', 'signal');
          if (candidate.slots?.length === 2)
            emit('relation', 'setter-for', undefined, candidate.slots[0], candidate.slots[1]);
        } else if (
          ['createEffect', 'createComputed', 'createRenderEffect', 'createMemo'].includes(name)
        ) {
          emit('role', name === 'createMemo' ? 'memo' : 'effect');
          emit('property', 'return-contract', 'accumulator-not-cleanup');
          callback(0);
        } else if (name === 'on') {
          emit('role', 'explicit-dependency-wrapper');
          dependencies(0);
          callback(1);
        } else if (name === 'field') emit('role', 'field');
        else if (name === 'useFieldBinding') {
          emit('role', 'field-binding');
          emit('property', 'ownership', 'borrowed-no-disposal');
          callback(0, 'field-target');
        }
      }
    }
    for (const cls of Object.values(data.candidates.classes)) {
      if (!cls.name.name || !cls.base) continue;
      const value = this.named(
        data,
        cls.name.name,
        this.scope(cls.scopes),
        {
          ...cls.range,
          startLine: cls.range.endLine,
          startColumn: cls.range.endColumn,
        },
        0,
      );
      if (value.origin?.kind !== 'class' || !value.origin.family) continue;
      append({
        kind: 'role',
        term: `${value.origin.framework}.${value.origin.family.toLowerCase()}`,
        subject: cls.range,
        range: cls.range,
        provenance: {
          module: value.origin.module,
          name: value.origin.name,
          basis: 'import-bound',
          rule: 'typescript.workspace-framework.v1',
        },
      });
    }
    if (data.candidates.truncated || this.budget) {
      evidence.truncated = true;
      diagnose('framework-resolution-budget');
    }
    if (!additions && diagnostics.length === 0 && !evidence.truncated) return undefined;
    evidence.resolution = 'workspace';
    if (diagnostics.length) evidence.diagnostics = diagnostics;
    return {
      frameworkEvidence: JSON.stringify({
        ...raw,
        ...evidence,
        facts: Array.isArray(raw?.facts)
          ? [...raw.facts, ...facts.slice(originalFactCount)]
          : facts,
      }),
    };
  }
}

const resolvers = new WeakMap<ScopeResolutionIndexes, FrameworkResolver>();

export function releaseTypeScriptFrameworkResolution(indexes: ScopeResolutionIndexes): void {
  resolvers.delete(indexes);
}

/** Add observations to File metadata only; never emits executable graph edges. */
export function resolveTypeScriptFrameworkFile(
  parsed: ParsedFile,
  indexes: ScopeResolutionIndexes,
  nodeLookup: GraphNodeLookup,
  ctx: FrameworkResolutionContext,
): Pick<NodeProperties, 'frameworkEvidence'> | undefined {
  let resolver = resolvers.get(indexes);
  if (!resolver) {
    resolver = new FrameworkResolver(indexes, nodeLookup, ctx);
    resolvers.set(indexes, resolver);
  }
  return resolver.resolve(parsed);
}
