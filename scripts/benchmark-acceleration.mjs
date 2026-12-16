// Alternate order on the same baked input. Never time a fallback as hardware.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const run = promisify(execFile);
const [input, repetitions='5', mode='color'] = process.argv.slice(2);
if (!input || !/^[1-9]\d?$/.test(repetitions)) throw Error('Use scene.html [pares] [modo]');
const render = fileURLToPath(new URL('./render.mjs',import.meta.url));
const configs = [['swiftshader','libx264'],['metal','libx264'],['metal','videotoolbox']];
const results = [];
for (let n=0; n<Number(repetitions); n++) {
  const root = await mkdtemp(join(tmpdir(),'extreme-gpu-'));
  try {
    for (const [backend,encoder] of n%2 ? [...configs].reverse() : configs) {
      const out = join(root,backend+'-'+encoder);
      const report = join(out,'profile.json');
      const begin = performance.now();
      await run(process.execPath,[render,'--input',input,'--out',out,'--video','--transport','stream',
        '--backend',backend,'--encoder',encoder,'--report',report,'--mode',mode]);
      const elapsed_ms = performance.now()-begin;
      const profile = JSON.parse(await readFile(report));
      if (profile.failures.length || !(backend==='metal' ? /ANGLE Metal/i : /swiftshader/i).test(profile.renderer))
        throw Error(JSON.stringify(profile));
      const path = join(out,'scene.mp4');
      const {stdout} = await run(process.env.LOW_POLY_FFPROBE || 'ffprobe',['-v','error','-count_frames',
        '-show_entries','stream=width,height,nb_read_frames','-of','json',path]);
      const [stream] = JSON.parse(stdout).streams;
      const {width,height,frames} = profile.metadata;
      if (Number(stream.nb_read_frames)!==frames || stream.width!==width || stream.height!==height)
        throw Error('Vídeo incompleto');
      results.push({...profile,n,elapsed_ms,bytes:(await stat(path)).size});
    }
    for (const [backend,encoder] of configs.slice(1)) {
      const {stderr} = await run(process.env.LOW_POLY_FFMPEG || 'ffmpeg',['-nostats',
        '-i',join(root,'metal-libx264','scene.mp4'),
        '-i',join(root,encoder==='libx264'?'swiftshader-libx264':'metal-videotoolbox','scene.mp4'),
        '-lavfi','ssim','-f','null','-']);
      const row = results.find(r=>r.n===n && r.backend===backend && r.encoder===encoder);
      row.ssim = Number(stderr.match(/All:([\d.]+)/)?.[1]);
      if (!Number.isFinite(row.ssim)) throw Error('SSIM indisponível');
    }
  } finally { await rm(root,{recursive:true,force:true}); }
}
const summary = configs.map(([backend,encoder])=>{
  const rows = results.filter(r=>r.backend===backend && r.encoder===encoder);
  const times = rows.map(r=>r.elapsed_ms).sort((a,b)=>a-b);
  return {backend,encoder,median_ms:(times[Math.floor((times.length-1)/2)]+times[Math.floor(times.length/2)])/2,
    min_ssim:rows[0].ssim===undefined ? undefined : Math.min(...rows.map(r=>r.ssim))};
});
console.log(JSON.stringify({summary,results},null,2));
