import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emitTsScopeCaptures } from '../../src/core/ingestion/languages/typescript/captures.js';
import { collectCommonJsModuleKind } from '../../src/core/ingestion/languages/typescript/module-kind.js';
import { parseFrameworkEvidence } from '../../src/core/graph/framework-evidence.js';

interface ContractFixture {
  name: string;
  source: string;
  expected: { term: string; value?: string; target?: string; graphifyTerm?: string }[];
  absent?: string[];
}

const fixtures = JSON.parse(
  readFileSync(
    new URL('../fixtures/framework-semantics/shared-contracts.json', import.meta.url),
    'utf8',
  ),
) as {
  cases: ContractFixture[];
};

describe('selected Graphify/Solid/FST shared contracts', () => {
  it.each(fixtures.cases)('$name', (fixture) => {
    const file = `${fixture.name}.tsx`;
    emitTsScopeCaptures(fixture.source, file);
    const channel = collectCommonJsModuleKind(file);
    const facts =
      channel && typeof channel === 'object'
        ? (parseFrameworkEvidence(channel.frameworkEvidence)?.facts ?? [])
        : [];
    for (const expected of fixture.expected) {
      expect(facts, `${fixture.name}: ${expected.term}`).toContainEqual(
        expect.objectContaining({
          term: expected.term,
          ...(expected.value !== undefined ? { value: expected.value } : {}),
          ...(expected.target !== undefined
            ? { target: expect.objectContaining({ name: expected.target }) }
            : {}),
        }),
      );
    }
    for (const term of fixture.absent ?? [])
      expect(
        facts.some((fact) => fact.term === term),
        term,
      ).toBe(false);
  });
});
