import type { ImportEdge, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { GraphNodeLookup } from '../../scope-resolution/graph-bridge/node-lookup.js';
import { resolveDefGraphId } from '../../scope-resolution/graph-bridge/ids.js';
import type { EmitCallableValueFlowInput } from '../../scope-resolution/passes/callable-value-flow.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';

const MAX_MEMO_ENTRIES = 4096;

/** Classify only the selected operand's routes, never every use of a target. */
export function createTypeScriptSupplementalTargetClassifier(
  indexes: ScopeResolutionIndexes,
  nodeLookup: GraphNodeLookup,
): NonNullable<EmitCallableValueFlowInput['isSupplementalTarget']> {
  const memo = new Map<string, boolean>();

  return (filePath, operand, targetGraphId) => {
    if (
      operand.indirection !== 0 ||
      operand.addressOf ||
      operand.expressionKind === 'call-result' ||
      operand.expressionKind === 'anonymous-callable'
    )
      return false;
    const spelling = operand.qualifiedName ?? operand.name;
    if (spelling.length > 4096) return false;
    const key = JSON.stringify([
      filePath,
      operand.inScope,
      operand.name,
      spelling,
      operand.atRange.startLine,
      operand.atRange.startCol,
      targetGraphId,
    ]);
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const matches = (def: SymbolDefinition | undefined): boolean =>
      def !== undefined && resolveDefGraphId(def.filePath, def, nodeLookup) === targetGraphId;
    const position = operand.atRange.startLine > 0 ? operand.atRange : undefined;
    const parts = spelling.split('.');
    const qualified = parts.length > 1;
    const claim = lookupNameClaim(operand.inScope, qualified ? parts[0]! : operand.name, indexes, {
      position,
      purpose: 'value',
    });

    const classify = (): boolean => {
      if (claim.status !== 'resolved' || parts.some((part) => part.length === 0)) return false;
      let found = false;
      if (qualified) {
        for (const edge of claim.imports) {
          if (
            edge.typeOnly ||
            (edge.kind !== 'namespace' && edge.namespaceTargetFile === undefined)
          )
            continue;
          if (edge.targetFile === null || edge.linkStatus === 'unresolved') return false;
          let targetFile = edge.namespaceTargetFile ?? edge.targetFile;
          let supplemental = edge.supplemental === true;
          for (let i = 1; i < parts.length; i++) {
            const published = indexes.moduleExports?.get(targetFile, parts[i]!);
            if (published === undefined) return false;
            if (published.typeOnly) break;
            supplemental ||= published.supplemental === true;
            if (i < parts.length - 1) {
              if (published.namespaceTargetFile === undefined) return false;
              targetFile = published.namespaceTargetFile;
            } else if (matches(published.def)) {
              if (!supplemental) return false;
              found = true;
            }
          }
        }
        return found;
      }

      // undefined means a route belongs to a different (or type-only) target.
      // false means matching legacy provenance, or an unproven competing route.
      const route = (edge: ImportEdge, boundDef?: SymbolDefinition): boolean | undefined => {
        if (edge.typeOnly) return undefined;
        if (edge.targetFile === null || edge.linkStatus === 'unresolved') return false;
        const published = indexes.moduleExports?.get(edge.targetFile, edge.targetExportedName);
        if (published?.typeOnly) return undefined;
        const def =
          boundDef ??
          (edge.targetDefId === undefined ? undefined : indexes.defs.get(edge.targetDefId)) ??
          published?.def;
        if (def === undefined) return false;
        if (!matches(def)) return undefined;
        return (
          edge.supplemental === true || (published?.supplemental === true && matches(published.def))
        );
      };
      for (const binding of claim.bindings) {
        if (!matches(binding.def)) continue;
        if (binding.origin === 'local' || binding.via === undefined) return false;
        const additional = route(binding.via, binding.def);
        if (additional === false) return false;
        if (additional === true) found = true;
      }
      // Finalized bindings can coalesce identical definitions. Consult their
      // selected import edges too, so a second ordinary route still wins.
      for (const edge of claim.imports) {
        if (edge.kind === 'namespace') continue;
        const additional = route(edge);
        if (additional === false) return false;
        if (additional === true) found = true;
      }
      return found;
    };

    const result = classify();
    if (memo.size >= MAX_MEMO_ENTRIES) memo.delete(memo.keys().next().value!);
    memo.set(key, result);
    return result;
  };
}
