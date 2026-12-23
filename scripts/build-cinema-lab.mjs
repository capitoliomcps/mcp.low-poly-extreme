// Produce a portable test track. No MCP bridge, remote assets, or project access.
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const web = new URL('../web/',import.meta.url);
const {outputFiles} = await build({
  stdin: {contents:"import {openCinemaLab} from './cinema-lab.js';document.querySelector('#open').onclick=openCinemaLab;openCinemaLab();",
    resolveDir:fileURLToPath(web)},
  bundle:true,write:false,minify:true,format:'iife',target:'es2022',legalComments:'inline'
});
const css=await readFile(new URL('director-app.css',web),'utf8');
process.stdout.write(`<!doctype html><html lang="pt-BR"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Extreme · Curva de 10 metros</title>
<style>${css}
body{display:grid;place-items:center;min-height:100dvh}#open{padding:15px;background:var(--amber);color:var(--desk);border-radius:6px}
</style><button id="open">Abrir laboratório do Extreme</button>
<script>${outputFiles[0].text.replace(/<\/script/gi,'<\\/script')}</script></html>`);
