import {confirmedFlights} from '../scripts/flight-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {floorRecorder, motionReview} from '../scripts/motion-review.mjs';
import {simulateLocomotion} from '../scripts/locomotion.mjs';

function fixture() {
  const log = floorRecorder();
  for (let i = 0; i < 960; i++) log.step();
  const pair = {at: 1, track: {tick_hz: 960, metrics: {}, events: [
    {id:'a', tick:240, kind:'touchdown', foot:'L'}, {id:'a', tick:480, kind:'fall'},
  ]}};
  return {log, run: animation => {
    pair.track.metrics.floor_audit = log.result();
    return motionReview(pair, {frames:9, fps:4, ...animation});
  }, pair};
}

test('substeps use post-step time, preserve simultaneous parts, and rank the deepest peak', () => {
  const {log, run} = fixture();
  log.observe(237,'a','footL',.003,false);
  log.observe(238,'a','footL',.004,true);
  log.observe(239,'a','footL',.005,false);
  log.observe(239,'b','footL',.006,false);
  log.observe(241,'a','footL',.003001,false);
  const r = run();
  assert.equal(r.reviewed_steps,960);
  assert.equal(r.episode_count,3);
  assert.deepEqual(r.episodes.map(e=>e.id),['b','a','a']);
  const e = r.episodes[1];
  assert.equal(e.held_at_peak,false);
  assert.equal(e.duration_ms,2*1000/960);
  assert.equal(e.peak_seconds,1.25);
  assert.deepEqual(e.screen_frames,[5,6]);
  assert.deepEqual(r.episodes[2].screen_frames,[6,7]);
  assert.equal(r.visual_inspected,false);
});

test('screen clock applies editorial reverse before speed windows and captured seconds', () => {
  const {pair, log, run} = fixture();
  pair.captured_seconds = [1,1.25,1.5,1.75,2,2,2,2,2];
  log.observe(239,'a','footL',.01,false);
  log.observe(479,'a','footR',.005,false);
  const r = run({editorial_reverse:{start_frame:2,end_frame:5},speed_windows:[{start:.25,end:.5,rate:0}]});
  // Visible physical seconds = 1, 1.75, 1.5, 1.25, 1.25, 2, 2, 2, 2.
  // Edges 1 and 5 are cuts, edge 4 is frozen. The lower boundary is excluded.
  assert.deepEqual(r.cues.map(c=>[c.kind,c.screen_frames,c.direction]),[['fall',[3,4],'reverse']]);
  assert.equal(r.episode_count,1);
  assert.deepEqual(r.episodes[0].screen_frames,[3,4]);
  assert.equal(r.episodes[0].direction,'reverse');
  assert.equal(r.reviewed_steps,480);
});

test('cuts recompute a partial peak, stills do not claim traversal, replays repeat cues only', () => {
  const {pair, log, run} = fixture();
  log.observe(238,'a','footR',.009,false);
  log.observe(239,'a','footR',.008,false);
  log.observe(240,'a','footR',.004,false);
  pair.captured_seconds = [1.25,1.5,1.5,1.25];
  const r = run({frames:4});
  assert.equal(r.episodes[0].peak_m,.004);
  assert.equal(r.reviewed_steps,240);
  assert.deepEqual(r.cues.map(c=>c.direction),['forward','reverse']);
  pair.captured_seconds = [1.25];
  assert.equal(run().coverage,'no_crossing');
  assert.deepEqual(run().cues,[]);
  delete pair.track.metrics.floor_audit;
  assert.equal(motionReview(pair,{fps:4,frames:4}).coverage,'legacy');
});

test('retimed source fractions interpolate captured seconds, including a plateau', () => {
  const {pair, run} = fixture();
  pair.captured_seconds = [1,1.5,2,2,2];
  const r = run({frames:5,speed_windows:[{start:0,end:.5,rate:.5},{start:.5,end:1,rate:0}]});
  assert.deepEqual(r.cues.map(e=>e.screen_frames),[[1,2],[2,3]]);
});

test('bounded report retains global peak even if it occurs last', () => {
  const {log,run}=fixture();
  for (let i=0;i<70;i++) log.observe(2*i,'a','footR',.004+i*.00001,false);
  const r=run();
  assert.equal(r.episodes_omitted,6);
  assert.equal(r.episode_count,70);
  assert.equal(r.episodes[0].peak_tick,138);
});

