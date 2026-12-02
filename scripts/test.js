// Runs the unit tests (test/*.test.ts): esbuild bundles each with what it imports, then node --test runs them.
// The parts that need Electron are left out; test/app.mjs runs the real app.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const out = path.join(root, 'test', '.out');
fs.rmSync(out, { recursive: true, force: true });
const tests = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.ts'));
esbuild.buildSync({
  entryPoints: tests.map((f) => path.join(root, 'test', f)), outdir: out, bundle: true, platform: 'node', format: 'cjs',
  target: 'node22', external: ['electron', '@napi-rs/canvas', 'pdfjs-dist'], logLevel: 'error', preserveSymlinks: true,
});
execFileSync(process.execPath, ['--test', ...tests.map((f) => path.join(out, f.replace(/\.ts$/, '.js')))], { stdio: 'inherit', cwd: root });
