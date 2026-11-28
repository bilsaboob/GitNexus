import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseFrameworkEvidence } from '../../src/core/graph/framework-evidence.js';
import * as scopeBridge from '../../src/core/ingestion/scope-extractor-bridge.js';
import { loadFileResultStore, pinFileResults } from '../../src/storage/file-result-store.js';
import { loadParsedFilesForPaths } from '../../src/storage/parsedfile-store.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { TEST_PARSE_IDENTITY } from '../helpers/cache-identity.js';
import { createFileResultsFixture } from '../helpers/file-results-fixture.js';
import { createTempDirPool } from '../helpers/temp-dir-pool.js';

const pool = createTempDirPool('gn-framework-evidence-');
const panelSource = `import { createSignal, onCleanup } from 'solid-js';
import { component, onComponentCleanup } from '@fst/components-fst-solid/app/component';
import { Form } from '@fst/components-fst-solid/app/form';
import { field } from '@fst/components-fst-solid/app/field';
import { useFieldBinding } from '@fst/components-fst-solid/app/fieldBinding';
import { increment } from './plain';

export function disposeContent() { return 1; }
export function disposeWrapper() { return 2; }
export function calculate(value: number) { return increment(value); }
class PreferencesForm extends Form { init() {} }

export const Panel = component(() => {
  const form = PreferencesForm.newScoped();
  const title = form.field('title');
  const standalone = field('Initial title');
  const binding = useFieldBinding(() => title);
  const [count, setCount] = createSignal(0);
  onCleanup(disposeContent);
  onComponentCleanup(disposeWrapper);
  setCount(1);
  return () => <div>{count()}</div>;
}, { name: 'InitialPanel' });
`;
const files = {
  'panel.tsx': panelSource,
  'retained.ts': `import { createSignal } from 'solid-js';
export function retainedState() { return createSignal(1); }
`,
  'plain.ts': `export function increment(value: number) { return value + 1; }
export function ordinary() { return increment(1); }
`,
};

function fileEvidence(result: PipelineResult, filePath: string): string | undefined {
  const file = result.graph.getNode(`File:${filePath}`);
  expect(file?.label, filePath).toBe('File');
  return file!.properties.frameworkEvidence;
}

function evidence(result: PipelineResult, filePath: string) {
  const parsed = parseFrameworkEvidence(fileEvidence(result, filePath));
  expect(parsed, filePath).toMatchObject({
    version: 1,
    coordinateEncoding: 'utf16',
    coverage: 'file-local',
    truncated: false,
  });
  expect(parsed!.facts.length).toBeGreaterThan(0);
  return parsed!;
}

function calls(result: PipelineResult) {
  return [...result.graph.iterRelationships()]
    .filter((edge) => edge.type === 'CALLS')
    .sort((a, b) => a.id.localeCompare(b.id));
}

