// Diagnostic only. Never replaces the lossless reference used in a published revision.
// node scripts/measure-pair-poses.mjs <revision/pair-poses.json>
import {readFileSync} from 'node:fs';
import {Quaternion, Vector3} from 'three';

const track = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const n = track.samples.length;
const pinned = new Set([0, n-1]);
for (const {tick} of track.events ?? []) {
  const t = tick*track.sample_hz/track.tick_hz;
  pinned.add(Math.floor(t));
  pinned.add(Math.ceil(t));
}
for (let i=1;i<n;i++) {
  if (track.samples[i].phases.join()!==track.samples[i-1].phases.join()) {
    pinned.add(i-1);
    pinned.add(i);
  }
}
const rows = Object.values(track.tracks).map(t=>t.frames);
const v = (row,k)=>new Vector3().fromArray(row,k);
const q = (row,k)=>new Quaternion().fromArray(row,k+3).normalize();
let worstAngle = 0, worstDistance = 0;
function divide(a,b) {
  if (b-a<=1) return;
  let worst=0, split, distance=0, angle=0;
  for (let i=a+1;i<b;i++) {
    const u=(i-a)/(b-a);
    for (const frames of rows) for (let k=0;k<119;k+=7) {
      const d=v(frames[a],k).lerp(v(frames[b],k),u).distanceTo(v(frames[i],k));
      const r=q(frames[a],k).slerp(q(frames[b],k),u).angleTo(q(frames[i],k));
      // Conservative bound for a point up to one metre from its joint.
      const error=Math.max((d+r)/.0002,r/.001);
      if (error>worst) {worst=error;split=i;}
      distance=Math.max(distance,d+r);
      angle=Math.max(angle,r);
    }
  }
  if (worst>1) {
    pinned.add(split);
    divide(a,split);
    divide(split,b);
  } else {
    worstAngle=Math.max(worstAngle,angle);
    worstDistance=Math.max(worstDistance,distance);
  }
}
const mandatory=[...pinned].sort((a,b)=>a-b);
for (let i=1;i<mandatory.length;i++) divide(mandatory[i-1],mandatory[i]);
const times=[...pinned].sort((a,b)=>a-b);
const bytes=Buffer.byteLength(JSON.stringify({times,rows:rows.map(frames=>times.map(i=>frames[i]))}));
console.log(JSON.stringify({frames:n,mandatory:mandatory.length,keyframes:times.length,
  dense_bytes:Buffer.byteLength(JSON.stringify(rows)),bytes,within_budget:bytes<=350*1024,
  max_bound_m:worstDistance,max_angle_rad:worstAngle}));
