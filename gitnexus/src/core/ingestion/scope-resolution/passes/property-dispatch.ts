/**
 * `emitPropertyDispatchCalls` — value-ref registration edges + field-based
 * dispatch for functions registered as object-literal property values
 * (#2437).
 *
 * A provider-hook registration (`{ emitScopeCaptures: emitCppScopeCaptures }`)
 * emits a USES reference edge — a registration is not an invocation (Kythe
 * `ref` vs `ref/call`; Joern `METHOD_REF`). The invocation happens later
 * through the property (`provider.emitScopeCaptures(...)`) — a dispatch the
 * receiver-bound pass cannot resolve because object literals are not
 * IMPLEMENTS-linked implementors. This pass closes that soundness gap the
 * field-based way (Feldthaus et al., ICSE'13; CodeQL `impliedReceiverStep`):
 * key registrations by property name and connect every member-call site
 * `x.<key>(...)` to every function registered under `<key>`.
 *
 * This pass is the SINGLE owner of `value-ref` resolution. The shared
 * registries only consult pre-finalize local bindings — imported names live
 * in finalized bindings (the same reason free calls need
 * `emitFreeCallFallback`) — so `resolveReferenceSites` skips `value-ref`
 * sites and this pass resolves them post-finalize (see
 * `resolveValueRefTarget` — Function/Method/Constructor only, the callable
 * gate that keeps `{ port: DEFAULT_PORT }` from emitting anything, and
 * receiver-aware so a qualified reference binds the owner it was written
 * with).
 *
 * Precision posture (mirrors `emitInterfaceDispatchFor`):
 *   - reason `'property-dispatch'` keeps synthesized CALLS auditable;
 *   - dispatch confidence 0.7 sits below the 0.85 resolved baseline;
 *   - a per-key fan-out cap drops promiscuous names (`handler`, `callback`)
 *     entirely rather than truncating silently — property-name collisions
 *     across unrelated objects are the documented field-based failure mode.
 *
 * Ordering: runs AFTER the precise emit passes. `graph.addRelationship` is
 * first-write-wins on the position-keyed edge id, so a site that already
 * resolved precisely to the same target keeps its precise edge.
 *
 * Language-neutral: consumes only `value-ref` sites (any language that
 * emits the capture participates) and generic member-call sites.
 */

