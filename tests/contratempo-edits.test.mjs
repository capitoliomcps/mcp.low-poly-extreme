import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {engine} from '../scripts/node-scene.mjs';
import {dependencies} from '../scripts/timeline-render.mjs';
import {createClayPreview} from '../web/depth.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const spec = JSON.parse(execFileSync(process.env.LOW_POLY_PYTHON || 'python3',
  ['-B','tests/test_contratempo_take.py'], {cwd:root,env:{...process.env,PYTHONPATH:root}}));
const {edits,seed,width,height,fps,frames} = JSON.parse(readFileSync(new URL('./fixtures/contratempo-edits.json',import.meta.url)));
const cameras = rows => rows.flatMap(({first,last,camera_id,lens})=>{
  assert.equal(spec.cameras.find(c=>c.id===camera_id).lens,lens);
  return Array.from({length:last-first+1},(_,i)=>({frame:first+i,camera_id,lens}));
});

test('A and B share every world instant and only the middle 36 images require new angles',()=>{
  assert.deepEqual([spec.seed,spec.width,spec.height,spec.animation.fps,spec.animation.frames],[seed,width,height,fps,frames]);
  const keys=dependencies('<script id="scene-spec" type="application/json">'+JSON.stringify(spec)+'</script>','test');
  const a=cameras(edits.A), b=cameras(edits.B);
  assert.equal(a.length,336);
  assert.equal(b.length,336);
  for (let i=0;i<336;i++) {
    const q=i+1;
    assert.equal(a[i].frame,q);
    assert.equal(b[i].frame,q);
    const samples=[a[i],b[i]].flatMap(c=>['color','clay'].map(m=>keys(c.camera_id,q,m)));
    assert.equal(new Set(samples.map(x=>x.state)).size,1);
    assert.equal(new Set(samples.map(x=>x.image)).size,q>=37 && q<=72 ? 4 : 2);
  }
  assert.deepEqual([a[36].camera_id,b[36].camera_id,a[72].camera_id,b[72].camera_id],
    ['espectador','maos','interrupcao','interrupcao']);
});

test('native clay replaces materials and restores the saved lighting, joints and view even on interruption',async ()=>{
  const api=await engine();
  await api.preloadRiders(spec);
  const view=api.buildScene(spec);
  const clay=createClayPreview(view.scene);
  const meshes=[], lights=[], bones=[];
  view.scene.traverse(n=>{
    if(n.isMesh) meshes.push([n,n.material]);
    if(n.isLight) lights.push([n,n.color.clone()]);
    if(n.isBone) bones.push(n);
  });
  assert.equal(bones.length,130);
  assert.ok(meshes.length && lights.length);
  const matrices=()=>{
    view.scene.updateMatrixWorld(true);
    return bones.flatMap(b=>b.matrixWorld.toArray());
  };
  try {
    for(const {frame,camera_id,lens} of cameras(edits.B).filter(x=>[36,37,72,73,145,179,218,229,265,336].includes(x.frame))) {
      view.draw(frame,'camera:'+camera_id);
      const pose=view.getCameraPose(), before=matrices();
      assert.equal(pose.lens,lens);
      assert.throws(()=>view.renderClay(()=>clay.render(()=>{
        assert.ok(meshes.every(([n,m])=>n.material!==m));
        assert.ok(meshes.some(([n])=>n.material.roughness===.94));
        throw Error('stop render');
      })),/stop render/);
      for (const [n,m] of meshes) assert.equal(n.material,m);
      for (const [n,c] of lights) assert.ok(n.color.equals(c));
      assert.deepEqual(view.getCameraPose(),pose);
      assert.deepEqual(matrices(),before);
    }
  } finally { clay.dispose(); }
});
