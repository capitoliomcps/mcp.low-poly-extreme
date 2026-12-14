import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import * as THREE from 'three';
import {engine} from '../scripts/node-scene.mjs';
import {capture} from '../scripts/capture-continuity.mjs';
import {bilateral, jointTorque} from '../web/bilateral.js';
import {palmResponse} from '../web/palm-contact.js';

const example = async () => JSON.parse(await readFile(new URL('../examples/apoio-articulado.json', import.meta.url)));

test('motor respects activation and torque cap',()=>{
  assert.equal(jointTorque(1,2,.5,100,40,24),12);
  assert.equal(jointTorque(-1,-2,1,100,40,24),-24);
});
test('changing B changes A through the shared palm load',async()=>{
  const r=await engine();
  const s=await example();
  await r.preloadRiders(s);
  function run(b){
    Object.assign(s.soft_contact,{body_response:'supported',activation:[1,b]});
    const v=r.buildScene(structuredClone(s));
    const at=f=>{v.draw(f);return v.getSoftContactState()};
    const peak=at(49);
    assert.ok(peak.palm_gap_m<.00001);
    const [a,j]=peak.response.transfer.impulse_x_ns;
    assert.ok(j>0 && a===-j);
    assert.equal(at(70).response.force_n,0);
    assert.deepEqual(at(49),peak);
    return peak;
  }
  const soft=run(0),firm=run(1);
  assert.ok(soft.response.force_n<firm.response.force_n);
  assert.ok(soft.palms[0].tilt_rad<firm.palms[0].tilt_rad);
  assert.ok(Math.abs(soft.palms[1].tilt_rad)>Math.abs(firm.palms[1].tilt_rad));
});

// The pilot alone, driven by the same pressure ramp web/soft-contact.js builds.
function pilot(activation, levers, palm_stiffness = [12000, 12000], compression = .35, touch = 2, release = 4) {
  const middle = (touch + release) / 2, smooth = THREE.MathUtils.smoothstep;
  const pressure = (t) => compression * smooth(t, touch, middle) * (1 - smooth(t, middle, release));
  return {pair: bilateral({touch, release, activation, palm_stiffness, compression}, pressure, levers), pressure, touch, release, palm_stiffness};
}
const millis = ({touch, release}) => Array.from({length: Math.round((release - touch + 3.5) * 1000) + 1}, (_, k) => touch - .5 + k / 1000);

test('the pilot trades equal and opposite impulses, only ever takes load away and settles after release', (t) => {
  let worst = {impulse: 0, step_n: 0, step_rad: 0, lean_rad: 0};
  for (const activation of [[0, 0], [0, 1], [1, 0], [1, 1]])
  for (const levers of [[0, 0], [.35, .8], [1.2, 1.2]])
  for (const stiffness of [[250, 12000], [12000, 12000]]) {
    const p = pilot(activation, levers, stiffness);
    let previous, integral = 0;
    for (const seconds of millis(p)) {
      const r = p.pair(seconds), {angles, speeds, impulse_x_ns: [a, b]} = r.transfer;
      assert.ok([r.force_n, ...angles, ...speeds, a, b].every(Number.isFinite));
      assert.equal(a, -b, 'equal and opposite');
      const free = palmResponse(p.pressure(seconds), stiffness).force_n;
      assert.ok(r.force_n <= free + 1e-9, 'the leaning torsos only take load away');
      if (!levers[0] && !levers[1]) assert.ok(Math.abs(r.force_n - free) < 1e-9, 'no lever, no coupling');
      if (seconds <= p.touch || seconds >= p.release) assert.equal(r.force_n, 0);
      worst.lean_rad = Math.max(worst.lean_rad, ...angles.map(Math.abs));
      if (previous) {
        const grew = b - previous.transfer.impulse_x_ns[1];
        assert.ok(grew >= 0 && grew <= (Math.max(r.force_n, previous.force_n) + .5) / 1000, 'the impulse grows with the force, between ticks too');
        integral += (r.force_n + previous.force_n) / 2 / 1000;
        worst.step_n = Math.max(worst.step_n, Math.abs(r.force_n - previous.force_n));
        worst.step_rad = Math.max(worst.step_rad, ...angles.map((q, i) => Math.abs(q - previous.transfer.angles[i])));
      }
      previous = r;
    }
    const total = p.pair(p.release + 3).transfer.impulse_x_ns[1];
    worst.impulse = Math.max(worst.impulse, Math.abs(total - integral) / Math.max(integral, 1e-9));
    const settled = p.pair(p.release + 2).transfer;
    assert.ok([...settled.angles, ...settled.speeds].every((x) => Math.abs(x) < 1e-3), 'back upright two seconds after release');
    assert.deepEqual(p.pair(p.release + 30).transfer, settled, 'and frozen there');
  }
  assert.ok(worst.impulse < .005 && worst.step_n < 1 && worst.step_rad < 1e-3 && worst.lean_rad < .1, JSON.stringify(worst));
  t.diagnostic(`24 pilots, 1 ms samples: impulse vs ∫F dt ${(100 * worst.impulse).toFixed(3)} %, largest step `
    + `${worst.step_n.toFixed(3)} N and ${worst.step_rad.toExponential(1)} rad per ms, largest lean ${worst.lean_rad.toFixed(3)} rad`);
});

