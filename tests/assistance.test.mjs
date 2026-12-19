import test from 'node:test';
import assert from 'node:assert/strict';
import {Vector3, Quaternion} from 'three';
import {gripContact, createAssistance, supportTorque, kneeLoad} from '../scripts/assistance.mjs';
import {captureSegments} from '../web/body-segments.js';
import {engine} from '../scripts/node-scene.mjs';
import fs from 'node:fs';

function part(x,y,z,v=0) {
  const p=new Vector3(x,y,z);
  const impulse=new Vector3(), moment=new Vector3();
  return {target:new Quaternion(),impulse,moment,body:{
    translation:()=>p, rotation:()=>new Quaternion(),
    velocityAtPoint:()=>new Vector3(0,v,0), linvel:()=>new Vector3(0,v,0),
    applyImpulseAtPoint:(j,q)=>{impulse.add(j); moment.add(new Vector3().crossVectors(q,j));}
  }};
}

test('opposed pads release without tension and conserve linear and angular impulse',()=>{
  const hand=part(0,0,0,4), arm=part(0,-.1,.068), wrist=part(0,.21,.068);
  const close=(f)=>gripContact(hand,arm,wrist,f,.6,1/960);
  assert.equal(close(0),null);
  const hit=close(1);
  assert.ok(hit.load>0 && hit.load<=hit.limit && hit.sliding);
  assert.equal(hand.impulse.clone().add(arm.impulse).length(),0);
  assert.equal(hand.moment.clone().add(arm.moment).length(),0);
  const j=hand.impulse.clone();
  arm.body.translation().x=wrist.body.translation().x=.015;
  assert.equal(close(1),null);
  assert.deepEqual(j,hand.impulse);
});

