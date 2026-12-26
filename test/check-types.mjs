import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const typesTestFile = resolve(root, 'test', 'types.test.ts');
const isWin = process.platform === 'win32';
const binName = isWin ? 'tsc.cmd' : 'tsc';

const jsCandidates = [
  resolve(root, 'node_modules', 'typescript', 'bin', 'tsc'),
  resolve(root, '..', 'n8n-nodes-ultrathink-data', 'node_modules', 'typescript', 'bin', 'tsc'),
];
const binCandidates = [
  resolve(root, 'node_modules', '.bin', binName),
  resolve(root, '..', 'n8n-nodes-ultrathink-data', 'node_modules', '.bin', binName),
];

function invokeTsc(args) {
  for (const jsBin of jsCandidates) {
    if (existsSync(jsBin)) {
      return spawnSync(process.execPath, [jsBin, ...args], { cwd: root, stdio: 'inherit' });
    }
  }
  for (const candidate of binCandidates) {
    if (existsSync(candidate)) {
      return spawnSync(candidate, args, { cwd: root, stdio: 'inherit', shell: isWin && candidate.endsWith('.cmd') });
    }
  }
  let res = spawnSync(binName, args, { cwd: root, stdio: 'inherit', shell: isWin });
  if (res.error && res.error.code === 'ENOENT') {
    res = spawnSync(isWin ? 'npx.cmd' : 'npx', ['--yes', '-p', 'typescript', 'tsc', ...args], {
      cwd: root,
      stdio: 'inherit',
      shell: isWin,
    });
  }
  return res;
}

function runCheck(label, compilerOptions) {
  const dir = mkdtempSync(join(tmpdir(), 'ultrathink-tsc-'));
  const tsconfigPath = join(dir, 'tsconfig.json');
  try {
    writeFileSync(tsconfigPath, JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        types: [],
        skipLibCheck: false,
        ...compilerOptions,
      },
      files: [typesTestFile],
    }, null, 2));
    const res = invokeTsc(['-p', tsconfigPath]);
    if (res.error) {
      console.error(`Failed to invoke tsc (${label}):`, res.error.message);
      process.exit(1);
    }
    if ((res.status ?? 1) !== 0) {
      console.error(`Type check failed (${label})`);
      process.exit(res.status ?? 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 1) Pure ES2022 standalone consumer check: no @types/node, no DOM lib, skipLibCheck disabled.
runCheck('standalone-es2022-no-ambient-types', { lib: ['ES2022'], types: [], skipLibCheck: false });

// 2) DOM-enabled consumer check: verifies real DOM AbortSignal/fetch assign cleanly to DeskAbortSignal/DeskFetch.
runCheck('dom-compat-no-node-types', { lib: ['ES2022', 'DOM'], types: [], skipLibCheck: false });
