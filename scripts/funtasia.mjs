// Local-checkout helpers. Indexing runs only when explicitly invoked, never during setup.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..');
const CLI_ROOT = join(REPO, 'gitnexus');
const CLI = join(CLI_ROOT, 'dist', 'cli', 'index.js');
// Keep the same default target as Graphify's scripts/funtasia.ts.
export const PROJECT = resolve('D:/ws/funtasia');
export const OUTPUT = join(REPO, '.funtasia-gitnexus');
const CONFIG = join(dirname(SCRIPT), 'funtasia.gitnexusrc.json');

const DEFAULT_IGNORE = `*
!*/
!*.ts
!*.tsx
!*.md
!package.json
!tsconfig*.json
!jsconfig.json
node_modules/
dist/
build/
coverage/
.zen/
.zenai/
.agents/
zen/
tmp/
src/libs/
src/packages/fst-solid-icons/bundles/
src/packages/fst-solid-icons/src/icons/
src/packages/fst-solid-icons/src/catalog/
plans/
*.plan.*.md
docs/concepts/fst-db-implementation-plan.md
AGENTS.md
SKILL.md
`;

export function ignoreContents(graphify = DEFAULT_IGNORE, gitignore = '') {
  // Reapply Git exclusions after Graphify's allowlist, which can otherwise unignore build output.
  return `# Funtasia code/document comparison; seeded once by npm run setup.
${graphify.trim()}

# Preserve the target's Git exclusions.
${gitignore.trim()}

# Never ingest generated indexes, agent material, or local secrets.
.git/
.gitnexus/
graphify-out/
.claude/
.kilo/
.env*
*.local.json
`;
}

export function commandPlan(command, flags = [], inherited = process.env) {
  const args = flags.filter((arg) => arg !== '--' && arg !== '--dry-run');
  const dryRun = flags.includes('--dry-run');
  const indexing = ['index', 'index:docs', 'reindex'].includes(command);
  const options = new Map();
  if (!indexing && !['setup', 'status', 'queries', 'mcp'].includes(command)) {
    throw new Error(`Unknown command: ${command}. Use npm run index -- --help.`);
  }
  if (command === 'queries') {
    if (args.length > 1 || args[0]?.startsWith('-') || (args.length && !args[0].trim())) {
      throw new Error('Pass one quoted query: npm run queries -- "authentication login session"');
    }
  } else {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const flag = arg.startsWith('--embeddings=') ? '--embeddings' : arg;
      if (!indexing || !['--embeddings', '--pdg', '--force'].includes(flag)) {
        throw new Error(
          'Supported flags: --dry-run; indexing also accepts --embeddings [limit], --pdg, --force.',
        );
      }
      let value;
      if (flag === '--embeddings') {
        if (arg !== flag) value = arg.slice(flag.length + 1);
        else if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) value = args[++i];
        if (value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
          throw new Error('--embeddings expects a non-negative integer; 0 disables the safety cap.');
        }
      }
      // An appended npm override must replace the preset without separating its flag/value pair.
      options.set(flag, value);
    }
  }
  const env = {
    ...inherited,
    GITNEXUS_HOME: join(OUTPUT, 'home'),
    GITNEXUS_STORAGE_PATH: join(OUTPUT, 'index'),
    GITNEXUS_RC: CONFIG,
    GITNEXUS_CONTENT_RETENTION: 'full',
    GITNEXUS_NO_UPDATE_NOTIFIER: '1',
  };
  let cliArgs;
  if (indexing) {
    cliArgs = ['analyze', PROJECT, '--index-only', '--name', 'funtasia'];
    if (command === 'reindex') options.set('--force', undefined);
    for (const [flag, value] of options) {
      cliArgs.push(flag);
      if (value !== undefined) cliArgs.push(value);
    }
  } else if (command === 'status') {
    cliArgs = ['status', '--repo', PROJECT, '--json'];
  } else if (command === 'queries') {
    cliArgs = ['query', args[0] ?? 'authentication login session', '--repo', PROJECT, '--limit', '5'];
  } else {
    cliArgs = ['mcp'];
  }
  return {
    command,
    dryRun,
    env,
    cwd: command === 'setup' ? CLI_ROOT : PROJECT,
    executable: process.execPath,
    args:
      command === 'setup'
        ? [inherited.npm_execpath ?? '<npm CLI; invoke via npm run setup>', 'ci', '--include=dev']
        : [CLI, ...cliArgs],
  };
}

