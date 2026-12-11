export function sourceFrameAt(frame, fps, windows = []) {
  const seconds = (frame - 1) / fps;
  let source = frame;
  for (const { start, end, rate } of windows) {
    source += fps * Math.max(0, Math.min(seconds, end) - start) * (rate - 1);
  }
  return Math.max(1, source);
}

const fraction = (frame, { start_frame, end_frame }) => (frame - start_frame) / (end_frame - start_frame);

// Position, speed and acceleration of the correction vanish at both joins.
const weight = t => 64 * (t * (1 - t)) ** 3;

function shifted(position, offset, t) {
  const factor = weight(t);
  return [position[0] + offset[0] * factor, position[1] + offset[1] * factor, position[2]];
}

export function correctedPosition(base, offsets, frame) {
  const segment = offsets.find(({ start_frame, end_frame }) => frame > start_frame && frame < end_frame);
  return segment ? shifted(base, segment.offset, fraction(frame, segment)) : base;
}

// Attribute the extra travelled distance to the wheels, including after rejoining the road.
const samples = 64;

export function prepareMotionOffsets(offsets, positionAt, headingAt) {
  if (!headingAt) return offsets;
  return offsets.map(segment => {
    let previous = positionAt(segment.start_frame);
    let previousShifted = previous;
    const extra = [0];
    for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const frame = segment.start_frame + (segment.end_frame - segment.start_frame) * t;
      const position = positionAt(frame);
      const nextShifted = shifted(position, segment.offset, t);
      const dx = position[0] - previous[0], dy = position[1] - previous[1];
      const yaw = headingAt(frame);
      const sign = dx * Math.cos(yaw) + dy * Math.sin(yaw) < 0 ? -1 : 1;
      const added = Math.hypot(nextShifted[0] - previousShifted[0], nextShifted[1] - previousShifted[1]);
      extra.push(extra[i - 1] + sign * (added - Math.hypot(dx, dy)));
      previous = position;
      previousShifted = nextShifted;
    }
    return { ...segment, extra };
  });
}

export function wheelDistanceOffset(offsets, frame) {
  let result = 0;
  for (const segment of offsets) {
    const t = fraction(frame, segment);
    if (!segment.extra || t <= 0) continue;
    if (t >= 1) result += segment.extra[samples];
    else {
      const sample = t * samples;
      const i = Math.floor(sample);
      result += segment.extra[i] + (segment.extra[i + 1] - segment.extra[i]) * (sample - i);
    }
  }
  return result;
}

export function motionHeadingOffset(positionAt, offsets, frame) {
  if (!offsets.some(({ start_frame, end_frame }) => frame > start_frame && frame < end_frame)) return 0;
  const first = positionAt(frame - .001);
  const last = positionAt(frame + .001);
  const a = correctedPosition(first, offsets, frame - .001);
  const b = correctedPosition(last, offsets, frame + .001);
  const dx = last[0] - first[0], dy = last[1] - first[1];
  const x = b[0] - a[0], y = b[1] - a[1];
  if (Math.hypot(dx, dy) < 1e-9 || Math.hypot(x, y) < 1e-9) return 0;
  return Math.atan2(dx * y - dy * x, dx * x + dy * y);
}
