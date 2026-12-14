import R from '@dimforge/rapier3d-compat';
import {Vector3} from 'three';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createContacts} from '../scripts/pair-contacts.mjs';

await R.init();
const dt=1/960, radius=.04;
const v=({x,y,z})=>new Vector3(x,y,z);
const sum=values=>values.reduce((s,p)=>s.add(p),new Vector3());

function setup(stiffness, damping=.5) {
  const world=new R.World({x:0,y:0,z:0});
  world.timestep=dt;
  const bodies=[0,1].map(i=>{
    const body=world.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(i*.09,0,0));
    world.createCollider(R.ColliderDesc.ball(radius-.004).setMass(.4),body);
    return body;
  });
  const actors=bodies.map((body,i)=>({id:'actor'+i,parts:[{body,kind:'hand',name:'handR',
    sphere:{center:new Vector3(),radius},shape:new R.Ball(radius)}]}));
  const layer=createContacts({actors,dt,settings:{stiffness,damping,static_friction:.8,dynamic_friction:.55},
    excluded:new Set(),key:()=>0,colliderOf:p=>p.body.collider(0)});
  function place(depth){
    bodies[1].setTranslation({x:2*radius-depth,y:0,z:0},true);
  }
  function momentum() {
    const p=bodies.map(b=>v(b.linvel()).multiplyScalar(b.mass()));
    const l=bodies.map((b,i)=>v(b.worldCom()).cross(p[i]).add(v(b.angvel()).multiplyScalar(b.principalInertia().x)));
    return {linear:sum(p),angular:sum(l),second:p[1]};
  }
  return {world,bodies,layer,place,momentum};
}

test('isolated pads conserve linear and angular momentum including lateral slip',()=>{
  for(const ka of [250,2400,12000]) for(const kb of [250,2400,12000]) {
    const {world,bodies,layer,place,momentum}=setup([ka,kb]);
    try {
      for(const depth of [.0005,.002,.005,.0079]){
        place(depth);
        bodies[0].setLinvel({x:.25,y:.8,z:-.2},true);
        const before=momentum();
        layer.solve(0);
        const after=momentum(), [contact]=layer.sample();
        assert.ok(contact.force_n>0);
        assert.ok(contact.tangent_n<=.8*contact.force_n+1e-8);
        assert.ok(contact.depth_m.every(d=>d>=0 && d<=.004));
        assert.ok(Math.abs(contact.depth_m[0]+contact.depth_m[1]-depth)<1e-6);
        assert.ok(after.linear.distanceTo(before.linear)<1e-6);
        assert.ok(after.angular.distanceTo(before.angular)<1e-7);
        assert.ok(after.second.sub(before.second).distanceTo(layer.transmitted())<1e-6);
        place(-.01);
        for(let i=1;i<=2;i++){
          layer.solve(i*dt);
          assert.deepEqual(layer.sample(),[]);
          assert.equal(layer.transmitted().length(),0);
        }
        assert.equal(layer.events.at(-1).kind,'release');
      }
    } finally {world.free();}
  }
});

test('passive pads release without creating mechanical energy over four seconds',()=>{
  const {world,bodies,layer,place}=setup([2400,2400]);
  try {
    place(.003);
    const stored=.5*1200*.003**2;
    for(let i=0;i<4*960;i++){
      layer.solve(i*dt);
      world.step();
      const kinetic=bodies.reduce((sum,b)=>sum+.5*b.mass()*v(b.linvel()).lengthSq(),0);
      const compression=Math.max(0,2*radius-v(bodies[0].translation()).distanceTo(v(bodies[1].translation())));
      assert.ok(kinetic+.5*1200*compression**2 <= stored+1e-6);
    }
    assert.equal(layer.events.filter(e=>e.kind==='touch').length,1);
    assert.equal(layer.events.filter(e=>e.kind==='release').length,1);
  } finally {world.free();}
});

test('loaded equilibrium matches stiffness in series and the four millimetre stop',()=>{
  for(const [ka,kb] of [[250,250],[250,12000],[2400,2400],[12000,12000]]){
    const {world,bodies,layer,place}=setup([ka,kb]);
    try {
      const applied=.003*Math.min(ka,kb);
      const depth=applied*(1/ka+1/kb);
      place(depth);
      for(let tick=0;tick<120;tick++){
        bodies.forEach((b,i)=>b.applyImpulse({x:(i?-1:1)*applied*dt,y:0,z:0},true));
        layer.solve(tick*dt);
        world.step();
      }
      const [sample]=layer.sample();
      assert.ok(Math.abs(sample.force_n/applied-1)<.02);
      assert.ok(Math.abs(sample.depth_m[0]-applied/ka)<.0001);
      assert.ok(Math.abs(sample.depth_m[1]-applied/kb)<.0001);
      place(.009);
      layer.solve(121*dt);
      assert.deepEqual(layer.sample()[0].depth_m,[.004,.004]);
    } finally {world.free();}
  }
});
