import {Quaternion,Vector3} from 'three';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {engine} from '../scripts/node-scene.mjs';
import {simulateLocomotion} from '../scripts/locomotion.mjs';
import {planRise} from '../scripts/plan-rise.mjs';
import {stagedKneel} from '../scripts/staged-kneel.mjs';

const runtime = await engine();
async function run(riseAt, seconds, model='male', hz=960, foot='L', assistanceFactory=(_,context)=>stagedKneel(context), probe) {
  const spec=JSON.parse(await readFile(new URL('../examples/marcha-dinamica.json',import.meta.url)));
  spec.animation.frames=seconds*spec.animation.fps+1;
  const actor=spec.objects[0];
  actor.actor.model=model;
  actor.location=[0,0,0];
  actor.keyframes=[];
  spec.body_interaction.locomotion={
    control:'hybrid',resume_route:false,
    kneel:{actor:'ator',foot,at:1.1},rise:{actor:'ator',at:riseAt}
  };
  return simulateLocomotion(spec,{runtime,hz,assistanceFactory,probe});
}

test('a premature rise cannot certify a kneel or a recovery',async()=>{
  const {events}=await run(1.2,2);
  const kinds=events.map(e=>e.kind);
  assert.ok(kinds.includes('kneel_incomplete') && kinds.includes('rise_failed'));
  assert.ok(!kinds.includes('rise_complete') && !kinds.includes('rise_extension'));
});

test('staged recovery releases only the rear foot and loads both feet before extending',async()=>{
  const {events,metrics}=await run(4.6,13);
  const first=kind=>events.find(e=>e.kind===kind);
  assert.equal(first('foot_release').foot,'R');
  const sequence=['foot_release','kneel_supported','rise','rise_transfer','rise_extension','rise_complete'];
  for(let i=1;i<sequence.length;i++)assert.ok(first(sequence[i]).tick>first(sequence[i-1]).tick);
  assert.ok(first('rise_extension').both_seconds>=.15);
  assert.ok(!first('let_go') && !first('fall'));
  assert.ok(metrics.max_floor_m<=.003);
});

test('the loaded rear shin stays within the floor tolerance during the lateral push',async()=>{
  const {events,metrics}=await run(5.2,13,'female',1920);
  assert.ok(events.some(e=>e.kind==='kneel_supported' && e.side==='R'));
  assert.ok(events.some(e=>e.kind==='rise_complete'));
  assert.ok(!events.some(e=>['let_go','fall'].includes(e.kind)));
  assert.ok(metrics.max_floor_m<=.003,JSON.stringify(metrics.max_floor_at));
});

test('returning to stand preserves pelvic heading after a right-leading rise',async()=>{
  const {events,tracks}=await run(4.6,13,'female',960,'R');
  assert.ok(events.some(e=>e.kind==='rise_complete'));
  assert.ok(!events.some(e=>['fall','let_go'].includes(e.kind)));
  const frames=tracks.ator.frames;
  const heading=([,,,x,y,z,w])=>Math.atan2(2*(x*z+w*y),1-2*(x*x+y*y));
  const start=heading(frames[0]);
  for(const frame of frames.slice(-60)){
    const delta=heading(frame)-start;
    const degrees=Math.atan2(Math.sin(delta),Math.cos(delta))*180/Math.PI;
    assert.ok(Math.abs(degrees)<10,`pelvic heading drifted by ${degrees} degrees`);
  }
});

for (const at of [4.3,4.9]) test(`offline planning keeps the authored rise at ${at}s`,async()=>{
  const {selected:{track},attempts}=await planRise(async (factory,probe)=>({
    track:await run(at,13,'female',1920,'L',factory,probe)
  }));
  assert.equal(attempts.filter(a=>a.selected).length,1);
  assert.ok(attempts.length<=7);
  const rise=track.events.find(e=>e.kind==='rise');
  assert.ok(Math.abs(rise.seconds+1-at)<=1/1920+1e-7);
  assert.ok(track.events.some(e=>e.kind==='rise_complete'));
  assert.ok(!track.events.some(e=>['fall','let_go'].includes(e.kind)));
  assert.ok(track.metrics.max_floor_m<=.003);
});

// Native UAL has enough knee support to use the normal descent here.
// Verify the physical outcome independently of which candidate gets there.
for (const hz of [960,1920]) test(`native descent keeps the directed rise cue at ${hz} Hz`,async()=>{
  const {selected:{track},attempts}=await planRise(async (factory,probe)=>({
    track:await run(4.3,13,'male',hz,'R',factory,probe)
  }));
  const chosen=attempts.find(a=>a.selected);
  assert.equal(attempts.filter(a=>a.selected).length,1);
  assert.ok(chosen.knee_hold_s>=1 && chosen.knee_impulse_10ms_ns>0);
  assert.ok(chosen.complete && !chosen.lost && chosen.floor_m<=.003 && chosen.drift_m<.002);
  assert.ok(chosen.down_slip_m<=.02 && chosen.up_slip_m<=.03);
  if(hz===960){
    assert.ok(attempts[0].up_slip_m>.03 && !attempts[0].selected);
    assert.ok(chosen.down_slip_m<=attempts[0].down_slip_m);
    assert.notEqual(chosen.shift_s,attempts[0].shift_s);
  }
  const cue=kind=>track.events.find(e=>e.kind===kind).seconds+1;
  assert.ok(Math.abs(cue('kneel')-1.1)<=1/hz+1e-7);
  assert.ok(Math.abs(cue('rise')-4.3)<=1/hz+1e-7);
});

