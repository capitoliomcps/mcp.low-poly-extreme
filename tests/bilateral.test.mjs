import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {engine} from '../scripts/node-scene.mjs';
import {jointTorque} from '../web/bilateral.js';

test('motor respects activation and torque cap',()=>{
  assert.equal(jointTorque(1,2,.5,100,40,24),12);
  assert.equal(jointTorque(-1,-2,1,100,40,24),-24);
});
test('changing B changes A through the shared palm load',async()=>{
  const r=await engine();
  const s=JSON.parse(await readFile('examples/apoio-articulado.json'));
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
