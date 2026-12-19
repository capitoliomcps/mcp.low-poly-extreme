import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const web = new URL('../web/', import.meta.url);
const [template, css, bundle] = await Promise.all([
  readFile(new URL('director-app.html', web), 'utf8'),
  readFile(new URL('director-app.css', web), 'utf8'),
  build({
    entryPoints: [fileURLToPath(new URL('director-app.js', web))],
    bundle: true,
    loader: { '.glb': 'binary' },
    plugins: [{ name: 'universal-assets-on-demand', setup(bundler) {
      bundler.onLoad({ filter: /universal-(?:animation-1|mannequin(?:-female)?)\.glb$/ }, () =>
        ({ contents: 'export default new Uint8Array(0);', loader: 'js' }));
    } }],
    write: false,
    minify: true,
    pure: ['console.debug'],
    legalComments: 'inline',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  }),
]);

const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
process.stdout.write(template
  .replace('<!-- DIRECTOR_CSS -->', () => css)
  .replace('<!-- DIRECTOR_JS -->', () => script));
