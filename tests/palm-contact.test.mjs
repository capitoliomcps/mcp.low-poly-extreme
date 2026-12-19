import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { engine } from '../scripts/node-scene.mjs';
import { palmResponse } from '../web/palm-contact.js';

const spec = JSON.parse(await readFile(new URL('../examples/contato-palmas.json',import.meta.url)));
spec.soft_contact.palm_stiffness = [2400,1200];
const runtime = await engine();
await runtime.preloadRiders(spec);

test('the two pads share load and saturate without exceeding their travel', () => {
  for (const a of [250,1200,6000,12000]) for (const b of [250,1200,6000,12000]) {
    for (let i=0; i<=35; i++) {
      const r = palmResponse(i/100,[a,b]);
      const [x,y] = r.depths_m;
      assert.ok(x <= .004 && y <= .004 && x>=0 && y>=0);
      assert.ok(Math.abs(x+y+2*r.arm_deflection_m-i*.0004)<1e-10);
      assert.ok(a>b ? x<=y : x>=y);
    }
  }
});

test('local compression moves both elbows, restores bind geometry and leaves the other scene untouched', () => {
  const view = runtime.buildScene(spec), other = runtime.buildScene(spec);
  const sample = (v,f) => { v.draw(f); return v.getSoftContactState(); };
  const read = v => {
    const data=[];
    v.getSceneObject('body-kun').traverse(mesh=>{
      if (mesh.isSkinnedMesh) {
        const hand=mesh.skeleton.bones.find(b=>b.name==='hand_r');
        data.push([hand.scale.toArray(),mesh.geometry.attributes.position.array.slice()]);
      }
    });
    assert.equal(data.length,2);
    return [data[0][0], data.map(d => d[1])];
  };
  sample(view,1);
  const [,idle]=read(view);
  const touch=sample(view,33);
  sample(other,33);
  const [scale,base]=read(view);
  const peak=sample(view,49);
  assert.ok(Math.abs(peak.response.force_n-8)<1e-6);
  for (const [i,p] of peak.palms.entries()) {
    assert.equal(p.deformation.pad_vertices,3);
    assert.ok(peak.palm_gap_m<.00001);
    assert.ok(p.deformation.max_displacement_m<=.004);
    assert.notDeepEqual(p.elbow,touch.palms[i].elbow);
  }
  assert.deepEqual(read(view)[0],scale);
  assert.notDeepEqual(read(view)[1],base);
  assert.deepEqual(read(other)[1],base);
  sample(view,97);
  assert.deepEqual(read(view)[1],idle);
  assert.deepEqual(sample(view,49),peak);
});

test('unreachable target cannot load either palm', () => {
  const scene=structuredClone(spec);
  scene.soft_contact.point[2]=2;
  const v=runtime.buildScene(scene);
  v.draw(49);
  const state=v.getSoftContactState();
  assert.equal(state.response.missed,true);
  assert.equal(state.response.force_n,0);
  assert.ok(state.palms.every(p=>!p.deformation.moved_vertices));
});

for (const mode of [undefined,'spring','supported','balanced']) test((mode ?? 'static')+' a cut under pressure preserves all 65 local bone transforms and the surface of each actor', async () => {
  const {captureBodyState} = await import('../web/body-state.js');
  const {capture} = await import('../scripts/capture-continuity.mjs');
  const source = structuredClone(spec);
  if (mode) source.soft_contact.arm_response = 'spring';
  if (mode==='supported' || mode==='balanced') source.soft_contact.body_response = mode;
  const original = runtime.buildScene(source);
  const {scene} = await capture(source,49,'video','motion',runtime);
  const next = runtime.buildScene(scene);
  for (const i of [0,1,4,16,24,48]) {
    original.draw(49+i);
    next.draw(1+i);
    for (const id of spec.soft_contact.actors) {
      const inspect = view => {
        const group = view.getSceneObject(id);
        const state = captureBodyState(group);
        assert.equal(state.bones.length,65);
        group.traverse(m=>{ if (m.isSkinnedMesh) state.vertices = m.geometry.attributes.position.array; });
        return state;
      };
      const a=inspect(original), b=inspect(next);
      assert.ok(a.bones.every((bone,k)=>bone.every((n,j)=>Math.abs(n-b.bones[k][j])<1e-6)),id+' '+i);
      assert.ok(a.vertices.every((v,k)=>Math.abs(v-b.vertices[k])<1e-6),id+' '+i);
    }
  }
});