test('hybrid simulator only measures after the handover and preserves the old peak tick', async () => {
  const spec = JSON.parse(await readFile(new URL('../examples/tropeco-dinamico.json',import.meta.url)));
  spec.body_interaction.locomotion.control='hybrid';
  for(const hz of [960,1920]) {
    const track=await simulateLocomotion(spec,{hz});
    const start=track.events.find(e=>e.kind==='physics_start').tick;
    const {floor_audit: audit,max_floor_at: peak,max_floor_m: depth}=track.metrics;
    assert.equal(audit.steps,(track.samples.length-1)*hz/60-start);
    assert.ok(audit.runs.every(r=>r.start_tick>=start));
    const r=motionReview({...spec.body_interaction,track},spec.animation);
    assert.equal(r.coverage,'substeps');
    if (depth>.003) {
      assert.equal(r.episodes[0].peak_tick,peak.tick);
      assert.ok(Math.abs(r.episodes[0].peak_m-depth)<1e-7);
    } else assert.equal(r.episode_count,0);
  }
});

test('flight requires load on both sides, ascent, descent, progress and opposite stance confirmation', () => {
  const rows = Array.from({length:60},(_,tick)=>({
    tick, x:tick*.002, vy:tick<25?.3:-.3, air:tick>=20 && tick<30,
    side:tick<35?'R':'L',
    R:{on:tick<20,support:tick<20,held:false},
    L:{on:tick>=30,support:tick>=30,held:true},
  }));
  const valid=confirmedFlights(rows,960);
  assert.equal(valid.length,1);
  assert.deepEqual([valid[0].start_tick,valid[0].landing_tick,valid[0].confirmed_tick],[20,30,39]);
  for(const change of [
    r=>r[20].vy=-.1, r=>r[29].vy=.1, r=>r[30].x=0, r=>r[15].R.support=false,
    r=>r[23].air=false, r=>r[39].R.on=true, r=>r.forEach(q=>q.side='R'),
  ]) {
    const copy=structuredClone(rows);
    change(copy);
    assert.equal(confirmedFlights(copy,960).length,0);
  }
  const {run,pair}=fixture();
  pair.track.metrics.flight_audit={a:valid};
  assert.equal(run().flights.length,1);
  pair.captured_seconds=[1.025,1.05];
  assert.deepEqual(run({frames:2}).flights,[]);
  pair.captured_seconds=[1.05,1];
  assert.equal(run({frames:2}).flights[0].direction,'reverse');
});

test('running sequences use physical progression and stop at scuffs, gaps and editorial cuts', () => {
  const rows = Array.from({length:120}, (_, tick) => {
    const air = tick>=20 && tick<30 || tick>=80 && tick<90;
    const left = tick>=30 && tick<80;
    const foot = on => ({on, support:on, held:false, dx:on ? -.14 : .22});
    return {tick, air, side:left?'L':'R', x:tick*.002, vx:1.92,
      vy:tick%60<25?.3:-.3, L:foot(left && !air), R:foot(!left && !air)};
  });
  const {run,pair}=fixture();
  const check = (data=rows, frames=9) => {
    pair.track.metrics.flight_audit={a:confirmedFlights(data,960)};
    return run({frames});
  };
  const result = check();
  const [series] = result.running_sequences;
  assert.equal(series.longest_chain,2);
  assert.equal(series.unique_flights,2);
  assert.equal(series.start_tick,20);
  assert.equal(series.landing_tick,90);
  assert.ok(Math.abs(series.mean_speed_m_s-1.92)<1e-8);
  assert.equal(result.flights[0].exit_foot_offset_m,-.14);
  assert.equal(result.flights[1].launch_speed_m_s,1.92);
  for (const gap of [1,10]) {
    const copy = structuredClone(rows);
    for (const q of copy.slice(45,45+gap)) {
      if (gap===1) q.R.on=true;
      else {q.air=true; q.L.on=q.L.support=false;}
    }
    const broken = check(copy);
    assert.ok(broken.flights.every(f => !f.preceding_step));
    const [split] = broken.running_sequences;
    assert.equal(split.unique_flights,2);
    assert.equal(split.longest_chain,1);
  }
  pair.captured_seconds=[1,1.125,1.125,1];
  const replay=check(rows,4);
  assert.equal(replay.flights.length,4);
  assert.deepEqual(replay.running_sequences,[series]);
  pair.captured_seconds=[1,1.06,1.04,1.125];
  assert.equal(check(rows,4).running_sequences[0].longest_chain,1);
  pair.captured_seconds=[1.125,1.06];
  const [cut]=check(rows,2).running_sequences;
  assert.equal(cut.longest_chain,1);
  assert.equal(cut.start_tick,80);
  delete pair.track.metrics.flight_audit.a[1].previous_start_tick;
  assert.equal(run({frames:2}).running_sequences[0].longest_chain,null);
  assert.deepEqual(check([],2).running_sequences,[{id:'a',unique_flights:0,longest_chain:0}]);
});

