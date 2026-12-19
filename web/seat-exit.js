// A fixed mark and five scene cubes. Contact is measured on deformed skin,
// without a force model. The right foot takes a backward step on keys 20–31.
import { Box3, Quaternion, Triangle, Vector3 } from 'three';
import { controls, footSide, owner, skins } from './ual-rig.js';
import { tracks } from './ual-acting.js';
import { solveLeg } from './ual-transition.js';

const pos = bone => bone.getWorldPosition(new Vector3());
const rot = bone => bone.getWorldQuaternion(new Quaternion()).normalize();
const skin = ({ mesh, index }, out) => mesh.getVertexPosition(index, out).applyMatrix4(mesh.matrixWorld);
const ease = t => t*t*(3-2*t);

function regions(group) {
  const points = { pelvis: [], legs: [], hands: [], L: [], R: [], body: [] };
  skins(group).forEach((mesh, part) => {
    for (let index = 0; index < mesh.geometry.attributes.position.count; index++) {
      const bone = owner(mesh, index);
      const region = footSide(bone) ?? (bone === 'pelvis' ? 'pelvis' :
        /^(thigh|calf)_/.test(bone) ? 'legs' :
        /^(hand|thumb|index|middle|ring|pinky)_/.test(bone) ? 'hands' : 'body');
      points[region].push({ mesh, part, index });
    }
  });
  return points;
}

// Transform to the unscaled axes of the actual cube (origin at its base).
function surface(object) {
  object.updateWorldMatrix(true, false);
  const inverse = object.matrixWorld.clone().invert();
  const size = object.scale;
  function distance(v) {
    const x = (Math.abs(v.x) - .5) * size.x;
    const y = (Math.abs(v.y - .5) - .5) * size.y;
    const z = (Math.abs(v.z) - .5) * size.z;
    const nearest = Math.max(x, y, z);
    if (nearest <= 0) return nearest;
    return Math.hypot(Math.max(x, 0), Math.max(y, 0), Math.max(z, 0));
  }
  return { inverse, distance, size };
}

// Check the skin triangles in each cube's own axes. A thin edge can pass
// between vertices. Exclude tangency, keeping the vertex test's 1 µm margin.
function triangleIssue(id, meshes, size) {
  const box = new Box3(new Vector3(-.5, 0, -.5), new Vector3(.5, 1, .5));
  const margin = new Vector3(1e-6, 1e-6, 1e-6).divide(size);
  box.min.add(margin); box.max.sub(margin);
  const bounds = new Box3(), tri = new Triangle();
  let issue;
  for (const { vertices, indices } of meshes) {
    for (let i = 0; i < indices.length; i += 3) {
      const a = vertices[indices[i]], b = vertices[indices[i+1]], c = vertices[indices[i+2]];
      tri.a = a.local; tri.b = b.local; tri.c = c.local;
      bounds.makeEmpty().expandByPoint(tri.a).expandByPoint(tri.b).expandByPoint(tri.c);
      if (!box.intersectsBox(bounds) || !box.intersectsTriangle(tri)) continue;
      issue ??= { surface: id, reason: 'invasão', part: a.part, triangle: i/3, triangles: 0 };
      issue.triangles++;
    }
  }
  return issue;
}

