// Camera optics for the hybrid lab. Pure functions: no Three.js, no DOM, no mutation of the arguments.
// Seconds, metres, degrees. Points are [x, y, z] in SceneSpec axes (Z up); Three.js is (x, z, -y).

const RAD = Math.PI / 180;
const CLEARANCE = .01; // detour marks stay this far outside the inflated obstacle
const TOLERANCE = 1e-5; // continuous collision test resolution, in metres

const lerp = (a, b, u) => a + (b - a) * u;
const mix = (a, b, u) => a.map((x, i) => lerp(x, b[i], u));
const distance = (a, b) => Math.hypot(...a.map((x, i) => b[i] - x));
const clamp = (x, low, high) => Math.min(high, Math.max(low, x));

function check(ok, message) { if (!ok) throw Error(message); }
function unit(u) {
  check(!Number.isNaN(u) && typeof u === 'number', 'Progresso inválido.');
  return clamp(u, 0, 1);
}
function checkPoints(...points) {
  for (const p of points) check(p?.length === 3 && p.every(Number.isFinite), 'Ponto [x, y, z] inválido.');
}

// --- Movement ---------------------------------------------------------------

// Gives every mark a velocity. Without an explicit v, the ends rest and the inner marks use the
// weighted harmonic mean of both slopes, so the curve never leaves the box spanned by its two marks.
function resolveKeys(keys) {
  check(keys?.length, 'Trajetória sem marcas.');
  const size = keys[0].p?.length;
  keys.forEach(({ t, p, v }, i) => {
    check(Number.isFinite(t) && (!i || t > keys[i - 1].t), 'Os tempos das marcas devem ser crescentes.');
    check(size && [p, v ?? p].every(a => a?.length === size && a.every(Number.isFinite)), 'Marca inválida: ' + i);
  });
  return keys.map((key, i) => {
    const { t, p } = key, before = keys[i - 1], after = keys[i + 1];
    if (key.v) return { ...key, p: [...p], v: [...key.v] };
    const v = p.map((x, axis) => {
      if (!before || !after) return 0;
      const h0 = t - before.t, h1 = after.t - t;
      const d0 = (x - before.p[axis]) / h0, d1 = (after.p[axis] - x) / h1;
      return d0 * d1 > 0 ? 3 * (h0 + h1) / ((2 * h1 + h0) / d0 + (h1 + 2 * h0) / d1) : 0;
    });
    return { ...key, p: [...p], v };
  });
}

function hermite(a, b, t) {
  const h = b.t - a.t, s = (t - a.t) / h, r = 1 - s;
  return {
    p: a.p.map((x, i) => x * r * r * (1 + 2 * s) + b.p[i] * s * s * (3 - 2 * s)
      + h * s * r * (r * a.v[i] - s * b.v[i])),
    v: a.p.map((x, i) => 6 * s * r * (b.p[i] - x) / h
      + r * (1 - 3 * s) * a.v[i] + s * (3 * s - 2) * b.v[i]),
  };
}

// keys: [{ t, p: [...], v?: [...] }]. Position and velocity are continuous across the marks.
export function motionAt(keys, t) {
  check(Number.isFinite(t), 'Tempo inválido.');
  const marks = resolveKeys(keys), first = marks[0], last = marks.at(-1);
  if (t < first.t || t > last.t) return { p: (t < first.t ? first : last).p, v: first.p.map(() => 0) };
  const i = marks.findIndex(mark => mark.t >= t);
  return marks[i].t === t ? { p: marks[i].p, v: marks[i].v } : hermite(marks[i - 1], marks[i], t);
}

// 0..1 with zero velocity and acceleration at both ends. Use one clock for the pan, another for the focus.
export function progressAt(t, start, end) {
  check([t, start, end].every(Number.isFinite) && end >= start, 'Intervalo inválido.');
  if (t >= end) return 1;
  const u = clamp((t - start) / (end - start), 0, 1);
  return u ** 3 * (10 + u * (6 * u - 15));
}

// --- Attention, focus and lens ----------------------------------------------