test('sole velocities use the foot collider, positive impulses and the local route axes', async () => {
  const { slipSample } = await import('../scripts/contact-slip.mjs');
  const actor = {forward:{x:0,y:0,z:1},right:{x:-1,y:0,z:0}};
  const part = {
    collider:{translation:()=>({x:2,y:1,z:0}),rotation:()=>({x:0,y:1,z:0,w:0})},
    body:{worldCom:()=>({x:0,y:0,z:0}),angvel:()=>({y:0}),linvel:()=>({x:2,y:90,z:1}),velocityAtPoint: p => ({x:p.x,y:40,z:p.z})},
  };
  const contact={
    localContactPoint1:()=>({x:1,y:0,z:0}),
    localContactPoint2:()=>({x:2,y:0,z:3}),
  };
  const sample=slipSample(part, actor);
  sample.add(contact,false,0,0,-.002);
  sample.add(contact,false,0,5,.002);
  assert.equal(sample.finish(8),null);
  sample.add(contact,false,0,1,.001);
  sample.add(contact,true,0,3,-.002);
  assert.deepEqual(sample.finish(8),[8,2.5,-2.25,-.25,-.25,0]);
});

test('dynamic slip counts each physical tick once and recomputes peaks within the edit', () => {
  const {run,pair}=fixture();
  assert.ok(!('dynamic_slip' in run()));
  pair.track.metrics.slip_audit=[
    {id:'a',foot:'L',samples:[[239,7,-7,0],[240,2,-2,0],[479,3,0,3]]},
    {id:'a',foot:'R',samples:[]},
  ];
  pair.captured_seconds=[1.5,1.25,1.25,1.5];
  const [left,right]=run({frames:4}).dynamic_slip;
  assert.equal(left.measured_ticks,2);
  assert.ok(Math.abs(left.distance_m-5/960)<1e-12);
  assert.equal(left.forward_m,-2/960);
  assert.equal(left.right_m,3/960);
  assert.equal(left.peak_tick,479);
  assert.equal(left.peak_forward_m_s,0);
  assert.equal(left.peak_right_m_s,3);
  assert.equal(left.peak_seconds,1.5);
  assert.equal(left.direction,'reverse');
  assert.deepEqual(left.screen_frames,[1,2]);
  assert.equal(right.measured_ticks,0);
  assert.equal(right.peak_tick,undefined);
  assert.ok(!('peak_forward_m_s' in right) && !('peak_right_m_s' in right));
});

test('running contact observations do not include anchored feet or the fall', async () => {
  const scene=JSON.parse(await readFile(new URL('../examples/corrida-dinamica.json',import.meta.url)));
  const held=new Set();
  const track=await simulateLocomotion(scene,{probe({actors,tick}) {
    for (const k of ['L','R']) if (actors[0].body.part('foot'+k).hold) held.add(k+tick);
  }});
  const fall=track.events.find(e=>e.kind==='fall')?.tick ?? Infinity;
  assert.equal(track.metrics.slip_audit.length,2);
  assert.ok(track.metrics.slip_audit.some(a=>a.samples.length));
  for (const {foot,samples} of track.metrics.slip_audit) {
    for (const [tick,speed,f,r] of samples) {
      assert.ok(tick<fall && !held.has(foot+tick));
      assert.ok(speed+1e-8 >= Math.hypot(f,r));
    }
  }
});

test('step speed follows physical launches through reverse and freeze, and never bridges a cut', () => {
  const {run, pair} = fixture();
  const a = {support_tick:9, start_tick:20, landing_tick:30, confirmed_tick:40,
    previous_start_tick:null, start_position_m:2, advance_m:.1, launch_speed_m_s:2.5};
  const b = {...a, support_tick:69, start_tick:80, landing_tick:90, confirmed_tick:100,
    previous_start_tick:20, start_position_m:2.125, launch_speed_m_s:2};
  pair.track.metrics.flight_audit = {a:[a,b]};
  pair.captured_seconds=[1,1.125,1.125,1];
  const review = () => run({frames:pair.captured_seconds.length}).flights;
  const entries = review();
  const expected = {start_tick:20, duration_ms:62.5, landing_to_launch_ms:50000/960,
    mean_speed_m_s:2, launch_speed_delta_m_s:-.5};
  assert.equal(entries.length,4);
  for (const f of entries) assert.deepEqual(f.preceding_step, f.start_tick===80 ? expected : undefined);
  pair.captured_seconds=[1,1.06,1.04,1.125];
  assert.ok(review().every(f=>!f.preceding_step));
  pair.captured_seconds=[1,1.045,1.05,1.055,1.06,1.13];
  const cut=run({frames:6, editorial_reverse:{start_frame:3,end_frame:4}}).flights;
  assert.deepEqual(cut.map(f=>f.screen_frames),[[1,2],[5,6]]);
  assert.ok(cut.every(f=>!f.preceding_step));
  pair.captured_seconds=[1,1.125];
  a.launch_speed_m_s=null;
  assert.ok(review().every(f=>!f.preceding_step));
  a.launch_speed_m_s=0;
  assert.equal(review()[1].preceding_step.launch_speed_delta_m_s,2);
});

