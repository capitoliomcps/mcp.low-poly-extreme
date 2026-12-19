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

// Decode in display order and require the exact time base, including the last
// frame's duration. A frame count alone misses a repeated PTS or a shifted edit.
export async function verifyTimeline(file, {frames, width, height, fps, audio = false}) {
  const {stdout} = await run(process.env.LOW_POLY_FFPROBE || 'ffprobe', [
    '-v','error','-show_entries',
    'stream=codec_type,width,height,time_base,avg_frame_rate,duration_ts:frame=media_type,best_effort_timestamp',
    '-of','json',file,
  ], {maxBuffer: 4*1024*1024});
  const probe = JSON.parse(stdout);
  const [stream,track] = probe.streams;
  if (audio && track?.codec_type !== 'audio') throw Error('Áudio ausente na montagem.');
  const video = probe.frames.filter(f=>f.media_type==='video');
  const [num,den] = stream.time_base.split('/').map(Number);
  const [rate,unit] = stream.avg_frame_rate.split('/').map(Number);
  const ticks = den / (fps*num);
  if (probe.streams.length !== (audio ? 2 : 1) || stream.width !== width || stream.height !== height ||
      rate !== unit*fps || !Number.isSafeInteger(ticks) || ticks < 1 ||
      stream.duration_ts !== ticks*frames || video.length !== frames ||
      video.some((f,i) => f.best_effort_timestamp !== ticks*i))
    throw Error('MP4 divergente em formato, duração ou ordem temporal.');
  return {...await verifyVideo(file,{frames}), ...stream, ticks_per_frame:ticks};
}

// Compare decoded samples with both neighbouring originals as well as their
// own. Two decisive matches can indicate a swap or a duplicate. A tie on
// either side, as during a freeze or ambiguous compression, is inconclusive.
export function verifyVisualOrder(stats, forward, backward, frames, details = []) {
  function parse(text, count) {
    const rows = [...text.matchAll(/n:(\d+) .*?mse_avg:([\d.]+) .*?psnr_avg:([\d.]+|inf)/g)];
    if (rows.length !== count || rows.some(([,n,m,p],i) =>
      +n !== i+1 || !Number.isFinite(+m) || !(p === 'inf' || Number.isFinite(+p))))
      throw Error('Comparação de quadros incompleta.');
    return rows.map(([,n,m,p])=>({mse:+m,db:p==='inf'?null:+p}));
  }
  const own=parse(stats,frames), next=parse(forward,frames-1), previous=parse(backward,frames-1);
  const better=(a,b)=>a.mse > Math.max(b.mse*2,b.mse+1);
  for (let i=0;i<frames-1;i++) {
    if (better(own[i],next[i]) && better(own[i+1],previous[i]))
      throw Error(`Ordem visual divergente entre Q${i+1} e Q${i+2}.`);
    if ((better(own[i],next[i]) && better(previous[i],own[i+1])) ||
        (better(own[i+1],previous[i]) && better(next[i],own[i])))
      throw Error(`Ordem visual divergente por repetição entre Q${i+1} e Q${i+2}.`);
    // A small moving subject may contribute less than one MSE unit to
    // the whole image. Relative preference alone is only a reason to look.
    if (next[i].mse > 2*own[i].mse && own[i+1].mse > 2*previous[i].mse)
      details.push({index:i, keep:0});
    if (own[i].mse > 2*next[i].mse && previous[i].mse > 2*own[i+1].mse)
      details.push({index:i, keep:1});
  }
  return own.map(row=>row.db);
}

// Two rows of frames, each with reference luma on the left and decoded
// luma on the right. Measure noise only where the originals visibly differ.
export function verifyMovingDetail(bytes, width, height, {index,keep}) {
  const stride=2*width, frame=stride*height;
  if (bytes.length!==2*frame) throw Error('Comparação de detalhe incompleta.');
  let support=0, signal=0, first=0, last=0;
  for (let row=0; row<frame; row+=stride) {
    for (let p=row; p<row+width; p++) {
      const delta=bytes[p]-bytes[p+frame];
      if (Math.abs(delta)<24) continue;
      const expected=bytes[p+keep*frame];
      signal+=delta*delta;
      first+=(bytes[p+width]-expected)**2;
      last+=(bytes[p+width+frame]-expected)**2;
      support++;
    }
  }
  // Require at least a 4x4 patch's worth of contrast, with both decoded
  // samples within a quarter of that contrast in RMS of the same original.
  if (support>=16 && 16*Math.max(first,last)<signal)
    throw Error(`Ordem visual divergente por repetição de detalhe entre Q${index+1} e Q${index+2}.`);
}
