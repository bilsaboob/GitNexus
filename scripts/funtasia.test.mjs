import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandPlan, ignoreContents, OUTPUT, PROJECT } from './funtasia.mjs';

test('setup installs the pinned local checkout with lifecycle scripts and dev dependencies', () => {
  const plan = commandPlan('setup', ['--dry-run'], { npm_execpath: 'npm-cli.js' });
  assert.deepEqual(plan.args, ['npm-cli.js', 'ci', '--include=dev']);
  assert.equal(plan.executable, process.execPath);
  assert.equal(plan.dryRun, true);
  assert.ok(plan.cwd.endsWith('gitnexus'));
});

test('code and docs share one full-content index without default embedding generation', () => {
  const code = commandPlan('index');
  const docs = commandPlan('index:docs');
  assert.deepEqual(code.args, docs.args);
  assert.deepEqual(code.args.slice(1), ['analyze', PROJECT, '--index-only', '--name', 'funtasia']);
  assert.equal(code.cwd, PROJECT);
  assert.ok(code.args[0].endsWith(join('dist', 'cli', 'index.js')));
  assert.equal(code.env.GITNEXUS_CONTENT_RETENTION, 'full');
  const config = JSON.parse(readFileSync(code.env.GITNEXUS_RC, 'utf8'));
  assert.equal(config.embeddings, false);
  assert.equal(config.dropEmbeddings, false);
  assert.equal(config.pdg, false);
  assert.equal(config.indexOnly, true);
  assert.equal(config.skipSkills, true);
});

test('full comparison and force flags are opt-in, deduplicated, and never drop embeddings', () => {
  const plan = commandPlan('reindex', ['--', '--embeddings', '--pdg', '--force', '--dry-run']);
  assert.deepEqual(plan.args.slice(-3), ['--embeddings', '--pdg', '--force']);
  assert.equal(plan.args.filter((arg) => arg === '--force').length, 1);
  assert.equal(plan.dryRun, true);
  assert.ok(!plan.args.includes('--drop-embeddings'));
  assert.ok(!plan.args.includes('--dry-run'));
});

test('the full preset retains the default cap unless explicitly overridden', () => {
  const plan = commandPlan('index', ['--embeddings', '--pdg']);
  assert.deepEqual(plan.args.slice(6), ['--embeddings', '--pdg']);
});

test('an appended numeric cap overrides the full preset with one adjacent flag/value pair', () => {
  for (const limit of ['0', '150000']) {
    const plan = commandPlan('index', [
      '--embeddings', '--pdg', '--', '--embeddings', limit, '--dry-run',
    ]);
    assert.deepEqual(plan.args.slice(6), ['--embeddings', limit, '--pdg']);
    assert.equal(plan.args.filter((arg) => arg === '--embeddings').length, 1);
    assert.equal(plan.dryRun, true);
    assert.ok(!plan.args.includes('--force'));
    assert.ok(!plan.args.includes('--drop-embeddings'));
  }
});

test('inline caps work and repeated embedding options use the last value', () => {
  const inline = commandPlan('index', ['--embeddings', '--pdg', '--embeddings=0']);
  assert.deepEqual(inline.args.slice(6), ['--embeddings', '0', '--pdg']);
  const repeated = commandPlan('reindex', ['--embeddings', '0', '--embeddings', '150000']);
  assert.deepEqual(repeated.args.slice(6), ['--embeddings', '150000', '--force']);
  const restored = commandPlan('index', ['--embeddings', '0', '--embeddings']);
  assert.deepEqual(restored.args.slice(6), ['--embeddings']);
});

test('invalid embedding limits and misplaced values fail before invoking GitNexus', () => {
  for (const value of ['-1', '1.5', '1e5', 'NaN', 'Infinity', '9007199254740992']) {
    assert.throws(() => commandPlan('index', ['--embeddings', value]), /non-negative integer/);
  }
  assert.throws(() => commandPlan('index', ['--embeddings=']), /non-negative integer/);
  assert.throws(() => commandPlan('index', ['0']), /Supported flags/);
  assert.throws(() => commandPlan('status', ['--embeddings', '0']), /Supported flags/);
});

test('index, status, query and MCP all use the same isolated storage and registry', () => {
  const inherited = { GITNEXUS_HOME: 'other-home', GITNEXUS_STORAGE_PATH: 'other-index' };
  for (const command of ['index', 'reindex', 'status', 'queries', 'mcp']) {
    const plan = commandPlan(command, [], inherited);
    assert.equal(plan.env.GITNEXUS_HOME, join(OUTPUT, 'home'));
    assert.equal(plan.env.GITNEXUS_STORAGE_PATH, join(OUTPUT, 'index'));
    assert.equal(plan.env.GITNEXUS_NO_UPDATE_NOTIFIER, '1');
    assert.equal(plan.cwd, PROJECT);
  }
  assert.equal(inherited.GITNEXUS_HOME, 'other-home');
  assert.deepEqual(commandPlan('status').args.slice(1), ['status', '--repo', PROJECT, '--json']);
  assert.deepEqual(commandPlan('mcp').args.slice(1), ['mcp']);
});

test('queries preserve a quoted query as one argument and bind the target', () => {
  const plan = commandPlan('queries', ['--', 'username normalization', '--dry-run']);
  assert.deepEqual(plan.args.slice(1), [
    'query',
    'username normalization',
    '--repo',
    PROJECT,
    '--limit',
    '5',
  ]);
});

test('unknown commands and misplaced flags fail rather than reaching the CLI', () => {
  assert.throws(() => commandPlan('reset'), /Unknown command/);
  assert.throws(() => commandPlan('index', ['--drop-embeddings']), /Supported flags/);
  assert.throws(() => commandPlan('index', ['--skip-fts']), /Supported flags/);
  assert.throws(() => commandPlan('setup', ['--force']), /Supported flags/);
  assert.throws(() => commandPlan('mcp', ['--pdg']), /Supported flags/);
  assert.throws(() => commandPlan('queries', ['one', 'two']), /one quoted query/);
});

test('ignore seed admits code/docs, retains corpus exclusions, and excludes generated answers', () => {
  const fallback = ignoreContents();
  for (const rule of ['!*.ts', '!*.tsx', '!*.md', 'plans/', 'AGENTS.md', 'src/libs/']) {
    assert.ok(fallback.split('\n').includes(rule), rule);
  }
  const seeded = ignoreContents('*\n!*/\n!*.md', 'private/\n!public.md');
  assert.ok(seeded.indexOf('private/') > seeded.indexOf('!*.md'));
  for (const rule of ['.git/', '.gitnexus/', 'graphify-out/', '.env*', '*.local.json']) {
    assert.ok(seeded.split('\n').includes(rule), rule);
  }
});

test('root npm scripts use this wrapper and expose the full comparison preset explicitly', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const command of ['setup', 'index', 'index:docs', 'reindex', 'status', 'queries', 'mcp']) {
    assert.equal(pkg.scripts[command], `node scripts/funtasia.mjs ${command}`);
  }
  assert.equal(pkg.scripts['index:full'], 'node scripts/funtasia.mjs index --embeddings --pdg');
});
