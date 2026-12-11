// Ground-plane paths shared by the path editor (web/path-editor.js), the engine (web/scene.js, and through it the
// panel, the MP4 capture and scripts/check-contacts.mjs). paths.py mirrors the same rules in Python.
//
// A path is { interpolation: 'linear' | 'bezier', keyframes: [{ frame, position: [x, y], handle_in?, handle_out?,
// node_mode?, look_yaw?, look_pitch?, height_offset? }] }. Positions and handles are absolute XY metres on the floor.
// Camera cues live on the anchors: look offsets in degrees and a height offset (Y, metres, added to the authored
// height). They interpolate over the same segment clock as the position, so a cue is reached exactly at its anchor. Segment i is the cubic Bézier
//   P0 = position[i], P1 = handle_out[i], P2 = handle_in[i + 1], P3 = position[i + 1].
// A missing handle falls on the straight line, one third of the way along the segment (P1 = P0 + (P3 - P0) / 3,
// P2 = P3 - (P3 - P0) / 3), so a segment without handles is the straight segment at uniform speed.
// Time inside a segment follows arc length: equal time steps cover equal distances on the curve, whatever the
// handles do to the parametrisation. Keyframe frames are the times at the anchors (paths.py spaces them by length).
// Arc length: 5-point Gauss–Legendre on STEPS equal intervals of t; distance → t: the table brackets the step, then
// NEWTON_STEPS Newton iterations on the local integral. Against the independent oracle in revisao/07/oracle
// (adaptive Simpson, 1e-10 m) the worst position error is about 0.005 mm.

export const STEPS = 32;
export const NEWTON_STEPS = 2;
const GAUSS = [[-0.906179845938664, 0.2369268850561891], [-0.5384693101056831, 0.4786286704993665], [0, 0.5688888888888889],
  [0.5384693101056831, 0.4786286704993665], [0.906179845938664, 0.2369268850561891]];

const lerp = (a, b, t) => a + (b - a) * t;
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

// Directed yaw takes the shortest turn across ±180°. Pitch and height are ordinary linear interpolations.
const cueAtAnchor = key => ({ lookYaw: key.look_yaw ?? 0, lookPitch: key.look_pitch ?? 0, heightOffset: key.height_offset ?? 0 });
// Endpoint-exact blend: on a marker the cue is exactly the director's value, not a rounding of it.
const blend = (a, b, t) => a * (1 - t) + b * t;
function cueBetween(a, b, amount) {
  if (amount <= 0) return cueAtAnchor(a);
  if (amount >= 1) return cueAtAnchor(b);
  const yawA = a.look_yaw ?? 0, yawB = b.look_yaw ?? 0;
  const delta = ((yawB - yawA + 540) % 360) - 180;
  let lookYaw = yawA + delta * amount;
  if (lookYaw > 180) lookYaw -= 360;
  if (lookYaw < -180) lookYaw += 360;
  return { lookYaw, lookPitch: blend(a.look_pitch ?? 0, b.look_pitch ?? 0, amount),
    heightOffset: blend(a.height_offset ?? 0, b.height_offset ?? 0, amount) };
}

export function cubic([p0, p1, p2, p3], t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]];
}

export function cubicTangent([p0, p1, p2, p3], t) {
  const u = 1 - t;
  const a = 3 * u * u, b = 6 * u * t, c = 3 * t * t;
  return [a * (p1[0] - p0[0]) + b * (p2[0] - p1[0]) + c * (p3[0] - p2[0]),
    a * (p1[1] - p0[1]) + b * (p2[1] - p1[1]) + c * (p3[1] - p2[1])];
}

export function segmentControls(keyframes, index) {
  const start = keyframes[index], end = keyframes[index + 1];
  const p0 = start.position, p3 = end.position;
  const p1 = start.handle_out ?? [lerp(p0[0], p3[0], 1 / 3), lerp(p0[1], p3[1], 1 / 3)];
  const p2 = end.handle_in ?? [lerp(p3[0], p0[0], 1 / 3), lerp(p3[1], p0[1], 1 / 3)];
  return [p0, p1, p2, p3];
}

const speed = (controls, t) => Math.hypot(...cubicTangent(controls, t));

// Arc length of the curve between parameters a and b (5-point Gauss–Legendre).
export function arcBetween(controls, a, b) {
  const middle = (a + b) / 2, half = (b - a) / 2;
  let sum = 0;
  for (const [x, weight] of GAUSS) sum += weight * speed(controls, middle + half * x);
  return half * sum;
}

// Cumulative arc length at t = k / STEPS: deterministic, identical in paths.py.
export function arcTable(controls, steps = STEPS) {
  const lengths = [0];
  for (let k = 0; k < steps; k++) lengths.push(lengths[k] + arcBetween(controls, k / steps, (k + 1) / steps));
  return lengths;
}

