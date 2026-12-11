class RouteRedirectError extends Error {
  name = 'RouteRedirectError';
}

const difference = (a, b) => [a[0] - b[0], a[1] - b[1]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const length = ([x, y]) => Math.hypot(x, y);
const angle = ([x, y]) => Math.atan2(y, x);
const turn = a => Math.atan2(Math.sin(a), Math.cos(a));
const samples = 32;
const directionEpsilon = 1e-10;

function segmentBetween(from, to) {
  const time = to.frame - from.frame;
  const chord = difference(to.position, from.position);
  // The three controls for the quadratic derivative of the cubic Hermite curve.
  const middle = chord.map((delta, i) => 3 * delta / time - from.velocity[i] - to.velocity[i]);
  return { from, to, time, chord, middle };
}

function curve(segment, t) {
  const { from, to, time, chord, middle } = segment;
  const u = 1 - t, t2 = t * t;
  const position = from.position.map((p, i) => p + (3 - 2 * t) * t2 * chord[i]
    + time * (t * u * u * from.velocity[i] - t2 * u * to.velocity[i]));
  const velocity = from.velocity.map((v, i) => u * u * v + 2 * u * t * middle[i] + t2 * to.velocity[i]);
  return { position, velocity };
}

function tangent(segment, velocity) {
  if (length(velocity) > directionEpsilon) return velocity;
  // This is the limiting direction when either endpoint has zero velocity.
  return length(segment.middle) > directionEpsilon ? segment.middle : segment.chord;
}

function keepsMovingForward(segment) {
  const chordLength = length(segment.chord);
  const unit = segment.chord.map(delta => delta / chordLength);
  const start = dot(segment.from.velocity, unit);
  const middle = dot(segment.middle, unit);
  const end = dot(segment.to.velocity, unit);
  const curvature = start - 2 * middle + end;
  const lowPoint = curvature > 0 ? (start - middle) / curvature : 0;
  const lowSpeed = lowPoint > 0 && lowPoint < 1
    ? (1 - lowPoint) ** 2 * start + 2 * (1 - lowPoint) * lowPoint * middle + lowPoint ** 2 * end
    : Math.min(start, end);
  if (Math.min(start, end, lowSpeed) < -directionEpsilon) return false;
  return !(lowPoint > 0 && lowPoint < 1 && lowSpeed <= directionEpsilon
    && length(curve(segment, lowPoint).velocity) <= directionEpsilon);
}

function headingAt(segment, velocity) {
  return segment.chordHeading + turn(angle(tangent(segment, velocity)) - angle(segment.chord));
}

export function sampleRedirect(redirects, frame) {
  const redirect = redirects.findLast(item => item.at <= frame);
  if (!redirect) return null;
  if (frame === redirect.at) return redirect.entry;
  const { segments, entry, yawCorrection, reverse } = redirect;
  const segment = segments.find(item => frame < item.to.frame) ?? segments.at(-1);
  const t = Math.min(1, (frame - segment.from.frame) / segment.time);
  const { position, velocity } = curve(segment, t);
  const heading = headingAt(segment, velocity) + (reverse ? Math.PI : 0);
  // Blend out any difference between the directed yaw at the edit frame and the new path's heading.
  const correction = segment === segments[0] ? yawCorrection * (1 - t * t * (3 - 2 * t)) : 0;
  const index = Math.min(samples - 1, Math.floor(t * samples));
  const distance = segment.lengths[index] + (t * samples - index) * (segment.lengths[index + 1] - segment.lengths[index]);
  return { position, velocity, yaw: heading + correction,
    distance: entry.distance + (reverse ? -distance : distance) };
}

export function prepareRedirects(events, baseAt) {
  const redirects = [];
  for (const { at, end, points } of events) {
    if (!(end > at) || (redirects.length && at <= redirects.at(-1).at)) {
      throw new RouteRedirectError('Redirecione em ordem de quadro-fonte e deixe tempo depois do ponto de edição.');
    }
    const prior = frame => sampleRedirect(redirects, frame) ?? baseAt(frame);
    const original = prior(at);
    const step = 1e-4;
    const before = at > 1 ? Math.max(1, at - step) : at;
    const after = at > 1 ? at : at + step;
    const velocity = original.velocity ?? difference(prior(after).position, prior(before).position)
      .map(value => value / (after - before));
    const entry = { ...original, velocity };
    const anchors = [{ frame: at, position: entry.position, velocity, travelled: 0 }];
    for (const position of points) {
      const previous = anchors.at(-1);
      const delta = difference(position, previous.position);
      const gap = length(delta);
      if (!Number.isFinite(gap)) throw new RouteRedirectError('Marque pontos de destino com coordenadas válidas.');
      if (gap > 1e-6) anchors.push({ position, travelled: previous.travelled + gap, direction: delta.map(m => m / gap) });
    }
    if (anchors.length < 2) throw new RouteRedirectError('Marque ao menos um destino diferente da posição do carro.');
    const last = anchors.at(-1);
    const speed = last.travelled / (end - at);
    for (let i = 1; i < anchors.length; i++) {
      const point = anchors[i], next = anchors[i + 1];
      point.frame = next ? at + point.travelled / speed : end;
      if (next && dot(point.direction, next.direction) <= -.999) {
        throw new RouteRedirectError('A rota faz uma volta sobre si mesma. Marque pontos intermediários para contornar a curva.');
      }
      // The shared tangent keeps direction continuous and slows the car at tighter corners.
      point.velocity = next ? point.direction.map((m, index) => (m + next.direction[index]) * speed / 2) : [0, 0];
    }
    let total = 0;
    const segments = anchors.slice(1).map((to, index) => {
      const from = anchors[index];
      if (!(to.frame > from.frame)) throw new RouteRedirectError('Afaste os pontos para dar tempo ao carro de passar por eles.');
      const segment = segmentBetween(from, to);
      if (!keepsMovingForward(segment)) {
        throw new RouteRedirectError('O carro precisaria inverter o movimento para seguir esses pontos. Alongue a saída da curva ou marque um destino à frente.');
      }
      let previous = from.position;
      const lengths = [total];
      for (let i = 1; i <= samples; i++) {
        const { position } = curve(segment, i / samples);
        total += length(difference(position, previous));
        lengths.push(total);
        previous = position;
      }
      return { ...segment, lengths };
    });
    const direction = angle(tangent(segments[0], entry.velocity));
    const reverse = Math.cos(direction - entry.yaw) < 0;
    const yawCorrection = turn(entry.yaw - direction - (reverse ? Math.PI : 0));
    let heading = entry.yaw - yawCorrection - (reverse ? Math.PI : 0);
    for (const segment of segments) {
      segment.chordHeading = heading + turn(angle(segment.chord) - angle(tangent(segment, segment.from.velocity)));
      heading = headingAt(segment, segment.to.velocity);
    }
    redirects.push({ at, entry, segments, yawCorrection, reverse });
  }
  return redirects;
}
