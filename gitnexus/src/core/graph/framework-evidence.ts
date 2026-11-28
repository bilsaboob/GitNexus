import type { KnowledgeGraph } from './types.js';
import { generateId } from '../../lib/utils.js';

/** Source-owned annotations, separate from executable call-graph relationships. */
export interface FrameworkRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface FrameworkReference extends FrameworkRange {
  name?: string;
  filePath?: string;
  nodeId?: string;
  resolution?: 'resolved' | 'unresolved' | 'ambiguous';
}

export interface FrameworkDiagnostic {
  code: string;
  count: number;
  detail?: string;
  range?: FrameworkRange;
}

export interface FrameworkFact {
  kind: 'role' | 'property' | 'relation';
  term: string;
  subject: FrameworkReference;
  range: FrameworkRange;
  provenance: {
    module: string;
    name: string;
    basis?: 'syntax' | 'import-bound' | 'resolved-symbol' | 'heuristic';
    rule?: string;
  };
  value?: string | number | boolean;
  target?: FrameworkReference;
}

export interface FrameworkEvidence {
  version: 1;
  coordinateEncoding: 'utf16';
  coverage: 'file-local';
  truncated: boolean;
  facts: FrameworkFact[];
  resolution?: 'workspace';
  diagnostics?: FrameworkDiagnostic[];
  /** Preserve unfamiliar or damaged records without presenting them as proven facts. */
  unparsedFacts?: string[];
}

export const MAX_FRAMEWORK_FACTS = 1024;
export const MAX_FRAMEWORK_EVIDENCE_LENGTH = 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function reference(value: unknown): value is FrameworkReference {
  if (!record(value)) return false;
  for (const key of ['startLine', 'endLine', 'startColumn', 'endColumn']) {
    const number = value[key];
    if (!Number.isSafeInteger(number) || (number as number) < 0 || (number as number) > 10_000_000)
      return false;
  }
  return (
    (value.startLine as number) >= 1 &&
    (value.endLine as number) >= (value.startLine as number) &&
    (value.endLine !== value.startLine ||
      (value.endColumn as number) >= (value.startColumn as number))
  );
}

function cleanReference(value: FrameworkReference): FrameworkReference {
  return {
    startLine: value.startLine,
    startColumn: value.startColumn,
    endLine: value.endLine,
    endColumn: value.endColumn,
    ...(text(value.name) ? { name: value.name } : {}),
    ...(text(value.filePath) ? { filePath: value.filePath } : {}),
    ...(text(value.nodeId) ? { nodeId: value.nodeId } : {}),
    ...(['resolved', 'unresolved', 'ambiguous'].includes(value.resolution ?? '')
      ? { resolution: value.resolution }
      : {}),
  };
}

/** Recover records independently: one unfamiliar fact must not hide its siblings.
 * Uninterpreted records remain available as source text, not asserted identities. */
