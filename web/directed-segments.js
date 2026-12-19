// Screen windows are inclusive. Sample from [S(first), S(last + 1)), but
// compare S(last) as well: two different visible frames may be the same pose.
const only = (item, fields) => item && Object.keys(item).every(k => fields.includes(k));
const common = ['actor', 'event', 'interval'];
const clipFields = [...common, 'sway', 'root', 'channel', 'clip', 'repeat', 'clock', 'blend_in', 'blend_out', 'offset_s', 'turn', 'look_up'];
const rails = ['ual2/Idle_Rail_Loop', 'ual2/Idle_Rail_Call'];
const base = ['ual1/Idle_Loop', 'ual1/Dance_Loop'];
const clipSeconds = clip => clip === 'ual1/Dance_Loop' ? 1 : 2.5;
const clips = [...rails, ...base, 'ual2/Yes', 'ual2/Idle_No_Loop'];
const forearms = ['left_forearm', 'right_forearm'];
const anchors = [...forearms, 'head', 'neck', 'left_hand', 'right_hand', 'left_thumb_tip', 'right_thumb_tip', 'left_foot', 'right_foot'];

export function compileSegments(spec, walks, source) {
  const { direction, animation: { fps, frames } } = spec;
  const { bindings = [], coverage = [] } = direction;
  const parts = direction.performances.filter(p => Object.hasOwn(p, 'clip'));
  if (!parts.length && !bindings.length && !coverage.length) return;
  const objects = new Map(spec.objects.map(o => [o.id, o]));
  const events = spec.choreography?.plan?.events ?? [];
  const byId = new Map(events.map(e => [e.id, e]));
  if (events.length !== byId.size) throw Error('Evento duplicado em direction/1.');
  const done = new Set();
  function visit(id, path = []) {
    if (path.includes(id)) throw Error('Ciclo de vínculos: ' + [...path, id].join(' → '));
    if (done.has(id)) return;
    for (const b of bindings) if (b.actor === id) visit(b.surface, [...path, id]);
    done.add(id);
  }
  for (const b of bindings) visit(b.actor);

  function fixed(id) {
    const obj = objects.get(id);
    if (obj.keyframes?.length || Object.hasOwn(spec.ground_paths ?? {}, id === 'camera' ? 'object:camera' : id)
        || events.some(e => e.cues?.some(c => c.target === 'object:' + id))
        || spec.choreography?.tracks?.some(t => t.target === 'object:' + id)) {
      throw Error('Apoio exige trajetória fixa: ' + id);
    }
  }
  const writers = new Map();
  for (const item of [...parts, ...bindings, ...coverage]) {
    const { actor, interval, anchor } = item, { first, last } = interval ?? {};
    const event = byId.get(item.event), walk = walks.get(actor);
    const where = actor + ', ' + item.event + ' [Q' + first + ', Q' + last + ']';
    if (!walk || !Array.isArray(event?.participants) || !event.participants.includes('object:' + actor)
        || ![event.setup_at, event.at, event.resolve_at].every(Number.isFinite)
        || !(0 <= event.setup_at && event.setup_at < event.at && event.at < event.resolve_at && event.resolve_at <= frames / fps + 1e-9)
        || !only(interval, ['first', 'last']) || ![first, last].every(Number.isInteger)
        || first < 1 || last < first || last > frames || first < 1 + event.setup_at * fps - 1e-8
        || last > 1 + event.resolve_at * fps + 1e-8) throw Error('Atuação ou intervalo inválido em direction/1: ' + where);
    const start = source(first), finish = source(last), end = source(last + 1);
    walk.score ??= { clips: [], bindings: [], coverage: [] };
    if (coverage.includes(item)) {
      if (!only(item, [...common, 'camera', 'anchor', 'visibility']) || !anchors.includes(anchor)
          || !['required', 'preferred'].includes(item.visibility)
          || !(item.camera === 'camera' ? spec.camera : spec.cameras?.some(c => 'camera:' + c.id === item.camera))) {
        throw Error('Cobertura inválida ' + where);
      }
      walk.score.coverage.push({ ...item, start, finish });
      continue;
    }
    if (start >= finish || (finish === end && last === frames)) throw Error('Intervalo colapsado na fonte ' + where);
    const clip = parts.includes(item);
    const key = actor + '.' + (clip ? 'pose' : anchor);
    const claims = writers.get(key) ?? [];
    for (const claim of claims) if (start <= claim.finish && claim.start <= finish) {
      throw Error('Disputa de canal ' + key + ' na fonte Q' + Math.max(start, claim.start) + ': ' + claim.where + ', ' + where);
    }
    claims.push({ start, finish, where });
    writers.set(key, claims);
    const obj = objects.get(actor);
    if (clip) {
      const { blend_in: enter = 0, blend_out: leave = 0, offset_s: offset = 0, turn = 0, look_up: lift = 0 } = item;
      const full = rails.includes(item.clip), duration = clipSeconds(item.clip);
      const dance = item.channel === 'dance';
      if (dance && (!base.includes(item.clip) || item.repeat !== 'loop' || obj.actor?.seat_exit)
          || item.sway != null && (!dance || item.clip !== 'ual1/Dance_Loop' ||
            !Number.isFinite(item.sway) || item.sway < 1 || item.sway > 1.4)) {
        throw Error('Dança incompatível ' + where);
      }
      if (!only(item, clipFields) || !clips.includes(item.clip) || item.root !== 'inherit' || item.clock !== 'elapsed'
          || item.channel !== (dance ? 'dance' : full ? 'body' : 'upper_body') || (obj.actor?.gait ?? 'walk') !== 'walk'
          || ![enter, leave].every(n => Number.isInteger(n) && n >= 0 && n <= 1800)
          || enter + leave > end - start || !Number.isFinite(lift) || Math.abs(lift) > 35
          || !Number.isFinite(turn) || Math.abs(turn) > 60 || (full && (turn || enter || leave))
          || !Number.isFinite(offset) || offset < 0 || offset >= duration
          || !(item.repeat === 'once' ? (end - start) / fps + offset <= duration + 1e-9
            : item.repeat === 'loop' && ['ual2/Idle_Rail_Loop', ...base].includes(item.clip))) {
        throw Error('Atuação ou clipe indisponível ' + item.clip + ' em direction/1: ' + where);
      }
      walk.score.clips.push({ ...item, start, end, finish, enter, leave, offset, turn, lift });
    } else {
      const bar = objects.get(item.surface);
      if (!only(item, [...common, 'surface', 'anchor', 'point']) || !forearms.includes(anchor)
          || bar?.kind !== 'cube' || bar.pitch || bar.roll || bar.project_asset
          || (bar.scale && (bar.scale.length !== 3 || !bar.scale.every(v => Number.isFinite(v) && v > 0)))
          || !event.participants.includes('object:' + item.surface) || !Array.isArray(item.point) || item.point.length !== 2
          || !item.point.every((v, i) => Number.isFinite(v) && Math.abs(v) <= (bar.scale?.[i] ?? 1) / 2)) {
        throw Error('Superfície ou marca inválida ' + where);
      }
      fixed(item.surface);
      walk.score.bindings.push({ ...item, start, end, finish });
    }
  }
  for (const [id, { score }] of walks) {
    if (!score) continue;
    score.clips.sort((a, b) => a.start - b.start);
    if (score.clips.some(c => c.channel === 'dance')) Object.assign(score, { dance: true, fps });
    if (score.dance && (score.bindings.length || score.clips.some(c => c.channel !== 'dance')
        || !score.clips.some(c => c.clip === 'ual1/Dance_Loop'))) {
      throw Error('Dança exige uma sequência independente de corpo inteiro: ' + id);
    }
    const body = score.clips.filter(c => c.channel !== 'upper_body');
    if (!body.length && !score.bindings.length) continue;
    fixed(id);
    const actor = objects.get(id);
    if (actor.pitch || actor.roll || body[0]?.interval.first !== 1 || body.at(-1).interval.last !== frames
        || body.some((c, i) => i && c.interval.first !== body[i-1].interval.last + 1)) {
      throw Error('Grade exige pose completa e contínua: ' + id);
    }
  }
}

