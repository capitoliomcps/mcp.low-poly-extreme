import * as THREE from 'three';
import { SEGMENTS } from './body-segments.js';

const parents = SEGMENTS.map(s => SEGMENTS.findIndex(p => p.name === s.parent));

// At fractional times interpolate in each parent's frame. A world-space chord
// cuts through the joint's arc. Keep both recorded anchors (including solver
// residuals) so this never hides drift or changes the stored samples.
export function poseAt(frames, tick) {
  const u = tick % 1;
  function read(row) {
    return SEGMENTS.map((_, i) => ({
      p: new THREE.Vector3().fromArray(row, i*7),
      q: new THREE.Quaternion().fromArray(row, i*7+3).normalize(),
    }));
  }
  const a = read(frames[Math.floor(tick)]);
  if (!u) return a.map(({p,q},i)=>({name:SEGMENTS[i].name, position:p.toArray(), quaternion:q.toArray()}));
  const b = read(frames[Math.ceil(tick)]);
  const world = [];
  return SEGMENTS.map(({name},i) => {
    const j = parents[i];
    // Preserve the world frames used by this segment's children.
    const offset = row => {
      const {p,q} = row[i];
      const pos = p.clone(), rot = q.clone();
      if (j >= 0) {
        const inv = row[j].q.clone().invert();
        pos.sub(row[j].p).applyQuaternion(inv);
        rot.premultiply(inv);
      }
      return {p:pos,q:rot};
    };
    const {p,q} = offset(a), end = offset(b);
    p.lerp(end.p,u);
    q.slerp(end.q,u);
    if (j >= 0) {
      p.applyQuaternion(world[j].q).add(world[j].p);
      q.premultiply(world[j].q).normalize();
    }
    world.push({p,q});
    return {name, position:p.toArray(), quaternion:q.toArray()};
  });
}
