// This control is compiled with the real take planner. It deliberately fails
// without the local UAL1 seat provider. No rig or preview is saved here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engine } from '../scripts/node-scene.mjs';
import { segmentAt } from '../web/directed-segments.js';
import { measureGestures, summarizeVisibility } from '../web/gesture-visibility.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const scene = JSON.parse(execFileSync(process.env.LOW_POLY_PYTHON || 'python3', ['-B', 'tests/test_contratempo_take.py'], {
  cwd:root, env:{...process.env, PYTHONPATH:root, LOW_POLY_PROJECT_ROOTS:'[]', LOW_POLY_UPDATE_CHECK:'0'},
}));
const api = await engine();
await api.preloadRiders(scene);
const ids = ['ela', 'ele'];
const map = (f) => Object.fromEntries(ids.map(id => [id, f(id)]));
const range = (first, last) => Array.from({length:last-first+1}, (_,i) => first+i);
const frames = range(1,336);
const bone = (v,id,name) => v.getSceneObject(id).getObjectByName(name);
const record = (name,value) => {
  if (process.env.ACTING_EVIDENCE) writeFileSync(join(process.env.ACTING_EVIDENCE, name+'.json'), JSON.stringify(value));
};

function matrices(v) {
  v.scene.updateMatrixWorld(true);
  const values = [];
  for (const id of ids) v.getSceneObject(id).traverse(o => {
    if (o.isBone) values.push(...o.matrixWorld.elements);
  });
  assert.equal(values.length, 2*65*16);
  return values;
}

function lights(v) {
  const values = [];
  v.scene.traverse(o => {
    if (o.isLight) values.push([o.type,o.position.toArray(),o.target?.position.toArray(),o.intensity,o.color.toArray()]);
  });
  assert.ok(values.length >= 2);
  return values;
}

function maxDelta(a,b) {
  let max = 0;
  for (let i=0;i<a.length;i++) max = Math.max(max, Math.abs(a[i]-b[i]));
  return max;
}

test('336 instants, 130 matrices, shuffled seeks, opposite view orders, fixed light', () => {
  const v = api.buildScene(scene), reference = [], poses = [];
  const cams = ['camera', ...scene.cameras.map(c=>'camera:'+c.id)], rig = lights(v);
  for (const q of frames) {
    v.draw(q);
    reference.push(matrices(v));
    assert.deepEqual(lights(v),rig);
    for (const key of q%2 ? cams : cams.toReversed()) {
      v.draw(q,key);
      assert.deepEqual(lights(v),rig);
      assert.ok(maxDelta(reference[q-1],matrices(v)) <= 1e-6);
      poses.push({key,q,...v.getCameraPose()});
    }
    assert.equal(v.getEvaluationCounts().world,q);
    assert.equal(v.getEvaluationCounts().actors,2*q);
  }
  const shuffled = frames.slice();
  let seed=20261219;
  for (let i=335;i>0;i--) {
    seed=(Math.imul(1664525,seed)+1013904223)>>>0;
    const j=seed%(i+1);
    [shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]];
  }
  const other=api.buildScene(scene);
  let worst=0, seam=0;
  for (const q of shuffled) {
    other.draw(q,cams[q%cams.length]);
    worst=Math.max(worst,maxDelta(reference[q-1],matrices(other)));
    other.draw(q,'camera');
    worst=Math.max(worst,maxDelta(reference[q-1],matrices(other)));
    if (q===1 || q===336) continue;
    v.draw(q-1e-5);
    const a=matrices(v);
    v.draw(q+1e-5);
    const b=matrices(v);
    for (let i=12;i<a.length;i+=16)
      seam=Math.max(seam,Math.hypot(a[i]-b[i],a[i+1]-b[i+1],a[i+2]-b[i+2]));
  }
  assert.ok(worst<=1e-6 && seam<=.001,JSON.stringify({worst,seam}));
  for (const [name,a,b] of [['palco',1,36],['interrupcao',73,120],['perfil',265,336]]) {
    const path=poses.filter(p=>p.key==='camera:'+name && p.q>=a && p.q<=b);
    assert.equal(path.length,b-a+1);
    const dist=path.map(p=>Math.hypot(...p.location.map((x,i)=>x-p.target[i])));
    const sign=name==='perfil'?1:-1;
    assert.ok(sign*(dist.at(-1)-dist[0])>.2);
    assert.ok(dist.every((d,i)=>!i || (d-dist[i-1])*sign>=-1e-9));
    assert.ok(path.every(p=>Math.abs(p.lens-path[0].lens)<1e-10));
  }
  record('cameras',{rig,poses,worst,seam,shuffled});
});

