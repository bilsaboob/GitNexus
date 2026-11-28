import {
  parseFrameworkEvidence,
  type FrameworkEvidence,
} from '../../core/graph/framework-evidence.js';
import { executeParameterized, executeQuery } from '../../core/lbug/pool-adapter.js';
import { LBUG_QUERY_BATCH_SIZE } from '../../core/lbug/query-batch.js';
import { chunk, generateId } from '../../lib/utils.js';
import { queryRowValue } from './query-result-integrity.js';

export const FRAMEWORK_EVIDENCE_FACT_LIMIT = 64;

interface EvidenceTarget {
  id?: string;
  uid?: string;
  symbol_id?: string;
  filePath?: string;
  kind?: string;
  type?: string;
  /** Response coordinates are already 1-based; evidence columns stay UTF-16. */
  startLine?: number;
  endLine?: number;
  frameworkEvidence?: FrameworkEvidence;
}

/** Enrich only an already-selected response page, without changing graph semantics. */
export async function enrichFrameworkEvidence(
  lbugPath: string,
  targets: EvidenceTarget[],
): Promise<void> {
  const byFile = new Map<string, EvidenceTarget[]>();
  for (const target of targets) {
    if (typeof target.filePath !== 'string' || !target.filePath) continue;
    const isFile = target.kind === 'File' || target.type === 'File';
    if (
      !isFile &&
      (!Number.isSafeInteger(target.startLine) ||
        !Number.isSafeInteger(target.endLine) ||
        target.startLine! < 1 ||
        target.endLine! < target.startLine!)
    )
      continue;
    const fileId = generateId('File', target.filePath);
    const symbols = byFile.get(fileId) ?? [];
    symbols.push(target);
    byFile.set(fileId, symbols);
  }
  if (byFile.size === 0) return;

  try {
    // A catalog probe avoids binding a missing property on older indexes. Do not
    // cache it by path: the same backend can reopen a newly published schema.
    const columns = await executeQuery(lbugPath, "CALL table_info('File') RETURN name, type");
    if (
      !columns.some(
        (row) =>
          queryRowValue(row, 'name', 0) === 'frameworkEvidence' &&
          queryRowValue(row, 'type', 1) === 'STRING',
      )
    )
      return;

    // Rows carry JSON payloads, so use the smaller shared batch size. Every
    // lookup is File-primary-key bounded, never a filePath or whole-graph scan.
    for (const fileIds of chunk([...byFile.keys()], LBUG_QUERY_BATCH_SIZE)) {
      const rows = await executeParameterized(
        lbugPath,
        `MATCH (f:File) WHERE f.id IN $fileIds
         RETURN f.id AS fileId, f.frameworkEvidence AS frameworkEvidence
         ORDER BY fileId`,
        { fileIds },
      );
      for (const row of rows) {
        const symbols = byFile.get(queryRowValue(row, 'fileId', 0) as string);
        if (!symbols) continue;
        const evidence = parseFrameworkEvidence(queryRowValue(row, 'frameworkEvidence', 1));
        if (!evidence) continue;
        for (const symbol of symbols) {
          const isFile = symbol.kind === 'File' || symbol.type === 'File';
          const symbolId = symbol.uid ?? symbol.symbol_id ?? symbol.id;
          // Graph symbols expose lines, not columns. Keep a fact when its
          // occurrence, subject, or target is contained in that line window.
          const relevant = isFile
            ? evidence.facts
            : evidence.facts.filter((fact) =>
                [fact.range, fact.subject, fact.target].some(
                  (ref) =>
                    ref &&
                    (!('filePath' in ref) || !ref.filePath || ref.filePath === symbol.filePath) &&
                    (('nodeId' in ref && symbolId && ref.nodeId === symbolId) ||
                      (ref.startLine >= symbol.startLine! && ref.endLine <= symbol.endLine!)),
                ),
              );
          if (
            relevant.length === 0 &&
            !evidence.truncated &&
            !evidence.diagnostics?.length &&
            !evidence.unparsedFacts?.length
          )
            continue;
          const diagnostics = [...(evidence.diagnostics ?? [])];
          if (relevant.length > FRAMEWORK_EVIDENCE_FACT_LIMIT)
            diagnostics.push({
              code: 'response-fact-limit',
              count: relevant.length - FRAMEWORK_EVIDENCE_FACT_LIMIT,
              detail: 'Additional facts remain stored on the indexed File row.',
            });
          const unparsed = evidence.unparsedFacts?.slice(0, FRAMEWORK_EVIDENCE_FACT_LIMIT);
          if ((evidence.unparsedFacts?.length ?? 0) > FRAMEWORK_EVIDENCE_FACT_LIMIT)
            diagnostics.push({
              code: 'response-unparsed-fact-limit',
              count: evidence.unparsedFacts!.length - FRAMEWORK_EVIDENCE_FACT_LIMIT,
            });
          symbol.frameworkEvidence = {
            ...evidence,
            facts: relevant.slice(0, FRAMEWORK_EVIDENCE_FACT_LIMIT),
            truncated:
              evidence.truncated ||
              relevant.length > FRAMEWORK_EVIDENCE_FACT_LIMIT ||
              (evidence.unparsedFacts?.length ?? 0) > FRAMEWORK_EVIDENCE_FACT_LIMIT,
            ...(diagnostics.length ? { diagnostics } : {}),
            ...(unparsed ? { unparsedFacts: unparsed } : {}),
          };
        }
      }
    }
  } catch {
    // Optional metadata never makes a legacy context/search result unavailable.
    // Missing enrichment is not a claim that the file has no framework behavior.
  }
}