test('reaches after delay, then releases. A distant hand cannot transmit force',async()=>{
  const r=await engine();
  const spec=JSON.parse(fs.readFileSync(new URL('../examples/apoio-multiplo.json', import.meta.url)));
  delete spec.body_interaction;
  spec.objects[1].location[0]+=4;
  await r.preloadRiders(spec);
  const view=r.buildScene(spec); view.draw(1);
  const actors=spec.objects.map(({id})=>({id,support:{},parts:captureSegments(view.getSceneObject(id)).segments.map(s=>{
    const p=part(...s.position);
    p.body.rotation=()=>new Quaternion(...s.quaternion);
    return {...p,name:s.name,parent:s.parent};
  })}));
  for(const gesture of ['brace','under','grip']) {
    const fn=createAssistance({actors:actors.map(a=>a.id),locomotion:{trip:{at:1},assist:{gesture,delay:.15,target:actors[0].id,helper:actors[1].id}}});
    for(const tick of [960,1103,1104,1512,3000]){
      const res=fn({actors,dt:1/960,seconds:tick/960,tick});
      assert.equal(res.force_n,0);
      assert.equal(res.phases[actors[1].id],tick>=1104 && tick<=1512?'assist':undefined);
      for(const a of actors)for(const p of a.parts)assert.ok(Math.abs(p.target.length()-1)<1e-5);
    }
  }
  const actor=actors[0].id;
  {
    const shin=actors[0].parts.find(p=>p.name==='shinR').body;
    const original=shin.translation;
    shin.translation=()=>new Vector3(0,.04,0);
    shin.collider=()=>({});
    let load=true;
    const world={
      contactPairsWith:(_,cb)=>cb({parent:()=>null}),
      contactPair:(_,other,cb)=>cb({numContacts:()=>1,contactDist:()=>0,
        localContactPoint1:()=>new Vector3(),contactImpulse:()=>load ? .1 : 0},false)
    };
    const hold=createAssistance({world,locomotion:{kneel:{actor,at:0,foot:'L'}}});
    let tick=0;
    const steps=n=>Array.from({length:n},()=>hold({actors,dt:1/960,seconds:tick/960,tick:tick++}).events)
      .flat().map(e=>e.kind);
    assert.deepEqual(steps(48),['kneel','kneel_supported']);
    load=false;
    assert.deepEqual(steps(47),[]);
    load=true;
    assert.deepEqual(steps(1),[]);
    load=false;
    assert.deepEqual(steps(50),['kneel_lost']);
    load=true;
    assert.deepEqual(steps(48),['kneel_supported']);
    shin.translation=original;
    delete shin.collider;
  }
  const fn=createAssistance({locomotion:{kneel:{actor,at:1},rise:{actor,at:3}}});
  const phases=[1,2,3,4,6].map(seconds=>fn({actors,dt:1/960,seconds,tick:seconds*960}));
  assert.deepEqual(phases.map(s=>s.phases[actor]),['kneel','kneel','rise','rise',undefined]);
  assert.equal(phases.at(-1).events[0].kind,'rise_failed');
  const local=createAssistance({spec:{body_interaction:{at:1}},locomotion:{kneel:{actor,at:1.25}}});
  const sample=tick=>local({actors,dt:1/960,tick,seconds:tick/960});
  assert.deepEqual(sample(239).events,[]);
  assert.deepEqual(sample(240).events,[{tick:240,seconds:.25,id:actor,kind:'kneel'}]);
  const up=createAssistance({locomotion:{rise:{actor,at:3}}});
  actors[0].fallen=true;
  const limb=name=>actors[0].parts.find(p=>p.name===name);
  const knee=limb('shinR');
  knee.target.set(1,0,0,0);
  const actual=limb(knee.parent).body.rotation().normalize().invert().multiply(knee.body.rotation().normalize());
  const advance=tick=>up({actors,dt:1/960,tick,seconds:tick/960});
  assert.equal(advance(2880).events[0].kind,'rise_waiting');
  for(let tick=2881;tick<3000;tick++)assert.equal(advance(tick).phases[actor],undefined);
  actors[0].impacted=true;
  for(let tick=3000;tick<3095;tick++)assert.equal(advance(tick).phases[actor],undefined);
  // A rebound invalidates even 95 quiet ticks. Count a fresh 100 ms.
  const pelvis=limb('pelvis').body;
  const stationary=pelvis.linvel;
  pelvis.linvel=()=>new Vector3(0,-.5,0);
  assert.equal(advance(3095).phases[actor],undefined);
  pelvis.linvel=stationary;
  for(let tick=3096;tick<3191;tick++)assert.equal(advance(tick).phases[actor],undefined);
  const start=advance(3191);
  assert.equal(start.events[0].kind,'rise');
  assert.equal(start.phases[actor],'rise');
  assert.ok(knee.target.angleTo(actual)<1e-6);

});

test('ankle feedback requires load and resists forward drift',()=>{
  const foot=part(0,0,0);
  const body={mass:70,part:()=>foot,parts:[{mass:70,body:{
    worldCom:()=>new Vector3(.035,1,0),linvel:()=>new Vector3(.2,0,0)
  }}]};
  const actor={body,forward:new Vector3(1,0,0)};
  assert.equal(supportTorque(actor,[],500).length(),0);
  assert.equal(supportTorque(actor,['L'],0).length(),0);
  assert.ok(Math.abs(supportTorque(actor,['L'],500).z+55)<1e-9);
});

test('knee load requires a loaded contact near the joint in either manifold order',async()=>{
  const R=(await import('@dimforge/rapier3d-compat')).default;
  await R.init();
  for(const first of [true,false]) {
    const world=new R.World({x:0,y:-9.81,z:0});
    try {
      const floor=()=>world.createCollider(R.ColliderDesc.cuboid(2,.2,2).setTranslation(0,-.2,0));
      if(first)floor();
      const body=world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(0,.05,0).setCanSleep(false));
      world.createCollider(R.ColliderDesc.ball(.05).setMass(1),body);
      if(!first)floor();
      for(let i=0;i<30;i++)world.step();
      assert.ok(kneeLoad(world,{body},world.timestep)>0);
      assert.equal(kneeLoad(world,{body:{translation:()=>new Vector3(0,.3,0)}},world.timestep),0);
    } finally { world.free(); }
  }
});