test('one-second upper-body clock, both anatomical sides and actual retargeted tracks', () => {
  const v=api.buildScene(scene);
  for (const id of ids) {
    const model=scene.objects.find(o=>o.id===id).actor.model;
    const sample=api.createDirectedSampler('ual1/Dance_Loop',model);
    const windows=scene.direction.performances.filter(p=>p.actor===id && p.clip==='ual1/Dance_Loop');
    for (const part of windows) {
      const start=part.interval.first;
      const probes=[...range(start,part.interval.last),...[-.001,0,.001].flatMap(e=>[start+24+e,start+60+e])];
      for (const q of probes) {
        v.draw(q);
        const p=v.getDirectedState(id).performance;
        const time=(part.offset_s+(q-start)/24)%1;
        assert.ok(Math.abs(p.seconds-time)<1e-8);
        if (p.weight!==1) continue;
        const pose=sample(time);
        for (const name of ['spine_01','spine_02','spine_03','upperarm_l','upperarm_r','lowerarm_l','lowerarm_r','hand_l','hand_r']) {
          const expected=pose.getObjectByName(name).quaternion.clone().normalize();
          assert.ok(bone(v,id,name).quaternion.clone().normalize().angleTo(expected)<1e-6,id+' '+q+' '+name);
        }
      }
    }
  }
  for (const clip of ['ual1/Idle_Loop','ual1/Dance_Loop']) {
    const duration=api.resolveDirectedClip(clip).duration;
    const score={clips:[{clip,start:1,end:337,finish:336,enter:0,leave:0,offset:.25,repeat:'loop'}]};
    for (const q of [1,24.999,25,25.001,60.999,61,61.001,336])
      assert.equal(segmentAt(score,q,24).seconds,(.25+(q-1)/24)%duration);
  }
});

function checkStory(rows) {
  // Read hand elevation in world space, independently of the clip metadata.
  const raised=(id,q)=>Math.min(...['left_hand','right_hand'].map(k=>rows[q-1][id].anchors[k][2]))-(id==='ela'?.77:0) > 1;
  const onset=id=>range(165,228).find(q=>raised(id,q));
  assert.ok(rows.every(r=>r.ele.maxX<1 && r.ela.minX>2.5),'gap crossed');
  assert.ok(range(1,73).every(q=>raised('ela',q)) && range(85,204).every(q=>!raised('ela',q)),'missing pause');
  assert.ok(onset('ele') && onset('ela'),'missing gesture');
  assert.ok(onset('ele')<onset('ela'),'initiative reversed');
  assert.ok(onset('ele')<=179 && onset('ela')>=204 && onset('ela')<=218);
  assert.ok(range(179,336).every(q=>raised('ele',q)) && range(218,336).every(q=>raised('ela',q)),'gesture lost');
}