test('damped shoulder response transfers equal and opposite impulse and keeps palm alignment', () => {
  const dynamic = structuredClone(spec);
  dynamic.soft_contact.arm_response = 'spring';
  const view = runtime.buildScene(dynamic), reference = runtime.buildScene(spec);
  function sample(v,f) { v.draw(f); return v.getSoftContactState(); }
  const peak = sample(view,49), fixed = sample(reference,49);
  const arm = peak.response.arm;
  assert.ok(arm.swivel_rad>.05 && arm.swivel_rad<Math.PI/12);
  assert.ok(arm.impulse_x_ns[1]>0 && arm.impulse_x_ns[0]===-arm.impulse_x_ns[1]);
  for (let i=0;i<2;i++) {
    const distance = key => Math.hypot(...peak.palms[i][key].map((v,j)=>v-fixed.palms[i][key][j]));
    assert.ok(distance('elbow')>.005);
    assert.ok(distance('wrist')<1e-5);
  }
  for (let f=33;f<=65;f++) {
    const state=sample(view,f);
    assert.ok(state.palm_lateral_offset_m<.001 && state.axial_overlap_m<.002);
  }
  assert.ok(Math.abs(sample(view,66).response.arm.swivel_rad)>1e-5);
  assert.ok(Math.abs(sample(view,85).response.arm.swivel_rad)<1e-5);
  assert.deepEqual(sample(view,49),peak);
  dynamic.soft_contact.point[2]=2;
  assert.equal(sample(runtime.buildScene(dynamic),49).response.arm,undefined);
});

test('spring stops at the joint limit and recovers after sustained pressure', async () => {
  const {armResponse} = await import('../web/arm-response.js');
  const sample = armResponse(0,120,t=>t<120 ? 42 : 0);
  const peak = sample(120);
  assert.equal(peak.swivel_rad,Math.PI/12);
  assert.ok(Math.abs(peak.impulse_x_ns[1]-5040)<1e-6);
  assert.ok(Math.abs(sample(122).swivel_rad)<1e-6);
  assert.deepEqual(sample(120),peak);
  assert.deepEqual(sample(.37),armResponse(0,120,()=>42)(.37));
});

test('both articulated modes enter and leave the gesture continuously', () => {
  for (const spring of [false,true]) {
    const source = structuredClone(spec);
    if (spring) source.soft_contact.arm_response = 'spring';
    const view = runtime.buildScene(source);
    for (const [frame,step] of [[9,1],[89,-1]]) {
      view.draw(frame);
      const before = view.getSoftContactState().palms;
      view.draw(frame+step/64);
      view.getSoftContactState().palms.forEach((p,i) => {
        assert.ok(Math.hypot(...p.elbow.map((v,j)=>v-before[i].elbow[j]))<.0001);
      });
    }
  }
});

test('swivel speed tapers through the soft stop', async () => {
  const {armResponse} = await import('../web/arm-response.js');
  const sample = armResponse(0,1,()=>28);
  const steady = sample(.95);
  assert.ok(steady.limited && steady.swivel_rad<=Math.PI/12);
  let prev = sample(0);
  for (let i=1;i<=240;i++) {
    const cur = sample(i/240);
    assert.ok(Math.abs(cur.speed_rad_s-prev.speed_rad_s)<.16);
    prev=cur;
  }
});

test('supported reaction keeps both feet planted, moves shoulders apart and returns to rest', () => {
  const source = structuredClone(spec);
  Object.assign(source.soft_contact,{arm_response:'spring',body_response:'supported'});
  const view = runtime.buildScene(source);
  const matrix = (id,name) => {
    const bone = view.getSceneObject(id).getObjectByName(name);
    bone.updateWorldMatrix(true,false);
    return bone.matrixWorld.clone();
  };
  view.draw(1);
  const ids = source.soft_contact.actors;
  const feet = () => ids.flatMap(id=>['foot_l','foot_r'].map(name=>matrix(id,name)));
  const base = feet();
  const shoulders = ids.map(id=>matrix(id,'upperarm_r').elements[12]);
  for (const f of [...Array.from({length:113},(_,i)=>i+1),49,1,65,49]) {
    view.draw(f);
    feet().forEach((m,i)=>assert.ok(m.elements.every((n,j)=>Math.abs(n-base[i].elements[j])<1e-5)));
    const state = view.getSoftContactState();
    if (state.phase==='contact') {
      assert.ok(!state.response.missed);
      assert.ok(state.palm_gap_m < .005 && state.axial_overlap_m < .002);
    }
    ids.forEach((id,i)=>{
      const away = (matrix(id,'upperarm_r').elements[12]-shoulders[i])*(i?1:-1);
      if (f===49) assert.ok(away>.003);
      if (f>=89 || f<=33) assert.ok(Math.abs(away)<1e-6);
    });
  }
});

