import { describeTransportClock, editorialFrameAt } from '../web/transport-clock.js';
import { contactTime } from '../web/soft-contact.js';

const LIMIT = .003;
const REPORT_LIMIT = 64;

// Record only out-of-tolerance poses. Keep every depth so a cut through a
// run can have its own peak. A kinematic hold is not a measured impulse.
export function floorRecorder() {
  const runs = [], latest = new Map();
  let steps = 0;
  return {
    step() { steps++; },
    observe(tick, id, part, depth, held) {
      if (!(depth > LIMIT)) return;
      const key = id + '/' + part;
      let run = latest.get(key);
      if (!run || run.start_tick + run.depths_m.length !== tick || run.held !== held) {
        run = {id, part, start_tick: tick, held, depths_m: []};
        runs.push(run);
        latest.set(key, run);
      }
      run.depths_m.push(depth);
    },
    result() { return {threshold_m: LIMIT, steps, runs}; },
  };
}

// The same clock as the scene viewer. Crossings are
// half-open in source time in both directions. No interpolation across edits.
export function motionReview(pair, animation) {
  const {tick_hz: hz, metrics, events = []} = pair.track;
  const audit = metrics?.floor_audit;
  const fps = animation.fps ?? 24;
  const edges = [];
  let prev;
  for (let frame = 1; frame <= animation.frames; frame++) {
    const authored = editorialFrameAt(frame, animation.editorial_reverse);
    const clock = describeTransportClock(frame, animation, authored);
    const time = contactTime(pair, clock.sourceFrame, fps);
    if (prev && Math.abs(authored - prev.authored) === 1 && Math.abs(time - prev.time) > 1e-9) {
      const lo = Math.min(time, prev.time), hi = Math.max(time, prev.time);
      const direction = time > prev.time ? 'forward' : 'reverse';
      edges.push({lo, hi, frame, direction});
    }
    prev = {authored, time};
  }
  const at = step => pair.at + step / hz;
  const crosses = (edge, t) => t > edge.lo + 1e-9 && t <= edge.hi + 1e-9;
  const bracket = edge => ({screen_frames: [edge.frame-1, edge.frame], direction: edge.direction});
  const cues = [];
  for (const edge of edges) {
    const crossed = events.filter(e => crosses(edge, at(e.tick)));
    if (edge.direction === 'reverse') crossed.reverse();
    for (const {tick, kind, id, force_n} of crossed)
      cues.push({kind, id, force_n, tick, physical_seconds: at(tick), ...bracket(edge)});
  }
  const review = {time_axis: 'screen', visual_inspected: false,
    cues: cues.slice(0, REPORT_LIMIT), cues_omitted: Math.max(0, cues.length - REPORT_LIMIT)};
  if (!Number.isSafeInteger(audit?.steps) || audit.steps < 0 || audit.steps > hz * 12 || !Array.isArray(audit.runs)) return {...review, coverage: 'legacy'};
  if (!audit.steps) return {...review, coverage: 'reference_only'};

  // Mark each physical instant once, even when replayed. A pose measured
  // after world.step(tick) belongs to step tick+1, unlike a command cue.
  const visible = new Map();
  for (const edge of edges) {
    const first = Math.max(0, Math.floor((edge.lo - pair.at + 1e-9) * hz));
    const end = Math.min(audit.steps, Math.floor((edge.hi - pair.at + 1e-9) * hz));
    for (let tick = first; tick < end; tick++) if (!visible.has(tick)) visible.set(tick, edge);
  }
  const episodes = [], latest = new Map();
  for (const {id, part, start_tick, held, depths_m} of audit.runs) {
    const key = id + '/' + part;
    for (const [i, depth] of depths_m.entries()) {
      const tick = start_tick + i, edge = visible.get(tick);
      if (!edge) continue;
      let episode = latest.get(key);
      if (!episode || episode.end_tick + 1 !== tick) {
        episode = {id, part, start_tick: tick, peak_m: 0};
        latest.set(key, episode);
        episodes.push(episode);
      }
      episode.end_tick = tick;
      if (depth > episode.peak_m) Object.assign(episode, {
        peak_m: depth, peak_tick: tick, peak_seconds: at(tick+1), held_at_peak: held, ...bracket(edge),
      });
    }
  }
  episodes.sort((a,b) => b.peak_m - a.peak_m || a.peak_tick - b.peak_tick);
  for (const e of episodes) e.duration_ms = (e.end_tick - e.start_tick + 1) * 1000 / hz;
  return {...review, coverage: visible.size ? 'substeps' : 'no_crossing',
    tick_hz: hz, reviewed_steps: visible.size, threshold_m: audit.threshold_m,
    episode_count: episodes.length, episodes: episodes.slice(0, REPORT_LIMIT),
    episodes_omitted: Math.max(0, episodes.length - REPORT_LIMIT)};
}