// Pans by heading and elevation, the short way round, so the horizon stays level and the angular
// speed follows panU. The returned focus interpolates radial distances to the subjects.
// For BokehPass, project each subject with focusDepth and interpolate those axial
// depths with focusAt instead (see cinema-rig.js).
export function attentionAt(eye, from, to, panU, focusU = panU) {
  checkPoints(eye, from, to);
  const pan = unit(panU);
  const [a, b] = [from, to].map(p => {
    const [x, y, z] = p.map((value, i) => value - eye[i]), flat = Math.hypot(x, y);
    const reach = Math.hypot(flat, z);
    check(reach > 1e-6, 'O alvo coincide com a câmera.');
    return { reach, pitch: Math.atan2(z, flat), yaw: flat > 1e-9 ? Math.atan2(y, x) : null };
  });
  const start = a.yaw ?? b.yaw ?? 0, turn = (b.yaw ?? start) - start;
  const yaw = start + pan * Math.atan2(Math.sin(turn), Math.cos(turn));
  const pitch = lerp(a.pitch, b.pitch, pan), reach = lerp(a.reach, b.reach, pan);
  const direction = [Math.cos(pitch) * Math.cos(yaw), Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch)];
  return {
    target: direction.map((x, i) => eye[i] + x * reach), direction,
    focus: focusAt(a.reach, b.reach, focusU),
  };
}

// Focus distance, linear in dioptres (1 / metres). Accepts Infinity at either end.
export function focusAt(from, to, u) {
  check(from > 0 && to > 0, 'Distância de foco inválida.');
  const k = unit(u);
  return k === 0 ? from : k === 1 ? to : 1 / lerp(1 / from, 1 / to, k);
}

// Depth of the subject along the optical axis, which is what BokehPass compares with its focus.
// Zero or negative means the subject is beside or behind the camera.
export function focusDepth(eye, target, subject) {
  checkPoints(eye, target, subject);
  const reach = distance(eye, target);
  check(reach > 1e-6, 'O alvo coincide com a câmera.');
  return eye.reduce((sum, x, i) => sum + (target[i] - x) * (subject[i] - x), 0) / reach;
}

// Converts a real lens on a real gate to the value camera.setFocalLength() needs at this aspect.
// auto: the long side of the picture covers the long side of the gate (the camera turns with the format).
// horizontal / vertical: that field of view stays the same in every format.
export function lensForGate(mm, aspect, { fit = 'auto', gate = [36, 24], filmGauge = 35 } = {}) {
  check([mm, aspect, ...gate, filmGauge].every(x => Number.isFinite(x) && x > 0), 'Lente ou janela inválida.');
  if (fit === 'auto') return mm * filmGauge / Math.max(...gate);
  if (fit === 'horizontal') return mm * filmGauge * Math.min(aspect, 1) / gate[0];
  check(fit === 'vertical', 'Ajuste de lente inválido: ' + fit);
  return mm * filmGauge / Math.max(aspect, 1) / gate[1];
}

// --- Obstacles --------------------------------------------------------------

function checkObstacles(obstacles, radius) {
  check(Number.isFinite(radius) && radius >= 0, 'Raio inválido.');
  for (const { center, size, rotation_z = 0 } of obstacles) {
    checkPoints(center, size);
    check(size.every(x => x >= 0) && Number.isFinite(rotation_z), 'Obstáculo inválido.');
  }
}

// Fraction of a→b where the segment enters the box inflated by radius, or null.
function boxEntry(a, b, { center, size, rotation_z = 0 }, radius) {
  const cos = Math.cos(rotation_z * RAD), sin = Math.sin(rotation_z * RAD);
  const local = p => {
    const x = p[0] - center[0], y = p[1] - center[1];
    return [x * cos + y * sin, y * cos - x * sin, p[2] - center[2]];
  };
  const from = local(a), to = local(b);
  let enter = 0, leave = 1;
  for (let i = 0; i < 3; i++) {
    const half = size[i] / 2 + radius, step = to[i] - from[i];
    if (step === 0) {
      if (Math.abs(from[i]) > half) return null;
      continue;
    }
    const near = (-Math.sign(step) * half - from[i]) / step, far = (Math.sign(step) * half - from[i]) / step;
    enter = Math.max(enter, near);
    leave = Math.min(leave, far);
    if (enter > leave) return null;
  }
  return enter;
}

function firstEntry(a, b, obstacles, radius) {
  let hit = null;
  for (const obstacle of obstacles) {
    const u = boxEntry(a, b, obstacle, radius);
    if (u !== null && (!hit || u < hit.u)) hit = { obstacle, u };
  }
  return hit;
}

// obstacles: [{ center, size, rotation_z?: degrees }]. Also answers "does a wall hide the subject?".
export function segmentHit(a, b, obstacles, radius = 0) {
  checkPoints(a, b);
  checkObstacles(obstacles, radius);
  return firstEntry(a, b, obstacles, radius);
}

