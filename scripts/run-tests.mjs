import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const cacheDir = path.resolve(process.cwd(), 'node_modules/.cache/sushi-japa-tests');
fs.mkdirSync(cacheDir, { recursive: true });
const outfile = path.join(cacheDir, 'estoque-pedidos.test.mjs');

try {
  await build({
    entryPoints: [path.resolve(process.cwd(), 'tests/estoque-pedidos.test.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    target: 'node20',
  });

  const res = spawnSync(process.execPath, ['--test', outfile], {
    stdio: 'inherit',
  });

  process.exitCode = res.status ?? 1;
} finally {
  fs.rmSync(cacheDir, { recursive: true, force: true });
}
