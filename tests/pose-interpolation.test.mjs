import {SEGMENTS} from '../web/body-segments.js';
import {poseAt} from '../web/pose-interpolation.js';
import {simulateLocomotion} from '../scripts/locomotion.mjs';
import {Vector3,Quaternion} from 'three';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

for (const control of ['pd','id']) test(`subframe playback preserves baked anchors (${control})`,async t=>{

  const spec=JSON.parse(readFileSync(new URL('../examples/marcha-dinamica.json',import.meta.url)));
  spec.animation.frames=81;
  const {tracks, metrics, tick_hz}=await simulateLocomotion(spec,{tune:{control}});
  const {frames}=tracks.ator;
  const initial=JSON.stringify(frames);
  const parents=SEGMENTS.map(s=>SEGMENTS.findIndex(p=>p.name===s.parent));
  function anchors(pose){
    return pose.slice(1).map(({position},k)=>{
      const parent=pose[parents[k+1]];
      return new Vector3(...position).sub(new Vector3(...parent.position))
        .applyQuaternion(new Quaternion(...parent.quaternion).invert());
    });
  }
  const base=anchors(poseAt(frames,0));
  const baked=frames.map((_,i)=>anchors(poseAt(frames,i)));
  let gap=0,raw=0,added=0;
  for(let tick=0;tick<=frames.length-1;tick+=1/8){
    const pose=poseAt(frames,tick);
    const measured=anchors(pose);
    const error=Math.max(...measured.map((v,i)=>v.distanceTo(base[i])));
    // A solver error should be visible unchanged, even if it exceeds tolerance.
    const left=baked[Math.floor(tick)], right=baked[Math.ceil(tick)];
    measured.forEach((v,i)=>{
      const expected=left[i].clone().lerp(right[i],tick%1);
      added=Math.max(added,v.distanceTo(expected));
    });
    gap=Math.max(gap,error);
    if(Number.isInteger(tick)){
      raw=Math.max(raw,error);
      pose.forEach((s,i)=>assert.deepEqual(s.position,frames[tick].slice(i*7,i*7+3)));
    }
  }
  assert.equal(JSON.stringify(frames),initial);
  const {max_joint_drift_m: peak, max_joint_drift_at: at}=metrics;
  assert.equal(at.id,'ator');
  assert.ok(SEGMENTS.some(s=>s.name===at.part && s.parent));
  assert.ok(Math.abs(at.tick/tick_hz-at.seconds)<1e-6);
  // Frame 0 and baked coordinates round independently of the rigid bodies.
  assert.ok(peak>=raw-2e-6 && peak>0, JSON.stringify({peak,raw}));
  t.diagnostic(JSON.stringify({control,gap,raw,added,peak,at}));
  assert.ok(added<1e-9);
  await t.test('recorded solver drift',()=>{
    assert.ok(raw<=.00005, `recorded drift ${raw*1000} mm exceeds 0.05 mm`);
    assert.ok(gap<=.0005);
  });
});
