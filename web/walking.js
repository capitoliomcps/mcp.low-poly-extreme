// Distance drives the gait, so seeking, slow motion and export reproduce the same pose.
export function walkingPose(distance, phase = 0, moving = true, gait = 'walk') {
  const rest = { left: 0, right: 0, leftKnee: 0, rightKnee: 0, bob: 0,
    sway: 0, pelvisTwist: 0, chestTwist: 0, neckTwist: 0, armLeft: 0, armRight: 0,
    forwardLean: 0, elbowFlex: 0 };
  if (!moving) return rest;
  const running = gait === 'run';
  const cycle = (distance / (running ? 1.8 : 1.25) + phase) * Math.PI * 2;
  const swing = Math.sin(cycle);
  const lift = Math.max(0, swing);
  const oppositeLift = Math.max(0, -swing);
  return {
    left: swing * (running ? .62 : .38), right: -swing * (running ? .62 : .38),
    leftKnee: -(running ? .88 : .55) * lift,
    rightKnee: -(running ? .88 : .55) * oppositeLift,
    bob: (running ? .045 : .018) * (1 - Math.cos(cycle * 2)),
    sway: Math.cos(cycle) * (running ? .012 : .021),
    pelvisTwist: swing * (running ? .075 : .055),
    chestTwist: -swing * (running ? .11 : .085),
    neckTwist: swing * (running ? .025 : .018),
    armLeft: -swing * (running ? .55 : .30),
    armRight: swing * (running ? .55 : .30),
    forwardLean: running ? .14 : .015,
    elbowFlex: running ? .62 : .12,
  };
}

export function walkingPhase(id) {
  let hash = 2166136261;
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return hash / 4294967296;
}
