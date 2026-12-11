import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import { depthSettings } from '../web/depth.js';

const run = promisify(execFile);
let progressFile;
async function progress(value) {
  if (!progressFile) return;
  const pending = progressFile + '.tmp';
  await writeFile(pending, JSON.stringify(value));
  await rename(pending, progressFile);
}
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function chunk(type, data) {
  const name = Buffer.from(type), contents = Buffer.concat([name, data]);
  let crc = 0xffffffff;
  for (const byte of contents) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length); contents.copy(result, 4); result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

// PNG color type 0, big-endian unsigned samples. No gamma, palette or RGB conversion.
export function encodeDepthPNG(width, height, values, bitDepth = 16) {
  if (![width, height].every(v => Number.isSafeInteger(v) && v > 0) || ![8, 16].includes(bitDepth) || values.length !== width * height) throw new Error('Dimensões ou amostras de profundidade inválidas.');
  const stride = width * bitDepth / 8, pixels = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = values[y * width + x];
    if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error('A profundidade precisa conter inteiros de 16 bits.');
    const offset = y * (stride + 1) + 1 + x * bitDepth / 8;
    if (bitDepth === 16) pixels.writeUInt16BE(value, offset);
    else pixels[offset] = Math.round(value / 257);
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = bitDepth;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

async function browser() {
  const options = { headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] };
  if (process.env.LOW_POLY_CHROMIUM_PATH) return chromium.launch({ ...options, executablePath: process.env.LOW_POLY_CHROMIUM_PATH });
  try { return await chromium.launch(options); }
  catch (error) {
    if (!error.message.includes("Executable doesn't exist")) throw error;
    for (const executablePath of process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : ['/usr/bin/chromium', '/usr/bin/google-chrome']) {
      try { await access(executablePath); } catch { continue; }
      return chromium.launch({ ...options, executablePath });
    }
    throw new Error('Chromium indisponível. Instale com npx playwright install chromium ou configure LOW_POLY_CHROMIUM_PATH.');
  }
}

