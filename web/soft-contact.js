import * as THREE from 'three';

export function contactTime(config, frame, fps) {
  const times = config.captured_seconds;
  if (!times) return (frame - 1) / fps;
  const index = Math.max(0, Math.min(frame - 1, times.length - 1));
  const a = Math.floor(index);
  return THREE.MathUtils.lerp(times[a], times[Math.ceil(index)], index-a);
}

export function createSoftContact(config, placed) {
  if (!config) return null;
  const actors = config.actors.map(id => {
    const group = placed.get(id).object.children.find(child => child.userData.prepareContactPalm);
    return group.userData.prepareContactPalm();
  });
  const [x, y, z] = config.point;
  const point = new THREE.Vector3(x, z, -y);
  const { start, touch, release, end, compression: strength } = config;
  const middle = (touch + release) / 2;
  const ease = (seconds, from, to) => THREE.MathUtils.smoothstep(seconds, from, to);
  return seconds => {
    const phase = seconds < start || seconds >= end ? 'idle'
      : seconds < touch ? 'approach' : seconds <= release ? 'contact' : 'separate';
    const approach = ease(seconds, start, touch) * (1 - ease(seconds, release, end));
    const compression = strength * ease(seconds, touch, middle) * (1 - ease(seconds, middle, release));
    const palms = actors.map((pose, index) => pose(point, index === 0 ? 1 : -1, approach, compression));
    const gap = palms[1].surface_x - palms[0].surface_x;
    const [left, right] = palms.map(palm => palm.palm_center);
    const palmOffset = Math.hypot(left[1] - right[1], left[2] - right[2]);
    const palmGap = Math.max(0, palms[1].palm_surface_x - palms[0].palm_surface_x);
    return { phase, compression, gap_m: Math.max(0, gap), axial_overlap_m: Math.max(0, -gap),
      palm_gap_m: palmGap, palm_lateral_offset_m: palmOffset, palms };
  };
}
