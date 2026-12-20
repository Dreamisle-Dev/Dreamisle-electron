import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const OUT_DIR = path.join(ROOT_DIR, 'out');

const args = new Set(process.argv.slice(2));
const clean = args.has('--clean');
const assetsOnly = args.has('--assets-only');

const PACKAGE_DIST_DIRS = [
  path.join(ROOT_DIR, 'packages', 'dreamisle-plugin-sdk', 'dist'),
  path.join(ROOT_DIR, 'packages', 'electron-taskbar-widget', 'dist'),
  path.join(ROOT_DIR, 'packages', 'lyrics-without-credits', 'dist'),
  path.join(ROOT_DIR, 'packages', 'universal-lyric-parser', 'dist'),
];

if (clean) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  for (const dir of PACKAGE_DIST_DIRS) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function copyStaticAssets(srcDir, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const outPath = path.join(outDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'types') continue;
      copyStaticAssets(srcPath, outPath);
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.copyFileSync(srcPath, outPath);
    }
  }
}

if (!assetsOnly) {
  const tscBin = path.join(
    ROOT_DIR,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
  );
  const tscArgs = clean ? ['-b', '--force'] : ['-b'];
  const res = spawnSync(tscBin, tscArgs, {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

copyStaticAssets(SRC_DIR, OUT_DIR);