export function seatPlayer(placed, entry, fps, clips) {
  const { first, last, seat, back, left_arm, right_arm, floor } = entry.actor.seat_exit;
  const group = placed.get(entry.id).object.children[0];
  const bones = controls(group), points = regions(group);
  const surfaces = new Map([seat, back, left_arm, right_arm, floor].map(id => [id, surface(placed.get(id).object)]));
  const [rest, exit, idle] = clips.map(clip => {
    const apply = tracks(group, clip, true);
    return (seconds, weight = 1) => {
      for (const channel of apply) channel(seconds, weight);
    };
  });
  function update() {
    group.updateWorldMatrix(true, false);
    group.updateMatrixWorld(true);
  }
  const hip = bones.get('thighL'), knee = bones.get('kneeL'), ankle = bones.get('footL');
  const v = new Vector3();
  function mark(side) {
    let point, low = Infinity;
    for (const p of points[side]) {
      const y = skin(p, v).y;
      if (y < low) { low = y; point = p; }
    }
    return { point, origin: skin(point, new Vector3()) };
  }

  exit(0);
  update();
  const rightStart = mark('R');
  exit(clips[1].duration);
  update();
  const rightEnd = mark('R'), left = mark('L');
  const target = pos(ankle), orientation = rot(ankle);
  const floorY = pos(group).y;
  const a = pos(hip).distanceTo(pos(knee)), b = pos(knee).distanceTo(target);
  let frame, progress;

  function draw(q) {
    frame = q;
    progress = Math.max(0, Math.min(1, (q-first)/(last-first)));
    if (q < first) {
      rest(((q-1)/fps) % clips[0].duration);
      if (q > first-5) exit(0, ease(1-(first-q)/5));
    } else {
      exit(progress * clips[1].duration);
      if (q > last) idle(((q-last)/fps) % clips[2].duration, ease(Math.min(1, (q-last)/5)));
    }
    update();
    // Keep the original knee plane. Use the flat final left foot as the
    // planted target throughout, correcting only rotations, never bone lengths.
    const ray = pos(ankle).sub(pos(hip)).normalize();
    const pole = pos(knee).sub(pos(hip));
    pole.addScaledVector(ray, -pole.dot(ray)).normalize();
    const heading = new Quaternion().setFromUnitVectors(new Vector3(1, 0, 0), pole);
    solveLeg({ hip, knee, ankle, target, orientation, a, b, heading });
    update();
  }

  let meshes;
  function inspectionMeshes() {
    const result = [];
    for (const point of Object.values(points).flat()) {
      point.world = new Vector3();
      point.local = new Vector3();
      (result[point.part] ??= { vertices: [] }).vertices[point.index] = point;
    }
    for (const part of result) {
      part.indices = part.vertices[0].mesh.geometry.index?.array ?? part.vertices.map(p => p.index);
    }
    return result;
  }

  // Evaluated on demand for inspection, not in clean video playback.
  function inspect() {
    meshes ??= inspectionMeshes();
    const distances = {}, issues = [];
    for (const [region, vertices] of Object.entries(points)) {
      distances[region] = {};
      for (const point of vertices) skin(point, point.world);
    }
    for (const [id, { inverse, distance, size }] of surfaces) {
      for (const [region, vertices] of Object.entries(points)) {
        const minima = distances[region];
        for (const point of vertices) {
          const gap = distance(point.local.copy(point.world).applyMatrix4(inverse));
          if (!minima[id] || minima[id].gap > gap) minima[id] = { gap, part: point.part, index: point.index };
        }
        const m = minima[id];
        if (m && m.gap < (id === floor ? -.003 : -1e-6)) issues.push({ region, surface: id, reason: 'invasão', ...m });
      }
      if (id !== floor) {
        const issue = triangleIssue(id, meshes, size);
        if (issue) issues.push(issue);
      }
    }
    const feet = ['L', 'R'].map(side => {
      const anchor = side === 'L' ? left : frame <= first + (last-first)*20/31 ? rightStart : progress === 1 ? rightEnd : null;
      const clearance = distances[side][floor].gap;
      if (!anchor) return { side, state: 'swing', clearance };
      const { point, origin } = anchor;
      skin(point, v);
      const drift = Math.hypot(v.x-origin.x, v.z-origin.z);
      const gap = v.y-floorY;
      if (drift > .01 || Math.abs(gap) > .003 || Math.abs(clearance) > .003) {
        issues.push({ region: side, surface: floor, reason: 'apoio fora da marca', gap, drift });
      }
      return { side, state: 'plant', clearance, gap, drift, part: point.part, index: point.index };
    });
    const seatGap = Math.min(distances.legs[seat].gap, distances.pelvis[seat].gap);
    if (!progress && seatGap > .003) issues.push({ surface: seat, reason: 'sem apoio sentado', gap: seatGap });
    return { actor: entry.id, frame, progress, seatGap, feet, distances, issues, loadVerified: false };
  }
  return { draw, inspect, owns: id => id === entry.id || surfaces.has(id) };
}
