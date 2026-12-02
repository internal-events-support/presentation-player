// Bundles the main process and the windows' preloads with esbuild. The interface (static/ui) and the other pages in
// static/ are served or loaded as they are.
const esbuild = require('esbuild');
const path = require('path');
const core = require('@neriftafu/app-core/build');

const root = path.join(__dirname, '..');
const version = 'v' + require('../package.json').version;
const common = { ...core.esbuildOptions, bundle: true, sourcemap: true, logLevel: 'warning', define: { __APP_VERSION__: JSON.stringify(version) } };
// The canvas is a native module, and pdf.js an ES module with files of its own: both stay in node_modules.
const node = { ...common, platform: 'node', target: 'node22', format: 'cjs', external: ['electron', '@napi-rs/canvas', 'pdfjs-dist'] };

core.copyCss(root);
Promise.all([
  esbuild.build({ ...node, entryPoints: [path.join(root, 'src/main/main.ts')], outfile: path.join(root, 'dist/main/main.js') }),
  ...['ui', 'player', 'output', 'audio', 'draw'].map((name) =>
    esbuild.build({ ...node, entryPoints: [path.join(root, `src/preload/${name}.ts`)], outfile: path.join(root, `dist/preload/${name}.js`) })),
]).then(() => console.log('built', version), () => process.exit(1));
