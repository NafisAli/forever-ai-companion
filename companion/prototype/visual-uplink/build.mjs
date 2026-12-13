// PROTOTYPE (#20): bundles the real grid.js + prototype helpers into one
// self-contained, double-clickable workbench.html.
//   node prototype/visual-uplink/build.mjs   (from companion/)
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const stubs = {
  name: 'node-stubs',
  setup(b) {
    // i18n.js pulls in node:async_hooks etc.; grid.js only needs t('unreadable').
    b.onResolve({ filter: /\/i18n\.js$/ }, () => ({ path: 'i18n', namespace: 'stub' }));
    b.onResolve({ filter: /^node:/ }, (a) => ({ path: a.path, namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      contents: a.path === 'i18n'
        ? "export const t = (k) => k === 'unreadable' ? 'Visual Uplink seen but unreadable' : k;"
        : 'export const execFileSync = () => { throw new Error("n/a in browser"); };',
    }));
  },
};
const out = await build({
  entryPoints: [path.join(here, 'entry.js')],
  bundle: true,
  format: 'iife',
  write: false,
  inject: [path.join(here, 'buffer-shim.js')],
  plugins: [stubs],
  target: 'es2022',
});
const js = out.outputFiles[0].text.replace(/<\/script/g, '<\\/script');
const src = fs.readFileSync(path.join(here, 'workbench.src.html'), 'utf8');
fs.writeFileSync(path.join(here, 'workbench.html'), src.replace('/*__FAIN_BUNDLE__*/', () => js));
console.log(`wrote ${path.join(here, 'workbench.html')} (${(js.length / 1024).toFixed(1)} KB bundle)`);
