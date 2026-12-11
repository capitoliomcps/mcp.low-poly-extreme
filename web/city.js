import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const SIDES = [-1, 1];
const HORIZONTAL = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function canopyCloth() {
  const geometry = new THREE.BufferGeometry();
  const ridge = [[0, 0.14], [-0.31, 0.085], [-0.68, -0.035], [-1, -0.16]];
  const positions = [];
  for (let i = 1; i < ridge.length; i++) {
    const [a, ah] = ridge[i - 1];
    const [b, bh] = ridge[i];
    positions.push(
      -0.5, ah, a, 0.5, ah, a, 0.5, bh, b,
      -0.5, ah, a, 0.5, bh, b, -0.5, bh, b,
    );
  }
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function makeCityBatches() {
  const geometries = {
    box: new THREE.BoxGeometry(),
    trunk: new THREE.CylinderGeometry(0.28, 0.5, 1, 6),
    pipe: new THREE.CylinderGeometry(0.5, 0.5, 1, 8),
    cap: new THREE.CylinderGeometry(0.5, 0.5, 1, 20),
    crown: new THREE.IcosahedronGeometry(0.5, 0),
    smallCrown: new THREE.DodecahedronGeometry(0.5, 0),
    cloth: canopyCloth(),
  };
  const solid = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88, flatShading: true });
  const textile = solid.clone();
  textile.side = THREE.DoubleSide;
  const batches = new Map();

  function stamp(shape, color, x, y, z, dimensions, { casts = true, rotate = 0, quaternion } = {}) {
    const key = [shape, Math.floor(x / 27), casts].join('/');
    if (!batches.has(key)) batches.set(key, { shape, casts, placements: [] });
    const rotation = quaternion ?? new THREE.Quaternion().setFromAxisAngle(UP, rotate);
    const transform = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z), rotation, new THREE.Vector3(...dimensions),
    );
    batches.get(key).placements.push({ transform, color: new THREE.Color(color) });
  }

  function box(color, x, y, z, dimensions, options) {
    stamp('box', color, x, y, z, dimensions, options);
  }

  function bar(color, from, to, diameter, shape = 'pipe') {
    const a = new THREE.Vector3(...from);
    const b = new THREE.Vector3(...to);
    const direction = b.clone().sub(a);
    const midpoint = a.add(b).multiplyScalar(0.5);
    const height = direction.length();
    const quaternion = new THREE.Quaternion().setFromUnitVectors(UP, direction.normalize());
    stamp(shape, color, ...midpoint, [diameter, height, diameter], { quaternion });
  }

  function addTo(parent) {
    for (const { shape, casts, placements } of batches.values()) {
      const mesh = new THREE.InstancedMesh(geometries[shape], shape === 'cloth' ? textile : solid, placements.length);
      mesh.castShadow = casts;
      mesh.receiveShadow = true;
      placements.forEach(({ transform, color }, index) => {
        mesh.setMatrixAt(index, transform);
        mesh.setColorAt(index, color);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      parent.add(mesh);
    }
  }

  return { box, bar, stamp, addTo };
}

const noShadow = { casts: false };
const wallTones = ['#b0afab', '#a2a09b', '#a5a8a6', '#b7b3ab', '#8e928f', '#aba49a'];
const sidewalkTones = ['#a5a6a2', '#a8a9a5', '#a2a39e', '#a7a8a5'];
const cement = '#969995';
const parapet = '#787e7c';
const trim = '#b9bab4';
const glass = '#505a5b';
const frame = '#777d78';
const iron = '#515956';

function streetSurface(kit, palette, random) {
  const { box, stamp } = kit;
  const base = new THREE.Color(palette.terrain ?? '#878782').lerp(new THREE.Color('#989a95'), 0.45);
  box(base, 0, -0.27, 0, [210, 0.42, 57], noShadow);
  box('#929592', 0, -0.044, 0, [209, 0.09, 9.21], noShadow);
  for (const side of SIDES) {
    box('#777d7a', 0, -0.007, side * 4.47, [209, 0.017, 0.28], noShadow);
    for (let i = -33; i <= 33; i++) {
      const x = i * 3.05;
      const stone = sidewalkTones[Math.floor(random() * sidewalkTones.length)];
      box(stone, x, 0.044, side * 6.14, [3.04, 0.22, 3.05], noShadow);
      box('#b3b5af', x, 0.075, side * 4.64, [3.035, 0.18, 0.2], noShadow);
      box('#999b96', x, 0.155, side * 5.81, [3.04, 0.003, 0.014], noShadow);
    }
    for (const x of [-69, -44, -18, 9, 39, 64, 83]) {
      box('#676d69', x, 0.003, side * 4.44, [0.48, 0.012, 0.21], noShadow);
      for (let slat = -2; slat <= 2; slat++) {
        box('#999d98', x + slat * 0.075, 0.011, side * 4.44, [0.023, 0.008, 0.17], noShadow);
      }
    }
  }
  for (let x = -97; x < 99; x += 4.4) {
    if (Math.abs(x + 31) < 2.1 || Math.abs(x - 45) < 2.1) continue;
    box('#bfc0b4', x, 0.004, 0, [1.8, 0.009, 0.074], noShadow);
  }
  for (const x of [-31, 45]) {
    for (let z = -3.81; z < 3.96; z += 0.64) {
      box('#c0c1b7', x, 0.004, z, [1.74, 0.009, 0.33], noShadow);
    }
  }
  for (const [x, z] of [[-52, -2.8], [-20, 1.5], [5, -0.9], [22, 3.3], [50, 0.7]]) {
    stamp('cap', '#757c79', x, 0.006, z, [0.59, 0.01, 0.59], noShadow);
    for (let seam = -2; seam <= 2; seam++) {
      box('#8a8d88', x + seam * 0.076, 0.013, z, [0.024, 0.007, 0.28], noShadow);
    }
  }
}

function foldedAwning(kit, x, y, front, side, width, color) {
  const { box, bar, stamp } = kit;
  const depth = 1.18;
  const seams = 7;
  for (let i = 0; i < seams; i++) {
    const s = x + width * ((i + 0.5) / seams - 0.5);
    const tone = i % 3 === 2 ? new THREE.Color(color).lerp(new THREE.Color('#d3d2c8'), 0.26) : color;
    stamp('cloth', tone, s, y + (i % 2 ? -0.013 : 0.018), front, [width / seams + 0.008, 1, depth], {
      rotate: side === 1 ? 0 : Math.PI,
    });
    box(tone, s, y - 0.205, front - side * depth, [width / seams + 0.008, 0.13 - (i % 2) * 0.025, 0.045]);
  }
  for (const edge of SIDES) {
    const anchor = x + edge * width * 0.46;
    bar(iron, [anchor, y - 0.47, front], [anchor, y - 0.16, front - side * depth * 0.89], 0.027);
  }
}

function storefront(kit, x, front, side, width, wall, awning, index) {
  const { box } = kit;
  const outward = (depth) => front - side * depth;
  const bay = width - 0.32;
  const edge = bay / 2;
  box('#6e7470', x, 1.28, outward(0.021), [bay, 2.24, 0.05], noShadow);
  box(glass, x - bay * 0.18, 1.24, outward(0.055), [bay * 0.54, 1.38, 0.052], noShadow);
  box('#58645f', x + bay * 0.32, 1.065, outward(0.059), [bay * 0.19, 1.77, 0.06], noShadow);
  box(frame, x - bay * 0.18, 0.48, outward(0.093), [bay * 0.55, 0.095, 0.19], noShadow);
  box(frame, x - bay * 0.17, 1.26, outward(0.091), [0.034, 1.44, 0.06], noShadow);
  box(trim, x + bay * 0.23, 1.15, outward(0.116), [0.036, 0.16, 0.07], noShadow);
  box('#828883', x, 2.27, outward(0.071), [bay * 0.92, 0.18, 0.11], noShadow);
  for (const dx of [-edge, edge]) {
    box(wall, x + dx, 1.27, outward(0.105), [0.15, 2.24, 0.33]);
  }
  box('#717a73', x, 2.70, outward(0.127), [bay - 0.12, 0.39, 0.13]);
  const mark = index % 4;
  for (let stroke = 0; stroke < 5; stroke++) {
    const pos = x - 0.58 + stroke * 0.17;
    box('#c6c6bc', pos, 2.707, outward(0.199), [0.08, stroke % 2 === mark % 2 ? 0.14 : 0.095, 0.023], noShadow);
  }
  box('#b4b7af', x + 0.47, 2.709, outward(0.201), [0.28, 0.033, 0.024], noShadow);
  if (awning) foldedAwning(kit, x, 2.39, outward(0.137), side, bay * 0.94, awning);
}

function masonryBlock(kit, x, side, width, front, height, depth, wall, style, index) {
  const { box } = kit;
  const outward = (distance) => front - side * distance;
  const roofline = height + 0.04;
  box(wall, x, height * 0.5, front + side * depth * 0.5, [width, height, depth]);
  box(parapet, x, roofline, front + side * depth * 0.5, [width + 0.28, 0.18, depth + 0.24]);
  box(wall, x + width * 0.21, height + 0.44, front + side * depth * 0.63, [width * 0.28, 0.73, depth * 0.47]);
  box('#828780', x, 2.99, outward(0.14), [width + 0.1, 0.13, 0.42]);
  box('#9b9f98', x, 0.31, outward(0.068), [width, 0.25, 0.17]);
  const count = Math.max(2, Math.floor(width / (style === 'commercial' ? 2.85 : 2.15)));
  const bay = width / count;
  for (let i = 0; i < count; i++) {
    const xx = x + bay * (i + 0.5) - width * 0.5;
    if (style === 'commercial') {
      const awnings = ['#777d75', '#88897d', null, '#6d7674'];
      storefront(kit, xx, front, side, bay, wall, awnings[(index + i) % awnings.length], index + i);
    } else {
      box('#626a64', xx, 1.31, outward(0.033), [bay * 0.57, 2.03, 0.07], noShadow);
      box(trim, xx, 2.31, outward(0.109), [bay * 0.64, 0.12, 0.24]);
    }
    for (let yy = 3.75; yy < height - 0.54; yy += 1.53) {
      const glassTone = (index + i + Math.round(yy)) % 5 === 0 ? '#74817b' : glass;
      const winWidth = style === 'commercial' ? bay * 0.55 : bay * 0.43;
      box('#898e88', xx, yy, outward(0.026), [winWidth + 0.135, 1.0, 0.09], noShadow);
      box(glassTone, xx, yy, outward(0.075), [winWidth, 0.82, 0.048], noShadow);
      box(frame, xx, yy, outward(0.107), [0.038, 0.80, 0.04], noShadow);
      box(trim, xx, yy - 0.445, outward(0.151), [winWidth + 0.18, 0.086, 0.26]);
      if (style === 'apartments' && (i + index) % 3 === 0) {
        box('#80857e', xx, yy - 0.48, outward(0.33), [winWidth + 0.35, 0.105, 0.64]);
        box(frame, xx, yy - 0.205, outward(0.65), [winWidth + 0.3, 0.055, 0.047]);
        for (const dx of SIDES) box(frame, xx + dx * (winWidth * 0.5 + 0.1), yy - 0.31, outward(0.65), [0.045, 0.24, 0.045]);
      }
    }
  }
  if (style === 'apartments') {
    for (const dx of SIDES) {
      box(wall, x + dx * (width * 0.5 - 0.18), height * 0.53, outward(0.105), [0.25, height * 0.92, 0.29]);
    }
  }
}

function cityBlocks(kit, random) {
  const row = [
    [-91, 8.8, 7.8, 9.1], [-81, 10.3, 8.05, 10.7], [-71, 9.2, 7.47, 7.3], [-61, 10.2, 8.4, 11.45],
    [-51, 8.8, 7.64, 7.7], [-42, 8.9, 7.42, 6.8], [-34, 7.05, 7.6, 5.9], [-24, 10.8, 7.83, 8.6],
    [-14, 9.1, 7.46, 6.9], [-5, 8.85, 7.5, 5.65], [4.1, 7.6, 7.68, 8.4], [13, 9.75, 8.28, 7.4],
    [23, 10.1, 7.62, 9.9], [34, 9.1, 7.54, 6.1], [45, 9.9, 8.1, 8.3], [57, 11.0, 7.74, 11.2],
    [69, 10.0, 8.3, 9.6], [81, 11, 7.9, 11.7], [94, 10.8, 8.2, 12.5],
  ];
  for (const side of SIDES) {
    for (const [index, [x, width, front, height]] of row.entries()) {
      if (side === 1 && x >= 4 && x <= 38) continue;
      const commercial = x > -50 && x < 47 && (side === -1 || index % 3 !== 0);
      const wall = wallTones[(index + (side === 1 ? 2 : 0)) % wallTones.length];
      const setback = side === 1 ? (index % 3) * 0.24 : 0;
      const size = height * (0.93 + random() * 0.18);
      masonryBlock(kit, x, side, width, side * (front + setback), size, 4 + random() * 3, wall, commercial ? 'commercial' : 'apartments', index);
    }
    for (const x of [-90, -73, -44, -22, -1, 24, 46, 62, 80, 99]) {
      const distance = side * (17 + random() * 9);
      const height = 7 + random() * 13;
      const width = 6 + random() * 5;
      const tone = wallTones[Math.floor(random() * wallTones.length)];
      kit.box(tone, x, height / 2, distance, [width, height, 7.0]);
      kit.box('#9ca09d', x, height + 0.08, distance, [width + 0.3, 0.16, 7.05]);
      kit.box(tone, x - width * 0.1, height + 0.53, distance + side * 1.25, [width * 0.48, 0.95, 3.2]);
    }
  }
}

function constructionSite(kit) {
  const { box, bar } = kit;
  const center = 22.15;
  const front = 7.88;
  const width = 28.9;
  const min = center - width / 2;
  box('#868b87', center, 0.11, 10.75, [width, 0.24, 6.5]);
  box('#747b78', center, 4.66, 13.15, [width, 9.34, 0.57]);
  box('#7f8582', center, 6.19, 11.4, [width - 0.42, 0.21, 3.25]);
  for (let floor = 0; floor <= 3; floor++) {
    const y = floor * 2.88 + 0.28;
    box('#9fa49e', center, y, front + 2.35, [width + 0.32, 0.33, 4.91]);
    if (floor === 3) break;
    for (let bay = 0; bay < 8; bay++) {
      const spacing = width / 8;
      const x = min + spacing * (bay + 0.5);
      const recessed = front + (floor === 0 ? 1.16 : 0.14);
      if ((bay + floor) % 5 === 0) continue;
      const yCenter = y + 1.42;
      box((bay + floor) % 3 === 0 ? '#5b6663' : '#4e5957', x, yCenter, recessed, [spacing - 0.42, 2.43, 0.099], noShadow);
      for (let pane = -2; pane <= 2; pane++) {
        box('#89938e', x + pane * (spacing / 5), yCenter, recessed - 0.06, [0.048, 2.43, 0.072], noShadow);
      }
      box('#89938e', x, yCenter + 0.37, recessed - 0.06, [spacing - 0.42, 0.043, 0.072], noShadow);
    }
  }
  for (let bay = 0; bay <= 8; bay++) {
    const x = min + width * bay / 8;
    for (const z of [front + 0.26, front + 3.04]) {
      box(bay % 3 === 0 ? '#b0b3ab' : '#a5a9a2', x, 4.72, z, [0.29, 9.0, 0.38]);
    }
    if (bay > 0 && bay < 8) {
      box('#9c9f97', x - 1.05, 1.21, front + 2.1, [0.82, 2.08, 1.35]);
      if (bay % 3 === 1) box('#88918a', x - 0.85, 0.63, front + 1.38, [0.88, 0.97, 0.74]);
    }
  }
  for (const x of [9.3, 11.55, 13.8, 16.05, 18.3, 25.1, 27.35, 29.6, 31.85, 34.1]) {
    const z = 6.18;
    box(cement, x, 0.295, z, [2.19, 0.38, 0.47]);
    bar('#6b7770', [x - 1.05, 0.46, z], [x - 1.05, 1.36, z], 0.055);
    bar('#6b7770', [x - 1.05, 1.34, z], [x + 1.05, 1.34, z], 0.055);
    bar('#87928a', [x - 1.05, 0.68, z], [x + 1.05, 0.68, z], 0.041);
    for (const dx of [-0.85, -0.48, -0.11, 0.26, 0.63, 1.0]) {
      bar('#858e87', [x + dx, 0.68, z], [x + dx, 1.34, z], 0.033);
    }
  }
  const railX = 32.55;
  for (const x of [railX, railX + 0.36]) {
    bar('#58655c', [x, 0.25, front - 0.37], [x, 6.0, front + 0.17], 0.053);
  }
  for (let y = 0.52; y < 6; y += 0.32) {
    const z = front - 0.37 + (y - 0.25) * 0.54 / 5.75;
    bar('#69746d', [railX, y, z], [railX + 0.36, y, z], 0.031);
  }
}

function broadleaf(kit, x, z, size, foliage, random) {
  const { stamp, bar, box } = kit;
  const shade = new THREE.Color(foliage).lerp(new THREE.Color('#535751'), 0.36);
  bar('#737569', [x, 0.15, z], [x + size * 0.14, size * 2.35, z], 0.33 * size, 'trunk');
  for (const [i, [px, py, pz, spread]] of [
    [-0.93, 2.67, 0.16, 1.65], [-0.24, 3.24, -0.48, 1.95], [0.82, 2.69, 0.23, 1.57],
    [0.31, 3.56, 0.41, 1.52], [0.66, 3.10, -0.48, 1.19],
  ].entries()) {
    const tx = x + size * px;
    const th = size * py;
    const tz = z + size * pz;
    bar('#74786d', [x + size * 0.07, size * 1.45, z], [tx, th - size * 0.24, tz], 0.14 * size, 'trunk');
    stamp(i % 2 ? 'smallCrown' : 'crown', i % 3 === 1 ? shade : foliage,
      tx, th, tz, [spread * size, spread * size * 0.80, spread * size * 0.86], { rotate: random() * Math.PI });
  }
  box('#81847a', x, 0.19, z, [1.16 * size, 0.09, 1.0 * size], noShadow);
}

function streetDetails(kit, palette, random) {
  const { box, bar, stamp } = kit;
  const foliage = new THREE.Color(palette.foliage ?? '#747c72').lerp(new THREE.Color('#82877b'), 0.48);
  for (const side of SIDES) {
    for (const x of [-64.5, -47.7, -27, -10.5, 7, 23.5, 43, 61, 81]) {
      if (side === 1 && x > 7 && x < 35) continue;
      broadleaf(kit, x + (side === 1 ? 2.1 : 0), side * (5.95 + (random() - 0.5) * 0.32),
        0.75 + random() * 0.34, foliage, random);
    }
    for (const x of [-78, -58, -39, -18, 1, 19, 37, 56, 76, 92]) {
      const xp = x - side * 0.9;
      const z = side * 4.95;
      stamp('cap', '#999e96', xp, 0.216, z, [0.31, 0.13, 0.31]);
      bar(iron, [xp, 0.18, z], [xp, 3.53, z], 0.115, 'trunk');
      bar(iron, [xp, 3.50, z], [xp, 3.83, z - side * 0.68], 0.057);
      bar(iron, [xp, 3.83, z - side * 0.68], [xp, 3.83, z - side * 0.96], 0.049);
      box('#737d73', xp, 3.82, z - side * 1.03, [0.29, 0.12, 0.43]);
      box('#c0c4b8', xp, 3.746, z - side * 1.03, [0.24, 0.033, 0.34], noShadow);
    }
    for (const x of [-32.7, -29.2, 43.3, 46.8]) {
      const z = side * 4.87;
      stamp('cap', iron, x, 0.52, z, [0.13, 0.69, 0.13]);
      stamp('cap', '#babdb0', x, 0.76, z, [0.137, 0.095, 0.137]);
      stamp('cap', '#8b9387', x, 0.194, z, [0.25, 0.075, 0.22]);
    }
  }
  for (const x of [-43, -36.5, -20.8, -11, -3.5, 40]) {
    const z = -6.45 - random() * 0.31;
    const crate = '#777b70';
    box('#888d80', x, 0.32, z, [1.17, 0.31, 0.58]);
    for (const side of SIDES) {
      box(crate, x, 0.42, z + side * 0.285, [1.19, 0.24, 0.055]);
      box(crate, x + side * 0.57, 0.42, z, [0.059, 0.24, 0.58]);
    }
    for (let i = 0; i < 5; i++) {
      const produceX = x - 0.47 + i * 0.23;
      for (let row = 0; row < 2; row++) {
        const produceZ = z + (row - 0.5) * 0.23;
        stamp('smallCrown', ['#969688', '#a0a08b', '#8c9180'][i % 3],
          produceX, 0.54 + (random() - 0.5) * 0.07, produceZ, [0.2, 0.23, 0.22]);
      }
    }
    if (x > -35 && x < -10) {
      box('#6d746a', x + 1.18, 0.39, z + 0.08, [0.62, 0.45, 0.55], { rotate: 0.11 });
      box('#a1a599', x + 1.18, 0.642, z + 0.08, [0.66, 0.05, 0.59], { rotate: 0.11 });
    }
  }
  for (const [x, z] of [[-43, 5.51], [-22, -5.62], [-1.5, -5.69], [35.8, 5.65], [48.3, -5.5]]) {
    stamp('trunk', '#68746b', x, 0.50, z, [0.55, 0.63, 0.55], { quaternion: HORIZONTAL.clone().multiply(HORIZONTAL) });
    stamp('cap', '#818c80', x, 0.82, z, [0.59, 0.10, 0.59]);
    box('#4d5b52', x, 0.818, z + 0.071, [0.24, 0.012, 0.077], noShadow);
  }
  for (const [x, z] of [[-14.4, 5.43], [3.7, -5.35], [39.9, 5.44]]) {
    stamp('pipe', '#656f66', x, 0.6, z, [0.073, 0.88, 0.073]);
    stamp('cap', '#828c80', x, 1.05, z, [0.36, 0.064, 0.36]);
    box('#b2b5a9', x, 0.62, z, [0.16, 0.23, 0.12]);
  }
}

export function buildCinematicCity(scene, palette = {}, seed = 1) {
  const city = new THREE.Group();
  city.name = 'cinematic-city';
  const random = seeded(seed);
  const kit = makeCityBatches();
  streetSurface(kit, palette, random);
  cityBlocks(kit, random);
  constructionSite(kit);
  streetDetails(kit, palette, random);
  kit.addTo(city);
  scene.add(city);
  return city;
}

export function buildScaffolding(color) {
  const stage = new THREE.Group();
  const kit = makeCityBatches();
  const { box, bar, stamp } = kit;
  const tubes = color ?? '#a6aaa3';
  const fittings = new THREE.Color(tubes).lerp(new THREE.Color('#48524b'), 0.6);
  const posts = [0, 3.25];
  const depth = [0, 1.05];
  for (const x of posts) {
    for (const z of depth) {
      box(fittings, x, 0.038, z, [0.28, 0.075, 0.25]);
      bar(tubes, [x, 0.075, z], [x, 3.90, z], 0.093);
      for (const y of [0.44, 1.77, 2.95, 3.74]) {
        stamp('pipe', fittings, x, y, z, [0.139, 0.1, 0.139]);
      }
    }
    for (const y of [0.43, 1.75, 2.98, 3.74]) bar(tubes, [x, y, 0], [x, y, 1.05], 0.072);
  }
  for (const z of depth) {
    for (const y of [0.44, 1.76, 2.99, 3.74]) bar(tubes, [0, y, z], [3.25, y, z], 0.075);
    bar(tubes, [0, 0.45, z], [3.25, 1.78, z], 0.054);
    bar(tubes, [3.25, 0.45, z], [0, 1.78, z], 0.054);
    bar(tubes, [0, 1.77, z], [3.25, 2.99, z], 0.051);
  }
  for (let n = 0; n < 4; n += 1) {
    box(n % 2 ? '#77776c' : '#8a897b', 1.625, 2.982, 0.134 + n * 0.26, [3.45, 0.07, 0.247]);
  }
  for (const z of [0.12, 0.48]) bar(tubes, [3.29, 0.13, z], [3.29, 3.02, z], 0.051);
  for (let y = 0.36; y < 2.89; y += 0.31) bar(tubes, [3.29, y, 0.12], [3.29, y, 0.48], 0.045);
  kit.addTo(stage);
  return stage;
}
