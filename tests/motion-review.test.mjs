import test from 'node:test';
import assert from 'node:assert/strict';
import {floorRecorder, motionReview} from '../scripts/motion-review.mjs';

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
