import { mannequinAssets } from '../web/actor-mode.js';
import { readExit } from './ual-seat.mjs';
import { readPilot } from './ual-pilot.mjs';
import { loadPairTrack } from './load-pair-track.mjs';
import { build } from "esbuild";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { simulateDrop } from "./simulate-drop.mjs";
import { hasImpactParticipants, simulateImpacts } from "./simulate-impacts.mjs";

const entry = fileURLToPath(new URL("../web/entry.js", import.meta.url));

function page(sceneJson, bundle, vehicleJson) {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:">
<title>LOW POLY DIRECTOR</title>
<style>
  :root { color-scheme: dark; font-family: system-ui, sans-serif; --scene-ratio: 1.7778; }
  *, *::before, *::after { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: clamp(1rem, 4vw, 2.5rem); background: #121419; color: #f1eee8; }
  main { display: grid; gap: 0.85rem; width: min(100%, calc(75vh * var(--scene-ratio))); min-width: 0; }
  h1 { font-size: clamp(1rem, 2.8vw, 1.3rem); font-weight: 600; margin: 0; overflow-wrap: anywhere; }
  canvas { display: block; width: 100%; height: auto; aspect-ratio: var(--scene-ratio); background: #080a10; }
  .controls { display: flex; align-items: center; gap: clamp(0.5rem, 2vw, 1rem); }
  button { border: 1px solid #51452f; border-radius: 0.4rem; padding: 0.45rem 0.7rem; background: #292317; color: #f6d99e; font: inherit; font-size: 0.85rem; cursor: pointer; }
  button:disabled { opacity: 0.55; cursor: default; }
  input { flex: 1; min-width: 0; accent-color: #edbd6f; }
  #counter { white-space: nowrap; font-size: 0.8rem; font-variant-numeric: tabular-nums; color: #bdb7ad; }
  #error { color: #ffa399; margin: 0; }
  .capture { display: block; padding: 0; overflow: hidden; }
  .capture main { display: block; width: 100vw; }
  .capture h1, .capture .controls { display: none; }
  .capture canvas { width: 100vw; height: 100vh; }
</style>
</head>
<body>
<main>
  <h1>LOW POLY DIRECTOR</h1>
  <canvas id="viewport" aria-label="Visualização da cena"></canvas>
  <div class="controls" aria-label="Controles de reprodução">
    <button id="toggle" type="button">Reproduzir</button>
    <input id="seek" type="range" min="1" value="1" step="1" aria-label="Quadro">
    <span id="counter"></span>
  </div>
  <p id="error" role="alert" hidden></p>
</main>
<script id="scene-spec" type="application/json">${sceneJson}</script>
<script>window.lowPolyLocalVehicles=${vehicleJson};</script>
<script>${bundle}</script>
</body>
</html>
`;
}

async function main() {
  const { values } = parseArgs({ options: { spec: { type: "string" }, out: { type: "string" }, physics: { type: "string" },
    impacts: { type: "string" }, "no-impacts": { type: "boolean" } } });
  if (!values.spec || !values.out) {
    throw new Error("Uso: node scripts/build-preview.mjs --spec CENA.json --out DIRETÓRIO");
  }

  const scene = JSON.parse(await readFile(values.spec, "utf8"));
  loadPairTrack(scene, values.spec);
  await mkdir(values.out, { recursive: true });
  if (scene.physics_drop) {
    scene.physics_poses = values.physics
      ? JSON.parse(await readFile(values.physics, "utf8"))
      : await simulateDrop(scene);
    if (scene.physics_poses.object !== scene.physics_drop) throw new Error("Poses da caixa incompatíveis com a cena.");
    await writeFile(join(values.out, "physics-poses.json"), JSON.stringify(scene.physics_poses));
  }
  if (values.impacts) {
    scene.impact_poses = JSON.parse(await readFile(values.impacts, "utf8"));
  } else if (!values['no-impacts'] && !scene.impact_poses
    && (hasImpactParticipants(scene) || Object.keys(scene.route_redirects ?? {}).length)) {
    scene.impact_poses = await simulateImpacts(scene);
  }
  if (Object.keys(scene.impact_poses?.tracks ?? {}).length || Object.keys(scene.impact_poses?.vehicle_tracks ?? {}).length) {
    await writeFile(join(values.out, "impact-poses.json"), JSON.stringify(scene.impact_poses));
  }
  const sceneJson = JSON.stringify(scene).replaceAll("<", "\\u003c");
  const vehicleIds = [...new Set((scene.objects ?? [])
    .filter(object => object.kind === 'library_vehicle').map(object => object.library_asset))];
  if (vehicleIds.length > 32) throw new Error('Use até 32 modelos de veículo distintos na mesma cena.');
  const library = process.env.LOW_POLY_LIBRARY_DIR ?? fileURLToPath(new URL('../LOW_POLY_LIBRARIES/', import.meta.url));
  const vehicleDirectory = join(library, 'Low Poly Vehicles Package-Optimized Godot', 'Awbmecreations', 'Models');
  const names = vehicleIds.length ? await readdir(vehicleDirectory) : [];
  const vehicles = {};
  for (const id of vehicleIds) {
    const name = id?.startsWith('vehicle:') ? id.slice(8) : '';
    const filename = names.find(candidate => candidate === name + '.glb');
    if (!filename) throw new Error('Veículo não encontrado na biblioteca local: ' + id);
    const path = join(vehicleDirectory, filename);
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size > 5_000_000) throw new Error('Arquivo de veículo local inválido: ' + id);
    vehicles[id] = (await readFile(path)).toString('base64');
  }
  const vehicleJson = JSON.stringify(vehicles).replaceAll('<', '\\u003c');
  const universal = mannequinAssets(scene);
  let pilot;
  if (universal.pilot) {
    try {
      pilot = (await readPilot()).toString('base64');
    } catch (error) {
      throw Error(`${universal.pilot.map(p => p.id).join(', ')}: ${error.message}`);
    }
  }
  const exit = universal.seatExit ? (await readExit()).toString('base64') : null;
  const result = await build({
    entryPoints: [entry],
    define: { __UAL_SEAT_EXIT__: exit ? JSON.stringify(exit) : 'undefined',
      __UAL_PILOT__: pilot ? JSON.stringify(pilot) : 'undefined' },
    bundle: true,
    loader: { ".glb": "binary" },
    plugins: [{
      name: 'include-used-universal-models',
      setup(bundler) {
        bundler.onLoad({ filter: /universal-(?:animation-1|mannequin(?:-female)?)\.glb$/ }, args => {
          const name = args.path.split('/').at(-1);
          const needed = name === 'universal-mannequin.glb'
            ? universal.mannequin
            : name === 'universal-mannequin-female.glb' ? universal.female : universal.motions;
          return needed ? undefined : { contents: 'export default new Uint8Array(0);', loader: 'js' };
        });
      },
    }],
    write: false,
    minify: true,
    legalComments: "inline",
    platform: "browser",
    format: "iife",
    target: "es2022",
  });
  const bundle = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  await writeFile(join(values.out, "scene.html"), page(sceneJson, bundle, vehicleJson));
}

main().catch((error) => {
  console.error(['ImpactPlacementError', 'RouteRedirectError'].includes(error.name) ? `${error.name}: ${error.message}` : error.message);
  process.exitCode = 1;
});