test('landing speed window includes first impact, respects physical order and needs a full window', () => {
  for (const hz of [960,1920]) {
    const scale=hz/960, land=30*scale, end=land-1+Math.round(.020*hz);
    const {pair,run}=fixture();
    pair.track.tick_hz=hz;
    pair.captured_seconds=[1,1.125,1.125,1];
    const review=(launch, missing=false)=>{
      const rows=Array.from({length:120*scale}, (_,tick)=>{
        const air=(tick>=20*scale && tick<land) || (tick>=launch && tick<launch+10*scale);
        const left=tick>=land && tick<launch;
        const foot=on=>({on,support:on,held:false});
        const vx=tick<land-1 ? 2 : tick===land-1 ? 2.25 : tick<end ? 1.5 : tick===end ? 0 : 1;
        return {tick,x:tick/hz,air,vx:missing && tick===end ? null : vx,
          vy:tick<(tick<land ? 25*scale : launch+5*scale) ? .5 : -.5,
          side:left?'L':'R',L:foot(left&&!air),R:foot(!left&&!air)};
      });
      pair.track.metrics.flight_audit={a:confirmedFlights(rows,hz)};
      const flights=run({frames:4}).flights;
      assert.equal(flights.length,4);
      assert.ok(flights.every(f=>!('previous_reception' in f)));
      return flights.filter(f=>f.preceding_step).map(f=>f.preceding_step);
    };
    const steps=review(80*scale);
    assert.equal(steps.length,2);
    for (const step of steps) {
      const s=step.speed_change;
      assert.deepEqual(s,{landing_tick:land,reception_end_tick:end,reception_ms:1000*(end-land+1)/hz,
        flight_m_s:.25,reception_m_s:-2.25,remaining_m_s:1});
      assert.equal(s.flight_m_s+s.reception_m_s+s.remaining_m_s,step.launch_speed_delta_m_s);
    }
    for(const steps of [review(80*scale,true),review(end)]) {
      assert.equal(steps.length,2);
      assert.ok(steps.every(s=>!s.speed_change));
    }
  }
});

test('step slip follows the landing foot and the exact speed window through replay and edits', () => {
  for (const hz of [960,1920]) {
    const {pair,run} = fixture();
    pair.track.tick_hz = hz;
    const scale = hz/960, land = 30*scale, end = land-1+Math.round(.020*hz), launch = 80*scale;
    const a = {from:'R', to:'L', support_tick:9*scale, start_tick:20*scale, landing_tick:land,
      confirmed_tick:40*scale, previous_start_tick:null, start_position_m:0, advance_m:.1, launch_speed_m_s:2};
    const b = {...a, from:'L', to:'R', support_tick:69*scale, start_tick:launch, landing_tick:90*scale,
      confirmed_tick:100*scale, previous_start_tick:a.start_tick, start_position_m:.125,
      previous_reception:{before_m_s:2,end_m_s:1,end_tick:end}};
    const metrics = pair.track.metrics;
    metrics.flight_audit = {a:[a,b]};
    const foot = {id:'a',foot:'L',samples:[[land-1,99,99,0],[land,2,-2,0],[end,3,3,0],
      [end+1,4,0,-4],[launch-1,1,0,1],[launch,88,88,0]]};
    metrics.slip_audit = [{...foot,id:'b'}, {...foot,foot:'R'},foot];
    pair.captured_seconds = [1,1.125,1.125,1];
    const steps = () => run({frames:4}).flights.filter(f=>f.preceding_step).map(f=>f.preceding_step.dynamic_slip);
    const hits = steps();
    assert.equal(hits.length,2);
    for (const key of ['reception','remaining']) {
      const [forward, reverse] = hits.map(hit => hit[key]);
      assert.deepEqual(forward.screen_frames,[1,2]);
      assert.deepEqual(reverse.screen_frames,[3,4]);
      assert.equal(forward.direction,'forward');
      assert.equal(reverse.direction,'reverse');
      assert.deepEqual({...forward, direction:'reverse', screen_frames:[3,4]},reverse);
      assert.equal(forward.peak_tick,key==='reception'?end:end+1);
      assert.equal(forward.peak_speed_m_s,key==='reception'?3:4);
      assert.equal(forward.peak_forward_m_s,key==='reception'?3:0);
      assert.equal(forward.peak_right_m_s,key==='reception'?0:-4);
      assert.equal(forward.peak_seconds,1+(forward.peak_tick+1)/hz);
    }
    const {reception, remaining} = hits[0];
    assert.equal(hits[0].foot,'L');
    assert.equal(reception.measured_ticks,2);
    assert.equal(remaining.measured_ticks,2);
    assert.ok(Math.abs(reception.distance_m*hz-5)<1e-10 && Math.abs(reception.forward_m*hz-1)<1e-10);
    assert.ok(Math.abs(remaining.distance_m*hz-5)<1e-10 && Math.abs(remaining.right_m*hz+3)<1e-10);
    pair.captured_seconds = [1,1+(end+1)/hz,1.125,1.15];
    const [split] = steps();
    assert.deepEqual(split.reception.screen_frames,[1,2]);
    assert.deepEqual(split.remaining.screen_frames,[2,3]);
    pair.captured_seconds = [1,1.125,1.125,1];
    foot.samples = [];
    assert.equal(steps()[0].remaining.measured_ticks,0);
    assert.equal(steps()[0].remaining.screen_frames,undefined);
    assert.ok(!('peak_forward_m_s' in steps()[0].remaining));
    metrics.slip_audit.pop();
    assert.deepEqual(steps(),[undefined,undefined]);
    metrics.slip_audit.push(foot);
    pair.captured_seconds = [1,1.06,1.04,1.125];
    assert.deepEqual(steps(),[]);
    pair.captured_seconds = [1,1.125,1.125,1];
    delete b.previous_reception;
    assert.deepEqual(steps(),[undefined,undefined]);
  }
});

