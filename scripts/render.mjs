import { verifyVideo } from './verify-video.mjs';
import { composite } from "../web/transition.js";
import { execFile, spawn } from "node:child_process";
import { readFile, access, copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright";
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const run = promisify(execFile);
async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

let progressFile, attempt;
const sha = data => createHash('sha256').update(data).digest('hex');
const now = () => performance.now();
async function progress(value) {
  if (!progressFile) return;
  const pending = progressFile + '.tmp';
  await writeFile(pending, JSON.stringify(value));
  await rename(pending, progressFile);
}
const chromiumFlags = [
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage",
];

async function startBrowser() {
  const options = { headless: true, args: attempt.backend === "metal" ? ["--use-angle=metal","--enable-gpu","--disable-dev-shm-usage"] : chromiumFlags };
  if (process.env.LOW_POLY_CHROMIUM_PATH) {
    return chromium.launch({ ...options, executablePath: process.env.LOW_POLY_CHROMIUM_PATH });
  }

  try {
    return await chromium.launch(options);
  } catch (error) {
    if (!error.message.includes("Executable doesn't exist")) throw error;
    const alternatives = process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/chromium", "/usr/bin/google-chrome"];
    for (const executablePath of alternatives) {
      try {
        await access(executablePath);
      } catch {
        continue;
      }
      return chromium.launch({ ...options, executablePath });
    }
    throw new Error("Chromium indisponível. Instale com npx playwright install chromium ou configure LOW_POLY_CHROMIUM_PATH.");
  }
}

function validateMetadata({ width, height, frames, fps }, video) {
  if (![width, height, frames, fps].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("A cena tem dimensões ou uma duração inválida.");
  }
  if (video && (width % 2 || height % 2)) {
    throw new Error("A largura e a altura precisam ser pares para exportar MP4.");
  }
}

function outputArgs(staging, fps) {
  const codec = attempt.encoder === 'videotoolbox'
    ? ['-c:v','h264_videotoolbox','-allow_sw','0','-q:v','75']
    : ['-c:v','libx264','-preset','fast','-crf','16'];
  // A 1 kHz movie header rounds some 24 fps trims down (e.g. five frames).
  return [...codec, "-pix_fmt", "yuv420p", "-movie_timescale", String(1000*fps),
    "-movflags", "+faststart", join(staging, "scene.mp4")];
}

// Send only one PNG at a time. The write callback provides backpressure even
// when the encoder is slower than the browser. Never publish a partial movie.
async function streamVideo(page, staging, { first, frames, fps, width, height }) {
  const ff = spawn(process.env.LOW_POLY_FFMPEG || "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "image2pipe",
    "-framerate", String(fps), "-vcodec", "png", "-i", "pipe:0", ...outputArgs(staging, fps),
  ], { stdio: ["pipe", "ignore", "pipe"] });
  let log = "", failure;
  ff.stderr.on("data", chunk => { log = (log + chunk).slice(-2000); });
  ff.on("error", error => { failure = error; });
  ff.stdin.on("error", error => { failure ??= error; });
  const closed = new Promise(resolve => ff.once("close", resolve));
  try {
    for (let frame = first; frame < first + frames; frame++) {
      if (failure) throw failure;
      const t = now();
      const result = await page.evaluate(async ({frame, width, height}) => {
        const begin = performance.now();
        await window.lowPolyDrawFrame(frame);
        const draw = performance.now() - begin;
        const canvas = document.querySelector("#viewport");
        if (canvas.width !== width || canvas.height !== height) throw Error("Dimensão do canvas incompatível.");
        const url = canvas.toDataURL("image/png");
        if (!url.startsWith("data:image/png;base64,")) throw Error("Falha ao capturar o canvas.");
        if (canvas.getContext('webgl2')?.isContextLost()) throw Error('Contexto WebGL perdido.');
        return {png:url.slice(22), draw, timings:window.lowPolyTiming};
      }, { frame, width, height });
      const bytes = Buffer.from(result.png, "base64");
      const captured = now();
      attempt.draw_ms += result.draw;
      attempt.eval_ms += result.timings?.evaluation ?? 0;
      attempt.transfer_ms += captured - t - result.draw;
      attempt.pipe_bytes += bytes.length;
      if (frame === first) {
        const inspection = await page.evaluate(() => window.lowPolyInspectFrame?.() ?? null);
        await writeFile(join(staging, "preview.png"), bytes);
        await writeFile(join(staging, "inspection.json"), JSON.stringify(inspection));
      }
      await new Promise((resolve, reject) => ff.stdin.write(bytes, err => err ? reject(err) : resolve()));
      attempt.write_ms += now() - captured;
      attempt.frame_ms.push(now() - t);
      await progress({phase: "rendering", frame:frame-first+1, total_frames: frames, percent: 90 * (frame-first+1) / frames});
    }
    const drain = now();
    ff.stdin.end();
    await progress({ phase: "encoding", frame: frames, total_frames: frames, percent: 95 });
    if (await closed !== 0 || failure) throw failure ?? Error("Falha de codificação.");
    attempt.drain_ms = now() - drain;
  } catch (error) {
    ff.stdin.destroy();
    if (ff.exitCode === null) ff.kill();
    await closed;
    if (failure?.code === "ENOENT") throw Error("FFmpeg indisponível. Instale-o ou configure LOW_POLY_FFMPEG.");
    throw Error("Falha na exportação em fluxo: " + (log.trim() || error.message));
  }
}

