import { composite } from "../web/transition.js";
import { execFile, spawn } from "node:child_process";
import { readFile, access, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright";

const run = promisify(execFile);
let progressFile;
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
  const options = { headless: true, args: chromiumFlags };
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

function outputArgs(staging) {
  return ["-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", join(staging, "scene.mp4")];
}

// Send only one PNG at a time. The write callback provides backpressure even
// when the encoder is slower than the browser. Never publish a partial movie.
async function streamVideo(page, staging, { frames, fps, width, height }) {
  const ff = spawn(process.env.LOW_POLY_FFMPEG || "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "image2pipe",
    "-framerate", String(fps), "-vcodec", "png", "-i", "pipe:0", ...outputArgs(staging),
  ], { stdio: ["pipe", "ignore", "pipe"] });
  let log = "", failure;
  ff.stderr.on("data", chunk => { log = (log + chunk).slice(-2000); });
  ff.on("error", error => { failure = error; });
  ff.stdin.on("error", error => { failure ??= error; });
  const closed = new Promise(resolve => ff.once("close", resolve));
  try {
    for (let frame = 1; frame <= frames; frame++) {
      if (failure) throw failure;
      const png = await page.evaluate(async ({frame, width, height}) => {
        await window.lowPolyDrawFrame(frame);
        const canvas = document.querySelector("#viewport");
        if (canvas.width !== width || canvas.height !== height) throw Error("Dimensão do canvas incompatível.");
        const url = canvas.toDataURL("image/png");
        if (!url.startsWith("data:image/png;base64,")) throw Error("Falha ao capturar o canvas.");
        return url.slice(22);
      }, { frame, width, height });
      const bytes = Buffer.from(png, "base64");
      if (frame === 1) {
        const inspection = await page.evaluate(() => window.lowPolyInspectFrame?.() ?? null);
        await writeFile(join(staging, "preview.png"), bytes);
        await writeFile(join(staging, "inspection.json"), JSON.stringify(inspection));
      }
      await new Promise((resolve, reject) => ff.stdin.write(bytes, err => err ? reject(err) : resolve()));
      await progress({phase: "rendering", frame, total_frames: frames, percent: 90 * frame / frames});
    }
    ff.stdin.end();
    await progress({ phase: "encoding", frame: frames, total_frames: frames, percent: 95 });
    if (await closed !== 0 || failure) throw failure ?? Error("Falha de codificação.");
  } catch (error) {
    ff.stdin.destroy();
    if (ff.exitCode === null) ff.kill();
    await closed;
    if (failure?.code === "ENOENT") throw Error("FFmpeg indisponível. Instale-o ou configure LOW_POLY_FFMPEG.");
    throw Error("Falha na exportação em fluxo: " + (log.trim() || error.message));
  }
}