test('slip peak keeps the first physical vector when contact velocities cancel or peaks tie', async () => {
  const { slipSample, stepSlip } = await import('../scripts/contact-slip.mjs');
  const { Vector3, Quaternion } = await import('three');
  const foot = {
    collider:{rotation:()=>new Quaternion(), translation:()=>new Vector3()},
    body:{worldCom:()=>({x:0,y:0,z:0}),angvel:()=>({y:0}),linvel:()=>new Vector3(),velocityAtPoint:p=>new Vector3(p.x,0,p.z)},
  };
  const route = {forward:new Vector3(1,0,0),right:new Vector3(0,0,1)};
  const manifold = {localContactPoint1:i=>new Vector3(i ? 3 : -3,0,i ? -4 : 4)};
  const probe = slipSample(foot,route);
  probe.add(manifold,false,0,1,0);
  probe.add(manifold,false,1,3,0);
  const sample = probe.finish(12);
  assert.deepEqual(sample,[12,5,1.5,-2,0,0]);
  const samples = [[11,4,-4,0],sample,[13,5,0,5]];
  const { reception } = stepSlip(samples,'L',11,13,14,960);
  assert.equal(reception.peak_tick,12);
  assert.equal(reception.peak_speed_m_s,5);
  assert.equal(reception.peak_forward_m_s,1.5);
  assert.equal(reception.peak_right_m_s,-2);
});

test('largest measured step uses both phases, one physical count per replay and first complete passage', () => {
  const {pair,run} = fixture();
  const metrics = pair.track.metrics;
  metrics.flight_audit = {a:Array.from({length:5}, (_,i) => ({
    from:i%2 ? 'L':'R', to:i%2 ? 'R':'L', support_tick:10+i*100,
    start_tick:20+i*100, landing_tick:40+i*100, confirmed_tick:50+i*100,
    previous_start_tick:i ? 20+(i-1)*100 : null, start_position_m:i*.2,
    advance_m:.05, launch_speed_m_s:2,
    previous_reception:i ? {before_m_s:2,end_m_s:1,end_tick:58+(i-1)*100} : null,
  }))};
  const left = {id:'a',foot:'L',samples:[[40,5,-5,0],[240,3,-3,0],[259,3,0,3]]};
  const right = {id:'a',foot:'R',samples:[[199,2,2,0],[350,2,-2,0]]};
  metrics.slip_audit=[left,right,{...left,id:'b',samples:[[40,99,99,0]]}];
  pair.captured_seconds=[1.5,1.25,1,1,1.5];
  const get = () => run({frames:pair.captured_seconds.length}).running_sequences[0].step_slip;
  const [l,r]=get();
  assert.equal(l.foot,'L');
  assert.equal(l.measured_steps,2);
  assert.equal(l.max_step.start_tick,220);
  assert.equal(l.max_step.launch_tick,320);
  assert.equal(l.max_step.landing_tick,240);
  assert.equal(l.max_step.measured_ticks,2);
  assert.equal(l.max_step.distance_m,6/960);
  assert.equal(l.max_step.forward_m,-3/960);
  assert.equal(l.max_step.right_m,3/960);
  assert.equal(l.max_step.peak_phase,'reception');
  assert.equal(l.max_step.peak_tick,240);
  assert.equal(l.max_step.peak_forward_m_s,-3);
  assert.equal(l.max_step.direction,'reverse');
  assert.deepEqual(l.max_step.screen_frames,[1,2]);
  assert.equal(r.foot,'R');
  assert.equal(r.measured_steps,2);
  assert.equal(r.max_step.peak_tick,199);
  assert.equal(r.max_step.peak_phase,'remaining');
  assert.deepEqual(r.max_step.screen_frames,[2,3]);
  pair.captured_seconds=[1.3,1,1.5];
  assert.deepEqual(get()[0].max_step.screen_frames,[2,3]); // Partial first pass.
  pair.captured_seconds=[1,1.09,1.08,1.10];
  assert.equal(get(),undefined);
  pair.captured_seconds=[1,1.5];
  left.samples=[];
  right.samples=[];
  assert.equal(get(),undefined);
  right.samples=[[140,0,0,0]];
  assert.equal(get()[0].max_step.distance_m,0);
  assert.equal(get()[0].max_step.peak_tick,140);
  delete metrics.slip_audit;
  assert.equal(get(),undefined);
});