async function capture(input, staging, video, selectedFrame, mode, clip = null, stream = false) {
  const begin = now();
  if (process.platform !== 'darwin' && (attempt.backend === 'metal' || attempt.encoder === 'videotoolbox'))
    throw Error('Aceleração Apple requer macOS.');
  const browser = await startBrowser();
  try {
    const context = await browser.newContext({ deviceScaleFactor: 1, offline: true });
    await context.route(/^https?:/i, (request) => request.abort());
    const page = await context.newPage();
    attempt.browser = browser.version();
    if (['ids','regions'].includes(mode)) await page.addInitScript(() => {window.lowPolyMask = true;});
    const url = pathToFileURL(resolve(input));
    url.hash = "capture";
    await page.goto(url.href, { waitUntil: "load" });
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    const metadata = await page.evaluate(() => {
      if (window.lowPolyError) throw new Error(window.lowPolyError);
      return window.lowPolyMetadata;
    });
    validateMetadata(metadata, video);
    attempt.renderer = await page.evaluate(() => {
      const gl = document.querySelector('#viewport').getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_debug_renderer_info');
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown';
    });
    if (attempt.backend === 'metal' && !/ANGLE Metal Renderer/i.test(attempt.renderer))
      throw Error('Metal indisponível. WebGL reportou ' + attempt.renderer);
    if (!clip && video) {
      const available = metadata.frames;
      metadata.first = attempt.first;
      metadata.frames = attempt.count ?? metadata.frames - metadata.first + 1;
      if (metadata.frames < 1 || metadata.first + metadata.frames - 1 > available)
        throw Error('Intervalo fora da cena.');
    }
    attempt.metadata = metadata;
    if (selectedFrame > metadata.frames) throw new Error('Escolha um quadro existente na cena.');
    if (video && selectedFrame !== 1) throw new Error('O vídeo completo usa o quadro 1; exporte outro quadro separadamente.');
    await page.evaluate(value => {
      if (typeof window.lowPolySetViewMode === 'function') window.lowPolySetViewMode(value);
      else if (value !== 'color') throw new Error('Reconstrua o visualizador para inspecionar em Clay.');
    }, mode);

    await page.setViewportSize({ width: metadata.width, height: metadata.height });
    attempt.open_ms = now() - begin;
    if (stream) {
      await streamVideo(page, staging, metadata);
      return metadata;
    }
    const viewport = page.locator("#viewport");
    const lastFrame = clip?.last ?? (video ? metadata.first + metadata.frames - 1 : selectedFrame);
    const first = clip?.first ?? (video ? metadata.first : selectedFrame);
    if ((clip && lastFrame > metadata.frames) || first < 1 || first > lastFrame) throw Error('Trecho inválido.');
    if (clip?.transition_frames) await page.evaluate("window.mixFrames = "+composite.toString());
    let inspection;
    for (let frame = first; frame <= lastFrame; frame++) {
      const frameStart = now();
      await page.evaluate(async number => {
        await window.lowPolyDrawFrame(number);
        if (document.querySelector('#viewport').getContext('webgl2')?.isContextLost())
          throw Error('Contexto WebGL perdido.');
      },frame);
      if (frame === first) inspection = await page.evaluate(() =>
        typeof window.lowPolyInspectFrame === 'function' ? window.lowPolyInspectFrame() : null);
      const file = video ? "frame-" + String(clip ? clip.offset + frame - first + 1 : frame-first+1).padStart(6, "0") + ".png" : "preview.png";
      const path = join(staging,file);
      const shotPath = clip?.shotDir && join(clip.shotDir,"frame-"+String(frame-first+1).padStart(6,"0")+".png");
      if (clip && frame-first < clip.transition_frames) {
        const outgoing = await readFile(path,"base64");
        const incoming = (await viewport.screenshot({path:shotPath || undefined,animations:"disabled"})).toString("base64");
        const png = await page.evaluate(async ({outgoing,incoming,step,clip}) => {
          async function image(src) {
            const img = new Image();
            img.src = "data:image/png;base64,"+src;
            await img.decode();
            return img;
          }
          const [a,b] = await Promise.all([image(outgoing),image(incoming)]);
          const canvas = document.createElement("canvas");
          canvas.width = a.width;
          canvas.height = a.height;
          window.mixFrames(canvas.getContext("2d"),a,b,clip.transition,step,clip.transition_frames);
          return canvas.toDataURL().split(",")[1];
        }, {outgoing,incoming,step:frame-first,clip});
        await writeFile(path,png,"base64");
      } else {
        await viewport.screenshot({ path, animations: "disabled" });
        if (shotPath) await copyFile(path,shotPath);
      }
      if (!clip && video) attempt.frame_ms.push(now()-frameStart);
      await progress({ phase: 'rendering', frame:frame-first+1, total_frames: metadata.frames, percent: video ? 90 * (frame-first+1) / metadata.frames : 90 });
    }
    if (clip) return metadata;
    if (video) await copyFile(join(staging, "frame-000001.png"), join(staging, "preview.png"));
    await writeFile(join(staging, "inspection.json"), JSON.stringify(inspection));
    return metadata;
  } finally {
    await browser.close();
  }
}

