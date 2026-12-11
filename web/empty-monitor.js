// Orthographic drawing for the idle monitor. All measurements are in the drawing's
// local space, with the optical axis along X and the tripod resting at Z = -96.
const graphite = '#30383b';
const rim = '#88908d';
const copper = '#e9a779';

function drawMonitor(ctx, width, height) {
  ctx.fillStyle = '#171a1b';
  ctx.fillRect(0, 0, width, height);
  const unit = Math.min(width / 620, height / 280);
  ctx.save();
  ctx.translate(width * 0.38, height * 0.51);
  ctx.scale(unit, unit);

  function project([x, y, z]) {
    return [x * 0.94 + y * 0.43, x * 0.14 - y * 0.34 - z * 0.94];
  }

  function path(vertices, fill, stroke, weight = 0.75, close = true) {
    ctx.beginPath();
    vertices.forEach((v, i) => {
      const [px, py] = project(v);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    if (close) ctx.closePath();
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = weight; ctx.stroke(); }
  }

  function line(a, b, color, weight = 0.8) {
    path([a, b], null, color, weight, false);
  }

  // Extrude an X/Z profile from its recessed side to its visible side.
  function casting(profile, near, far, cap, surfaces) {
    profile.forEach(([x, z], i) => {
      const [nx, nz] = profile[(i + 1) % profile.length];
      path([[x, far, z], [nx, far, nz], [nx, near, nz], [x, near, z]],
        surfaces[i % surfaces.length], '#292e2f', 0.45);
    });
    path(profile.map(([x, z]) => [x, near, z]), cap, '#292d2e', 0.65);
  }

  function cuboid(x1, y1, z1, x2, y2, z2, side, top, front) {
    path([[x1, y1, z2], [x1, y2, z2], [x2, y2, z2], [x2, y1, z2]], top);
    path([[x1, y1, z1], [x2, y1, z1], [x2, y1, z2], [x1, y1, z2]], side);
    path([[x2, y1, z1], [x2, y2, z1], [x2, y2, z2], [x2, y1, z2]], front);
  }

  const centerZ = 34;
  function ring(x, r) {
    return Array.from({length: 12}, (_, i) => {
      const a = (i + 0.5) * Math.PI / 6;
      return [x, Math.cos(a) * r, centerZ + Math.sin(a) * r];
    });
  }

  function barrel(start, end, r1, r2, facets, face) {
    const back = ring(start, r1), front = ring(end, r2);
    // Paint the rear facets first so the near half remains continuous.
    [10, 11, 0, 1, 9, 2, 8, 3, 7, 4, 6, 5].forEach(i => {
      const j = (i + 1) % 12;
      path([back[i], back[j], front[j], front[i]], facets[i], facets[i], 0.4);
    });
    path(front, face, '#96958a', 0.55);
  }

  // Axonometric workplane with the brightest registration lines beneath the head.
  for (let i = -26; i <= 26; i++) {
    const displacement = i * 31;
    const color = i % 4 === 0 ? '#313637' : '#242a2b';
    line([-850, displacement, -96], [850, displacement, -96], color, 0.63);
    line([displacement, -850, -96], [displacement, 850, -96], color, 0.63);
  }
  const shading = ctx.createRadialGradient(-22, 24, 18, 36, 32, 360);
  shading.addColorStop(0, 'rgba(23,26,27,0)');
  shading.addColorStop(0.72, 'rgba(23,26,27,.25)');
  shading.addColorStop(1, 'rgba(23,26,27,.83)');
  ctx.fillStyle = shading;
  ctx.fillRect(-width / unit, -height / unit, 2 * width / unit, 2 * height / unit);

  // A copper tracing of the field angle and four registration corners in the focus plane.
  const imageX = 191, gateY = 39, gateZ = 24;
  const gate = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([y, z]) =>
    [imageX, y * gateY, centerZ + z * gateZ]);
  path([[85, 0, centerZ], gate[3], gate[2]], 'rgba(220,151,95,0.045)');
  path([[85, 0, centerZ], gate[3], gate[0]], 'rgba(220,151,95,0.035)');
  for (let i = 0; i < gate.length; i++) {
    const a = gate[i], b = gate[(i + 1) % gate.length];
    line([85, (a[1] / gateY) * 5, centerZ + (a[2] - centerZ) / gateZ * 4], a, '#745a48', 0.7);
    line(a, b, '#876953', 0.7);
    line(a, [imageX, a[1] * 0.77, a[2]], copper, 1.15);
    line(a, [imageX, a[1], centerZ + (a[2] - centerZ) * 0.68], copper, 1.15);
  }
  ctx.setLineDash([2, 4]);
  line([88, 0, centerZ], [imageX, 0, centerZ], '#775c49', 0.8);
  ctx.setLineDash([]);
  line([imageX, -6, centerZ], [imageX, 6, centerZ], copper);
  line([imageX, 0, centerZ - 3], [imageX, 0, centerZ + 3], copper);

  // A spreader and telescoping rails give the tripod a load-bearing silhouette.
  const feet = [[-36, 53, -96], [-52, -38, -96], [44, -29, -96]];
  const sockets = [[-7, 7, -11], [-10, -5, -11], [1, -4, -11]];
  for (let i = 0; i < feet.length; i++) {
    const foot = feet[i], head = sockets[i];
    const knee = head.map((v, axis) => v + (foot[axis] - v) * 0.64);
    line([-6, 1, -66], knee, '#444c4c', 1.6);
    line(knee, foot, '#626965', 2.5);
    for (const d of [-1.8, 1.8]) {
      line([head[0] + d, head[1], head[2]], [knee[0] + d, knee[1], knee[2]],
        d < 0 ? '#686e68' : '#404746', 2.2);
    }
    cuboid(knee[0] - 3, knee[1] - 2, knee[2] - 2, knee[0] + 3, knee[1] + 2, knee[2] + 2,
      '#555d59', '#80867c', graphite);
    cuboid(foot[0] - 3.6, foot[1] - 3.1, -96, foot[0] + 3.6, foot[1] + 3.1, -93.5,
      '#343c3b', '#67716b', '#48504c');
  }
  cuboid(-19, -10, -15, 6, 11, -4, '#505956', '#8e9387', '#636b62');
  cuboid(-16, -7, -4, 5, 7, 2, '#636b65', '#92998d', '#38413e');
  cuboid(-30, -13, 2, 17, 15, 6, '#414a46', '#b5b5a2', '#646e65');

  // Main die casting, removable rear battery, insert panel and top bridge handle.
  const shell = [[-49, 14], [-49, 46], [-37, 59], [9, 59], [26, 47], [26, 16], [15, 6], [-33, 6]];
  casting(shell, -18, 19, '#949b92', ['#59605b', '#c6c9b9', '#ced0c0', '#b1b6aa', '#778176', '#4b5651']);
  line([-37, -18, 59], [9, -18, 59], '#dedfca', 0.9);
  casting([[-66, 15], [-66, 44], [-60, 50], [-48, 50], [-48, 11], [-61, 11]],
    -15, 14, '#57615c', ['#616b64', '#9ba398', '#9ea699', '#525b55']);
  for (const x of [-62, -58, -54]) line([x, -15.4, 17], [x, -15.4, 41], '#38423c', 1.2);
  path([[-43,-18.25,18], [-43,-18.25,43], [-33,-18.25,53], [6,-18.25,53],
    [17,-18.25,44], [17,-18.25,18], [9,-18.25,12], [-35,-18.25,12]], '#656e68', '#7c857b');
  path([[-35,-18.5,39], [-28,-18.5,47], [-2,-18.5,47], [-2,-18.5,35], [-35,-18.5,35]], '#3c4744');
  line([-28,-18.8,43], [-9,-18.8,43], '#b2b8a4', 0.9);
  for (const x of [-30,-25,-20,-15]) line([x,-18.8,18], [x + 4,-18.8,26], '#353f3c', 1.45);
  cuboid(6, -19.2, 37, 10.5, -18.7, 41.5, copper, copper, '#a87352');
  cuboid(-36, -7, 59, -31, 4, 71, '#535c56', '#9fa696', '#6c766a');
  cuboid(2, -7, 59, 7, 4, 71, '#535c56', '#9fa696', '#6c766a');
  casting([[-40,70], [-37,75], [9,75], [12,72], [10,69], [-37,69]],
    -8, 4, '#7a8378', ['#97a18f', '#b9c0ab', '#828d7b', '#737d73']);
  cuboid(-25, 7, 59, -4, 15, 62, '#5a635c', '#a3aa98', '#747d70');

  const lens = ['#7b8077','#92988b','#a9ad9c','#9aa08e','#838b7c','#667065',
    '#535e55','#424b46','#3f4640','#454e46','#546054','#657060'];
  const knurl = ['#555d58','#6d766c','#858e80','#747d71','#616b60','#4c574f',
    '#434d46','#38413d','#373f3a','#414a42','#4a554c','#586258'];
  barrel(25, 36, 15.5, 16, knurl, graphite);
  barrel(36, 51, 16, 19, lens, graphite);
  barrel(51, 55, 19.7, 19.7, knurl, graphite);
  barrel(55, 66, 19, 18.3, lens, graphite);
  barrel(66, 70, 19.6, 19.6, knurl, graphite);
  barrel(70, 80, 17.9, 22, lens, graphite);
  barrel(80, 84, 22.3, 22.3, knurl, '#69736a');
  path(ring(84.2, 18.7), '#232c2b', rim, 0.65);
  path(ring(84.4, 13.4), '#344540', '#778072', 0.55);
  path(ring(84.6, 8.2), '#182321', '#4e5e55', 0.55);
  line([84.7, -8, 45], [84.7, -13, 41], '#a6b8a4', 1.2);
  ctx.restore();
}

export function attachEmptyMonitor(canvas) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};
  function resize() {
    const {width, height} = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const density = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(height * density);
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
    drawMonitor(ctx, width, height);
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  return () => observer.disconnect();
}