test('support, rise, head inclination, transfer, clear gap and counterexamples', () => {
  const v=api.buildScene(scene), origin={};
  const rows=frames.map(q=>{
    v.draw(q);
    v.scene.updateMatrixWorld(true);
    const pair=map(id=>{
      const {transition:t,anchors,performance}=v.getDirectedState(id);
      assert.deepEqual(t.issues,[]);
      for (const f of t.feet) {
        assert.ok(f.clearance>=-.003);
        if (id==='ele') {
          if (f.state==='plant') assert.ok(f.drift<=.01 && Math.abs(f.gap)<=.003);
          else assert.ok(f.side==='R' && q>=149 && q<159 && f.state==='swing');
        } else {
          assert.equal(f.state,'plant');
          const [x,y,z]=f.point.position;
          const ref=origin[f.side]??=f.point;
          assert.equal(f.point.part,ref.part);
          assert.equal(f.point.index,ref.index);
          assert.ok(Math.hypot(x-ref.position[0],z-ref.position[2])<=.01 && Math.abs(y-.77)<=.003);
        }
      }
      const box=new api.THREE.Box3().setFromObject(v.getSceneObject(id),true);
      return {anchors,performance,feet:t.feet,minX:box.min.x,maxX:box.max.x,
        head:bone(v,id,'Head').getWorldQuaternion(new api.THREE.Quaternion()).normalize().toArray()};
    });
    const {seatGap,issues}=v.getSeatState();
    assert.deepEqual(issues,[]);
    if(q<=129) assert.ok(Math.abs(seatGap)<=.003);
    return {q,...pair,seatGap};
  });
  record('curves',rows);
  const head=q=>new api.THREE.Quaternion().fromArray(rows[q-1].ela.head);
  const lift=head(120).multiply(head(107).invert());
  // Facing -X, lifting the face rotates about world -Z.
  assert.ok(lift.z*Math.sign(lift.w)<-.18,JSON.stringify(lift));
  assert.ok(rows[158].ele.anchors.head[2]-rows[128].ele.anchors.head[2]>.3);
  assert.ok(rows[144].ele.anchors.head[0]-rows[128].ele.anchors.head[0]>.3);
  checkStory(rows);
  // Re-sample actual alternate performances. A changed clip label alone
  // must never suffice to detect (or to certify) the initiative.
  function variant(change,id,first,last) {
    const spec=structuredClone(scene);
    change(spec);
    const other=api.buildScene(spec);
    const copy=structuredClone(rows);
    for (const q of range(first,last)) {
      other.draw(q);
      other.scene.updateMatrixWorld(true);
      const box=new api.THREE.Box3().setFromObject(other.getSceneObject(id),true);
      const {anchors}=other.getDirectedState(id);
      copy[q-1][id]={anchors,minX:box.min.x,maxX:box.max.x};
    }
    return copy;
  }
  const changed=variant(s=>{
    s.objects.find(o=>o.id==='ela').keyframes=[{frame:265,location:[4,0,.77]},{frame:301,location:[2,0,.77]}];
  },'ela',301,301);
  assert.throws(()=>checkStory(changed),/gap crossed/);
  const lost=variant(s=>{
    s.direction.performances=s.direction.performances.filter(p=>p.event!=='oferta');
  },'ele',165,228);
  assert.throws(()=>checkStory(lost),/missing gesture/);
  const reversed=variant(s=>{
    s.direction.performances.find(p=>p.event==='oferta').interval.first=216;
  },'ele',165,228);
  assert.throws(()=>checkStory(reversed),/initiative reversed/);
});

test('reject competing roots and out-of-range clocks before drawing', () => {
  for (const change of [
    s=>{s.choreography.plan.events[2].cues.push({target:'object:assento',at:5,rotation_z:2});},
    s=>{s.direction.performances.find(p=>p.event==='oferta').interval.first=159;},
    s=>{s.direction.performances.find(p=>p.event==='frase').offset_s=1;},
    s=>{s.direction.performances.find(p=>p.event==='frase').repeat='once';},
  ]) {
    const copy=structuredClone(scene);
    change(copy);
    assert.throws(()=>api.buildScene(copy),/Sitting_Exit|indisponível/);
  }
});

test('seat inspection is mandatory once per encoded frame even without direction', () => {
  const spec = structuredClone(scene);
  delete spec.direction;
  spec.animation.frames = 8;
  Object.assign(spec.objects.find(o=>o.id==='ele').actor.seat_exit,{first:2,last:5});
  const event = spec.choreography.plan.events[2];
  Object.assign(event,{setup_at:0,at:1.5/24,resolve_at:7/24});
  spec.choreography = {plan:{events:[event]},tracks:[]};
  const view = api.buildScene(spec);
  const inspect = view.getSeatState;
  let calls = 0;
  view.getSeatState = () => {
    calls++;
    const state = inspect();
    return state.frame === 3 ? undefined : state;
  };
  view.draw(4);
  assert.equal(calls,0);
  const report = api.auditChoreography(view,spec);
  const seat = report.checks.find(c=>c.kind==='seat_support');
  assert.equal(calls,8);
  assert.equal(seat.samples,7);
  assert.deepEqual(seat.failed_frames,[3]);
  assert.equal(report.status,'review');
  for (const target of ['object:ele','joint:assento:pivot']) {
    event.cues = [{target,at:1/24,...(target.startsWith('joint:') ? {angle:1} : {rotation_z:1})}];
    assert.throws(()=>api.buildScene(spec),/Sitting_Exit/);
  }
});

