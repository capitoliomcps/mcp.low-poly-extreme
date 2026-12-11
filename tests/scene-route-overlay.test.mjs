import assert from 'node:assert/strict';
import test from 'node:test';
import { OrthographicCamera, PerspectiveCamera } from 'three';
import { paintSceneRoute, projectRoutePoint, unprojectRoutePoint } from '../web/scene-route-overlay.js';

const width = 720;
const height = 405;

function assertPoint(actual, expected) {
  assert.ok(actual);
  actual.forEach((coordinate, axis) => assert.ok(Math.abs(coordinate - expected[axis]) < 1e-9));
}

test('the scene projection and the pointer ray agree with plan coordinates', () => {
  const cameras = [
    new PerspectiveCamera(45, width / height, .1, 100),
    new OrthographicCamera(-8, 8, 4.5, -4.5, .1, 100),
  ];
  for (const camera of cameras) {
    camera.position.set(4, 12, 8);
    camera.lookAt(0, .06, 0);
    assertPoint(projectRoutePoint(camera, [0, 0], width, height), [width / 2, height / 2]);
    const point = [-1, 2];
    const elevation = .8;
    const projected = projectRoutePoint(camera, point, width, height, elevation);
    assertPoint(unprojectRoutePoint(camera, projected, width, height, elevation), point);
  }
});

test('the projection discards points behind the camera but retains points beyond the sides', () => {
  const camera = new PerspectiveCamera(45, width / height, .1, 10);
  camera.position.y = 1;
  camera.lookAt(0, 1, -1);
  assert.equal(projectRoutePoint(camera, [0, -3], width, height), undefined);
  assert.equal(projectRoutePoint(camera, [0, 12], width, height), undefined);
  assert.ok(projectRoutePoint(camera, [10, 2], width, height)[0] > width);
  assert.equal(unprojectRoutePoint(camera, [width / 2, height / 4], width, height), undefined);
});

test('route drawing clips a segment that crosses the near plane', () => {
  const camera = new PerspectiveCamera(45, width / height, .1, 10);
  camera.position.y = 1;
  camera.lookAt(0, 1, -1);
  const points = [];
  const dashes = [];
  const context = {
    clearRect() {}, beginPath() {}, save() {}, restore() {}, fill() {}, stroke() {}, arc() {},
    moveTo(...p) { points.push(p); },
    lineTo(...p) { points.push(p); },
    setLineDash(values) { dashes.push(values); },
  };
  paintSceneRoute(context, camera, width, height, {
    reference: [[0, -3], [0, 4]],
    draft: [[0, 4], [1, 5]],
    physical: [[1, 5], [2, 5]],
    nodes: [[1, 5]],
  });
  assert.equal(points.length, 6);
  assert.ok(points.every(p => p.every(Number.isFinite)));
  assertPoint(points[1], projectRoutePoint(camera, [0, 4], width, height));
  assert.deepEqual(dashes, [[8, 5], [], [1, 6], []]);
});

test('companion routes have quieter styles and unreached anchors keep a hollow cross', () => {
  const camera = new PerspectiveCamera(45, width / height, .1, 100);
  camera.position.y = 1;
  camera.lookAt(0, 1, -1);
  const strokes = [], fills = [], badges = [], labels = [];
  let points = [], circle, dash;
  const context = {
    clearRect() {}, save() {}, restore() {},
    beginPath() { points = []; circle = undefined; },
    arc(x, y, radius) { circle = { x, y, radius }; },
    moveTo(...p) { points.push(p); },
    lineTo(...p) { points.push(p); },
    setLineDash(pattern) { dash = pattern; },
    fill() { fills.push({ circle, color: this.fillStyle }); },
    stroke() { strokes.push({ points, circle, dash, width: this.lineWidth, color: this.strokeStyle }); },
    measureText(label) { return { width: label.length * 8 }; },
    fillRect(x, y, w, h) { badges.push({ x, y, w, h }); },
    fillText(label, x, y) { labels.push({ label, x, y }); },
  };
  paintSceneRoute(context, camera, width, height, {
    draft: [[-1, 4], [-1, 5]],
    nodes: [[-1, 5], [1, 5]],
    selected: 1,
    unreached: [1],
    companions: [
      { label: 'carro coral', directed: [[0, 4], [0, 5]], physical: [[0, 5], [0, 6]] },
      { label: 'fora do quadro', directed: [[2, 4], [100, 4]] },
    ],
  });
  const [directed, physical] = [[5, 5], [1, 5]].map(pattern => strokes.find(stroke =>
    !stroke.circle && stroke.dash.join(',') === pattern.join(',') && stroke.width === 1.5));
  assert.ok(directed && physical);
  assert.notEqual(directed.color, physical.color);
  assert.deepEqual(labels.map(({ label }) => label), ['carro coral']);
  assert.equal(badges.length, 1);
  const [{ x, y, w, h }] = badges;
  assert.ok(x >= 0 && x + w <= width && y >= 0 && y + h <= height);

  const projected = projectRoutePoint(camera, [1, 5], width, height);
  const isUnreached = ({ circle }) => circle?.x === projected[0] && circle?.y === projected[1];
  const marked = strokes.filter(isUnreached);
  assert.ok(marked.some(({ points, width }) => points.length === 4 && width === 1.5));
  assert.ok(marked.every(({ color }) => color !== '#ffb17a'));
  assert.ok(fills.every(fill => !isUnreached(fill)), 'the marked anchor stays hollow when selected');
});
