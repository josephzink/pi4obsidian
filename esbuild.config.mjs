import * as esbuild from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await Promise.all(['manifest.json', 'styles.css'].map((name) => copyFile(name, `dist/${name}`)));
const options = { bundle: true, platform: 'node', target: 'es2022', sourcemap: false, logLevel: 'info' };
const builds = [
  { ...options, entryPoints: ['src/main.ts'], outfile: 'dist/main.js', format: 'cjs', external: ['obsidian', '@codemirror/view', '@codemirror/state'] },
  { ...options, entryPoints: ['src/pi-bridge.ts'], outfile: 'dist/pi-bridge.mjs', format: 'esm', external: ['@earendil-works/pi-coding-agent'] },
];
if (process.argv.includes('--watch')) {
  await Promise.all(builds.map(async (options) => { const context = await esbuild.context(options); await context.watch(); }));
} else await Promise.all(builds.map((options) => esbuild.build(options)));
