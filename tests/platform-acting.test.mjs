import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { engine } from '../scripts/node-scene.mjs';
import { capture } from '../scripts/capture-continuity.mjs';
import { skins, owner } from '../web/ual-rig.js';

const runtime = await engine();
const { Vector3, Euler, Quaternion } = runtime.THREE;
const spec = v => JSON.parse(readFileSync(new URL('fixtures/platform-' + v + '.json', import.meta.url)));
const ids = ['viajante', 'parceiro'];
async function build(scene) {
  await runtime.preloadRiders(scene);
  return runtime.buildScene(scene);
}
function matrices(root) {
  const result = {};
  root.traverse(node => { if (node.isBone) result[node.name] = node.matrixWorld.toArray(); });
  assert.equal(Object.keys(result).length, 65);
  return result;
}
function record(file, data) {
  if (process.env.PLATFORM_METRICS) writeFileSync(join(process.env.PLATFORM_METRICS, file + '.json'), JSON.stringify(data) + '\n');
}
function sample(view, q) {
  view.draw(q);
  view.scene.updateMatrixWorld(true);
  return ids.map(id => view.getDirectedState(id));
}
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
function orientation(root, name) {
  return root.getObjectByName(name).getWorldQuaternion(new Quaternion()).normalize();
}
function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

test('240 frames • identical partner matrices, root, feet and exit • absolute, fractional clip clock', async t => {
  const views = await Promise.all(['yes', 'no'].map(v => build(spec(v))));
  const take = [], peaks = { right: [0], left: [0] }, roots = views.map(v => ids.map(id => v.getSceneObject(id)));
  const head = [], expected = new Map();
  const lengths = new Map();
  let maxChange = 0, maxSeam = 0;
  for (let q = 1; q <= 240; q++) {
    const [[yes, b], [no, b2]] = views.map(v => sample(v, q));
    assert.deepEqual(b, b2);
    assert.deepEqual(yes.pose, no.pose);
    assert.deepEqual(yes.transition, no.transition);
    const [[a, partner], [n, partner2]] = roots.map(pair => pair.map(matrices));
    assert.deepEqual(partner, partner2);
    if (q <= 84 || q >= 145) assert.deepEqual(a, n);
    for (const name of Object.keys(a)) if (/^(root|pelvis|thigh|calf|foot|ball)/.test(name)) assert.deepEqual(a[name], n[name]);
    for (const [i, root] of roots.flat().entries()) root.traverse(bone => {
      if (!bone.isBone || !bone.parent.isBone || bone.name === 'pelvis') return; // Root-to-hip track is a translation.
      const length = bone.getWorldPosition(new Vector3()).distanceTo(bone.parent.getWorldPosition(new Vector3()));
      const key = i + bone.name;
      if (!lengths.has(key)) lengths.set(key, length);
      maxChange = Math.max(maxChange, Math.abs(length - lengths.get(key)));
    });
    const call = q >= 37 && q < 97;
    assert.equal(b.performance.clip, call ? 'ual2/Idle_Rail_Call' : 'ual2/Idle_Rail_Loop');
    if (call) assert.equal(b.performance.seconds, (q-37)/24);
    if (q >= 85 && q < 145) {
      assert.equal(yes.performance.clip, 'ual2/Yes');
      assert.equal(no.performance.clip, 'ual2/Idle_No_Loop');
      assert.equal(yes.performance.seconds, (q-85)/24);
      assert.equal(no.performance.seconds, yes.performance.seconds);
      assert.ok(no.anchors.left_hand[2] < 1.05 && no.anchors.right_hand[2] < 1.05);
      if (q === 85) head.push(...roots.map(([actor]) => orientation(actor, 'Head').invert()));
      if (yes.anchors.left_hand[2] > peaks.left[0]) peaks.left = [yes.anchors.left_hand[2], q];
    }
    if (b.anchors.right_hand[2] > peaks.right[0]) peaks.right = [b.anchors.right_hand[2], q];
    const yaw = head.map((inverse, i) => new Euler().setFromQuaternion(
      orientation(roots[i][0], 'Head').multiply(inverse), 'YXZ').y * 180 / Math.PI);
    const row = { q, x: yes.pose.location[0], yaw, yes: yes.performance, no: no.performance, partner: b.performance,
      anchors: [yes.anchors, no.anchors, b.anchors], contacts: b.contacts,
      matrices: [a, n, partner, partner2].map(hash) };
    take.push(row);
    if ([1, 69, 84, 95, 105, 119, 145, 169, 240].includes(q)) expected.set(q, row.matrices);
    if (q === 95) {
      assert.equal(yes.performance.tick, 12.5);
      assert.ok(yes.anchors.left_hand[2] > 1.48 && yes.anchors.right_hand[2] < 1.1);
      assert.ok(yes.anchors.left_thumb_tip[2] > yes.anchors.left_hand[2]);
    }
    if (q === 69) {
      assert.equal(b.performance.tick, 40);
      assert.ok(b.anchors.right_hand[2] > 1.35 && b.anchors.left_hand[2] < 1.1);
    }
    if (q === 84) assert.equal(yes.performance.turn * yes.performance.weight, 29);
  }
  assert.ok(maxChange < 1e-5);
  assert.equal(peaks.right[1], 69);
  assert.ok(peaks.left[1] >= 95 && peaks.left[1] <= 105);
  assert.ok(take[104].yaw[1] < -9 && take[118].yaw[1] > 4);
  assert.equal(take[104].no.tick, 25);
  assert.equal(take[118].no.tick, 42.5);
  assert.ok(take[71].x < -.8 && take[169].x > -.8);
  assert.ok(take.slice(72,169).every(r => Math.abs(r.x + .8) < 1e-12));
  for (const q of [119, 1, 240, 105, 84, 95, 145, 69, 169, 95]) {
    views.forEach(v => sample(v, q));
    const [a, b, n, b2] = roots.flat().map(matrices);
    assert.deepEqual([a, n, b, b2].map(hash), expected.get(q));
  }
  for (const q of [37, 73, 85, 97, 145, 157, 169, 217]) {
    views.forEach(v => sample(v, q-1e-6));
    const before = roots.flat().map(matrices);
    views.forEach(v => sample(v, q+1e-6));
    roots.flat().map(matrices).forEach((after, i) => {
      for (const [k, m] of Object.entries(after)) maxSeam = Math.max(maxSeam, distance(m.slice(12,15), before[i][k].slice(12,15)));
    });
  }
  assert.ok(maxSeam < .001);
  record('frames', take);
  record('performance', { maxChange, maxSeam, peaks, angles: [take[104].yaw, take[118].yaw] });
  t.diagnostic(JSON.stringify({ maxChange, maxSeam, peaks, angles: [take[104].yaw, take[118].yaw] }));
});