test('per-foot step maximum includes flights beyond the report limit', () => {
  const {pair,run} = fixture();
  const metrics=pair.track.metrics;
  metrics.flight_audit={a:Array.from({length:66},(_,i)=>({
    from:i%2?'L':'R',to:i%2?'R':'L',support_tick:i*100,
    start_tick:i*100+10,landing_tick:i*100+35,confirmed_tick:i*100+45,
    previous_start_tick:i ? (i-1)*100+10 : null,start_position_m:i*.25,advance_m:.1,
    launch_speed_m_s:2,previous_reception:i ? {before_m_s:2,end_m_s:2,end_tick:(i-1)*100+53}:null,
  }))};
  metrics.slip_audit=[{id:'a',foot:'L',samples:[[40,1,1,0],[6499,4,-4,0]]}];
  pair.captured_seconds=[1,8];
  const report=run({frames:2});
  assert.equal(report.flights.length,64);
  assert.equal(report.flights_omitted,2);
  const [item]=report.running_sequences[0].step_slip;
  assert.equal(item.measured_steps,2);
  assert.equal(item.max_step.peak_tick,6499);
  assert.equal(item.max_step.launch_tick,6510);
});

test('30 mm marker counts path across phases, independent of peak, only on the same passage', () => {
  for (const hz of [960,1920]) {
    const {pair, run} = fixture();
    pair.track.tick_hz=hz;
    const metrics=pair.track.metrics;
    const a={from:'R',to:'L',support_tick:1,start_tick:10,landing_tick:30,confirmed_tick:45,
      previous_start_tick:null,start_position_m:0,advance_m:.1,launch_speed_m_s:2};
    const end=30+Math.round(.02*hz)-1;
    const b={...a,from:'L',to:'R',support_tick:103,start_tick:110,landing_tick:120,confirmed_tick:140,
      previous_start_tick:10,start_position_m:.2,previous_reception:{before_m_s:2,end_m_s:2,end_tick:end}};
    metrics.flight_audit={a:[a,b]};
    const foot={id:'a',foot:'L',samples:[[29,100,0,100],[30,.02*hz,-.02*hz,0],[end,.01*hz,.01*hz,0],[110,100,0,100]]};
    metrics.slip_audit=[foot];
    pair.captured_seconds=[1,1+80/hz,1+80/hz,1.25,1];
    const read=()=>run({frames:pair.captured_seconds.length});
    const worst=()=>read().running_sequences[0].step_slip[0].max_step;
    assert.ok(!('first_over_30mm' in worst()));
    foot.samples.splice(3,0,[90,1,1,0],[109,2,0,-2]);
    const step=worst();
    assert.deepEqual(step.screen_frames,[1,2]);
    const hit=step.first_over_30mm;
    assert.equal(hit.tick,90);
    assert.equal(hit.phase,'remaining');
    assert.equal(hit.physical_seconds,1+91/hz);
    assert.equal(hit.since_landing_ms,60000/hz);
    assert.equal(hit.until_launch_ms,20000/hz);
    assert.ok(Math.abs(hit.distance_m-.03-1/hz)<1e-12);
    assert.deepEqual(hit.screen_frames,[3,4]);
    const [first,reverse]=read().flights.filter(f=>f.preceding_step).map(f=>f.preceding_step.dynamic_slip.first_over_30mm);
    assert.deepEqual(first,hit);
    assert.deepEqual(reverse,{...hit,direction:'reverse',screen_frames:[4,5]});
    foot.samples[1]=[30,.031*hz,-.031*hz,0];
    assert.equal(worst().first_over_30mm.phase,'reception');
    assert.equal(worst().first_over_30mm.since_landing_ms,0);
    pair.captured_seconds=[1,1+80/hz,1+70/hz,1.25];
    assert.equal(read().running_sequences[0].step_slip,undefined);
  }
});

