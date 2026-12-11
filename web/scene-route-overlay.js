import { Plane, Raycaster, Vector2, Vector3 } from 'three';

const groundElevation = .06;
const outline = '#182220';
const copper = '#ffb17a';
const saved = '#e2eeeb';
const simulated = '#9fe7ec';
const companionDirected = '#c9bbdf';
const companionPhysical = '#aaaee3';
const unreachedColor = '#b3b8b8';

function cameraPoint(camera, point, elevation) {
  if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return undefined;
  return new Vector3(point[0], elevation, -point[1]).applyMatrix4(camera.matrixWorldInverse);
}

function viewportPoint(camera, point, width, height) {
  const projected = point.clone().applyMatrix4(camera.projectionMatrix);
  return [(projected.x + 1) * width / 2, (1 - projected.y) * height / 2];
}

function withinDepth(camera, point) {
  return point && point.z <= -camera.near && point.z >= -camera.far;
}

// X/Y in the blocking plan correspond to X/-Z in the scene. Keep points
// outside the viewport so a route that crosses its edge still paints to it.
export function projectRoutePoint(camera, point, width, height, elevation = groundElevation) {
  camera.updateWorldMatrix(true, false);
  const position = cameraPoint(camera, point, elevation);
  return withinDepth(camera, position) ? viewportPoint(camera, position, width, height) : undefined;
}

export function unprojectRoutePoint(camera, pixel, width, height, elevation = groundElevation) {
  if (!(width > 0 && height > 0) || !pixel?.every(Number.isFinite)) return undefined;
  camera.updateWorldMatrix(true, false);
  const ray = new Raycaster();
  ray.setFromCamera(new Vector2(2 * pixel[0] / width - 1, 1 - 2 * pixel[1] / height), camera);
  const hit = ray.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), -elevation), new Vector3());
  if (!hit) return undefined;
  const position = hit.clone().applyMatrix4(camera.matrixWorldInverse);
  return withinDepth(camera, position) ? [hit.x, -hit.z] : undefined;
}

function clipDepth(camera, from, to) {
  if (withinDepth(camera, from) && withinDepth(camera, to)) return [from, to];
  const dz = to.z - from.z;
  if (Math.abs(dz) < 1e-12) return undefined;
  const near = (-camera.near - from.z) / dz;
  const far = (-camera.far - from.z) / dz;
  const enter = Math.max(0, Math.min(near, far));
  const leave = Math.min(1, Math.max(near, far));
  if (leave <= enter) return undefined;
  return [from.clone().lerp(to, enter), from.clone().lerp(to, leave)];
}

export function paintSceneRoute(ctx, camera, width, height, {
  reference = [], draft = [], physical = [], nodes = [], selected = -1, lockedStart = false,
  unreached = [], companions = [],
} = {}) {
  ctx.clearRect(0, 0, width, height);
  if (!(width > 0 && height > 0)) return;
  camera.updateWorldMatrix(true, false);
  const worldToCamera = point => cameraPoint(camera, point, groundElevation);
  const viewport = point => viewportPoint(camera, point, width, height);
  const markerPoint = point => {
    const location = worldToCamera(point);
    return withinDepth(camera, location) ? viewport(location) : undefined;
  };

  function trace(points, color, dash, weight = 2.4) {
    if (points.length < 2) return;
    ctx.beginPath();
    let connected = false;
    let from = worldToCamera(points[0]);
    for (const point of points.slice(1)) {
      const to = worldToCamera(point);
      const clip = from && to && clipDepth(camera, from, to);
      if (clip) {
        if (!connected || !withinDepth(camera, from)) ctx.moveTo(...viewport(clip[0]));
        ctx.lineTo(...viewport(clip[1]));
      }
      connected = Boolean(clip);
      from = to;
    }
    ctx.setLineDash(dash);
    ctx.strokeStyle = outline;
    ctx.lineWidth = weight + 2.6;
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = weight;
    ctx.stroke();
  }

  function marker(point, color, radius, ring) {
    const pos = markerPoint(point);
    if (!pos) return;
    ctx.beginPath();
    ctx.arc(pos[0], pos[1], radius, 0, 2 * Math.PI);
    ctx.fillStyle = ring ? outline : color;
    ctx.strokeStyle = ring ? color : outline;
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();
  }

  function unreachedMarker(point, radius) {
    const pos = markerPoint(point);
    if (!pos) return;
    const [x, y] = pos;
    const cross = radius / 2;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.moveTo(x - cross, y - cross); ctx.lineTo(x + cross, y + cross);
    ctx.moveTo(x - cross, y + cross); ctx.lineTo(x + cross, y - cross);
    ctx.strokeStyle = outline;
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.strokeStyle = unreachedColor;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  function companionLabel(point, label, color) {
    const pos = markerPoint(point);
    if (!pos || !label || width < 40 || height < 23) return;
    const [x, y] = pos;
    if (x < 0 || x > width || y < 0 || y > height) return;
    ctx.font = '600 11px system-ui, sans-serif';
    const textWidth = Math.min(140, width - 20, ctx.measureText(label).width);
    const badgeWidth = textWidth + 12;
    const left = Math.max(4, Math.min(width - badgeWidth - 4, x + 8));
    const top = y >= 23 ? y - 23 : Math.min(height - 21, y + 7);
    ctx.fillStyle = outline;
    ctx.fillRect(left, top, badgeWidth, 17);
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, left + 6, top + 8.5, textWidth);
  }

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const { label, directed = [], physical: continuation = [] } of companions) {
    trace(directed, companionDirected, [5, 5], 1.5);
    trace(continuation, companionPhysical, [1, 5], 1.5);
    ctx.setLineDash([]);
    const end = continuation.at(-1) ?? directed.at(-1);
    const color = continuation.length ? companionPhysical : companionDirected;
    marker(end, color, 4, true);
    companionLabel(end, label, color);
  }
  trace(reference, saved, [8, 5]);
  trace(draft, copper, []);
  trace(physical, simulated, [1, 6]);
  ctx.setLineDash([]);
  if (reference.length && !draft.length && !physical.length) marker(reference.at(-1), saved, 6, true);
  if (draft.length) marker(draft.at(-1), copper, 8, true);
  if (physical.length) marker(physical.at(-1), simulated, 7, true);
  const unreachedIndices = new Set(unreached);
  nodes.forEach((point, index) => {
    const radius = index === selected ? 7 : 5;
    if (unreachedIndices.has(index)) {
      unreachedMarker(point, radius);
      return;
    }
    const locked = index === 0 && lockedStart;
    marker(point, locked ? saved : copper, radius, locked);
  });
  ctx.restore();
}