test('forearm and foot skin • 1/4 frames, tracked material points, right release and recovery', async t => {
  const view = await build(spec('yes'));
  const actor = view.getSceneObject('parceiro'), meshes = skins(actor), rail = view.getSceneObject('grade');
  const points = [], plants = new Map(), rows = [];
  for (const mesh of meshes) for (let index = 0; index < mesh.geometry.attributes.position.count; ++index) {
    const name = owner(mesh, index);
    if (/^(lowerarm|hand|thumb|index|middle|ring|pinky)_/.test(name)) points.push({ mesh, name, index });
  }
  let gap = 0, drift = 0, depth = 0, penetration = 0, pause = 0, step = false, handGap = 0;
  for (let q = 1; q <= 240; q += .25) {
    const [a,b] = sample(view,q);
    assert.equal(b.contacts.length, q < 37 || q >= 97 ? 2 : 1);
    for (const c of b.contacts) {
      assert.equal(c.state, 'contact');
      assert.equal(c.loadVerified, false);
      const mesh = meshes[c.point.part];
      const p = mesh.getVertexPosition(c.point.index, new Vector3()).applyMatrix4(mesh.matrixWorld);
      const local = rail.worldToLocal(p.clone());
      assert.ok(Math.max(Math.abs(local.x), Math.abs(local.z)) < .5);
      gap = Math.max(gap, Math.abs((local.y - 1) * rail.scale.y));
      drift = Math.max(drift, distance([p.x,-p.z], c.target.slice(0,2)));
    }
    let right = Infinity;
    for (const {mesh,name,index} of points) {
      const p = mesh.getVertexPosition(index, new Vector3()).applyMatrix4(mesh.matrixWorld);
      const local = rail.worldToLocal(p);
      const dx = Math.max(0,Math.abs(local.x)-.5)*rail.scale.x;
      const dz = Math.max(0,Math.abs(local.z)-.5)*rail.scale.z;
      const dy = (local.y-1)*rail.scale.y;
      if (!dx && !dz) penetration = Math.max(penetration, -dy);
      if (name.endsWith('_r')) right = Math.min(right, Math.hypot(dx, dz, Math.max(0,dy)));
    }
    if (q === 69) handGap = right;
    for (const [i, state] of [a,b].entries()) {
      assert.deepEqual(state.transition.issues, []);
      for (const foot of state.transition.feet) {
        depth = Math.max(depth,-foot.clearance);
        if (foot.state === 'plant') {
          const key = i + foot.side + '/' + (foot.from?.beat ?? 'rail');
          if (!plants.has(key)) plants.set(key,foot.point.position);
          drift = Math.max(drift, distance(plants.get(key),foot.point.position));
        }
      }
    }
    if (q >= 73 && q <= 169) {
      assert.ok(a.transition.feet.every(f => f.state === 'plant'));
      ++pause;
    }
    if (q > 169 && q < 194 && a.transition.feet.some(f => f.state === 'swing')) step = true;
    rows.push({ q, right, feet: a.transition.feet.map(f => [f.state,f.clearance]), contacts: b.contacts.map(c => [c.anchor,c.gap,c.drift]) });
  }
  const metrics = { gap, drift, depth, penetration, pause, step, handGap, samples: rows.length };
  t.diagnostic(JSON.stringify(metrics));
  record('supports', { metrics, rows });
  assert.ok(step && pause === 385 && handGap > .14);
  assert.ok(gap < .003 && drift < .01 && depth < .003 && penetration < .003);
});