// Parameter t whose arc length from the segment start is `travelled`.
export function parameterAt(controls, lengths, travelled) {
  const total = lengths.at(-1);
  if (!(total > 0) || travelled <= 0) return 0;
  if (travelled >= total) return 1;
  let low = 0, high = lengths.length - 1;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (lengths[middle] > travelled) high = middle;
    else low = middle;
  }
  const steps = lengths.length - 1;
  const a = low / steps, b = high / steps;
  const target = travelled - lengths[low];
  const span = lengths[high] - lengths[low];
  let t = a + (b - a) * (span > 0 ? target / span : 0);
  for (let n = 0; n < NEWTON_STEPS; n++) {
    const rate = speed(controls, t);
    if (!(rate > 1e-12)) break;
    t = Math.min(b, Math.max(a, t - (arcBetween(controls, a, t) - target) / rate));
  }
  return t;
}

const compiled = new WeakMap();

// Per-path cache of the segment controls and arc tables. Paths come from frozen scene JSON; a new object recompiles.
export function compilePath(path) {
  if (compiled.has(path)) return compiled.get(path);
  const keyframes = path.keyframes;
  const bezier = path.interpolation === 'bezier';
  const segments = [];
  let before = 0;
  for (let index = 0; index + 1 < keyframes.length; index++) {
    const controls = bezier ? segmentControls(keyframes, index)
      : [keyframes[index].position, null, null, keyframes[index + 1].position];
    const lengths = bezier ? arcTable(controls) : [0, distance(controls[0], controls[3])];
    const length = lengths.at(-1);
    segments.push({ controls, lengths, length, before, start: keyframes[index].frame, end: keyframes[index + 1].frame });
    before += length;
  }
  const result = { bezier, segments, length: before, keyframes };
  compiled.set(path, result);
  return result;
}

// Position on the floor at a source frame, the arc distance travelled from the first anchor, and the curve tangent.
// Outside the keyframe range the path holds its first or last anchor.
export function sampleGroundPath(path, frame) {
  const route = compilePath(path);
  const { segments, keyframes } = route;
  if (!segments.length || frame <= keyframes[0].frame) {
    return { position: keyframes[0].position.slice(), travelled: 0, tangent: segments.length ? tangentAt(segments[0], 0) : [1, 0],
      ...cueAtAnchor(keyframes[0]) };
  }
  if (frame >= keyframes.at(-1).frame) {
    const last = segments.at(-1);
    return { position: keyframes.at(-1).position.slice(), travelled: route.length, tangent: tangentAt(last, 1),
      ...cueAtAnchor(keyframes.at(-1)) };
  }
  let low = 0, high = segments.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (segments[middle].end < frame) low = middle + 1;
    else high = middle;
  }
  const segment = segments[low];
  const amount = (frame - segment.start) / (segment.end - segment.start);
  const along = amount * segment.length;
  const look = cueBetween(keyframes[low], keyframes[low + 1], amount);
  if (!route.bezier) {
    const [a, , , b] = segment.controls;
    return { position: [lerp(a[0], b[0], amount), lerp(a[1], b[1], amount)], travelled: segment.before + along,
      tangent: tangentAt(segment, amount), ...look };
  }
  const t = parameterAt(segment.controls, segment.lengths, along);
  return { position: cubic(segment.controls, t), travelled: segment.before + along, tangent: tangentAt(segment, t), ...look };
}

// Unit direction of travel. A handle lying on its anchor makes the derivative vanish at that end: then the
// direction comes from the curve around t, and as a last resort from the chord, so the camera never snaps.
function tangentAt(segment, t) {
  const [a, , , b] = segment.controls;
  const chord = [b[0] - a[0], b[1] - a[1]];
  let vector = segment.controls[1] ? cubicTangent(segment.controls, t) : chord;
  const scale = Math.max(segment.length, 1e-9);
  if (Math.hypot(vector[0], vector[1]) < 1e-9 * scale && segment.controls[1]) {
    const ahead = cubic(segment.controls, Math.min(1, t + 1e-3)), behind = cubic(segment.controls, Math.max(0, t - 1e-3));
    vector = [ahead[0] - behind[0], ahead[1] - behind[1]];
  }
  if (Math.hypot(vector[0], vector[1]) < 1e-12 * scale) vector = chord;
  const size = Math.hypot(vector[0], vector[1]);
  return size > 0 ? [vector[0] / size, vector[1] / size] : [1, 0];
}

// ------------------------------------------------------------------ the editor's draft, timed like paths.py

// Screen frame → source frame, as in web/scene.js and paths.source_frame.
export function sourceFrame(frame, animation) {
  const fps = animation?.fps ?? 24;
  const seconds = (frame - 1) / fps;
  let elapsed = 0;
  for (const { start, end, rate } of animation?.speed_windows ?? []) elapsed += Math.max(0, Math.min(seconds, end) - start) * (rate - 1);
  return Math.max(1, frame + fps * elapsed);
}

// Scene key for an editor target: 'object:<id>' is stored as '<id>', except the object called "camera".
export function storageKey(target) {
  if (!target.startsWith('object:')) return target;
  const id = target.slice(7);
  return id === 'camera' ? 'object:camera' : id;
}