function main() {
  const [command = 'help', ...flags] = process.argv.slice(2);
  if (command === 'help' || flags.includes('--help')) {
    console.log(`Funtasia: ${PROJECT}
Index/registry: ${OUTPUT}

npm run setup          Install/build this checkout; create missing Funtasia .gitnexusignore
npm run index          Index admitted TypeScript + Markdown together (incremental)
npm run index:docs     Alias for the combined refresh; GitNexus has no docs-only analyze mode
npm run index:full     Combined index plus embeddings and PDG for the broader tool comparison
npm run reindex        Force graph/FTS rebuild; preserve compatible cached embeddings
npm run status         Show this isolated index's status as JSON
npm run queries        Sample search, or append -- "your query"
npm run --silent mcp    Serve this isolated registry over stdio for later agent queries
npm run test:funtasia   Test the wrapper without installing or indexing

Append --dry-run to preview without executing commands or writing files.
Index/reindex also accept --embeddings [limit], --pdg, and --force after --.
Bare --embeddings keeps the 50,000-graph-node safety cap; a positive limit raises/lowers it.
Use index:full -- --embeddings 150000 for a larger bounded run, or --embeddings 0 for no cap.
Removing/raising the cap can increase runtime, memory use, and provider cost.
Use index:full -- --force for a forced rebuild retaining the extended-analysis options.
Setup preserves existing .gitnexusignore; otherwise seeds it from .graphifyignore and .gitignore.
Only admitted Markdown documents are included, not PDF/Office files. GitNexus's size limits apply.
Embeddings are opt-in initially; existing vectors/jobs can be preserved/resumed on later runs.
Embedding runs use configured provider settings, or download the local runtime/model by default.
--index-only avoids AGENTS/CLAUDE/skill injection. Upstream may update .git/info/exclude.
Use Node ^22.18.0 or >=24.11.0 and npm. Run one index writer at a time; stop MCP before reindexing.
`);
    return;
  }
  const plan = commandPlan(command, flags);
  // Keep stdout clean for MCP protocol messages and query/status JSON.
  console.error(`Project: ${PROJECT}\nIndex: ${plan.env.GITNEXUS_STORAGE_PATH}`);
  console.error(`Registry: ${plan.env.GITNEXUS_HOME}\nConfig: ${CONFIG}`);
  if (command === 'index:docs') {
    console.error('Refreshing code AND Markdown together; this is not a docs-only operation.');
  }
  if (plan.dryRun) console.error('Dry run: no commands will execute and no files will change.');
  const display = [plan.executable, ...plan.args].map((value) => JSON.stringify(value)).join(' ');
  console.error(`> (${plan.cwd}) ${display}`);
  const ignorePath = join(PROJECT, '.gitnexusignore');
  if (command === 'setup') {
    console.error(`Setup preserves ${ignorePath}, or creates it if missing; no indexing is run.`);
  }
  if (plan.dryRun) return;
  if (!existsSync(PROJECT) || !statSync(PROJECT).isDirectory()) {
    throw new Error(`Project directory does not exist: ${PROJECT}`);
  }
  if (command === 'setup') {
    if (!process.env.npm_execpath) throw new Error('Run setup through npm: npm run setup');
  } else if (!existsSync(CLI) || !existsSync(ignorePath)) {
    throw new Error('Local CLI or Funtasia .gitnexusignore is missing. Run npm run setup first.');
  }
  const result = spawnSync(plan.executable, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    return;
  }
  if (command === 'setup' && !existsSync(ignorePath)) {
    const graphifyPath = join(PROJECT, '.graphifyignore');
    const gitignorePath = join(PROJECT, '.gitignore');
    writeFileSync(
      ignorePath,
      ignoreContents(
        existsSync(graphifyPath) ? readFileSync(graphifyPath, 'utf8') : undefined,
        existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : undefined,
      ),
      { encoding: 'utf8', flag: 'wx' },
    );
    console.error(`Created ${ignorePath}. Review it before indexing.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