test('impossible fixture retains the rehearsal and identifies the interval, no automatic physics', async () => {
  const data = spec('no');
  data.objects[2].location[2] += .30;
  const view = await build(data);
  const [, actor] = sample(view, 69);
  const [issue] = actor.transition.issues;
  assert.equal(issue.event, 'apoio');
  assert.equal(issue.actor, 'parceiro');
  assert.deepEqual(issue.interval, [1,241]);
  assert.equal(actor.contacts[0].state, 'invalid');
  assert.ok(issue.clearance < -.29);
  assert.ok(!view.getPairState());
  record('impossible', issue);
});

test('source clock, controller conflicts, immutable snapshots and protected continuity', async () => {
  const data = spec('yes');
  data.animation.speed_windows = [{start:4,end:4.25,rate:0}];
  const view = await build(data);
  const frozen = sample(view,97);
  assert.deepEqual(sample(view,103),frozen);
  frozen[0].anchors.head.fill(1);
  assert.notDeepEqual(view.getDirectedState('viajante').anchors.head, frozen[0].anchors.head);
  await assert.rejects(capture(data,73,'scene','motion',runtime), /continuação.*Duplicar/);
  assert.throws(() => view.setGroundPath('grade',{keyframes:[{frame:1,position:[0,0]}]}), /fixa/);
  const errors = [];
  const invalid = (edit, pattern) => {
    const s = spec('yes');
    edit(s.direction,s);
    assert.throws(() => runtime.buildScene(s), err => { errors.push(err.message); return pattern.test(err.message); });
  };
  invalid(d => d.performances.push(d.performances[6]), /Disputa/);
  invalid(d => d.performances[6].clip = 'ual2/Zombie_Idle_Loop', /indisponível/);
  invalid(d => d.performances[6].clock = 'distance', /indisponível/);
  invalid(d => d.performances[6].repeat = 'loop', /indisponível/);
  invalid(d => d.performances[6].event = 'orphan', /inválido/);
  invalid(d => d.bindings[0].surface = 'parceiro', /Ciclo/);
  invalid(d => d.bindings.push(d.bindings[0]), /Disputa/);
  invalid(d => d.coverage[0].camera = 'camera:erased', /Cobertura/);
  invalid(d => d.coverage[0].anchor = 'missing', /Cobertura/);
  invalid((d,s) => s.animation.speed_windows = [{start:3,end:3.5,rate:0}], /colapsado/);
  invalid((d,s) => s.animation.speed_windows = [{start:83/24,end:84/24,rate:0}], /Disputa/);
  invalid((d,s) => s.object_speed_windows = {viajante:[{start:1,end:2,rate:.5}]}, /Relógio/);
  record('rejections', errors);
});

