import type { LanguageProvider } from '../../language-provider.js';
import type { NodeProperties, ParsedFile } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { assertCloneable } from '../../workers/clone-safety.js';
import { isCommonJsModule } from './cjs-export-assignment.js';
import type { TypeScriptFrameworkCandidates } from './framework-candidates.js';
import type { TypeScriptPropertyDispatchCandidates } from './property-dispatch-evidence.js';

type CaptureEmitter = NonNullable<LanguageProvider['emitScopeCaptures']>;

// Collected immediately after extraction. Retain only cloneable file metadata,
// never AST nodes or binding maps.
let pending:
  | {
      readonly filePath: string;
      readonly commonJs: boolean;
      frameworkEvidence?: string;
      frameworkCandidates?: TypeScriptFrameworkCandidates;
      propertyDispatch?: TypeScriptPropertyDispatchCandidates;
    }
  | undefined;

export function withCommonJsModuleKind(emit: CaptureEmitter): CaptureEmitter {
  return (...args) => {
    pending = undefined;
    return emit(...args);
  };
}

export function recordCommonJsModuleKind(root: SyntaxNode, filePath: string): void {
  pending = { filePath, commonJs: isCommonJsModule(root, filePath) };
}

export function recordFrameworkEvidence(filePath: string, evidence: string | undefined): void {
  if (pending?.filePath === filePath) pending.frameworkEvidence = evidence;
}

export function recordFrameworkCandidates(
  filePath: string,
  candidates: TypeScriptFrameworkCandidates | undefined,
): void {
  if (pending?.filePath === filePath) pending.frameworkCandidates = candidates;
}

export function recordPropertyDispatchCandidates(
  filePath: string,
  candidates: TypeScriptPropertyDispatchCandidates | undefined,
): void {
  if (pending?.filePath === filePath) pending.propertyDispatch = candidates;
}

export function readPropertyDispatchCandidates(
  parsed: ParsedFile,
): TypeScriptPropertyDispatchCandidates | undefined {
  const data = parsed.captureSideChannel;
  if (data !== null && typeof data === 'object' && 'propertyDispatch' in data) {
    const candidates = data.propertyDispatch as TypeScriptPropertyDispatchCandidates | undefined;
    if (candidates?.version === 1) return candidates;
  }
  return undefined;
}

export function collectCommonJsModuleKind(filePath: string) {
  const captured = pending;
  pending = undefined;
  if (captured?.filePath !== filePath) return undefined;
  return assertCloneable(
    captured.frameworkEvidence === undefined &&
      captured.frameworkCandidates === undefined &&
      captured.propertyDispatch === undefined
      ? captured.commonJs
      : {
          commonJs: captured.commonJs,
          frameworkEvidence: captured.frameworkEvidence,
          frameworkCandidates: captured.frameworkCandidates,
          propertyDispatch: captured.propertyDispatch,
        },
  );
}

export function isCommonJsCapture(value: unknown): boolean {
  return (
    value === true ||
    (value !== null && typeof value === 'object' && 'commonJs' in value && value.commonJs === true)
  );
}

export function capturedFrameworkFileProperties(
  parsed: ParsedFile,
): Pick<NodeProperties, 'frameworkEvidence'> | undefined {
  const data = parsed.captureSideChannel;
  if (
    data !== null &&
    typeof data === 'object' &&
    'frameworkEvidence' in data &&
    typeof data.frameworkEvidence === 'string'
  )
    return { frameworkEvidence: data.frameworkEvidence };
  return { frameworkEvidence: undefined };
}
