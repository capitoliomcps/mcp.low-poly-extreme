import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const WIDTH = 72, HEIGHT = 45, PIXELS = WIDTH * HEIGHT;

// Decode the actual delivery, preserving dropped/repeated frames. The small
// luma grid ranks places to look, never decides whether motion is intentional.
export async function verifyVideo(file, {frames, first = 1}) {
  const {stdout} = await run(process.env.LOW_POLY_FFMPEG || 'ffmpeg', [
    '-nostdin', '-v', 'error', '-xerror', '-i', file, '-map', '0:v:0',
    '-vf', 'scale=72:45:flags=area,format=gray', '-fps_mode', 'passthrough',
    '-frames:v', String(frames + 1), '-threads', '1', '-f', 'rawvideo', 'pipe:1',
  ], {encoding:'buffer', maxBuffer:Math.max(65536, PIXELS * (frames + 1))});
  const decoded = stdout.length / PIXELS;
  if (decoded !== frames) throw Error(`MP4 inválido. Esperados ${frames} quadros, decodificados ${decoded}.`);

  const changes = [];
  let identical = 0, longest = null;
  for (let i = 1; i < frames; i++) {
    const cells = new Uint32Array(9);
    for (let p = 0; p < PIXELS; p++) {
      const pos = i * PIXELS + p;
      const cell = Math.floor(p / (WIDTH * (HEIGHT / 3))) * 3 + Math.floor((p % WIDTH) / (WIDTH / 3));
      cells[cell] += Math.abs(stdout[pos] - stdout[pos - PIXELS]);
    }
    const peak = Math.max(...cells);
    const frame = first + i;
    if (peak === 0) {
      identical++;
      if (!longest || identical + 1 > longest.frames)
        longest = {first_frame:frame - identical, last_frame:frame, frames:identical + 1};
    } else {
      identical = 0;
      changes.push({screen_frames:[frame-1,frame], cell:cells.indexOf(peak)+1,
        mean_abs_luma_delta:+(peak * 9 / PIXELS).toFixed(3)});
    }
  }
  changes.sort((a,b)=>b.mean_abs_luma_delta-a.mean_abs_luma_delta);
  return {decoded_frames:decoded, first_frame:first, last_frame:first+frames-1,
    visual_inspected:false, luma_grid:[WIDTH,HEIGHT], longest_identical_grid:longest,
    largest_changes:changes.slice(0,3)};
}
