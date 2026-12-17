import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {verifyVideo} from '../scripts/verify-video.mjs';

test('decoded MP4 is checked for frame count and changes in screen order', async t => {
  const dir=await mkdtemp(join(tmpdir(),'low-poly-decode-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'scene.mp4');
  const bytes=Buffer.concat([0,0,255,255,255].map(n=>Buffer.alloc(72*46,n)));
  try {
    execFileSync(process.env.LOW_POLY_FFMPEG || 'ffmpeg', ['-v','error','-f','rawvideo',
      '-pix_fmt','gray','-s','72x46','-r','24','-i','pipe:0','-pix_fmt','yuv420p','-c:v','libx264',file],{input:bytes});
  } catch(error) {
    if (error.code==='ENOENT') return t.skip('FFmpeg indisponível');
    throw error;
  }
  const report=await verifyVideo(file,{frames:5, first:8});
  assert.equal(report.decoded_frames,5);
  assert.equal(report.visual_inspected,false);
  assert.deepEqual(report.largest_changes[0].screen_frames,[9,10]);
  assert.deepEqual(report.longest_identical_grid,{first_frame:10,last_frame:12,frames:3});
  for(const frames of [4,6]) await assert.rejects(verifyVideo(file,{frames}),/MP4 inválido/);
  await writeFile(file,'broken');
  await assert.rejects(verifyVideo(file,{frames:5}));
});