test('limited reach reduces torso travel and an unreachable target produces no lean', () => {
  for (const x of [.42,.425,.43,.435,.44,.445,.6]) {
    const source = structuredClone(spec);
    Object.assign(source.soft_contact,{arm_response:'spring',body_response:'supported',
      palm_stiffness:[12000,12000],compression:.35});
    source.objects[0].location[0]=-x;
    source.objects[1].location[0]=x;
    const view = runtime.buildScene(source);
    view.draw(49);
    const state = view.getSoftContactState();
    if (x < .43) {
      assert.ok(!state.response.reach_limited && !state.response.missed);
      assert.ok(state.palms.every(p=>p.wrist_error_m<.00001));
    } else if (x<=.44) {
      assert.ok(state.response.reach_limited && !state.response.missed);
      assert.ok(state.palms.every(p=>p.wrist_error_m<.00001));
    } else {
      assert.ok(state.response.missed && state.response.force_n===0);
      assert.ok(state.palms.every(p=>p.tilt_rad===0));
    }
  }
});

test('native balanced reach uses the available extension before reducing the lean', () => {
  for (const x of [.43, .438]) {
    const source = structuredClone(spec);
    Object.assign(source.soft_contact, {arm_response:'spring', body_response:'balanced',
      palm_stiffness:[12000,12000], compression:.35});
    source.objects[0].location[0] = -x;
    source.objects[1].location[0] = x;
    const view = runtime.buildScene(source);
    view.draw(49);
    const {response, palms} = view.getSoftContactState();
    assert.equal(!!response.reach_limited, x === .438);
    assert.ok(!response.missed && response.force_n > 0);
    assert.ok(palms.every(p => p.wrist_error_m < .00001));
  }
});

test('balanced stance preserves feet and recovers under asymmetric contact and arbitrary seeks', () => {
  for (const lateral of [-.08,0,.08]) {
    const source = structuredClone(spec);
    Object.assign(source.soft_contact,{arm_response:'spring',body_response:'balanced',
      point:[0,lateral,1.32]});
    const view = runtime.buildScene(source);
    const feet = () => source.soft_contact.actors.flatMap(id=>['foot_l','foot_r'].map(name=>{
      const foot = view.getSceneObject(id).getObjectByName(name);
      foot.updateWorldMatrix(true,false);
      return foot.matrixWorld.elements.slice();
    }));
    const draw = f => { view.draw(f); return view.getSoftContactState(); };
    const peak = draw(49);
    const initial = draw(1);
    const rest = feet();
    peak.response.correction.forEach((c,i)=>{
      const recoil = peak.palms[i].tilt_rad;
      assert.ok(c[2]*recoil < 0 && Math.abs(c[2])<=.65*Math.abs(recoil));
    });
    for (const f of [33,40,49,55,65,70,89,101,45,37]) {
      const current = draw(f);
      feet().forEach((m,i)=>assert.ok(m.every((v,j)=>Math.abs(v-rest[i][j])<1e-5)));
      for (const [i,p] of current.palms.entries()) {
        const {foot_share,margin_m,center_m,pressure_xy_m} = p.stance;
        assert.equal(foot_share[0]+foot_share[1],1);
        assert.ok(foot_share.every(v=>v>0 && v<1));
        assert.ok(margin_m>0);
        if (f===49) {
          assert.ok((pressure_xy_m[0]-center_m[0])*(i?1:-1)>.01);
          assert.ok(Math.abs(foot_share[0]-initial.palms[i].stance.foot_share[0])>.0001);
        }
        if (f>=89) assert.deepEqual(p.stance,initial.palms[i].stance);
      }
    }
    assert.deepEqual(draw(49),peak);
  }
});
