import type { Capture } from 'gitnexus-shared';
import type { CallableFlowCaptureOptions } from '../../utils/callable-flow-captures.js';
import { nodeToCapture, syntheticCapture } from '../../utils/ast-helpers.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';

/** Syntax-only additions to the existing callable-flow traversal. */
export const TS_CALLABLE_RETURN_OPTIONS = {
  captureCallResults: true,
  returnedExpression(node) {
    if (node.type === 'return_statement') {
      return node.namedChildren.find((child) => child.type !== 'comment');
    }
    if (node.type !== 'arrow_function') return undefined;
    const body = node.childForFieldName('body');
    return body !== null && body.type !== 'statement_block' ? body : undefined;
  },
  returnsCallableValue(owner) {
    // Async/generator calls return promises/iterators, not their returned value.
    return (
      !owner.type.includes('generator') &&
      !owner.children.some((child) => child.type === 'async' || child.type === '*')
    );
  },
  additionalCallCaptures(call) {
    const callee = call.childForFieldName('function');
    if (callee?.type !== 'subscript_expression') return [];
    const receiver = callee.childForFieldName('object');
    const key = callee.childForFieldName('index');
    if (
      receiver === null ||
      key === null ||
      (key.type !== 'string' && key.type !== 'template_string') ||
      key.namedChildren.some((child) => child.type === 'template_substitution')
    )
      return [];
    const name = decodeStringLiteral(key.text);
    if (!name) return [];
    const args =
      call
        .childForFieldName('arguments')
        ?.namedChildren.filter((child) => child.type !== 'comment') ?? [];
    const match: Record<string, Capture> = {
      '@reference.call.member': nodeToCapture('@reference.call.member', call),
      '@reference.receiver': nodeToCapture('@reference.receiver', receiver),
      '@reference.name': syntheticCapture('@reference.name', key, name),
      '@reference.arity': syntheticCapture('@reference.arity', call, String(args.length)),
    };
    synthesizeReceiverChainCapture(match, receiver);
    return [match];
  },
} satisfies Partial<CallableFlowCaptureOptions>;