// Continuous test of one curved leg. A chord differs from its curve by at most h² / 8 · max|p''|, and
// p'' is linear here, so inflating the boxes by that bound cannot miss a wall, however thin.
function legHit(a, b, obstacles, radius) {
  const h = b.t - a.t;
  const bend = s => Math.hypot(...a.p.map((x, i) => (6 - 12 * s) * (b.p[i] - x) / h ** 2
    + ((6 * s - 4) * a.v[i] + (6 * s - 2) * b.v[i]) / h));
  const visit = (s0, s1, p0, p1, near) => {
    const chord = firstEntry(p0, p1, near, radius);
    const error = ((s1 - s0) * h) ** 2 / 8 * Math.max(bend(s0), bend(s1));
    if (error <= TOLERANCE) return chord && { obstacle: chord.obstacle, t: a.t + h * lerp(s0, s1, chord.u) };
    const close = near.filter(o => boxEntry(p0, p1, o, radius + error) !== null);
    if (!close.length) return null;
    const middle = (s0 + s1) / 2, p = hermite(a, b, a.t + h * middle).p;
    return visit(s0, middle, p0, p, close) ?? visit(middle, s1, p, p1, close);
  };
  return visit(0, 1, a.p, b.p, obstacles);
}

// First instant when a camera body of this radius touches an obstacle, or null.
export function motionHit(keys, obstacles, radius = .25) {
  const marks = resolveKeys(keys);
  checkPoints(...marks.map(mark => mark.p));
  checkObstacles(obstacles, radius);
  const inside = firstEntry(marks[0].p, marks[0].p, obstacles, radius);
  if (inside) return { obstacle: inside.obstacle, t: marks[0].t };
  for (let i = 1; i < marks.length; i++) {
    const hit = legHit(marks[i - 1], marks[i], obstacles, radius);
    if (hit) return hit;
  }
  return null;
}

// Shortest way round in plan, through the corners of the inflated boxes.
// O(n²) candidate edges, each checked against the obstacles. Detours stay in plan.
function detour(a, b, obstacles, radius) {
  const low = Math.min(a[2], b[2]) - radius, high = Math.max(a[2], b[2]) + radius;
  const walls = obstacles.filter(({ center, size }) =>
    center[2] - size[2] / 2 <= high && center[2] + size[2] / 2 >= low)
    .map(o => ({ ...o, center: [o.center[0], o.center[1], 0], size: [o.size[0], o.size[1], 1] }));
  const corners = walls.flatMap(({ center, size, rotation_z = 0 }) => {
    const cos = Math.cos(rotation_z * RAD), sin = Math.sin(rotation_z * RAD);
    const [x, y] = size.map(side => side / 2 + radius + CLEARANCE);
    return [[-x, -y], [x, -y], [x, y], [-x, y]]
      .map(([i, j]) => [center[0] + i * cos - j * sin, center[1] + i * sin + j * cos, 0]);
  });
  const nodes = [[a[0], a[1], 0], ...corners, [b[0], b[1], 0]]
    .map((p, i) => ({ p, cost: i ? Infinity : 0, from: null }));
  const goal = nodes.at(-1), open = new Set(nodes);
  while (open.size) {
    let node = null;
    for (const other of open) if (!node || other.cost < node.cost) node = other;
    if (node.cost === Infinity) return null;
    if (node === goal) break;
    open.delete(node);
    for (const other of open) {
      const cost = node.cost + distance(node.p, other.p);
      if (cost < other.cost && !firstEntry(node.p, other.p, walls, radius)) Object.assign(other, { cost, from: node });
    }
  }
  const route = [];
  for (let node = goal.from; node?.from; node = node.from) {
    const u = node.cost / goal.cost;
    route.unshift({ u, p: [node.p[0], node.p[1], lerp(a[2], b[2], u)] });
  }
  return route;
}

