import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {engine} from '../scripts/node-scene.mjs';
import {capture} from '../scripts/capture-continuity.mjs';
const r=await engine();
for(const model of ['male','female']) test(model+' articulated fall and cuts',async t=>{
 const spec=JSON.parse(readFileSync('examples/tropeco.json'));
 const dir=mkdtempSync(join(tmpdir(),'fall-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 spec.objects[0].actor.model=model;
 const file=join(dir,'spec.json');
 writeFileSync(file,JSON.stringify(spec));
 const bake=()=>JSON.parse(execFileSync(process.execPath,['scripts/simulate-fall.mjs',file]));
 await r.preloadRiders(spec);
 const original=r.buildScene(structuredClone(spec));
 spec.fall.track=bake();
 assert.deepEqual(spec.fall.track,bake());
 const v=r.buildScene(spec);
 function pose(view,f){
   view.draw(f);
   const root=view.getSceneObject('ator');
   root.updateMatrixWorld(true);
   const a=[];
   root.traverse(b=>{if(b.isBone)a.push(...b.matrixWorld.elements)});
   assert.equal(a.length,63*16);
   return a;
 }
 function compare(a,b){
   const e=Math.max(...a.map((x,i)=>Math.abs(x-b[i])));
   assert.ok(e<1e-5,String(e));
 }
 compare(pose(original,17),pose(v,17));
 const end=pose(v,65);
 assert.ok(v.getFallState().pelvis[1]<.5);
 compare(pose(original,8),pose(v,8));
 compare(end,pose(v,65));
 for(const mode of ['motion','pose']){
   const {scene}=await capture(spec,23,'scene',mode,r);
   const next=r.buildScene(scene);
   for(const k of [1,3,15,29])compare(pose(v,mode==='motion'?22+k:23),pose(next,k));
 }
});

test('an available step can arrest a walk and return to standing',t=>{
 const dir=mkdtempSync(join(tmpdir(),'step-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const spec=JSON.parse(readFileSync('examples/tropeco.json'));
 spec.objects[0].actor.gait='walk';
 spec.objects[0].keyframes[0].location=[1,0,0];
 spec.fall.allow_step=true;
 const file=join(dir,'spec.json');
 writeFileSync(file,JSON.stringify(spec));
 const track=JSON.parse(execFileSync(process.execPath,['scripts/simulate-fall.mjs',file]));
 assert.equal(track.outcome,'step');
 assert.deepEqual(track.frames.at(-1),track.frames.at(-20));
 assert.ok(track.frames.at(-1)[1]>.8);
});

test('25 fps: both ankles at the activation limits stay within floor tolerance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ankles-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'scene.json');
  for (const model of ['male','female']) {
    for (const foot of ['L','R']) {
      for (const activation of [0,1]) {
        const spec = JSON.parse(readFileSync('examples/tropeco.json'));
        spec.objects[0].actor.model = model;
        Object.assign(spec.fall, {foot, activation});
        Object.assign(spec.animation, {fps:25, frames:101});
        writeFileSync(file, JSON.stringify(spec));
        spec.fall.track = JSON.parse(execFileSync(process.execPath, ['scripts/simulate-fall.mjs',file]));
        await r.preloadRiders(spec);
        const view = r.buildScene(spec);
        for (let frame = 26; frame <= 101; frame++) {
          view.draw(frame);
          assert.ok(view.getFallState().penetration <= .003, [model,foot,activation,frame].join('/'));
        }
      }
    }
  }
});