async function capture(input, staging, video, frame, patch) {
  const chrome = await browser();
  try {
    const context = await chrome.newContext({ deviceScaleFactor: 1, offline: true });
    await context.route(/^https?:/i, request => request.abort());
    const page = await context.newPage();
    const url = pathToFileURL(resolve(input)); url.hash = 'capture';
    await page.goto(url.href, { waitUntil: 'load' });
    await page.waitForFunction(() => window.lowPolyReady || window.lowPolyError);
    const metadata = await page.evaluate(() => {
      if (window.lowPolyError) throw new Error(window.lowPolyError);
      if (typeof window.lowPolyReadDepth16 !== 'function') throw new Error('Reconstrua a prévia com o motor de profundidade atual.');
      return window.lowPolyMetadata;
    });
    if (![metadata.width, metadata.height, metadata.frames, metadata.fps].every(v => Number.isSafeInteger(v) && v > 0)) throw new Error('Dimensões ou duração inválidas.');
    if (frame < 1 || frame > metadata.frames) throw new Error(`O quadro precisa estar entre 1 e ${metadata.frames}.`);
    if (video && frame !== 1) throw new Error('O vídeo completo usa --frame 1; exporte outro quadro separadamente.');
    if (video && (metadata.width % 2 || metadata.height % 2)) throw new Error('A largura e a altura precisam ser pares para MP4.');
    await page.setViewportSize({ width: metadata.width, height: metadata.height });
    await page.evaluate(settings => { window.lowPolySetDepthSettings(settings); window.lowPolySetViewMode('depth'); }, patch);
    const { values, ...depth } = await page.evaluate(number => window.lowPolyReadDepth16(number), frame);
    await writeFile(join(staging, 'depth-16.png'), encodeDepthPNG(depth.width, depth.height, values));
    await writeFile(join(staging, 'depth.png'), encodeDepthPNG(depth.width, depth.height, values, 8));
    await progress({ phase: 'rendering', frame, total_frames: metadata.frames, percent: video ? 0 : 90 });
    if (video) {
      // Screenshot captures the same depth shader at each deterministic timeline frame.
      const viewport = page.locator('#viewport');
      for (let number = 1; number <= metadata.frames; number++) {
        await page.evaluate(value => window.lowPolyDrawFrame(value), number);
        await viewport.screenshot({ path: join(staging, `frame-${String(number).padStart(6, '0')}.png`), animations: 'disabled' });
        await progress({ phase: 'rendering', frame: number, total_frames: metadata.frames, percent: 90 * number / metadata.frames });
      }
    }
    const report = { version: 'depth/1', ...depth, frame, fps: metadata.fps, frames: metadata.frames,
      preview: { file: 'depth.png', bit_depth: 8, purpose: 'Visualização derivada dos valores reais de 16 bits.' },
      data: { file: 'depth-16.png', bit_depth: 16, color_type: 'grayscale', purpose: 'Dados de profundidade linear; nenhuma gama aplicada.' },
      video: video ? { file: 'depth.mp4', bit_depth: 8, codec: 'H.264', frames: metadata.frames,
        purpose: 'Prévia comprimida; contornos podem ter antialiasing. Use o PNG de 16 bits para dados precisos.' } : null };
    await writeFile(join(staging, 'depth.json'), JSON.stringify(report, null, 2) + '\n');
    return report;
  } finally { await chrome.close(); }
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    input: { type: 'string' }, out: { type: 'string' }, video: { type: 'boolean' }, frame: { type: 'string', default: '1' },
    near: { type: 'string' }, far: { type: 'string' }, invert: { type: 'boolean' }, 'no-invert': { type: 'boolean' }, glass: { type: 'string' }, progress: { type: 'string' },
  } });
  if (!values.input || !values.out) throw new Error('Uso: node scripts/render-depth.mjs --input scene.html --out DIRETÓRIO [--video] [--frame N] [--near N --far N --invert|--no-invert --glass surface|ignore]');
  const frame = Number(values.frame);
  progressFile = values.progress;
  if (!Number.isSafeInteger(frame) || frame < 1) throw new Error('O quadro precisa ser um inteiro positivo.');
  const patch = {};
  for (const key of ['near', 'far']) if (values[key] !== undefined) patch[key] = Number(values[key]);
  for (const key of ['glass', 'invert']) if (values[key] !== undefined) patch[key] = values[key];
  if (values['no-invert']) {
    if (values.invert) throw new Error('Escolha somente --invert ou --no-invert.');
    patch.invert = false;
  }
  // Validate full settings in the viewer after merging the saved scene configuration.
  if (patch.near !== undefined && (!Number.isFinite(patch.near) || patch.near < .06 || patch.near >= 210)) throw new Error('near inválido.');
  if (patch.far !== undefined && (!Number.isFinite(patch.far) || patch.far <= .06 || patch.far > 210)) throw new Error('far inválido.');
  if (patch.near !== undefined && patch.far !== undefined) depthSettings(patch);
  await mkdir(values.out, { recursive: true });
  const staging = await mkdtemp(join(values.out, '.low-poly-depth-'));
  try {
    const report = await capture(values.input, staging, !!values.video, frame, patch);
    if (values.video) {
      await progress({ phase: 'encoding', frame: report.frames, total_frames: report.frames, percent: 95 });
      try { await run(process.env.LOW_POLY_FFMPEG || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-framerate', String(report.fps), '-start_number', '1', '-i', join(staging, 'frame-%06d.png'),
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(staging, 'depth.mp4')]); }
      catch (error) { if (error.code === 'ENOENT') throw new Error('FFmpeg indisponível. Instale-o ou configure LOW_POLY_FFMPEG.'); throw error; }
    }
    // The server publishes this directory atomically; CLI leaves previous outputs intact on capture failure.
    for (const name of ['depth-16.png', 'depth.png', 'depth.json', ...(values.video ? ['depth.mp4'] : [])]) await rename(join(staging, name), join(values.out, name));
    await progress({ phase: 'completed', frame: values.video ? report.frames : frame, total_frames: report.frames, percent: 100 });
    return report;
  } finally { await rm(staging, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main().catch(error => { console.error(error.message); process.exitCode = 1; });