test('cropped head blocks a required beat even when the edit intentionally delays it', () => {
  const copy=structuredClone(scene);
  copy.cameras.push({...copy.cameras.find(c=>c.id==='iniciativa'),id:'corte',target:[0,0,.15],lens:45});
  const v=api.buildScene(copy);
  const rule={camera:'camera:corte',actor:'ele',event:'sair',anchor:'head',interval:{first:159,last:159},visibility:'required'};
  v.draw(159,rule.camera);
  matrices(v);
  v.camera.updateMatrixWorld();
  const rows=measureGestures(v,copy,[rule],{frame:159,camera:rule.camera});
  assert.ok(rows[0].reasons.includes('out_of_frame'));
  assert.equal(summarizeVisibility(rule,rows,{delayedUntil:159}).blocking,true);
  // A geometry-only test cannot certify rendered contrast.
  assert.equal(summarizeVisibility(rule,[],{delayedUntil:159}).blocking,true);
});

test('stationary dance transfers weight, settles through the pause and preserves sole contacts on seeks', () => {
  const spec = structuredClone(scene);
  const parts = spec.direction.performances.filter(p => p.actor === 'ela' && p.clip);
  for (const part of parts) part.channel = 'dance';
  spec.choreography.plan.events.find(e => e.id === 'escuta').resolve_at = 203/24;
  parts[1].interval = {first:parts[0].interval.last+1, last:parts[2].interval.first-1};
  for (const sway of [1, 1.32]) {
    parts[0].sway = sway;
    const v = api.buildScene(spec), reference = [];
    const points = frames.map(q => {
      v.draw(q);
      reference.push(matrices(v));
      const t = v.getDirectedState('ela').transition;
      assert.deepEqual(t.issues, []);
      assert.ok(t.feet.every(f => f.state === 'plant' && f.residual < .001));
      return bone(v, 'ela', 'pelvis').getWorldPosition(new api.THREE.Vector3());
    });
    const span = ps => Math.max(...ps.flatMap(p => ps.map(other => p.distanceTo(other))));
    assert.ok(Math.abs(span(points.slice(0,24)) - (sway === 1 ? .14682 : .19256)) < .001);
    assert.ok(span(points.slice(100,190)) < .001);
    for (const q of [336,2,120,218,1,91,15]) {
      v.draw(q,'camera:maos');
      assert.ok(maxDelta(reference[q-1], matrices(v)) < 1e-6);
    }
  }
  // With neither ramp specified the outgoing samples still approach
  // the next pose. Reaching the joint in reverse must give the same pose.
  for (const part of parts) { part.blend_in = 0; part.blend_out = 0; }
  const joined = api.buildScene(spec);
  const cut = parts[2].interval.first;
  const hand = frame => {
    joined.draw(frame);
    assert.deepEqual(joined.getDirectedState('ela').transition.issues, []);
    return bone(joined, 'ela', 'hand_r').getWorldPosition(new api.THREE.Vector3());
  };
  const from = hand(cut - 3), last = hand(cut - 1), to = hand(cut);
  assert.ok(last.distanceTo(to) < from.distanceTo(to) * .6);
  assert.ok(last.distanceTo(hand(cut - 1)) < 1e-7);
  parts[0].sway = 2;
  assert.throws(() => api.buildScene(spec), /Dança/);
});

test('body motion locates the response to standing up without grading a held pose', () => {
  const spec = structuredClone(scene);
  const v = api.buildScene(spec);
  const report = api.auditChoreography(v, spec);
  const motion = report.body_motion;
  assert.equal(motion.reference, 'actor_root');
  assert.equal(motion.omitted, 0);
  const exit = motion.windows.find(r => r.event === 'sair' && r.actor === 'ele');
  assert.equal(exit.beat, 129);
  const { pelvis, head } = exit.peaks.from_beat;
  assert.ok(head.frame < pelvis.frame && pelvis.frame <= exit.last);
  assert.ok(pelvis.mm > 20);
  assert.ok(!report.checks.some(c => c.kind === 'body_motion'));
  const before = exit.peaks.before;
  assert.equal(before.pelvis.frame, null);
  assert.equal(before.pelvis.mm, 0);
});