for(const lead of ['L','R']) test(`native ${lead}-leading rise limits slide under load`,async()=>{
  const {attempts,selected}=await planRise(async (factory,probe)=>({
    track:await run(4.6,13,'female',1920,lead,factory,probe)
  }));
  const chosen=attempts.find(a=>a.selected);
  assert.ok(chosen.knee_hold_s>=1 && chosen.complete && !chosen.lost);
  assert.ok(chosen.down_slip_m<.02 && chosen.up_slip_m<.02);
  assert.ok(chosen.floor_m<=.003 && chosen.drift_m<.002);
  assert.equal(selected.track.metrics.max_floor_m,chosen.floor_m);
  assert.ok(selected.track.events.some(e=>e.kind==='rise_complete'));
});

for(const hz of [960,1920]) for(const lead of ['L','R']) {
  test(`rear foot settles near the floor before rising (${lead} lead, ${hz} Hz)`,async()=>{
    const v=new Vector3(), q=new Quaternion();
    const gaps=[];
    const probe=({actors:[actor],t})=>{
      // Physics starts at scene second 1. Sample the last 100 ms before the cue.
      if(t<3.5 || t>=3.6)return;
      const {body,vertices}=actor.body.part(lead==='L'?'footR':'footL');
      q.copy(body.rotation()).normalize();
      let bottom=Infinity;
      for(let i=0;i<vertices.length;i+=3)
        bottom=Math.min(bottom,v.fromArray(vertices,i).applyQuaternion(q).y);
      gaps.push(bottom+body.translation().y);
    };
    const {events,metrics}=await run(4.6,13,'male',hz,lead,undefined,probe);
    assert.ok(gaps.length>=hz*.1-1);
    assert.ok(Math.min(...gaps)>=0 && Math.max(...gaps)<.03,
      `rear foot clearance ${Math.min(...gaps)} to ${Math.max(...gaps)} m`);
    assert.ok(events.some(e=>e.kind==='rise_complete'));
    assert.ok(metrics.max_floor_m<=.003);
  });
}

// Exercise fallback decisions even when the current mesh no longer slips
// enough to trigger them. Feed the real probes deterministic floor contacts.
async function planFromLoads(rows, hz = 960) {
  let attempt = 0;
  return planRise(async (factory, probe) => {
    const {hold = 1, force = 300, down = .01, up = .01} = rows[attempt++];
    const dt = 1 / hz;
    factory(null, {spec:{body_interaction:{at:0}}, actors:['actor'],
      locomotion:{kneel:{actor:'actor',foot:'L',at:1},rise:{actor:'actor',at:2}}});
    let tick;
    const origin = () => new Vector3();
    const actor = {body:{mass:70, part:name=>({body:{
      translation:origin, rotation:()=>new Quaternion(), collider:()=>name,
      velocityAtPoint:()=>new Vector3(tick < hz ? down : up,0,0),
    }})}};
    const world = {
      contactPairsWith(c, visit) { visit({parent:()=>null}); },
      contactPair(c, floor, visit) {
        const load = c === 'shinR' ? (tick < hz * hold ? force : 0) : 200;
        visit({numContacts:()=>1, contactDist:()=>0,
          localContactPoint1:origin,contactImpulse:()=>load*dt}, false);
      },
    };
    for (tick=0; tick<2*hz; tick++) probe({actors:[actor],world,dt,t:1+tick*dt});
    return {track:{tick_hz:hz,metrics:{max_floor_m:.001,max_joint_drift_m:.0001},
      events:[{kind:'rise_complete'}]}};
  });
}

for (const hz of [960,1920]) test(`short support triggers earlier descent at ${hz} Hz`,async()=>{
  const {attempts:[base,chosen]}=await planFromLoads([{hold:.8,force:500},{}],hz);
  assert.ok(!base.selected && base.knee_hold_s<1);
  assert.ok(chosen.selected && chosen.knee_hold_s>=1);
  assert.equal(chosen.drop_start_s,0);
  assert.ok(chosen.drop_end_s<base.drop_end_s);
  assert.ok(chosen.knee_impulse_10ms_ns<base.knee_impulse_10ms_ns);
});

test('release smoothing must improve descent slip without increasing rise slip',async()=>{
  for (const up of [.01,.04]) {
    const {attempts:[base,alternative]}=await planFromLoads([{down:.04},{down:.01,up}]);
    assert.ok(base.down_slip_m>.02 && alternative.release_blend_s>0);
    assert.ok(alternative.down_slip_m<base.down_slip_m);
    assert.equal(alternative.selected,up<=.01);
    assert.equal(base.selected,!alternative.selected);
  }
});