test('a firmer partner keeps upright and hands the load back to the other torso; any seek order', () => {
  const peaks = (activation) => {
    const {pair} = pilot(activation, [.4, .4]);
    const out = {force: 0, lean: [0, 0]};
    for (let k = 0; k <= 2000; k++) {
      const r = pair(2 + k / 1000);
      out.force = Math.max(out.force, r.force_n);
      out.lean = out.lean.map((q, i) => Math.max(q, r.transfer.angles[i]));
    }
    return out;
  };
  const [soft, firm, even] = [peaks([1, 0]), peaks([1, 1]), peaks([.5, .5])];
  assert.ok(firm.force > soft.force);
  assert.ok(firm.lean[1] < soft.lean[1], 'B leans less when it pushes back');
  assert.ok(firm.lean[0] > soft.lean[0], 'A takes more of the larger load');
  assert.equal(even.lean[0], even.lean[1], 'same pilots, same answer');
  // Any order of queries, fractional times included, reads the same cached history.
  const forward = pilot([0, 1], [.35, .8]), shuffled = pilot([0, 1], [.35, .8]);
  const times = millis(forward).filter((_, k) => k % 7 === 0).map((s, k) => s + (k % 3) / 3000);
  const expected = new Map(times.map((s) => [s, forward.pair(s)]));
  let state = 99;
  const random = () => ((state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0) / 2 ** 32);
  for (const s of [...times].sort(() => random() - .5)) assert.deepEqual(shuffled.pair(s), expected.get(s));
});

test('inside a scene the pilot is continuous, seek-independent and survives cuts in the contact', async (t) => {
  const r = await engine();
  const s = await example();
  Object.assign(s.soft_contact, {body_response: 'supported', activation: [0, 1], point: [0, 0, 1.5]});
  s.objects[0].location[0] = -.33;
  s.objects[1].location[0] = .33;
  await r.preloadRiders(s);
  const view = r.buildScene(structuredClone(s));
  const at = (v, f) => { v.draw(f); return v.getSoftContactState(); };
  let previous, worst = {tilt_rad: 0, force_n: 0};
  for (let f = 1; f <= s.animation.frames; f += 1 / 8) {
    const now = at(view, f);
    if (now.phase === 'contact') {
      assert.ok(now.palm_gap_m < 1e-5 && now.palms.every((p) => p.wrist_error_m <= 1e-5), `palms together at ${f}`);
    }
    if (previous) {
      worst.tilt_rad = Math.max(worst.tilt_rad, ...now.palms.map((p, i) => Math.abs((p.tilt_rad ?? 0) - (previous.palms[i].tilt_rad ?? 0))));
      worst.force_n = Math.max(worst.force_n, Math.abs((now.response?.force_n ?? 0) - (previous.response?.force_n ?? 0)));
    }
    previous = now;
  }
  assert.ok(worst.tilt_rad < 2e-3 && worst.force_n < 1, JSON.stringify(worst));
  const frames = Array.from({length: s.animation.frames}, (_, i) => i + 1);
  const reference = new Map(frames.map((f) => [f, JSON.stringify(at(view, f))]));
  const other = r.buildScene(structuredClone(s));
  assert.deepEqual(frames.reverse().filter((f) => JSON.stringify(at(other, f)) !== reference.get(f)), [], 'seek order');
  const pick = (state) => [state.response.force_n, state.response.transfer.impulse_x_ns, state.palms.map((p) => p.tilt_rad)];
  for (const cut of [41, 49, 57]) {
    const {scene: next} = await capture(s, cut, 'video', 'motion', r);
    const continued = r.buildScene(next);
    for (const i of [0, 4, 8]) assert.deepEqual(pick(at(continued, 1 + i)), pick(at(view, cut + i)), `cut ${cut} + ${i}`);
  }
  t.diagnostic(`per 1/8 frame: tilt ${worst.tilt_rad.toExponential(1)} rad, force ${worst.force_n.toFixed(3)} N; cuts at 41, 49, 57 identical`);
});

test('a torso near the end of its reach leans only as far as its arms allow',
  async () => {
    const r = await engine();
    const s = await example();
    Object.assign(s.soft_contact, {body_response: 'supported', activation: [0, 1]});
    s.objects[0].location[0] = -.43;
    s.objects[1].location[0] = .43;
    await r.preloadRiders(s);
    const view = r.buildScene(s);
    let limited = 0;
    for (let f = 1; f <= s.animation.frames; f++) {
      view.draw(f);
      const state = view.getSoftContactState();
      if (state.phase !== 'contact') continue;
      assert.ok(state.palm_gap_m < 1e-5 && state.palms.every((p) => p.wrist_error_m <= 1e-5), `palms together at ${f}`);
      limited += !!state.response.reach_limited;
    }
    assert.ok(limited > 0, 'the reach limit was reached');
  });