test('last observed anchor release isolates the dynamic tail across replay, pauses and cuts', () => {
  for (const hz of [960,1920]) {
    const scale=hz/960, {run,pair}=fixture();
    pair.track.tick_hz=hz;
    const rows=Array.from({length:120*scale},(_, tick) => {
      const t=tick/scale;
      const air=t>=20 && t<30 || t>=80 && t<90;
      const left=t>=30 && t<80;
      const foot=on=>({on,support:on,held:on && (t<48 || t>=52 && t<60)});
      return {tick,air,side:left?'L':'R',x:t*.002,vx:1.92,vy:t%60<25?.3:-.3,
        L:foot(left && !air), R:foot(!left && !air)};
    });
    const f=60*scale, launch=80*scale;
    const metrics=pair.track.metrics;
    const samples=[[48*scale,3,0,3],[f,2,2,0],[launch-1,4,-4,0],[launch,33,0,33]];
    metrics.slip_audit=[{id:'a',foot:'L',samples}];
    pair.captured_seconds=[1,1+60/960,1+60/960,1.125,1];
    const review=()=>{
      metrics.flight_audit={a:confirmedFlights(rows,hz)};
      return run({frames:pair.captured_seconds.length});
    };
    const result=review();
    const [front,reverse]=result.flights.filter(e=>e.preceding_step).map(e=>e.preceding_step.dynamic_slip.after_release);
    assert.deepEqual(front,{first_free_tick:f,until_launch_ms:1000*(launch-f)/hz,
      physical_seconds:1+(f+1)/hz,screen_frames:[3,4],direction:'forward',measured_ticks:2,distance_m:6/hz});
    assert.deepEqual(reverse,{...front,screen_frames:[4,5],direction:'reverse'});
    const worst=result.running_sequences[0].step_slip[0].max_step;
    assert.ok(Math.abs(worst.distance_m-9/hz)<1e-12);
    assert.deepEqual(worst.after_release,front);
    samples[1].push(-1);
    const tailOf=e=>e.preceding_step.dynamic_slip.after_release;
    assert.ok(!tailOf(review().flights.find(e=>e.preceding_step)).projection);
    samples[2].push(0);
    for (const e of review().flights.filter(e=>e.preceding_step)) {
      const p=tailOf(e).projection;
      assert.equal(p.translation_m,-1/hz);
      assert.ok(Math.abs(p.rotation_m-7/hz)<1e-12);
    }
    samples[1].push(-2);
    assert.equal(tailOf(review().flights.find(e=>e.preceding_step)).rotation_axes,undefined);
    assert.equal(tailOf(review().flights.find(e=>e.preceding_step)).vertical_peak,undefined);
    samples[2].push(1);
    for (const e of review().flights.filter(e=>e.preceding_step)) {
      const {projection, rotation_axes:axes}=tailOf(e);
      assert.equal(axes.vertical_m,-1/hz);
      assert.deepEqual(tailOf(e).first_10ms,{duration_ms:1000*Math.round(.010*hz)/hz,
        measured_ticks:1,distance_m:2/hz,vertical_m:-2/hz});
      assert.deepEqual(tailOf(e).vertical_peak,{tick:f,projection_m_s:-2,slip_speed_m_s:2,
        physical_seconds:1+(f+1)/hz,screen_frames:tailOf(e).screen_frames,direction:tailOf(e).direction});
      assert.ok(Math.abs(axes.horizontal_m+axes.vertical_m-projection.rotation_m)<1e-12);
    }
    samples.splice(1);
    const get=()=>review().flights.find(e=>e.preceding_step).preceding_step.dynamic_slip;
    assert.equal(get().after_release.measured_ticks,0);
    rows[launch-1].L.held=true;
    assert.ok(!('after_release' in get()));
    for(const r of rows) r.L.held=false;
    assert.ok(!('after_release' in get()));
    rows[f-1].L.held=true;
    delete rows[f].L.held;
    assert.ok(!('after_release' in get()));
    rows[f].L.held=false;
    pair.captured_seconds=[1,1.06,1.04,1.125];
    assert.equal(review().running_sequences[0].step_slip,undefined);
  }
});