// The path the server will store for this draft (paths.draw_ground_path): repeated anchors dropped with their
// handles, anchor frames spaced by real length over the scene clock. The preview plays exactly this object.
export function bakeGroundPath(nodes, { interpolation = 'linear', animation, startFrame = 1, endFrame, aim = 'keep', aimYaw = 0, aimPitch = 0 }) {
  const last = endFrame ?? animation?.frames ?? 1;
  const first = sourceFrame(startFrame, animation), final = sourceFrame(last, animation);
  const kept = [];
  for (const node of nodes) {
    if (kept.length && distance(kept.at(-1).position, node.position) < 1e-7) continue;
    kept.push(node);
  }
  if (kept.length < 2 || !(final - first > 1e-8)) return null;
  const bezier = interpolation === 'bezier';
  const keyframes = kept.map((node, index) => ({
    frame: 1, position: node.position.slice(),
    // Same shape as the server's JSON: empty handles are omitted, the first has no handle_in, the last no handle_out.
    ...(bezier && index && node.handle_in ? { handle_in: node.handle_in.slice() } : {}),
    ...(bezier && index < kept.length - 1 && node.handle_out ? { handle_out: node.handle_out.slice() } : {}),
    ...(bezier ? { node_mode: node.node_mode ?? 'smooth' } : {}),
    ...(aim === 'path' && node.look_yaw ? { look_yaw: node.look_yaw } : {}),
    ...(aim === 'path' && node.look_pitch ? { look_pitch: node.look_pitch } : {}),
    // Height is position, not aim: it is kept with either look mode.
    ...(node.height_offset ? { height_offset: node.height_offset } : {}),
  }));
  const lengths = compilePath({ interpolation, keyframes }).segments.map((segment) => segment.length);
  const total = lengths.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  let travelled = 0;
  keyframes.forEach((key, index) => {
    key.frame = first + travelled / total * (final - first);
    travelled += lengths[index] ?? 0;
  });
  keyframes.at(-1).frame = final;
  return {
    ...(bezier ? { interpolation: 'bezier' } : {}), keyframes,
    ...(aim === 'path' ? { aim: 'path', ...(aimYaw ? { aim_yaw: aimYaw } : {}), ...(aimPitch ? { aim_pitch: aimPitch } : {}) } : {}),
  };
}

// Smooth handles for a run of anchors (used when the director switches a drawn line to a curve, and by paths.py
// when a Bézier path arrives without handles). Each interior handle lies on the direction from the previous to the
// next anchor and is one third of the adjacent segment long, so a handle never reaches past its neighbour and the
// generated curve does not loop. Ends point at their neighbour. Mirrored exactly in paths.auto_handles.
export function autoHandles(points) {
  return points.map((point, index) => {
    const previous = points[index - 1], next = points[index + 1];
    const node = { handle_in: null, handle_out: null, node_mode: 'smooth' };
    if (previous && next) {
      const incoming = [point[0] - previous[0], point[1] - previous[1]];
      const outgoing = [next[0] - point[0], next[1] - point[1]];
      const back = Math.hypot(...incoming), ahead = Math.hypot(...outgoing);
      if (back < 1e-9 || ahead < 1e-9) {
        node.node_mode = 'corner';
        if (back >= 1e-9) node.handle_in = [point[0] - incoming[0] / 3, point[1] - incoming[1] / 3];
        if (ahead >= 1e-9) node.handle_out = [point[0] + outgoing[0] / 3, point[1] + outgoing[1] / 3];
        return node;
      }
      const inUnit = [incoming[0] / back, incoming[1] / back];
      const outUnit = [outgoing[0] / ahead, outgoing[1] / ahead];
      if (inUnit[0] * outUnit[0] + inUnit[1] * outUnit[1] < -.5) {
        node.node_mode = 'corner';
        node.handle_in = [point[0] - inUnit[0] * back / 3, point[1] - inUnit[1] * back / 3];
        node.handle_out = [point[0] + outUnit[0] * ahead / 3, point[1] + outUnit[1] * ahead / 3];
      } else {
        let dx = inUnit[0] + outUnit[0], dy = inUnit[1] + outUnit[1];
        let size = Math.hypot(dx, dy);
        if (size < 1e-9) { dx = outUnit[0]; dy = outUnit[1]; size = 1; }
        const ux = dx / size, uy = dy / size;
        node.handle_in = [point[0] - ux * back / 3, point[1] - uy * back / 3];
        node.handle_out = [point[0] + ux * ahead / 3, point[1] + uy * ahead / 3];
      }
    } else if (next) {
      node.handle_out = [lerp(point[0], next[0], 1 / 3), lerp(point[1], next[1], 1 / 3)];
    } else if (previous) {
      node.handle_in = [lerp(point[0], previous[0], 1 / 3), lerp(point[1], previous[1], 1 / 3)];
    }
    return node;
  });
}

// Points along the whole path, for drawing and inspection. Linear paths return their anchors.
export function pathPolyline(path, perSegment = 24) {
  const route = compilePath(path);
  if (!route.bezier) return route.keyframes.map((key) => key.position.slice());
  const points = [route.keyframes[0].position.slice()];
  for (const segment of route.segments) {
    for (let k = 1; k <= perSegment; k++) points.push(cubic(segment.controls, k / perSegment));
  }
  return points;
}