// Returns keys for motionAt that keep this radius from every obstacle. The marks and their times stay;
// blocked legs gain marks round the corners, and velocities shrink only where the curve would cut in.
// Throws when a mark is inside an obstacle or no way round exists.
export function avoidObstacles(keys, obstacles, radius = .25) {
  resolveKeys(keys);
  checkPoints(...keys.map(key => key.p));
  checkObstacles(obstacles, radius);
  // Straight legs keep one tolerance more than curves are tested for, so rounding cannot undo a clear leg.
  const reach = radius + TOLERANCE;
  const name = obstacle => obstacle.id ?? obstacles.indexOf(obstacle);
  keys.forEach(({ p }, i) => {
    const hit = firstEntry(p, p, obstacles, reach);
    check(!hit, `Marca ${i} dentro do obstáculo ${hit && name(hit.obstacle)}.`);
  });
  const routed = keys.flatMap((key, i) => {
    const before = keys[i - 1], hit = before && firstEntry(before.p, key.p, obstacles, reach);
    if (!hit) return [key];
    const route = detour(before.p, key.p, obstacles, reach);
    check(route, `Sem contorno para o obstáculo ${name(hit.obstacle)}.`);
    return [...route.map(({ u, p }) => ({ t: lerp(before.t, key.t, u), p })), key];
  });
  const marks = resolveKeys(routed), cuts = marks.map(() => 0);
  // Every straight leg is clear, and zero velocity at both marks makes a leg straight, so this ends.
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 1; i < marks.length; i++) {
      if (!legHit(marks[i - 1], marks[i], obstacles, radius)) continue;
      changed = true;
      for (const j of [i - 1, i]) {
        cuts[j]++;
        marks[j].v = marks[j].v.map(x => cuts[j] > 8 ? 0 : x / 2);
      }
    }
  }
  return marks;
}

// --- Shutter and exposure ---------------------------------------------------

// Sample instants for the frame at t: equal weights, middle of equal slices, shutter centred on t.
// At a cut the window is trimmed to [start, end] and sliced again, so no instant repeats or leaves the shot.
export function shutterTimes(t, fps, angle, samples, start = -Infinity, end = Infinity) {
  check(Number.isFinite(t) && Number.isFinite(fps) && fps > 0 && angle >= 0 && angle <= 360, 'Obturador inválido.');
  check(Number.isInteger(samples) && samples > 0 && start <= end, 'Amostragem do obturador inválida.');
  const centre = clamp(t, start, end), half = angle / 720 / fps;
  const open = Math.max(start, centre - half), close = Math.min(end, centre + half);
  if (samples === 1 || open === close) return [centre];
  return Array.from({ length: samples }, (_, i) => lerp(open, close, (i + .5) / samples));
}

const toLinear = Float64Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
});
const toSrgb = Uint8ClampedArray.from({ length: 65536 }, (_, i) => {
  const c = i / 65535;
  return 255 * (c <= .0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - .055);
});

function pixels(frame, length) {
  const data = frame?.data ?? frame;
  check((data instanceof Uint8ClampedArray || data instanceof Uint8Array) && data.length === length,
    'Subquadro RGBA de 8 bits inválido.');
  return data;
}

// Running average in linear light of sRGB RGBA frames with straight alpha, such as getImageData() returns.
// Each frame can be dropped or overwritten after add().
export function createExposure(length) {
  check(Number.isInteger(length) && length > 0 && length % 4 === 0, 'Tamanho RGBA inválido.');
  const sum = new Float32Array(length);
  let count = 0;
  return {
    add(frame) {
      const data = pixels(frame, length);
      for (let i = 0; i < length; i += 4) {
        const alpha = data[i + 3] / 255;
        sum[i] += toLinear[data[i]] * alpha;
        sum[i + 1] += toLinear[data[i + 1]] * alpha;
        sum[i + 2] += toLinear[data[i + 2]] * alpha;
        sum[i + 3] += alpha;
      }
      count++;
    },
    // Writes to out (ImageData or bytes) when given, and returns it. Otherwise returns a Uint8ClampedArray.
    resolve(out = new Uint8ClampedArray(length)) {
      check(count, 'Exposição sem subquadros.');
      const data = pixels(out, length);
      for (let i = 0; i < length; i += 4) {
        const alpha = sum[i + 3], scale = alpha ? 65535 / alpha : 0;
        for (let c = i; c < i + 3; c++) data[c] = toSrgb[Math.min(65535, Math.round(sum[c] * scale))];
        data[i + 3] = Math.round(alpha / count * 255);
      }
      return out;
    },
  };
}

export function composeExposure(frames, out) {
  check(frames?.length, 'Exposição sem subquadros.');
  const exposure = createExposure((frames[0]?.data ?? frames[0])?.length);
  for (const frame of frames) exposure.add(frame);
  return exposure.resolve(out);
}