async function capture(input, staging, video, selectedFrame, mode, clip = null, stream = false) {
  const browser = await startBrowser();
  try {
    const context = await browser.newContext({ deviceScaleFactor: 1, offline: true });
    await context.route(/^https?:/i, (request) => request.abort());
    const page = await context.newPage();
    const url = pathToFileURL(resolve(input));
    url.hash = "capture";
    await page.goto(url.href, { waitUntil: "load" });
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    const metadata = await page.evaluate(() => {
      if (window.lowPolyError) throw new Error(window.lowPolyError);
      return window.lowPolyMetadata;
    });
    validateMetadata(metadata, video);
    if (selectedFrame > metadata.frames) throw new Error('Escolha um quadro existente na cena.');
    if (video && selectedFrame !== 1) throw new Error('O vídeo completo usa o quadro 1; exporte outro quadro separadamente.');
    await page.evaluate(value => {
      if (typeof window.lowPolySetViewMode === 'function') window.lowPolySetViewMode(value);
      else if (value !== 'color') throw new Error('Reconstrua o visualizador para inspecionar em Clay.');
    }, mode);

    await page.setViewportSize({ width: metadata.width, height: metadata.height });
    if (stream) {
      await streamVideo(page, staging, metadata);
      return metadata;
    }
    const viewport = page.locator("#viewport");
    const lastFrame = clip?.last ?? (video ? metadata.frames : selectedFrame);
    const first = clip?.first ?? (video ? 1 : selectedFrame);
    if (lastFrame > metadata.frames || first < 1 || first > lastFrame) throw Error('Trecho inválido.');
    if (clip?.transition_frames) await page.evaluate("window.mixFrames = "+composite.toString());
    let inspection;
    for (let frame = first; frame <= lastFrame; frame++) {
      await page.evaluate((number) => window.lowPolyDrawFrame(number), frame);
      if (frame === (video ? 1 : selectedFrame)) inspection = await page.evaluate(() =>
        typeof window.lowPolyInspectFrame === 'function' ? window.lowPolyInspectFrame() : null);
      const file = video ? "frame-" + String(clip ? clip.offset + frame - first + 1 : frame).padStart(6, "0") + ".png" : "preview.png";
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
      await progress({ phase: 'rendering', frame, total_frames: metadata.frames, percent: video ? 90 * frame / metadata.frames : 90 });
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
      ...outputArgs(staging),
    ]);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("FFmpeg indisponível. Instale-o ou configure LOW_POLY_FFMPEG.");
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: { transport: {type:"string", default: process.env.LOW_POLY_RENDER_TRANSPORT || "stream"}, shots: {type:"boolean"}, sequence: {type:"string"}, input: { type: "string" }, out: { type: "string" }, video: { type: "boolean" }, frame: { type: 'string', default: '1' }, mode: { type: 'string', default: 'color' }, progress: { type: 'string' } },
  });
  if ((!values.sequence && !values.input) || !values.out) {
    throw new Error("Uso: node scripts/render.mjs --input scene.html --out DIRETÓRIO [--video] [--transport stream|disk]");
  }
  if (values.video && !values.sequence && !["disk","stream"].includes(values.transport)) throw Error("Transporte inválido. Use disk ou stream.");
  const frame = Number(values.frame);
  if (!Number.isSafeInteger(frame) || frame < 1 || !['color', 'clay'].includes(values.mode)) throw new Error('Quadro ou modo de prévia inválido.');
  progressFile = values.progress;

  await mkdir(values.out, { recursive: true });
  const staging = await mkdtemp(join(values.out, ".low-poly-frames-"));
  try {
    if (values.sequence) {
      const clips = JSON.parse(await readFile(values.sequence, "utf8"));
      let offset = 0, meta;
      for (const [index,clip] of clips.entries()) {
        offset -= clip.transition_frames ?? 0;
        const shotDir = values.shots ? await mkdtemp(join(staging,"shot-")) : undefined;
        meta = await capture(clip.input, staging, true, 1, values.mode, {...clip, offset, shotDir});
        if (shotDir) {
          await encode(shotDir,meta);
          await rename(join(shotDir,"scene.mp4"),join(values.out,"shot-"+String(index+1).padStart(3,"0")+".mp4"));
          await rm(shotDir,{recursive:true});
        }
        offset += clip.last - clip.first + 1;
      }
      await encode(staging, meta);
      await rename(join(staging,"scene.mp4"),join(values.out,"scene.mp4"));
      return;
    }
    const stream = values.video && values.transport === "stream";
    const metadata = await capture(values.input, staging, values.video, frame, values.mode, null, stream);
    if (values.video) {
      if (!stream) {
        await progress({ phase: 'encoding', frame: metadata.frames, total_frames: metadata.frames, percent: 95 });
        await encode(staging, metadata);
      }
      await rename(join(staging, "scene.mp4"), join(values.out, "scene.mp4"));
    }
    await rename(join(staging, "preview.png"), join(values.out, "preview.png"));
    await rename(join(staging, "inspection.json"), join(values.out, "inspection.json"));
    await progress({ phase: 'completed', frame: values.video ? metadata.frames : frame, total_frames: metadata.frames, percent: 100 });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