export function parseFrameworkEvidence(value: unknown): FrameworkEvidence | undefined {
  if (typeof value !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (
    !record(parsed) ||
    parsed.version !== 1 ||
    parsed.coordinateEncoding !== 'utf16' ||
    parsed.coverage !== 'file-local' ||
    typeof parsed.truncated !== 'boolean' ||
    !Array.isArray(parsed.facts)
  )
    return undefined;
  const facts: FrameworkFact[] = [];
  const unparsedFacts = Array.isArray(parsed.unparsedFacts)
    ? parsed.unparsedFacts.filter((item): item is string => typeof item === 'string')
    : [];
  const diagnostics: FrameworkDiagnostic[] = [];
  if (Array.isArray(parsed.diagnostics)) {
    for (const diagnostic of parsed.diagnostics) {
      if (
        record(diagnostic) &&
        text(diagnostic.code) &&
        Number.isSafeInteger(diagnostic.count) &&
        (diagnostic.count as number) >= 0
      ) {
        diagnostics.push({
          code: diagnostic.code,
          count: diagnostic.count as number,
          ...(typeof diagnostic.detail === 'string' ? { detail: diagnostic.detail } : {}),
          ...(reference(diagnostic.range) ? { range: cleanReference(diagnostic.range) } : {}),
        });
      }
    }
  }
  let uninterpreted = 0;
  let displayFieldsOmitted = 0;
  for (const fact of parsed.facts) {
    if (
      !record(fact) ||
      !['role', 'property', 'relation'].includes(fact.kind as string) ||
      !text(fact.term) ||
      !reference(fact.subject) ||
      !reference(fact.range) ||
      !record(fact.provenance) ||
      !text(fact.provenance.module) ||
      !text(fact.provenance.name) ||
      (fact.target !== undefined && !reference(fact.target)) ||
      (fact.kind === 'relation' && fact.target === undefined) ||
      (fact.kind === 'property' && fact.value === undefined) ||
      (fact.value !== undefined &&
        typeof fact.value !== 'boolean' &&
        !(typeof fact.value === 'number' && Number.isFinite(fact.value)) &&
        !(
          typeof fact.value === 'string' &&
          fact.value.length <= 512 &&
          !/[\x00-\x1f\x7f]/.test(fact.value)
        ))
    ) {
      unparsedFacts.push(JSON.stringify(fact));
      uninterpreted++;
      continue;
    }
    const refs = [fact.subject, fact.range, fact.target].filter(record);
    if (
      refs.some((ref) =>
        ['name', 'filePath', 'nodeId'].some((key) => ref[key] !== undefined && !text(ref[key])),
      )
    ) {
      // Preserve the original even when a display field cannot be used as a graph identity.
      unparsedFacts.push(JSON.stringify(fact));
      displayFieldsOmitted++;
    }
    facts.push({
      kind: fact.kind as FrameworkFact['kind'],
      term: fact.term,
      subject: cleanReference(fact.subject),
      range: cleanReference(fact.range),
      provenance: {
        module: fact.provenance.module,
        name: fact.provenance.name,
        ...(['syntax', 'import-bound', 'resolved-symbol', 'heuristic'].includes(
          fact.provenance.basis as string,
        )
          ? { basis: fact.provenance.basis as FrameworkFact['provenance']['basis'] }
          : {}),
        ...(typeof fact.provenance.rule === 'string' ? { rule: fact.provenance.rule } : {}),
      },
      ...(fact.value !== undefined ? { value: fact.value as string | number | boolean } : {}),
      ...(fact.target !== undefined
        ? { target: cleanReference(fact.target as FrameworkReference) }
        : {}),
    });
  }
  if (uninterpreted) diagnostics.push({ code: 'uninterpreted-facts', count: uninterpreted });
  if (displayFieldsOmitted)
    diagnostics.push({ code: 'unusable-display-fields', count: displayFieldsOmitted });
  return {
    version: 1,
    coordinateEncoding: 'utf16',
    coverage: 'file-local',
    truncated: parsed.truncated,
    facts,
    ...(parsed.resolution === 'workspace' ? { resolution: 'workspace' } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(unparsedFacts.length ? { unparsedFacts } : {}),
  };
}

interface PendingEvidence {
  facts: FrameworkFact[];
  keys: Set<string>;
  diagnostics: FrameworkDiagnostic[];
  resolution?: 'workspace';
}

const pendingEvidence = new WeakMap<KnowledgeGraph, Map<string, PendingEvidence>>();

/** Append only new facts in existing resolution loops; never serialize per callsite. */
export function appendFrameworkFacts(
  graph: KnowledgeGraph,
  filePath: string,
  facts: readonly FrameworkFact[],
  options: { diagnostics?: readonly FrameworkDiagnostic[]; resolution?: 'workspace' } = {},
): void {
  if (!facts.length && !options.diagnostics?.length) return;
  let files = pendingEvidence.get(graph);
  if (!files) pendingEvidence.set(graph, (files = new Map()));
  let pending = files.get(filePath);
  if (!pending) files.set(filePath, (pending = { facts: [], keys: new Set(), diagnostics: [] }));
  for (const fact of facts) {
    const key = JSON.stringify(fact);
    if (pending.keys.has(key)) continue;
    pending.keys.add(key);
    pending.facts.push(fact);
  }
  if (options.diagnostics) pending.diagnostics.push(...options.diagnostics);
  if (options.resolution) pending.resolution = options.resolution;
}

/** Called once per file by an existing post-resolution loop, before persistence. */
export function flushFrameworkFacts(graph: KnowledgeGraph, filePath: string): void {
  const files = pendingEvidence.get(graph);
  const pending = files?.get(filePath);
  if (!pending) return;
  const node = graph.getNode(generateId('File', filePath));
  if (!node) return;
  const original = node.properties.frameworkEvidence;
  let stored: unknown;
  try {
    stored = original ? JSON.parse(original) : undefined;
  } catch {
    /* retained below */
  }
  // Augmentation is not a migration/validation gate. Keep every existing record
  // and extension field; readers may interpret unfamiliar records separately.
  const evidence: Record<string, unknown> =
    record(stored) && stored.version === 1 && Array.isArray(stored.facts)
      ? stored
      : {
          version: 1,
          coordinateEncoding: 'utf16',
          coverage: 'file-local',
          truncated: false,
          facts: [],
          ...(original
            ? {
                unparsedFacts: [original],
                diagnostics: [{ code: 'uninterpreted-envelope', count: 1 }],
              }
            : {}),
        };
  const facts = evidence.facts as unknown[];
  const keys = new Set(facts.map((fact) => JSON.stringify(fact)));
  for (const fact of pending.facts) {
    const key = JSON.stringify(fact);
    if (!keys.has(key)) {
      keys.add(key);
      facts.push(fact);
    }
  }
  if (pending.resolution) evidence.resolution = pending.resolution;
  if (pending.diagnostics.length)
    evidence.diagnostics = [
      ...(Array.isArray(evidence.diagnostics) ? evidence.diagnostics : []),
      ...pending.diagnostics,
    ];
  node.properties.frameworkEvidence = JSON.stringify(evidence);
  files!.delete(filePath);
}
