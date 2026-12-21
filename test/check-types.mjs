import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tscArgs = [
  '--noEmit',
  '--strict',
  '--target', 'ES2022',
  '--module', 'NodeNext',
  '--moduleResolution', 'NodeNext',
  '--skipLibCheck',
  resolve(root, 'test', 'types.test.ts'),
];

const isWin = process.platform === 'win32';
const binName = isWin ? 'tsc.cmd' : 'tsc';
const localCandidates = [
  resolve(root, 'node_modules', '.bin', binName),
  resolve(root, '..', 'n8n-nodes-ultrathink-data', 'node_modules', '.bin', binName),
];

function run(cmd, args) {
  return spawnSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    shell: isWin && cmd.endsWith('.cmd'),
  });
}

let res = null;
for (const candidate of localCandidates) {
  if (existsSync(candidate)) {
    res = run(candidate, tscArgs);
    break;
  }
}

if (!res) {
  res = run(isWin ? 'tsc.cmd' : 'tsc', tscArgs);
  if (res.error && res.error.code === 'ENOENT') {
    res = run(isWin ? 'npx.cmd' : 'npx', ['--yes', '-p', 'typescript', 'tsc', ...tscArgs]);
  }
}

if (res.error) {
  console.error('Failed to invoke tsc:', res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 1);
