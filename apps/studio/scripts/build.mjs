import { build, context } from 'esbuild';
import { chmodSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');

/** The local server and CLI: one Node bundle, workspace packages inlined. */
const server = {
  entryPoints: [resolve(root, 'src/cli.ts'), resolve(root, 'src/demo/demo.ts')],
  entryNames: '[name]',
  outdir: resolve(root, 'dist'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: true,
  banner: {
    js: "import { createRequire as __apilensCreateRequire } from 'node:module';const require = __apilensCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
};

/** The browser UI the server hands out. */
const ui = {
  entryPoints: [resolve(root, 'src/ui/main.tsx')],
  outfile: resolve(root, 'dist/ui/app.js'),
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  minify: !watch,
  sourcemap: watch,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': watch ? '"development"' : '"production"' },
  logLevel: 'info',
};

function copyStatic() {
  mkdirSync(resolve(root, 'dist/ui'), { recursive: true });
  cpSync(resolve(root, 'src/ui/index.html'), resolve(root, 'dist/ui/index.html'));
  cpSync(resolve(root, 'src/ui/studio.css'), resolve(root, 'dist/ui/studio.css'));
}

if (watch) {
  copyStatic();
  await (await context(server)).watch();
  await (await context(ui)).watch();
  console.log('ApiLens Studio: watching for changes…');
} else {
  await Promise.all([build(server), build(ui)]);
  copyStatic();
  const cli = resolve(root, 'dist/cli.js');
  if (existsSync(cli) && process.platform !== 'win32') chmodSync(cli, 0o755);
  console.log('ApiLens Studio built to dist/.');
}