import type {
  BindingRef,
  ParsedFile,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import {
  appendFrameworkFacts,
  type FrameworkDiagnostic,
  type FrameworkRange,
} from '../../../graph/framework-evidence.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { tryEmitEdge, type CalleeIdCaptureCtx } from '../graph-bridge/edges.js';
import type { GraphNodeLookup } from '../graph-bridge/node-lookup.js';
import type { CalleeIdSink } from '../graph-bridge/callee-id-sink.js';
import {
  findAllCallableBindingCandidatesInScope,
  findClassBindingInScope,
  findOwnedMember,
  isNamespaceNameShadowed,
  isOwnerNameShadowedBySomethingElse,
  lookupBindingsAt,
  lookupNameClaim,
} from '../scope/walkers.js';
import {
  collectNamespaceTargets,
  type NamespaceTargetOptions,
} from '../scope/namespace-targets.js';
import { VALUE_REF_EDGE_REASON } from '../value-ref-edges.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { CALL_TARGET_TYPES } from '../../model/symbol-table.js';
import {
  sourceBindingForDefinition,
  type SourceBindingResolution,
  type SourceBindingRecorder,
} from '../source-binding-resolution.js';
import type { ScopeResolver } from '../contract/scope-resolver.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import { resolveCallerGraphId, resolveDefGraphId } from '../graph-bridge/ids.js';
import {
  decodeReceiverChain,
  type DecodedReceiverChain,
} from '../../utils/receiver-chain-codec.js';
import { resolveOwnerQualifiedMember, resolveOwnerQualifiedReceiver } from './compound-receiver.js';
import { narrowOverloadCandidates } from './overload-narrowing.js';

/** Provider-proven allocation identities, never property-name guesses. */
export interface PropertyDispatchEvidence {
  readonly namespace: string;
  readonly diagnostics?: readonly FrameworkDiagnostic[];
  memberReturnType?(member: SymbolDefinition): TypeRef | undefined;
  registration(site: ReferenceSite): string | undefined;
  receiver(site: ReferenceSite):
    | {
        allocation?: string;
        resolution: 'resolved' | 'unresolved' | 'ambiguous';
      }
    | undefined;
}

export interface PropertyDispatchSupplement {
  readonly provider: ScopeResolver;
  readonly index: WorkspaceResolutionIndex;
  /** Captured separately so extra precision cannot overflow a legacy flow cell. */
  readonly calleeIdSink?: CalleeIdSink;
}

const MAX_SUPPLEMENTAL_SITES_PER_FILE = 1024;

interface SupplementalDispatchSite {
  site: ReferenceSite;
  namespace: string;
  rule: string;
  allocation?: string;
  chain?: DecodedReceiverChain;
  resolution: 'resolved' | 'unresolved' | 'ambiguous';
}

function evidenceRange(range: ReferenceSite['atRange']): FrameworkRange {
  return {
    startLine: range.startLine,
    startColumn: range.startCol,
    endLine: range.endLine,
    endColumn: range.endCol,
  };
}

/** Qualified facts are separate from legacy edge confidence/reason fields. */
function appendDispatchEvidence(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  nodeLookup: GraphNodeLookup,
  filePath: string,
  site: ReferenceSite,
  namespace: string,
  rule: string,
  target: SymbolDefinition | undefined,
  resolution: 'resolved' | 'unresolved' | 'ambiguous',
): void {
  const range = evidenceRange(site.atRange);
  const targetId =
    target === undefined ? undefined : resolveDefGraphId(target.filePath, target, nodeLookup);
  const targetRange =
    target === undefined
      ? undefined
      : (target.declarationRange ?? scopes.defs.get(target.nodeId)?.declarationRange);
  const resolved = targetId !== undefined && targetRange !== undefined;
  appendFrameworkFacts(
    graph,
    filePath,
    [
      {
        kind: resolved ? 'relation' : 'property',
        term: `${namespace}.${rule}`,
        subject: {
          ...range,
          filePath,
          name: site.name,
          nodeId: resolveCallerGraphId(
            site.callerScope ?? site.inScope,
            scopes,
            nodeLookup,
            site.atRange,
          ),
        },
        range,
        provenance: {
          module: namespace,
          name: site.name,
          basis: resolved ? 'resolved-symbol' : 'heuristic',
          rule,
        },
        ...(resolved
          ? {
              target: {
                ...evidenceRange(targetRange),
                filePath: target!.filePath,
                nodeId: targetId,
                resolution: 'resolved' as const,
              },
            }
          : { value: resolution === 'resolved' ? 'unresolved' : resolution }),
      },
    ],
    { resolution: 'workspace' },
  );
}

/**
 * Keys registered by more than this many distinct functions are skipped —
 * dispatch through such a name says nothing about which function runs.
 * Calibrated on this repo's own provider tables: `emitScopeCaptures` has 16
 * legitimate registrations (one per language provider), so the cap sits at
 * 2× that — dropping the motivating key was the failure the first value (8)
 * had. ponytail: flat cap; revisit with per-receiver narrowing if real
 * repos show useful keys being dropped (§12 of the #2437 plan).
 *
 * Override via `GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT` env var for repos with
 * legitimate high-fanout property keys (e.g. large Vue codebases where
 * `validator` exceeds the default).
 */
export const MAX_PROPERTY_DISPATCH_FANOUT = (() => {
  const env = Number(process.env.GITNEXUS_MAX_PROPERTY_DISPATCH_FANOUT);
  return Number.isInteger(env) && env >= 1 ? env : 32;
})();

/** Below the 0.85 resolved baseline; same discount idea as interface-dispatch. */
export const PROPERTY_DISPATCH_CONFIDENCE = 0.7;

/**
 * Resolve a `value-ref` site to the callable it names.
 *
 * Two shapes, and the difference matters:
 *
 *   - BARE (`{ handler: onClick }`, `register(onTick)`) — the name is resolved
 *     up the lexical chain, which is what an unqualified name means. Be exact
 *     about what that walk does, because it is not a plain lexical lookup:
 *     `findCallableBindingInScope` applies the callable predicate WHILE walking,
 *     so a scope binding the name to a parameter or a local contributes nothing
 *     and the walk continues outward. A nearer non-callable binding is stepped
 *     over — the same shape the qualified path guards against below, unguarded
 *     here. Pre-existing (#2437) and out of scope for #3399; reachable in JS/TS
 *     (`function outer(handler) { return { h: handler }; }` beside a top-level
 *     `function handler`), and narrow in Zig, which rejects a local shadowing a
 *     container declaration.
 *
 *   - QUALIFIED (`bridge.accessor(Element.getNamespaceUri, …)`) — the source
 *     WROTE the owner, so the lexical chain is the wrong instrument. It gives
 *     local bindings precedence (`walkScopeChain`), so a nested container
 *     holding its own `getNamespaceUri` answers first and the registration is
 *     attached to a DIFFERENT function than the one written. That is a wrong
 *     edge, not a missing one — strictly worse for a tool whose value is that
 *     its edges can be trusted — and it is reachable in any language that
 *     allows a same-named callable in a nested container, Zig included.
 *
 * So a qualified site resolves through its receiver: name the owner, then take
 * the member off that owner. An owner is either a MODULE or a CLASS-like
 * container — `utils.compare` and `Element.getNamespaceUri` are the same shape
 * written against the two kinds of namespace a language has, and the member-call
 * path already resolves both (receiver-bound-calls Case 1 / Case 2). Both are
 * tried here, MODULE FIRST: see `findNamespaceValueRefTarget` for why a module
 * receiver cannot simply be declined, and the comment on the call below for why
 * the container channel must not go first.
 *
 * If neither channel names the owner, or the owner is named but owns no such
 * callable, this DECLINES rather than falling back to the lexical walk.
 *
 * Be precise about what declining costs, because it is more than one reference:
 * a site that emits NO edge leaves no evidence for `impact`'s value-reference
 * probe to read, so the target keeps `epistemic: "exact"` — silence, not a
 * hedge. That is why the module channel above exists rather than being waved
 * through as "just a decline". What remains declined is the case where the
 * written receiver names nothing this index knows at all (a Zig `@This()` alias
 * whose name differs from its container's, an owner from outside the workspace):
 * there the alternative is not a hedge either, it is a confident edge to a
 * lexically-nearer function that the source did not name, and a wrong edge is
 * strictly worse than a missing one for a tool whose value is that its edges can
 * be trusted.
 *
 * `CALL_TARGET_TYPES`, not a hand-rolled label set: `findOwnedMember` also
 * answers with FIELDS, and a field named like the member would otherwise
 * register as if it were the callable.
 *
 * Exported for `bench/value-ref-resolution/measure.mjs`, which gates both the
 * resolved-target SET and the per-site cost of the four channels above across a
 * 4x file-count step. It is the per-site half of the pass, so timing it in
 * isolation is what makes a workspace-size dependency visible; timing
 * `emitPropertyDispatchCalls` would fold that signal into edge emission, and
 * re-implementing the channel order in the bench would pin the bench's idea of
 * this function rather than this function.
 */
export function resolveValueRefTarget(
  site: ReferenceSite,
  filePath: string,
  scopes: ScopeResolutionIndexes,
  model: SemanticModel,
  publishesImportedNames: boolean,
  namespaceOptions?: NamespaceTargetOptions,
  recordSourceBinding?: SourceBindingRecorder,
): SymbolDefinition | undefined {
  const receiverName = site.explicitReceiver?.name;
  if (receiverName === undefined) {
    const candidates = findAllCallableBindingCandidatesInScope(site.inScope, site.name, scopes, {
      position: site.atRange,
      purpose: 'value',
    });
    const first = candidates[0];
    recordSourceBinding?.(
      site,
      candidates.length === 1 && first !== undefined
        ? sourceBindingForDefinition(first.def, 'value-reference', first.bindings, site.inScope)
        : {
            status: candidates.length > 1 ? 'ambiguous' : 'unresolved',
            targetDefIds: candidates.map((candidate) => candidate.def.nodeId),
            basis: 'value-reference',
          },
    );
    return first?.def;
  }
  // NAMESPACE FIRST, and the order is load-bearing. `findClassBindingInScope`
  // does not stop at the scope chain: when its `isClassLike` walk misses — and a
  // namespace handle binds a Module, so it always misses — it falls back to
  // `scopes.qualifiedNames`, a WORKSPACE-wide index, and answers with the unique
  // def of that name anywhere in the repo. Trying it first therefore lets a
  // same-named container in a file this one never imported preempt the `@import`
  // this file actually wrote:
  //
  //     const dom_utils = @import("dom_utils.zig");   // namespace-only module
  //     … bridge.accessor(dom_utils.compare, …)       // → decoy.zig's compare
  //
  // The shadow guard below cannot catch it: the import binds at MODULE scope,
  // which the guard treats as the floor. An import written in this file is the
  // strongest statement about what the name means here, so it outranks a global
  // guess — and when the handle is not an import of this file, this answers
  // nothing and the container channel runs exactly as before.
  const viaNamespace = findNamespaceValueRefTarget(
    site,
    filePath,
    receiverName,
    scopes,
    publishesImportedNames,
    namespaceOptions,
  );
  if (viaNamespace !== undefined) {
    recordSourceBinding?.(
      site,
      viaNamespace === 'owned'
        ? { status: 'blocked', targetDefIds: [], basis: 'namespace-value-reference' }
        : sourceBindingForDefinition(viaNamespace, 'namespace-value-reference'),
    );
    // `'owned'` is NOT "no answer" — it is "this receiver is a namespace handle
    // this file wrote, and it names no callable member". The two must not be
    // conflated, because falling through from the second one reaches
    // `findClassBindingInScope`, whose miss path answers from the WORKSPACE-wide
    // qualified-name index: a same-named container in a file this one never
    // imported then supplies the member the written module does not have. That
    // is a confident edge into an unrelated file, and the owner-shadow guard
    // below does not stop it — a plain `const utils = @import("utils.zig");`
    // records a namespace IMPORT EDGE, not a module-scope binding, so the guard
    // sees nothing bound under the name and reads the container as unshadowed.
    // Verified with a fixture rather than argued: `dom_utils.onlyOnDecoy`, where
    // `dom_utils.zig` has no such member and `decoy.zig` declares a same-named
    // struct that does, minted `JsApi → onlyOnDecoy` before this line existed.
    //
    // The file said which module it meant. If that module does not expose the
    // name as a callable, the honest answer is no edge.
    return viaNamespace === 'owned' ? undefined : viaNamespace;
  }

  let groundedOwner = true;
  const owner = findClassBindingInScope(site.inScope, receiverName, scopes, undefined, {
    onNameFallback:
      recordSourceBinding === undefined
        ? undefined
        : () => {
            groundedOwner = false;
          },
    position: site.atRange,
    purpose: 'value',
  });
  if (owner !== undefined) {
    // The container lookup is a CLASS-ONLY walk: `walkScopeChain` filters by
    // `isClassLike`, so it steps over a nearer binding that is a value and keeps
    // climbing — and past the scope chain entirely, into a qualified-name
    // fallback that answers with the unique workspace definition of the name.
    // `fn f(Ticker: u8) { register(Ticker.fire) }` in a file that neither
    // declares nor imports `Ticker` therefore resolves to some other file's
    // `Ticker` container. That is the wrong-edge failure R1-2 exists to prevent,
    // arriving through the class channel instead of the lexical one, and a
    // registration pointing at a function the source never named is worse than
    // no registration at all.
    //
    // So the name has to still MEAN that container at this site. The namespace
    // channel below asks the same question through `isNamespaceNameShadowed`;
    // a container needs the variant that exempts the container ITSELF, because
    // `fn make() { const Local = struct {…}; register(Local.go); }` binds the
    // name locally to the very def we resolved, and reading that as its own
    // shadow would suppress the resolutions this path exists to make.
    if (isOwnerNameShadowedBySomethingElse(receiverName, owner, site.inScope, scopes))
      return undefined;
    const member = findOwnedMember(owner.nodeId, site.name, model);
    if (member === undefined || !CALL_TARGET_TYPES.has(member.type)) return undefined;
    recordSourceBinding?.(
      site,
      groundedOwner
        ? sourceBindingForDefinition(member, 'qualified-value-reference')
        : {
            status: 'unresolved',
            targetDefIds: [member.nodeId],
            basis: 'value-reference-name-fallback',
          },
    );
    return member;
  }
  return undefined;
}

/**
 * The second kind of owner: a namespace handle.
 *
 * `const utils = @import("utils.zig"); register(utils.compare);` — `utils` is a
 * MODULE, not a class, so `findClassBindingInScope` answers nothing and the
 * class path above declines. Declining here would be a silent hole rather than
 * a conservative one: no USES edge is emitted, so
 * `callableValueReferenceBoundaries` measures a real zero and `impact` on
 * `compare` republishes `exact` — the very claim this feature exists to stop
 * making. Nothing downstream can hedge on evidence that was never recorded.
 *
 * So resolve it, through the SAME channel the member-CALL path already trusts
 * for `utils.compare()` (receiver-bound-calls Case 1): the file's namespace
 * import edges name the target module, and the target module's own local
 * module-scope bindings name its members. `utils.compare` and `utils.compare()`
 * disagreeing about what `utils` is would be the anomaly.
 *
 * The same three guards Case 1 applies, for the same reasons:
 *   - a LOCAL declaration shadowing the handle suppresses the resolution
 *     (`isNamespaceNameShadowed`) — `fn f(utils: Decoy) { register(utils.compare) }`
 *     names the parameter's member, and resolving through the import would be a
 *     wrong edge rather than a missing one;
 *   - a locally declared member wins, and a name the target file merely IMPORTED
 *     counts only when the provider says its imports ARE its exports
 *     (`ScopeResolver.namespaceExportsIncludeImportedNames`). That opt-in is not
 *     a detail to skip: a Zig HUB — a file made only of re-exports, ghostty's
 *     `src/terminal/`, tigerbeetle's `stdx` — declares nothing, so requiring a
 *     local declaration declines every member reached through one. `hub.fn()`
 *     resolves and `register(hub.fn)` would not, and one name would mean two
 *     things depending on whether a `(` followed it. In languages that do not
 *     opt in, a module's imports are not its exports and this stays closed;
 *   - two distinct defs under one name resolve NOTHING. Never guess a namespace
 *     member — the whole point of reading the written receiver is precision.
 *
 * `CALL_TARGET_TYPES` gates the answer for the same reason the class path needs
 * it: `utils.DEFAULT_PORT` is a module-scope binding too, and a registration
 * table full of constants must keep emitting nothing.
 */
function findNamespaceValueRefTarget(
  site: ReferenceSite,
  filePath: string,
  receiverName: string,
  scopes: ScopeResolutionIndexes,
  publishesImportedNames: boolean,
  namespaceOptions?: NamespaceTargetOptions,
): SymbolDefinition | 'owned' | undefined {
  const moduleScopeId = scopes.moduleScopes.get(filePath);
  if (moduleScopeId === undefined) return undefined;
  const targetFiles =
    collectNamespaceTargets({ moduleScope: moduleScopeId }, scopes, {
      ...namespaceOptions,
      inScope: site.inScope,
      position: site.atRange,
    }).get(receiverName) ?? [];
  if (targetFiles.length === 0) return undefined;
  if (
    isNamespaceNameShadowed(
      receiverName,
      site.inScope,
      scopes,
      namespaceOptions?.skipEnclosingClasses,
      site.atRange,
    )
  )
    return undefined;

  /** The unique callable `select` finds across every target file, or nothing. */
  const uniqueMember = (
    select: (moduleScope: ScopeId) => readonly BindingRef[],
  ): SymbolDefinition | undefined | 'ambiguous' => {
    let picked: SymbolDefinition | undefined;
    for (const targetFile of targetFiles) {
      const targetScopeId = scopes.moduleScopes.get(targetFile);
      if (targetScopeId === undefined) continue;
      for (const ref of select(targetScopeId)) {
        if (!CALL_TARGET_TYPES.has(ref.def.type)) continue;
        if (picked !== undefined && picked.nodeId !== ref.def.nodeId) return 'ambiguous';
        picked = ref.def;
      }
    }
    return picked;
  };

  // A locally declared member first — same precedence `findExportedDef` states
  // and `walkScopeChain` applies: what the target file DECLARED beats what it
  // merely re-published.
  const localRefs = (scope: ScopeId): readonly BindingRef[] =>
    (scopes.bindings.get(scope)?.get(site.name) ?? []).filter((ref) => ref.origin === 'local');
  const local = uniqueMember(localRefs);
  if (local === 'ambiguous') return 'owned';
  if (local !== undefined) return local;
  if (!publishesImportedNames) return 'owned';

  // PRECEDENCE IS DECIDED BEFORE THE TYPE GATE, not by it. `uniqueMember`
  // applies `CALL_TARGET_TYPES` while it selects, so a target file declaring a
  // NON-callable under this name answers `undefined` above and would otherwise
  // fall through to the published channel — publishing a re-exported callable
  // under a name the module's own declaration owns. `findExportedDef` does not
  // do that: it returns any local def it finds and lets its caller's type gate
  // reject it, so `findExportedDefIncludingImportedNames` never reaches the
  // imported names for a name the file declares. Same rule here, so `x.f` and
  // `x.f()` cannot disagree about which module owns the name.
  //
  // Providers that set `namespaceExportsIncludeImportedNames` can expose local
  // and published bindings under one name; a receiver can also bind more than
  // one target file. In either case, a local declaration owns the name even
  // when it is not callable. The guard is one `some` and the alternative
  // failure is a confident edge into the wrong module.
  const declaredLocally = targetFiles.some((targetFile) => {
    const targetScopeId = scopes.moduleScopes.get(targetFile);
    return targetScopeId !== undefined && localRefs(targetScopeId).length > 0;
  });
  if (declaredLocally) return 'owned';

  // Then a name the target file publishes but did not declare — the hub case.
  // `lookupBindingsAt`, not `scopes.bindings`, because a hub's module scope owns
  // no local binding for these names and the finalized/augmented channel is the
  // only place they exist; the same read `findExportedDefIncludingImportedNames`
  // does for the CALL form.
  const published = uniqueMember((scope) =>
    lookupBindingsAt(scope, site.name, scopes).filter(
      (ref) =>
        ref.origin === 'import' ||
        ref.origin === 'namespace' ||
        ref.origin === 'reexport' ||
        ref.origin === 'wildcard',
    ),
  );
  return published === 'ambiguous' || published === undefined ? 'owned' : published;
}

export function emitPropertyDispatchCalls(
  graph: KnowledgeGraph,
  scopes: ScopeResolutionIndexes,
  parsedFiles: readonly ParsedFile[],
  nodeLookup: GraphNodeLookup,
  model: SemanticModel,
  calleeIdSink?: CalleeIdSink,
  /**
   * `ScopeResolver.namespaceExportsIncludeImportedNames`, forwarded rather than
   * re-derived. The pass names no language; it asks the provider the same
   * question `receiver-bound-calls` asks before resolving a namespace member,
   * so the CALL and the REGISTRATION forms of `hub.fn` cannot disagree.
   */
  publishesImportedNames = false,
  namespaceOptions?: NamespaceTargetOptions,
  recordSourceBinding?: SourceBindingRecorder,
  supplemental?: PropertyDispatchSupplement,
): {
  usesEmitted: number;
  callsEmitted: number;
  skippedKeys: number;
  skippedKeyNames: readonly string[];
} {
  const seen = new Set<string>();
  let usesEmitted = 0;
  const qualified = new Map<string, Map<string, SymbolDefinition | null>>();
  const memberReturns = new Map<
    string,
    NonNullable<PropertyDispatchEvidence['memberReturnType']>
  >();
  const supplementalSites = new Map<string, SupplementalDispatchSite[]>();

  // Sweep 1 — resolve every value-ref site: emit the USES registration edge
  // and index dispatchable registrations by property key.
  const registrations = new Map<string, Map<string, SymbolDefinition>>();
  for (const parsed of parsedFiles) {
    const evidence = supplemental?.provider.propertyDispatchEvidence?.(parsed, scopes);
    if (evidence !== undefined) {
      if (evidence.memberReturnType !== undefined)
        memberReturns.set(parsed.filePath, evidence.memberReturnType);
      if (evidence.diagnostics?.length) {
        appendFrameworkFacts(graph, parsed.filePath, [], { diagnostics: evidence.diagnostics });
      }
    }
    const queuedSites: SupplementalDispatchSite[] = [];
    let retainedSites = 0;
    let omittedSites = 0;
    for (const site of parsed.referenceSites) {
      if (site.kind === 'call' && site.callForm === 'member' && supplemental !== undefined) {
        const capability = supplemental.provider.supplementalReceiverEvidence;
        const receiver = evidence?.receiver(site);
        const chain =
          capability === undefined ? undefined : decodeReceiverChain(site.receiverChain);
        const hasCallChain = chain?.steps.some((step) => step.kind === 'call') === true;
        if (receiver !== undefined || hasCallChain) {
          if (retainedSites >= MAX_SUPPLEMENTAL_SITES_PER_FILE) {
            omittedSites++;
          } else {
            retainedSites++;
            if (receiver !== undefined && evidence !== undefined) {
              queuedSites.push({
                site,
                namespace: evidence.namespace,
                rule: 'allocation-qualified-dispatch',
                ...receiver,
              });
            }
            if (hasCallChain) {
              queuedSites.push({
                site,
                namespace: capability!.namespace,
                rule: 'owner-qualified-dispatch',
                chain,
                resolution: 'unresolved',
              });
            }
          }
        }
      }
      if (site.kind !== 'value-ref') continue;
      let binding: SourceBindingResolution | undefined;
      const def = resolveValueRefTarget(
        site,
        parsed.filePath,
        scopes,
        model,
        publishesImportedNames,
        namespaceOptions,
        evidence === undefined
          ? recordSourceBinding
          : (reference, resolution) => {
              binding = resolution;
              recordSourceBinding?.(reference, resolution);
            },
      );
      if (def === undefined) continue;

      const ok = tryEmitEdge(graph, scopes, nodeLookup, site, def, VALUE_REF_EDGE_REASON, seen);
      if (ok) usesEmitted++;

      if (site.propertyKey === undefined) continue;
      const allocation = evidence?.registration(site);
      if (allocation !== undefined && binding?.status === 'resolved') {
        // The legacy callable-only walk can step over a non-callable shadow.
        // Its edge survives, but such a guess cannot qualify an allocation.
        const claim =
          site.explicitReceiver === undefined
            ? lookupNameClaim(site.inScope, site.name, scopes, {
                position: site.atRange,
                purpose: 'value',
              })
            : undefined;
        const grounded =
          claim === undefined ||
          (claim.bindings.length > 0 &&
            claim.bindings.every((candidate) => candidate.def.nodeId === def.nodeId));
        if (grounded) {
          let properties = qualified.get(allocation);
          if (properties === undefined) qualified.set(allocation, (properties = new Map()));
          const previous = properties.get(site.propertyKey);
          properties.set(
            site.propertyKey,
            previous === undefined || previous?.nodeId === def.nodeId ? def : null,
          );
        }
      }
      let byDef = registrations.get(site.propertyKey);
      if (byDef === undefined) {
        byDef = new Map<string, SymbolDefinition>();
        registrations.set(site.propertyKey, byDef);
      }
      byDef.set(def.nodeId, def);
    }
    if (queuedSites.length > 0) supplementalSites.set(parsed.filePath, queuedSites);
    if (omittedSites > 0) {
      const namespace =
        evidence?.namespace ?? supplemental!.provider.supplementalReceiverEvidence!.namespace;
      appendFrameworkFacts(graph, parsed.filePath, [], {
        diagnostics: [
          {
            code: `${namespace}.dispatch-site-budget`,
            count: omittedSites,
          },
        ],
      });
    }
  }

  // Keep the dropped key NAMES (bounded) — an over-cap key means no CALLS
  // are synthesized through it, and a count alone leaves the operator unable
  // to tell WHICH hook table lost coverage (#2522 review).
  let skippedKeys = 0;
  const skippedKeyNames: string[] = [];
  for (const [key, defs] of registrations) {
    if (defs.size > MAX_PROPERTY_DISPATCH_FANOUT) {
      registrations.delete(key);
      skippedKeys++;
      if (skippedKeyNames.length < 20) skippedKeyNames.push(key);
    }
  }

  // Sweep 2 — synthesize CALLS from member-call sites through registered keys.
  let callsEmitted = 0;
  if (registrations.size > 0) {
    for (const parsed of parsedFiles) {
      const calleeCapture: CalleeIdCaptureCtx | undefined =
        calleeIdSink !== undefined ? { sink: calleeIdSink, filePath: parsed.filePath } : undefined;
      for (const site of parsed.referenceSites) {
        if (site.kind !== 'call' || site.callForm !== 'member') continue;
        const defs = registrations.get(site.name);
        if (defs === undefined) continue;
        for (const def of defs.values()) {
          const ok = tryEmitEdge(
            graph,
            scopes,
            nodeLookup,
            site,
            def,
            'property-dispatch',
            seen,
            PROPERTY_DISPATCH_CONFIDENCE,
            false,
            calleeCapture,
          );
          if (ok) callsEmitted++;
        }
      }
    }
  }
  // Drain only bounded candidates gathered in sweep 1, never another file/site
  // scan. Existing edges win even when a streaming writer has already flushed.
  for (const [filePath, candidates] of supplementalSites) {
    for (const candidate of candidates) {
      const { site, namespace, rule } = candidate;
      let target =
        candidate.allocation === undefined
          ? undefined
          : qualified.get(candidate.allocation)?.get(site.name);
      let resolution: SupplementalDispatchSite['resolution'] =
        target === null
          ? 'ambiguous'
          : target === undefined && candidate.resolution === 'resolved'
            ? 'unresolved'
            : candidate.resolution;
      if (candidate.chain !== undefined) {
        const provider = supplemental!.provider;
        const owner = resolveOwnerQualifiedReceiver(
          candidate.chain,
          site.inScope,
          scopes,
          supplemental!.index,
          {
            lookupPosition: site.atRange,
            hoistTypeBindingsToModule: provider.hoistTypeBindingsToModule,
            lookupOwnedMethods: (ownerId, name) => model.methods.lookupAllByOwner(ownerId, name),
            declaredReturnTypeForMember: (member) => memberReturns.get(member.filePath)?.(member),
            elementTypeOf: provider.elementTypeOf,
            qualifiedTypeLookupSpelling: provider.qualifiedTypeLookupSpelling,
            stripTypePreservingDecoration: provider.stripTypePreservingDecoration,
          },
        );
        resolution = owner.resolution;
        if (owner.def !== undefined) {
          const ancestors = scopes.methodDispatch.mroFor(owner.def.nodeId);
          for (let i = -1; i < ancestors.length; i++) {
            const ownerId = i < 0 ? owner.def.nodeId : ancestors[i]!;
            const selected = resolveOwnerQualifiedMember(
              ownerId,
              site.name,
              scopes,
              supplemental!.index,
              (id, name) => model.methods.lookupAllByOwner(id, name),
            );
            if (selected.resolution === 'ambiguous') {
              resolution = 'ambiguous';
              break;
            }
            const member = selected.def;
            if (member === undefined) continue;
            if (
              !member.isDeleted &&
              narrowOverloadCandidates([member], site.arity, site.argumentTypes).length === 1
            ) {
              target = member;
            }
            break;
          }
        }
        if (target === undefined && resolution === 'resolved') resolution = 'unresolved';
      }
      appendDispatchEvidence(
        graph,
        scopes,
        nodeLookup,
        filePath,
        site,
        namespace,
        rule,
        resolution === 'resolved' ? (target ?? undefined) : undefined,
        resolution,
      );
      if (target !== undefined && target !== null && resolution === 'resolved') {
        const capture =
          supplemental?.calleeIdSink === undefined
            ? undefined
            : { sink: supplemental.calleeIdSink, filePath };
        if (tryEmitEdge(graph, scopes, nodeLookup, site, target, rule, seen, 0.85, false, capture))
          callsEmitted++;
      }
    }
  }
  return { usesEmitted, callsEmitted, skippedKeys, skippedKeyNames };
}
