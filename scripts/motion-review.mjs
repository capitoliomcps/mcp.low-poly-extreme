import { reviewSlip, stepSlip, stepSlipSummary } from './contact-slip.mjs';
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

// The same clock as lowPolyDrawFrame -> locomotionView. Crossings are
// half-open in source time in both directions. No interpolation across edits.
export function motionReview(pair, animation) {
  const {tick_hz: hz, metrics, events = []} = pair.track;
  const audit = metrics?.floor_audit;
  const fps = animation.fps ?? 24;
  const edges = [];
  let segment = 0;
  let prev;
  for (let frame = 1; frame <= animation.frames; frame++) {
    const authored = editorialFrameAt(frame, animation.editorial_reverse);
    const clock = describeTransportClock(frame, animation, authored);
    const time = contactTime(pair, clock.sourceFrame, fps);
    if (prev && Math.abs(authored - prev.authored) !== 1) segment++;
    else if (prev && Math.abs(time - prev.time) > 1e-9) {
      const lo = Math.min(time, prev.time), hi = Math.max(time, prev.time);
      const direction = time > prev.time ? 'forward' : 'reverse';
      if (edges.length && edges.at(-1).direction !== direction) segment++;
      edges.push({lo, hi, frame, direction, segment});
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
    for (const {tick, kind, id, foot, force_n} of crossed)
      cues.push({kind, id, foot, ...(force_n != null && {force_n}), tick, physical_seconds: at(tick), ...bracket(edge)});
  }
  const review = {time_axis: 'screen', visual_inspected: false,
    cues: cues.slice(0, REPORT_LIMIT), cues_omitted: Math.max(0, cues.length - REPORT_LIMIT)};
  if (!audit) return {...review, coverage: 'legacy'};
  if (!audit.steps) return {...review, coverage: 'reference_only'};

  // Mark each physical instant once, even when replayed. A pose measured
  // after world.step(tick) belongs to step tick+1, unlike a command cue.
  const visible = new Map();
  const start = events.find(e => e.kind === 'physics_start')?.tick ?? 0;
  for (const edge of edges) {
    const first = Math.max(start, Math.floor((edge.lo - pair.at + 1e-9) * hz));
    const end = Math.min(start + audit.steps, Math.floor((edge.hi - pair.at + 1e-9) * hz));
    for (let tick = first; tick < end; tick++) if (!visible.has(tick)) visible.set(tick, edge);
  }
  if (metrics.slip_audit) review.dynamic_slip = reviewSlip(metrics.slip_audit, visible, hz, at, bracket);
  // Each flight needs its whole evidence window in one continuous edit.
  const flights = [], running_sequences = [];
  for (const [id, records] of Object.entries(metrics.flight_audit ?? {})) {
    // Traverse in physical order even when the screen plays backwards.
    // Each continuous edit has its own chain. Replays count once per takeoff.
    const slipByFoot = new Map((metrics.slip_audit ?? [])
      .filter(item => item.id === id).map(item => [item.foot, item.samples]));
    const chains = new Map(), seen = new Set();
    const measuredSteps = new Map();
    let best = null, hasLinks = true;
    for (const flight of records) {
      const a = at(flight.support_tick+1), b = at(flight.confirmed_tick+1);
      const matches = edges.filter(e => crosses(e, a));
      for (const edge of matches) {
        const same = e => e.segment === edge.segment;
        if (!edges.some(e => same(e) && crosses(e, b))) continue;
        const landing = edges.find(e => same(e) && crosses(e, at(flight.landing_tick+1)));
        if (!landing) continue;
        const {previous_start_tick, start_position_m, previous_reception, ...details} = flight;
        const entry = {id, ...details, landing_seconds:at(flight.landing_tick+1), ...bracket(landing)};
        flights.push(entry);
        seen.add(flight.start_tick);
        if (previous_start_tick === undefined || !Number.isFinite(start_position_m)) {
          hasLinks = false;
          continue;
        }
        const prior = chains.get(edge.segment);
        const linked = prior && previous_start_tick === prior.last.start_tick;
        if (linked && Number.isFinite(prior.last.launch_speed_m_s) && Number.isFinite(flight.launch_speed_m_s)) {
          // Source order, including on reverse playback. The time between flights
          // may include unloading or scuffing, so it is not measured load time.
          const last = prior.last;
          const ticks = flight.start_tick - last.start_tick;
          if (ticks > 0 && flight.start_tick > last.landing_tick) {
            entry.preceding_step = {
              start_tick:last.start_tick,
              duration_ms:1000*ticks/hz,
              landing_to_launch_ms:1000*(flight.start_tick - last.landing_tick)/hz,
              mean_speed_m_s:(start_position_m - last.start_position_m)*hz/ticks,
              launch_speed_delta_m_s:flight.launch_speed_m_s - last.launch_speed_m_s,
            };
            const r = previous_reception;
            if (r && Number.isFinite(r.before_m_s) && Number.isFinite(r.end_m_s) &&
                Number.isInteger(r.end_tick) && r.end_tick >= last.landing_tick && r.end_tick < flight.start_tick) {
              entry.preceding_step.speed_change = {
                landing_tick:last.landing_tick,
                reception_end_tick:r.end_tick,
                reception_ms:1000*(r.end_tick - last.landing_tick + 1)/hz,
                flight_m_s:r.before_m_s - last.launch_speed_m_s,
                reception_m_s:r.end_m_s - r.before_m_s,
                remaining_m_s:flight.launch_speed_m_s - r.end_m_s,
              };
              const samples = slipByFoot.get(last.to);
              if (samples && last.to === flight.from) {
                const slip = stepSlip(samples, last.to, last.landing_tick, r.end_tick, flight.start_tick, hz, r.first_free_tick);
                // The global visibility map keeps only the first replay. A step
                // must point to its own occurrence, including a reversed one.
                for (const phase of [slip.reception, slip.remaining]) {
                  if (!phase.measured_ticks) continue;
                  phase.peak_seconds = at(phase.peak_tick + 1);
                  const peak = edges.find(e => same(e) && crosses(e, phase.peak_seconds));
                  if (peak) Object.assign(phase, bracket(peak));
                }
                const tail = slip.after_release;
                if (tail) {
                  tail.physical_seconds = at(tail.first_free_tick + 1);
                  const edgeAfterRelease = edges.find(e => same(e) && crosses(e, tail.physical_seconds));
                  if (edgeAfterRelease) Object.assign(tail, bracket(edgeAfterRelease));
                }
                for (const marker of [slip.first_over_30mm, tail?.vertical_peak]) {
                  if (!marker) continue;
                  marker.physical_seconds = at(marker.tick + 1);
                  const occurrence = edges.find(e => same(e) && crosses(e, marker.physical_seconds));
                  if (occurrence) Object.assign(marker, bracket(occurrence));
                }
                entry.preceding_step.dynamic_slip = slip;
                if (!measuredSteps.has(flight.start_tick))
                  measuredSteps.set(flight.start_tick, entry.preceding_step);
              }
            }
          }
        }
        const chain = linked
          ? {first:prior.first, last:flight, count:prior.count+1}
          : {first:flight, last:flight, count:1};
        chains.set(edge.segment, chain);
        if (!best || chain.count > best.count) best = chain;
      }
    }
    const summary = {id, unique_flights:seen.size, longest_chain:hasLinks ? best?.count ?? 0 : null};
    if (hasLinks && best) {
      const {first, last} = best;
      const duration = (last.landing_tick - first.start_tick) / hz;
      const advance = last.start_position_m - first.start_position_m + last.advance_m;
      Object.assign(summary, {start_tick:first.start_tick, landing_tick:last.landing_tick,
        duration_s:duration, advance_m:advance, mean_speed_m_s:advance/duration});
    }
    const stepSlipByFoot = stepSlipSummary(measuredSteps);
    if (stepSlipByFoot.length) summary.step_slip = stepSlipByFoot;
    running_sequences.push(summary);
  }
  flights.sort((a,b) => a.screen_frames[0]-b.screen_frames[0]);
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
    running_sequences,
    flights: flights.slice(0, REPORT_LIMIT), flights_omitted: Math.max(0, flights.length - REPORT_LIMIT),
    tick_hz: hz, reviewed_steps: visible.size, threshold_m: audit.threshold_m,
    episode_count: episodes.length, episodes: episodes.slice(0, REPORT_LIMIT),
    episodes_omitted: Math.max(0, episodes.length - REPORT_LIMIT)};
}