export function segmentAt(score, frame, fps) {
  const part = score.clips.find(c => frame >= c.start && (frame < c.end || frame === c.finish));
  if (!part) return;
  const { actor, event, clip, channel, repeat, start, end, enter, leave, offset, turn } = part;
  const t = offset + (frame - start) / fps;
  const duration = clipSeconds(clip);
  const seconds = repeat === 'loop' ? t % duration : Math.min(t, duration);
  const u = Math.min(1, enter ? (frame - start) / enter : 1, leave ? (end - frame) / leave : 1);
  // Close the local seam on the outgoing side over at most three source
  // samples. Never advance the incoming clock, including when seeking.
  const next = score.clips.find(c => c.start === end);
  const fade = Math.min(3 * fps / 30, (end - start) / 2);
  const v = next && !leave && !next.enter ? Math.max(0, 1 - (end - frame) / fade) : 0;
  const join = v * v * (3 - 2 * v);
  const result = { actor, event, clip, channel, seconds, tick: seconds * 30, weight: u * u * (3 - 2 * u),
    turn, lift: part.lift };
  if (join) {
    result.blend = { clip: next.clip, seconds: next.offset, weight: join };
    result.turn += (next.turn - turn) * join;
    result.lift += (next.lift - part.lift) * join;
  }
  return result;
}