test('contact projections separate COM motion and rotation before combining impulses', async () => {
  const {slipSample, stepSlip} = await import('../scripts/contact-slip.mjs');
  const {Quaternion,Vector3} = await import('three');
  const route={forward:new Vector3(1,0,0),right:new Vector3(0,0,1)};
  const collider={translation:()=>new Vector3(), rotation:()=>new Quaternion()};
  function observe(speed, spin, points) {
    const body={worldCom:()=>new Vector3(),angvel:()=>new Vector3(0,0,spin),linvel:()=>new Vector3(speed,20,0),
      velocityAtPoint:p=>new Vector3(speed-spin*p.y,20+spin*p.x,0)};
    const probe=slipSample({body,collider},route);
    const contact={localContactPoint1:i=>new Vector3(0,points[i],0)};
    points.forEach((_,i)=>probe.add(contact,false,i,1,0));
    return probe.finish(3);
  }
  const split=sample=>stepSlip([sample],'R',1,2,5,1000,3).after_release.projection;
  assert.deepEqual(split(observe(3,0,[1])), {translation_m:.003,rotation_m:0});
  assert.deepEqual(split(observe(0,3,[1])), {translation_m:0,rotation_m:.003});
  assert.deepEqual(split(observe(3,3,[1])), {translation_m:0,rotation_m:0});
  assert.deepEqual(split(observe(3,2,[1])), {translation_m:.003,rotation_m:-.002});
  // Velocities +2 and -2 have zero mean, but both points slide.
  assert.deepEqual(observe(1,2,[-.5,1.5]), [3,2,0,0,0,0]);
  assert.deepEqual(stepSlip([[3,1,1,0,null]],'R',1,2,5,1000,3).after_release.projection,undefined);
});

test('vertical spin uses the foot COM, contact direction and normal impulse on each point', async () => {
  const {slipSample,stepSlip} = await import('../scripts/contact-slip.mjs');
  const {Quaternion,Vector3} = await import('three');
  const center=new Vector3(1,0,3);
  const body={worldCom:()=>center,angvel:()=>new Vector3(0,2,1),linvel:()=>new Vector3(1,0,0),
    velocityAtPoint:p=>new Vector3(1+2*(p.z-3)-p.y,p.x-1,-2*(p.x-1))};
  const collider={translation:()=>new Vector3(1,1,2),rotation:()=>new Quaternion()};
  const probe=slipSample({body,collider},{forward:new Vector3(0,0,1),right:new Vector3(-1,0,0)});
  const contacts={localContactPoint2:i=>new Vector3(0,0,i ? 2 : 0)};
  probe.add(contacts,true,0,1,0);
  probe.add(contacts,true,1,3,0);
  const point=probe.finish(15);
  assert.deepEqual(point,[15,2,0,-1,.5,2]);
  const tail=stepSlip([point],'L',11,12,16,1000,14).after_release;
  assert.deepEqual(tail.rotation_axes,{vertical_m:.002,horizontal_m:-.0005});
  assert.equal(tail.projection.rotation_m,.0015);
});

test('strongest vertical projection is signed, simultaneous and confined to the released foot interval', async () => {
  const {stepSlip} = await import('../scripts/contact-slip.mjs');
  const peak=(a,b)=>stepSlip([[2,8,0,0,0,9],[3,.1,0,0,0,a],[5,.4,0,0,0,b],[6,9,0,0,0,10]],
    'L',2,2,6,1000,3).after_release.vertical_peak;
  assert.deepEqual(peak(-3,3),{tick:3,projection_m_s:-3,slip_speed_m_s:.1});
  assert.deepEqual(peak(1,-4),{tick:5,projection_m_s:-4,slip_speed_m_s:.4});
  assert.equal(peak(0,0).tick,3);
  assert.equal(peak(null,3),undefined);
});

test('first 10 ms after release use physical ticks, including gaps, and require full coverage', async () => {
  const {stepSlip} = await import('../scripts/contact-slip.mjs');
  for (const hz of [960,1920]) {
    const n=Math.round(.010*hz), begin=30;
    const rows=[[-1,9,0,0,0,9],[2,1,0,0,0,-2],[n-1,2,0,0,0,1],[n,5,0,0,0,7]]
      .map(([offset,...data])=>[begin+offset,...data]);
    const early=(samples,duration)=>stepSlip(samples,'R',10,20,begin+duration,hz,begin).after_release.first_10ms;
    const expected={duration_ms:1000*n/hz,measured_ticks:2,distance_m:3/hz,vertical_m:-1/hz};
    assert.deepEqual(early(rows,n),expected);
    assert.deepEqual(early(rows,n+2),expected);
    assert.equal(early(rows,n-1),undefined);
    assert.equal(early(rows.slice(-1),n+2),undefined);
    rows[2].pop();
    assert.equal(early(rows,n+2),undefined);
  }
});
