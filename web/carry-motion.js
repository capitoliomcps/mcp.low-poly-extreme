// Choreography in source seconds. Studio coordinates are metres (x, up, -y).
export function smoothProgress(time, start, end) {
  const value = Math.max(0, Math.min(1, (time - start) / (end - start)));
  return value * value * (3 - 2 * value);
}

// The box moves farther ahead before release so it lands clear of the closing step.
const carryLead = .34;
const releaseLead = .15;

export function carryPose(action, actor, box, seconds) {
  const lift = smoothProgress(seconds, action.grab_at, action.walk_at);
  const distance = action.distance * smoothProgress(seconds, action.walk_at, action.stop_at);
  // Early revisions baked the fall with a fixed 16 cm lift and no push before release.
  const lead = carryLead + (action.lift == null ? 0
    : releaseLead * smoothProgress(seconds, action.walk_at, action.release_at));
  const [x, y, z] = box.location;
  const [actorX, actorY] = actor.location;
  const center = [
    x + (actorX + lead - x) * lift + distance,
    z + box.scale[2] / 2 + (action.lift ?? .16) * lift,
    -y + (-(actorY - .27) + y) * lift,
  ];
  return { center, distance };
}

export function carryHandle(box) {
  const [width, depth, height] = box.scale;
  return {
    offset: [-width * .24, height / 2 + .105, -depth * .20],
    span: depth * .54,
    rise: .09,
    thickness: .018,
  };
}