async function encode(staging, { fps }) {
  const ffmpeg = process.env.LOW_POLY_FFMPEG || "ffmpeg";
  try {
    await run(ffmpeg, [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-framerate", String(fps), "-start_number", "1", "-i", join(staging, "frame-%06d.png"),
      ...outputArgs(staging, fps),
    ]);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("FFmpeg indisponível. Instale-o ou configure LOW_POLY_FFMPEG.");
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      backend: {type:'string'}, encoder: {type:'string'}, report: {type:'string'},
      start: {type:'string'}, frames: {type:'string'}, cache: {type:'string'},
      transport: {type:"string", default: process.env.LOW_POLY_RENDER_TRANSPORT || "stream"}, shots: {type:"boolean"}, sequence: {type:"string"}, input: { type: "string" }, out: { type: "string" }, video: { type: "boolean" }, frame: { type: 'string', default: '1' }, mode: { type: 'string', default: 'color' }, progress: { type: 'string' } },
  });
  if ((!values.sequence && !values.input) || !values.out) {
    throw new Error("Uso: node scripts/render.mjs --input scene.html --out DIRETÓRIO [--video] [--transport stream|disk]");
  }
  if (values.video && !values.sequence && !["disk","stream"].includes(values.transport)) throw Error("Transporte inválido. Use disk ou stream.");
  const frame = Number(values.frame);
  if (!Number.isSafeInteger(frame) || frame < 1 || !['color','clay','ids','regions','wire','clean'].includes(values.mode)) throw new Error('Quadro ou modo de prévia inválido.');
  progressFile = values.progress;
  const single = !values.sequence;
  const video = single && Boolean(values.video);
  if (!video && (values.start !== undefined || values.frames !== undefined || values.encoder !== undefined)) throw Error('Intervalo e codificador exigem vídeo de uma cena.');
  if (!single && (values.cache || values.backend || values.report || !['color','clay'].includes(values.mode)))
    throw Error('Montagem usa o renderizador de referência.');
  const backend = values.backend ?? (video && process.env.LOW_POLY_RENDER_BACKEND || 'swiftshader');
  const encoder = values.encoder ?? (video && process.env.LOW_POLY_RENDER_ENCODER || 'libx264');
  const first = Number(values.start ?? 1), count = values.frames === undefined ? undefined : Number(values.frames);
  if (![first,count ?? 1].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Intervalo inválido.');
  if (!['metal','swiftshader'].includes(backend) || !['libx264','videotoolbox'].includes(encoder)) throw Error('Backend ou codificador inválido.');
  const requested = {backend, encoder, first, count, frame, mode:values.mode, transport:values.transport, video};
  attempt = {...requested};
  if (single) return renderSingle(values, requested);

  await mkdir(values.out, { recursive: true });
  const staging = await mkdtemp(join(values.out, ".low-poly-frames-"));
  try {
    const shots = [];
    const clips = JSON.parse(await readFile(values.sequence, "utf8"));
    if (clips.schema === 'timeline/1') {
      const {renderTimeline} = await import('./timeline-render.mjs');
      return await renderTimeline(clips, values.out, values.mode, values.shots, progressFile, startBrowser, progress);
    }
    let offset = 0, meta;
    for (const [index,clip] of clips.entries()) {
      offset -= clip.transition_frames ?? 0;
      const shotDir = values.shots ? await mkdtemp(join(staging,"shot-")) : undefined;
      meta = await capture(clip.input, staging, true, 1, values.mode, {...clip, offset, shotDir});
      if (shotDir) {
        await encode(shotDir,meta);
        await verifyVideo(join(shotDir,'scene.mp4'), {frames:clip.last - clip.first + 1});
        const name = "shot-"+String(index+1).padStart(3,"0")+".mp4";
        await rename(join(shotDir,"scene.mp4"),join(staging,name));
        shots.push(name);
        await rm(shotDir,{recursive:true});
      }
      offset += clip.last - clip.first + 1;
    }
    await encode(staging, meta);
    await verifyVideo(join(staging,'scene.mp4'), {frames:offset});
    for (const name of shots) await rename(join(staging,name),join(values.out,name));
    await rename(join(staging,"scene.mp4"),join(values.out,"scene.mp4"));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// Cache only successful renders. The self-contained HTML covers camera, effects,
// editorial clock, baked tracks and the bundled viewer. Verify each cached file.
async function cachePath(values, requested) {
  if (!values.cache) return;
  const source = await fileDigest(values.input);
  const engine = sha(Buffer.concat(await Promise.all([
    readFile(fileURLToPath(import.meta.url)), readFile(new URL('./verify-video.mjs', import.meta.url)),
  ])));
  const tools = [process.env.LOW_POLY_CHROMIUM_PATH,process.env.LOW_POLY_FFMPEG,process.platform,process.arch];
  return join(values.cache, sha(JSON.stringify({source,engine,requested,tools})));
}

async function reuse(path, staging, names) {
  if (!path) return false;
  try {
    const saved = JSON.parse(await readFile(join(path,'manifest.json'),'utf8'));
    for (const name of names) {
      await copyFile(join(path,name),join(staging,name));
      if (await fileDigest(join(staging,name)) !== saved.files[name]) throw Error('Cache inválido');
    }
    if (!Array.isArray(saved.profile?.frame_ms) || !saved.profile.metadata) throw Error('Perfil ausente');
    if (names.includes('scene.mp4')) {
      const {verification, metadata} = saved.profile;
      if (!verification || verification.decoded_frames !== metadata.frames ||
          verification.first_frame !== metadata.first) throw Error('Verificação do vídeo ausente ou inconsistente.');
    }
    Object.assign(attempt,saved.profile,{cached:true});
    return true;
  } catch {
    for (const name of names) await rm(join(staging,name),{force:true});
    return false;
  }
}

async function saveCache(path, staging, names) {
  await mkdir(path,{recursive:true});
  const files = {};
  for (const name of names) {
    const src = join(staging,name);
    files[name] = await fileDigest(src);
    await copyFile(src,join(path,name));
  }
  await writeFile(join(path,'manifest.json'),JSON.stringify({files,profile:attempt}));
}

async function renderSingle(values, requested) {
  const start = now();
  const {video,frame,mode} = requested;
  const stream = video && values.transport === 'stream';
  const names = ['preview.png','inspection.json',...(video ? ['scene.mp4'] : [])];
  if (values.report && (resolve(values.report) === resolve(values.input) || names.some(n => resolve(values.report) === resolve(values.out,n)))) throw Error('Destino do relatório inválido.');
  await mkdir(values.out,{recursive:true});
  const cache = await cachePath(values,requested);
  const accelerated = requested.backend === 'metal' || requested.encoder === 'videotoolbox';
  const failures = [];
  for (;;) {
    const staging = await mkdtemp(join(values.out,'.low-poly-frames-'));
    try {
      attempt = {...requested, ...(failures.length ? {backend:'swiftshader',encoder:'libx264'} : {}),
        frame_ms:[], draw_ms:0, eval_ms:0, transfer_ms:0, write_ms:0, pipe_bytes:0};
      if (failures.length || !await reuse(cache, staging, names)) {
        try {
          const meta = await capture(values.input,staging,video,frame,mode,null,stream);
          if (video && !stream) {
            await progress({phase:'encoding',frame:meta.frames,total_frames:meta.frames,percent:95});
            await encode(staging,meta);
          }
          if (video) attempt.verification = await verifyVideo(join(staging,'scene.mp4'), meta);
          for (const name of names) if (!(await stat(join(staging,name))).size) throw Error('Saída vazia.');
        } catch (error) {
          if (!accelerated || failures.length) throw error;
          failures.push(error.message);
          console.error('Reiniciando com SwiftShader e libx264. ' + error.message);
          continue;
        }
        if (cache && !failures.length) await saveCache(cache,staging,names);
      }
      const sorted = attempt.frame_ms.sort((a,b)=>a-b);
      attempt.median_ms = (sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.floor(sorted.length/2)]) / 2;
      attempt.p95_ms = sorted[Math.ceil(sorted.length*.95)-1];
      delete attempt.frame_ms;
      const report = {...attempt,requested,failures,total_ms:now()-start};
      if (values.report) await writeFile(values.report,JSON.stringify(report,null,2));
      if (accelerated) console.error(JSON.stringify(report));
      for (const name of names) await rename(join(staging,name),join(values.out,name));
      await progress({phase:'completed', frame:video ? attempt.metadata.frames : frame,
        total_frames:attempt.metadata.frames,percent:100});
      return;
    } finally {
      await rm(staging,{recursive:true,force:true});
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
