// A touchdown cue alone does not establish flight. Apply the B4.14 evidence
// windows to consecutive post-solver states before a fall. Positions and
// speeds are projected along the actor's route, not the camera axis.
export function confirmedFlights(rows, hz) {
  const min = Math.ceil(.010 * hz), prior = Math.floor(.025 * hz), after = Math.floor(.040 * hz);
  const flights = [];
  let previous = null;
  for (let i = 0; i < rows.length;) {
    if (!rows[i].air) { i++; continue; }
    const start = i;
    while (i < rows.length && rows[i].air) i++;
    if (i - start < min) continue;
    // An unconfirmed aerial interval breaks a series, even if it ends
    // with the expected foot on the ground.
    const priorFlight = previous;
    previous = null;
    if (!start || i === rows.length ||
        rows[start].vy <= 0 || rows[i-1].vy >= 0 || rows[i].x <= rows[start].x) continue;

    // A short unloading tail is permitted, but never an opposite foot touch.
    const begin = Math.max(0,start-prior);
    let p = start-1;
    while (p >= begin && !rows[p].L.support && !rows[p].R.support) p--;
    if (p < begin || rows[p].L.support === rows[p].R.support) continue;
    const from = rows[p].L.support ? 'L' : 'R', to = from === 'L' ? 'R' : 'L';
    const supportStart = p - min + 1;
    if (supportStart < begin) continue;
    let valid = true;
    for (let j = supportStart; j < start; j++) {
      if (rows[j][to].on || (j <= p && !rows[j][from].support)) { valid = false; break; }
    }
    if (!valid) continue;

    let loaded = 0;
    for (let j = i; j < Math.min(i+after,rows.length); j++) {
      const row = rows[j];
      if (row.air || row[from].on) break;
      loaded = row[to].support ? loaded+1 : 0;
      if (loaded < min || row.side !== to) continue;
      let linked = priorFlight?.to === from;
      if (linked) {
        for (let k = priorFlight.confirmed; k < start; k++) {
          if (rows[k][to].on) { linked = false; break; }
        }
      }
      const exit = rows[start-1], arrival = rows[i];
      // Measure the previous landing only once the next launch is linked.
      // The first ground tick belongs to reception. No sampling beyond takeoff.
      let reception;
      if (linked) {
        const before = priorFlight.land - 1;
        const end = before + Math.max(1, Math.round(.020 * hz));
        if (end < start && Number.isFinite(rows[before].vx) && Number.isFinite(rows[end].vx)) {
          reception = {before_m_s:rows[before].vx, end_m_s:rows[end].vx, end_tick:rows[end].tick};
          // Find the final observed anchor transition on this foot. A gap
          // in dynamic slip samples alone is not evidence of an anchor.
          let free = start;
          while (free > priorFlight.land && rows[free-1][from].held === false) free--;
          if (free > priorFlight.land && free < start && rows[free-1][from].held === true &&
              rows[free].tick === rows[free-1].tick + 1) {
            reception.first_free_tick = rows[free].tick;
          }
        }
      }
      flights.push({
        ...(reception && {previous_reception:reception}),
        previous_start_tick: linked ? rows[priorFlight.start].tick : null,
        start_position_m: rows[start].x,
        exit_foot_offset_m: exit[from].dx ?? null,
        landing_foot_offset_m: arrival[to].dx ?? null,
        launch_speed_m_s: rows[start].vx ?? null,
        from, to, support_tick:rows[supportStart].tick, start_tick:rows[start].tick,
        landing_tick:rows[i].tick, confirmed_tick:row.tick, duration_ms:1000*(i-start)/hz,
        advance_m:rows[i].x-rows[start].x, launch_vy_m_s:rows[start].vy,
        arrival_vy_m_s:rows[i-1].vy, held_on_confirmation:row[to].held,
      });
      previous = {to, start, land:i, confirmed:j};
      break;
    }
  }
  return flights;
}
