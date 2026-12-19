import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {verifyVideo, verifyMovingDetail, verifyVisualOrder} from '../scripts/verify-video.mjs';

test('small detail requires two matches above local compression noise',()=>{
  const stats=(...values)=>values.map((v,i)=>`n:${i+1} mse_avg:${v} psnr_avg:50\n`).join('');
  const details=[];
  verifyVisualOrder(stats(.01,.01,.81,.01),stats(.01,.81,.01),stats(.01,.01,.81),4,details);
  assert.deepEqual(details,[{index:1,keep:0},{index:2,keep:1}]);
  function pair(first,last,contrast=60,count=16) {
    const bytes=Buffer.alloc(2*2*8*8,80);
    for(let i=0;i<count;i++) {
      const p=16*Math.floor(i/4)+i%4;
      bytes[128+p]+=contrast;
      bytes[p+8]+=first;
      bytes[128+p+8]+=last;
    }
    return bytes;
  }
  const check=(bytes,candidate=details[0])=>verifyMovingDetail(bytes,8,8,candidate);
  check(pair(1,58)); // Real motion with noise.
  check(pair(2,30)); // Ambiguous second observation.
  check(pair(0,0,0)); // Hold.
  check(pair(0,0,6)); // Very low contrast.
  check(pair(0,0,60,1)); // Isolated pixel.
  assert.throws(()=>check(pair(1,3)),/repetição de detalhe entre Q2 e Q3/);
  assert.throws(()=>check(pair(59,58),details[1]),/repetição de detalhe entre Q3 e Q4/);
  assert.throws(()=>check(pair(0,0).subarray(1)),/incompleta/);
});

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