test('foot audit checks both sides on every encoded frame and localizes invalid support', async () => {
  const data = spec('yes');
  delete data.direction.coverage;
  data.direction.performances[0].event = 'saida';
  data.direction.performances[1].event = 'apoio';
  for (const pitch of [0, 45]) {
    data.objects[0].pitch = pitch;
    const view = await build(data);
    const report = runtime.auditChoreography(view, data);
    const checks = report.checks.filter(c => c.kind === 'foot_support');
    assert.equal(checks.length, 4);
    assert.ok(checks.every(c => c.samples === 240 && c.first === 1 && c.last === 240));
    assert.equal(report.status, pitch ? 'review' : 'ready');
    const failed = new Set(checks.flatMap(c => c.failed_frames));
    assert.equal(failed.size, pitch ? 109 : 0);
    assert.ok(checks.filter(c => c.actor === 'parceiro').every(c => c.ok));
    const left = checks.find(c => c.actor === 'viajante' && c.side === 'L');
    if (pitch) {
      const [actor] = sample(view, 95);
      assert.ok(Math.abs(actor.transition.feet[0].clearance - .01771) < .00001);
      assert.ok(!left.ok && left.failures.some(f => f.event_id === 'resposta' &&
        f.first <= 95 && f.last >= 95 && /alcance/.test(f.reason)));
    } else {
      assert.ok(checks.every(c => c.ok));
    }
    record('feet-' + pitch, report);
  }
});

test('drafting a bound prop cannot separate the rendered bar from the solver', async () => {
  const view = await build(spec('yes'));
  const draft = { location: [1.0909199, .90388122, 1.227] };
  for (const q of [1, 1, 2, 69, 69, 1]) {
    assert.equal(view.setPropDraft('grade', draft), false);
    const [, actor] = sample(view, q);
    const bar = view.getSceneObject('grade');
    const top = bar.position.y + bar.scale.y;
    assert.ok(Math.abs(top - .997) < 1e-10);
    assert.ok(actor.contacts.every(c => c.state === 'contact' && Math.abs(c.target[2] - top) < 1e-10));
  }
  assert.equal(view.setPropDraft('travessa', draft), true);
  assert.equal(view.getSceneObject('travessa').position.y, 1.227);
  assert.equal(view.setPropDraft('travessa', null), true);
});

test('seam is in source time, speed changes move accents and a terminal freeze cannot certify the pose', async () => {
  const data = spec('yes');
  const view = await build(data);
  assert.equal(sample(view, 82)[0].performance.blend, undefined);
  assert.ok(Math.abs(sample(view, 84)[0].performance.blend.weight - .6238425925925924) < 1e-12);
  const retimed = (start, end, rate) => {
    const scene = spec('yes');
    scene.animation.speed_windows = [{ start, end, rate }];
    return scene;
  };
  const half = retimed(3, 3.5, .5);
  half.direction.performances[5].blend_in = 0;
  const slower = await build(half);
  assert.equal(sample(slower, 80)[0].performance.blend, undefined);
  assert.ok(sample(slower, 81)[0].performance.blend.weight > 0);
  const slowCall = await build(retimed(1.5, 3, .125));
  const heights = Array.from({ length: 240 }, (_, i) => sample(slowCall, i + 1)[1].anchors.right_hand[2]);
  assert.equal(heights.indexOf(Math.max(...heights)) + 1, 87);
  assert.throws(() => runtime.buildScene(retimed(6, 7, 0)), /colapsado.*recupera/);
  assert.throws(() => runtime.buildScene(retimed(239 / 24, 10, 0)), /colapsado/);
  assert.doesNotThrow(() => runtime.buildScene(retimed(7, 8, 0)));
});