describe('TypeScript framework evidence through worker and durable cache', () => {
  it('replays file evidence without parsing again or adding lifecycle CALLS', async () => {
    // The shared fixture uses the real dist worker, saves the cache, and removes
    // each run's staging directory. Build the worker before running this suite.
    const fixture = await createFileResultsFixture(pool.dir(), files);
    const extract = vi.spyOn(scopeBridge, 'extractParsedFile');
    try {
      const cold = await fixture.run('cold');
      expect(cold.usedWorkerPool).toBe(true);
      expect(cold.reparsedFileCount).toBe(3);
      expect(cold.parseCacheHitFileCount).toBe(0);
      expect(cold.scopeExtractionFailures).toEqual([]);
      expect(cold.unavailableScopeLanguageFiles).toBe(0);

      const facts = evidence(cold, 'panel.tsx').facts;
      expect(facts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'role',
            term: 'solid.signal',
            provenance: { module: 'solid-js', name: 'createSignal' },
          }),
          expect.objectContaining({
            kind: 'role',
            term: 'fst-solid.component',
            provenance: { module: '@fst/components-fst-solid/app/component', name: 'component' },
          }),
          expect.objectContaining({
            term: 'solid.registration-kind',
            value: 'solid.content-or-effect-cleanup',
          }),
          expect.objectContaining({
            term: 'fst-solid.registration-kind',
            value: 'fst.wrapper-cleanup',
          }),
          expect.objectContaining({
            kind: 'relation',
            term: 'solid.callback',
            target: expect.objectContaining({ name: 'disposeContent' }),
          }),
          expect.objectContaining({
            kind: 'relation',
            term: 'fst-solid.callback',
            target: expect.objectContaining({ name: 'disposeWrapper' }),
          }),
          expect.objectContaining({ term: 'fst-solid.form' }),
          expect.objectContaining({ term: 'fst-solid.hook-kind', value: 'form.init' }),
          expect.objectContaining({ term: 'fst-solid.lifetime-operation', value: 'create-scoped' }),
          expect.objectContaining({ term: 'fst-solid.field-path', value: 'title' }),
          expect.objectContaining({
            term: 'fst-solid.field',
            provenance: { module: '@fst/components-fst-solid/app/field', name: 'field' },
          }),
          expect.objectContaining({ term: 'fst-solid.ownership', value: 'borrowed-no-disposal' }),
        ]),
      );
      evidence(cold, 'retained.ts');
      expect(fileEvidence(cold, 'plain.ts')).toBeUndefined();

      // Inspect the durable ParsedFiles, not just graph metadata from two runs.
      const store = await loadFileResultStore(
        path.join(fixture.live, 'parse-cache', 'files'),
        TEST_PARSE_IDENTITY.base,
      );
      expect(store.records.size).toBe(3);
      const snapshot = pool.dir();
      await pinFileResults(store, [...store.records.keys()], snapshot);
      const parsedFiles = await loadParsedFilesForPaths(snapshot, new Set(Object.keys(files)));
      expect([...parsedFiles.keys()].sort()).toEqual(Object.keys(files).sort());
      for (const filePath of ['panel.tsx', 'retained.ts']) {
        const channel = parsedFiles.get(filePath)!.captureSideChannel as {
          commonJs: boolean;
          frameworkEvidence: string;
        };
        expect(channel.commonJs).toBe(false);
        const captured = parseFrameworkEvidence(channel.frameworkEvidence)!;
        expect(captured).toBeDefined();
        expect(captured.resolution).toBeUndefined();
        // The worker cache stores local facts; current workspace conclusions are
        // added afterward without modifying or replacing any cached observation.
        expect(evidence(cold, filePath).facts).toEqual(expect.arrayContaining(captured.facts));
      }

      const warm = await fixture.run('reuse');
      expect(warm.usedWorkerPool).toBe(false);
      expect(warm.reparsedFileCount).toBe(0);
      expect(warm.parseCacheHitFileCount).toBe(3);
      expect(warm.scopeExtractionFailures).toEqual([]);
      for (const filePath of Object.keys(files)) {
        expect(fileEvidence(warm, filePath), filePath).toBe(fileEvidence(cold, filePath));
      }
      expect(calls(warm)).toEqual(calls(cold));

      // Identical syntax with unrelated external imports is a call-graph control:
      // recognizing framework provenance must only add the File metadata.
      const control = await createFileResultsFixture(
        pool.dir(),
        Object.fromEntries(
          Object.entries(files).map(([filePath, source]) => [
            filePath,
            source
              .replaceAll("'solid-js'", "'ordinary-runtime'")
              .replaceAll("'@fst/components-fst-solid/app/component'", "'ordinary-components'")
              .replaceAll("'@fst/components-fst-solid/app/form'", "'ordinary-forms'")
              .replaceAll("'@fst/components-fst-solid/app/field'", "'ordinary-fields'")
              .replaceAll("'@fst/components-fst-solid/app/fieldBinding'", "'ordinary-bindings'"),
          ]),
        ),
      );
      const ordinary = await control.run('none');
      for (const filePath of Object.keys(files)) {
        expect(fileEvidence(ordinary, filePath), filePath).toBeUndefined();
      }
      expect(calls(cold)).toEqual(calls(ordinary));
      expect(
        calls(cold).map((edge) => ({
          caller: cold.graph.getNode(edge.sourceId)?.properties.name,
          callee: cold.graph.getNode(edge.targetId)?.properties.name,
        })),
      ).toContainEqual({ caller: 'calculate', callee: 'increment' });
      for (const name of ['disposeContent', 'disposeWrapper']) {
        const callback = [...cold.graph.iterNodes()].find((node) => node.properties.name === name);
        expect(callback?.label, name).toBe('Function');
        expect(
          calls(cold).filter((edge) => edge.targetId === callback!.id),
          name,
        ).toEqual([]);
      }
      expect(extract).not.toHaveBeenCalled();
    } finally {
      extract.mockRestore();
    }
  }, 120_000);

  it('invalidates edited and removed evidence while preserving unchanged files', async () => {
    const fixture = await createFileResultsFixture(pool.dir(), files);
    const extract = vi.spyOn(scopeBridge, 'extractParsedFile');
    try {
      const cold = await fixture.run('cold');
      const original = evidence(cold, 'panel.tsx');
      const retained = fileEvidence(cold, 'retained.ts');
      expect(retained).toBeTypeOf('string');
      expect(original.facts).toContainEqual(
        expect.objectContaining({ term: 'fst-solid.name', value: 'InitialPanel' }),
      );
      await fs.writeFile(
        path.join(fixture.repo, 'panel.tsx'),
        panelSource
          .replace('InitialPanel', 'UpdatedPanel')
          .replace('  onComponentCleanup(disposeWrapper);', ''),
      );

      const edited = await fixture.run('reuse');
      expect(edited.usedWorkerPool).toBe(true);
      expect(edited.reparsedFileCount).toBe(1);
      expect(edited.parseCacheHitFileCount).toBe(2);
      const revised = evidence(edited, 'panel.tsx');
      expect(revised.facts).toContainEqual(
        expect.objectContaining({ term: 'fst-solid.name', value: 'UpdatedPanel' }),
      );
      expect(revised.facts.some((fact) => fact.value === 'InitialPanel')).toBe(false);
      expect(revised.facts.some((fact) => fact.value === 'fst.wrapper-cleanup')).toBe(false);
      expect(revised.facts.some((fact) => fact.target?.name === 'disposeWrapper')).toBe(false);
      expect(fileEvidence(edited, 'retained.ts')).toBe(retained);
      expect(fileEvidence(edited, 'plain.ts')).toBeUndefined();

      const replay = await fixture.run('reuse');
      expect(replay.usedWorkerPool).toBe(false);
      expect(replay.reparsedFileCount).toBe(0);
      expect(replay.parseCacheHitFileCount).toBe(3);
      expect(fileEvidence(replay, 'panel.tsx')).toBe(fileEvidence(edited, 'panel.tsx'));
      expect(calls(replay)).toEqual(calls(edited));

      await fs.writeFile(
        path.join(fixture.repo, 'panel.tsx'),
        `import { increment } from './plain';
export function calculate(value: number) { return increment(value); }
`,
      );
      const stripped = await fixture.run('reuse');
      expect(stripped.reparsedFileCount).toBe(1);
      expect(stripped.parseCacheHitFileCount).toBe(2);
      expect(fileEvidence(stripped, 'panel.tsx')).toBeUndefined();
      expect(fileEvidence(stripped, 'retained.ts')).toBe(retained);
      expect(fileEvidence(stripped, 'plain.ts')).toBeUndefined();

      await fs.rm(path.join(fixture.repo, 'retained.ts'));
      const removed = await fixture.run('reuse');
      expect(removed.usedWorkerPool).toBe(false);
      expect(removed.reparsedFileCount).toBe(0);
      expect(removed.parseCacheHitFileCount).toBe(2);
      expect(removed.graph.getNode('File:retained.ts')).toBeUndefined();
      expect(fileEvidence(removed, 'panel.tsx')).toBeUndefined();
      expect(fileEvidence(removed, 'plain.ts')).toBeUndefined();
      expect(
        [...removed.graph.iterNodes()].some(
          (node) => node.properties.frameworkEvidence !== undefined,
        ),
      ).toBe(false);
      for (const result of [cold, edited, replay, stripped, removed]) {
        expect(result.scopeExtractionFailures).toEqual([]);
        expect(result.unavailableScopeLanguageFiles).toBe(0);
      }
      expect(extract).not.toHaveBeenCalled();
    } finally {
      extract.mockRestore();
    }
  }, 120_000);
});
