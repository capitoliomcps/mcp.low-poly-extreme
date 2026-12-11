import * as THREE from 'three';

// Forward is +X and the wheels touch Y=0. Mounts are in the bike's own coordinates.
export const MOTORCYCLE_MOUNTS = {
  seat: [-0.40, 0.88, 0],
  grips: [[0.42, 1.09, -0.285], [0.42, 1.09, 0.285]],
  footrests: [[-0.42, 0.50, -0.21], [-0.42, 0.50, 0.21]],
};

function matte(color, roughness = 0.72, metalness = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness, flatShading: true });
}

function lamp(color, intensity = 0.55) {
  const material = matte(color, 0.40);
  material.emissive.set(color);
  material.emissiveIntensity = intensity;
  return material;
}

function part(group, name, geometry, material, position = [0, 0, 0], castsShadow = true) {
  const object = new THREE.Mesh(geometry, material);
  object.name = name;
  object.position.fromArray(position);
  object.castShadow = castsShadow;
  object.receiveShadow = true;
  group.add(object);
  return object;
}

function box(group, name, center, size, material) {
  return part(group, name, new THREE.BoxGeometry(...size), material, center);
}

function meshGeometry(vertices, indices) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices.flat(), 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

// Loft horizontal sections to shape the crown, shoulder and sill of a shell.
function shell(group, name, sections, material) {
  const outline = [
    [0, -0.51], [0.14, -0.89], [0.49, -1], [0.79, -0.94], [0.96, -0.68],
    [1, -0.40], [1, 0.40], [0.96, 0.68], [0.79, 0.94], [0.49, 1],
    [0.14, 0.89], [0, 0.51],
  ];
  const stride = outline.length;
  const vertices = sections.flatMap(([x, bottom, top, halfWidth]) =>
    outline.map(([height, breadth]) => [x, THREE.MathUtils.lerp(bottom, top, height), halfWidth * breadth]));
  const indices = [];
  const last = (sections.length - 1) * stride;
  for (let side = 1; side < stride - 1; side += 1) {
    indices.push(0, side + 1, side, last, last + side, last + side + 1);
  }
  for (let section = 0; section < last; section += stride) {
    for (let side = 0; side < stride; side += 1) {
      const a = section + side;
      const b = section + (side + 1) % stride;
      indices.push(a, b, b + stride, a, b + stride, a + stride);
    }
  }
  return part(group, name, meshGeometry(vertices, indices), material);
}

// The raised center and inset edge keep broad panels reading as facets in side light.
function cheek(group, name, side, contour, center, material) {
  const vertices = [center, ...contour].map(([x, y, z]) => [x, y, z * side]);
  const area = contour.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = contour[(index + 1) % contour.length];
    return sum + x * nextY - nextX * y;
  }, 0);
  const outward = area * side > 0;
  const indices = [];
  for (let index = 1; index < vertices.length; index += 1) {
    const next = index === vertices.length - 1 ? 1 : index + 1;
    indices.push(0, outward ? index : next, outward ? next : index);
  }
  return part(group, name, meshGeometry(vertices, indices), material);
}

function rod(group, name, start, end, radius, material, endRadius = radius, sides = 7) {
  const a = new THREE.Vector3(...start);
  const b = new THREE.Vector3(...end);
  const direction = b.clone().sub(a);
  const object = part(group, name,
    new THREE.CylinderGeometry(endRadius, radius, direction.length(), sides), material,
    a.add(b).multiplyScalar(0.5).toArray());
  object.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize());
  return object;
}

function cylindricalProfile(points, segments) {
  return new THREE.LatheGeometry(points.map(([r, z]) => new THREE.Vector2(r, z)), segments)
    .rotateX(Math.PI / 2);
}

function tireGeometry(radius, width, segments) {
  return cylindricalProfile([
    [0.71, -0.40], [0.80, -0.50], [0.92, -0.49], [0.98, -0.34],
    [1, -0.19], [1, 0.19], [0.98, 0.34], [0.92, 0.49], [0.80, 0.50],
    [0.71, 0.40], [0.71, -0.40],
  ].map(([r, z]) => [r * radius, z * width]), segments);
}

function axle(parent, name, x, radius, z = 0) {
  const group = new THREE.Group();
  group.name = name;
  group.position.set(x, radius, z);
  parent.add(group);
  parent.userData.axles.push({ group, radius });
  return group;
}

function hublessWheel(parent, x, radius, width, materials) {
  const wheel = axle(parent, x < 0 ? 'roda traseira anelar' : 'roda dianteira anelar', x, radius);
  const segments = 32;
  part(wheel, 'pneu com ombros facetados', tireGeometry(radius, width, segments), materials.rubber);
  const rimGeometry = cylindricalProfile([
    [0.63, -0.43], [0.71, -0.49], [0.81, -0.46], [0.81, 0.46],
    [0.71, 0.49], [0.63, 0.43], [0.63, -0.43],
  ].map(([r, z]) => [r * radius, z * width]), segments);
  part(wheel, 'pista do anel', rimGeometry, materials.metal);
  const lens = new THREE.TorusGeometry(radius * 0.757, radius * 0.023, 6, segments);
  for (const side of [-1, 1]) {
    part(wheel, 'guia de luz', lens, materials.wheelLight, [0, 0, width * 0.47 * side], false);
    part(wheel, 'friso interno do anel',
      new THREE.TorusGeometry(radius * 0.653, radius * 0.019, 4, segments),
      materials.graphite, [0, 0, width * 0.46 * side]);
  }
}

export function buildMotorcycle(color, variant) {
  const bike = new THREE.Group();
  bike.name = 'moto esportiva anelar';
  bike.userData.axles = [];
  const tint = new THREE.Color(color ?? '#e3e2d9');
  const materials = {
    paint: matte(tint, 0.45),
    facet: matte(tint.clone().lerp(new THREE.Color('#f4f4ed'), 0.26), 0.52),
    cheek: matte(tint.clone().lerp(new THREE.Color('#323638'), 0.22), 0.61),
    graphite: matte('#2d3234'),
    rubber: matte('#252728', 0.96),
    shadow: matte('#333435', 0.91),
    seat: matte('#3e4141', 0.91),
    metal: matte('#a3a8a9', 0.48, 0.22),
    rim: matte('#5e6569', 0.51, 0.23),
    glass: matte('#282e31', 0.23),
    wheelLight: lamp(variant === 'amber' ? '#f1ca8e' : '#e6f2ee'),
    headlight: lamp('#f7f3e8', 0.88),
    tail: lamp('#a85047', 0.80),
  };
  const { paint, facet, cheek: flank, graphite, shadow, seat, metal, rim, glass, headlight, tail } = materials;
  glass.userData.depthRole = 'glass';
  hublessWheel(bike, -0.92, 0.39, 0.251, materials);
  hublessWheel(bike, 0.94, 0.365, 0.191, materials);

  shell(bike, 'quilha escura', [
    [-0.61, 0.45, 0.63, 0.10], [-0.36, 0.247, 0.73, 0.204],
    [0.13, 0.24, 0.71, 0.216], [0.50, 0.35, 0.67, 0.15], [0.64, 0.51, 0.63, 0.082],
  ], shadow);
  shell(bike, 'tanque facetado', [
    [-0.46, 0.69, 0.83, 0.121], [-0.23, 0.70, 0.97, 0.219], [-0.04, 0.69, 1.047, 0.256],
    [0.19, 0.69, 1.028, 0.265], [0.42, 0.73, 0.90, 0.227], [0.58, 0.78, 0.887, 0.145],
  ], paint);
  shell(bike, 'rabeta e subchassi', [
    [-1.10, 0.78, 0.83, 0.072], [-0.85, 0.71, 0.86, 0.142],
    [-0.59, 0.685, 0.81, 0.163], [-0.31, 0.64, 0.79, 0.145],
  ], paint);
  shell(bike, 'banco', [
    [-0.75, 0.795, 0.845, 0.105], [-0.62, 0.81, 0.88, 0.142],
    [-0.35, 0.81, 0.88, 0.142], [-0.18, 0.81, 0.855, 0.114],
  ], seat);
  shell(bike, 'bico de carenagem', [
    [0.26, 0.73, 0.938, 0.19], [0.56, 0.68, 0.969, 0.246],
    [0.78, 0.709, 0.925, 0.207], [1.04, 0.769, 0.866, 0.127],
  ], facet);
  shell(bike, 'viseira da carenagem', [
    [0.315, 0.921, 1.04, 0.115], [0.40, 0.943, 1.07, 0.138],
    [0.58, 0.958, 1.03, 0.143], [0.777, 0.899, 0.925, 0.098],
  ], glass);
  shell(bike, 'paralama dianteiro', [
    [0.64, 0.654, 0.715, 0.086], [0.79, 0.696, 0.769, 0.117],
    [0.94, 0.72, 0.779, 0.118], [1.075, 0.697, 0.754, 0.113], [1.221, 0.64, 0.695, 0.084],
  ], flank);
  shell(bike, 'paralama traseiro', [
    [-1.188, 0.691, 0.733, 0.102], [-1.025, 0.752, 0.81, 0.136],
    [-0.87, 0.769, 0.819, 0.132], [-0.732, 0.738, 0.788, 0.106],
  ], graphite);
  for (const side of [-1, 1]) {
    cheek(bike, 'painel principal', side, [
      [-0.58, 0.708, 0.157], [-0.21, 0.813, 0.243], [0.22, 0.868, 0.252],
      [0.55, 0.79, 0.235], [0.43, 0.59, 0.191], [0.21, 0.53, 0.216], [-0.394, 0.56, 0.173],
    ], [0.032, 0.696, 0.30], paint);
    cheek(bike, 'canal de ar', side, [
      [-0.29, 0.653, 0.251], [0.11, 0.696, 0.297], [0.361, 0.745, 0.252],
      [0.24, 0.661, 0.252], [-0.12, 0.608, 0.235],
    ], [0.075, 0.658, 0.312], graphite);
    cheek(bike, 'capa inferior', side, [
      [-0.52, 0.46, 0.163], [-0.21, 0.462, 0.229], [0.386, 0.544, 0.205],
      [0.30, 0.416, 0.214], [0.124, 0.299, 0.174], [-0.289, 0.317, 0.194],
    ], [-0.055, 0.402, 0.259], flank);
    cheek(bike, 'inserto facetado', side, [
      [-0.49, 0.582, 0.185], [-0.28, 0.68, 0.242], [-0.056, 0.709, 0.295],
      [-0.224, 0.632, 0.264],
    ], [-0.278, 0.651, 0.26], facet);

    rod(bike, 'braço inferior traseiro', [-0.94, 0.418, side * 0.135], [-0.16, 0.53, side * 0.184],
      0.034, rim, 0.050);
    rod(bike, 'tirante traseiro', [-0.89, 0.49, side * 0.135], [-0.44, 0.65, side * 0.154],
      0.017, metal, 0.030);
    rod(bike, 'garfo dianteiro', [0.836, 0.49, side * 0.118], [0.49, 0.983, side * 0.129],
      0.034, rim, 0.045);
    rod(bike, 'haste do garfo', [0.813, 0.57, side * 0.122], [0.56, 0.905, side * 0.132],
      0.020, metal, 0.023);
    rod(bike, 'coletor', [-0.305, 0.425, side * 0.21], [0.24, 0.465, side * 0.222],
      0.044, graphite, 0.032);
    rod(bike, 'módulo de propulsão', [-0.33, 0.488, side * 0.223], [0.282, 0.566, side * 0.208],
      0.061, rim, 0.044, 8);
    for (const x of [-0.135, -0.065, 0.005, 0.075]) {
      rod(bike, 'aleta de refrigeração', [x, 0.493 + 0.12 * x, side * 0.264],
        [x + 0.08, 0.574 + 0.12 * x, side * 0.243], 0.012, metal, 0.010);
    }
    rod(bike, 'guidão', [0.458, 1.01, side * 0.067], [0.434, 1.083, side * 0.228], 0.012, metal);
    rod(bike, 'manopla', [0.435, 1.086, side * 0.216], [0.42, 1.09, side * 0.314], 0.024, graphite);
    rod(bike, 'manete', [0.435, 1.092, side * 0.221], [0.494, 1.094, side * 0.309], 0.006, metal);
    rod(bike, 'pedaleira', [-0.42, 0.50, side * 0.137], [-0.42, 0.50, side * 0.252], 0.018, graphite);

    cheek(bike, 'farol lateral', side, [
      [0.71, 0.872, 0.201], [0.97, 0.843, 0.128], [0.982, 0.818, 0.139], [0.728, 0.842, 0.215],
    ], [0.852, 0.843, 0.182], headlight);
    cheek(bike, 'lanterna lateral', side, [
      [-1.098, 0.813, 0.068], [-0.964, 0.797, 0.115], [-0.969, 0.777, 0.119], [-1.098, 0.793, 0.075],
    ], [-1.024, 0.798, 0.101], tail);
  }
  return bike;
}

function roadWheel(parent, x, z, radius, width, rubber, metal) {
  const wheel = axle(parent, 'roda', x, radius, z);
  const side = Math.sign(z);
  part(wheel, 'pneu', tireGeometry(radius, width, 20), rubber);
  rod(wheel, 'tambor', [0, 0, -width * 0.42], [0, 0, width * 0.42], radius * 0.735, rubber, radius * 0.735, 20);
  const discZ = width * 0.45 * side;
  rod(wheel, 'roda de liga', [0, 0, discZ], [0, 0, discZ + side * 0.011], radius * 0.584, metal, radius * 0.54, 12);
  rod(wheel, 'cubo', [0, 0, discZ], [0, 0, discZ + side * 0.019], radius * 0.24, rubber, radius * 0.24, 8);
  const spokes = radius > 0.43 ? 6 : 5;
  for (let i = 0; i < spokes; i += 1) {
    const angle = i * Math.PI * 2 / spokes;
    const [u, v] = [Math.cos(angle), Math.sin(angle)];
    const p = [u * radius * 0.22, v * radius * 0.22, discZ + side * 0.018];
    const q = [u * radius * 0.5, v * radius * 0.5, discZ + side * 0.017];
    rod(wheel, 'abertura radial', p, q, radius * 0.052, rubber, radius * 0.040, 5);
  }
}

function wheelArch(group, side, x, y, lateral, radius, material, liner) {
  const segments = 10;
  const profile = [];
  const trim = [];
  const inside = radius * 1.025;
  const outside = radius * 1.24;
  const indices = [];
  for (let step = 0; step <= segments; step += 1) {
    const angle = step * Math.PI / segments;
    const u = Math.cos(angle);
    const v = Math.sin(angle);
    profile.push([x + u * inside, y + v * inside, side * (lateral + 0.025)]);
    profile.push([x + u * outside, y + v * outside, side * (lateral - 0.024)]);
    trim.push(profile.at(-2), [x + u * inside, y + v * inside, side * (lateral - 0.15)]);
    if (step === 0) continue;
    const offset = 2 * step - 2;
    if (side > 0) indices.push(offset, offset + 1, offset + 3, offset, offset + 3, offset + 2);
    else indices.push(offset, offset + 3, offset + 1, offset, offset + 2, offset + 3);
  }
  part(group, 'arco de roda', meshGeometry(profile, indices), material);
  part(group, 'forro do arco', meshGeometry(trim, indices), liner);
}

export function buildCar(color, variant) {
  const car = new THREE.Group();
  car.name = variant === 'taxi' ? 'táxi urbano' : 'automóvel urbano';
  car.userData.axles = [];
  const utility = variant === 'utility';
  const tint = new THREE.Color(color ?? (variant === 'taxi' ? '#be9e51' : '#8b9292'));
  const paint = matte(tint, 0.45);
  const highlight = matte(tint.clone().lerp(new THREE.Color('#d8dccf'), 0.16), 0.51);
  const dark = matte('#444849');
  const glass = matte('#5a6365', 0.24);
  glass.userData.depthRole = 'glass';
  const rubber = matte('#272829', 0.96);
  const trim = matte('#aeb4b4', 0.46, 0.18);
  const plate = matte('#c0bbb0');
  const headlight = lamp('#e0e5da', 0.27);
  const taillight = lamp('#a35c59', 0.26);
  const roof = utility ? 1.66 : 1.42;
  const radius = utility ? 0.375 : 0.334;
  const rearAxle = -1.33;
  const frontAxle = 1.29;

  shell(car, 'assoalho e para-choques', [
    [-2.11, 0.32, 0.57, 0.67], [-1.92, 0.29, 0.59, 0.84],
    [1.92, 0.30, 0.61, 0.84], [2.12, 0.33, 0.63, 0.63],
  ], dark);
  shell(car, 'carroceria com ombros', [
    [-2.125, 0.49, 0.861, 0.69], [-1.96, 0.43, 0.94, 0.86], [-1.42, 0.58, 0.984, 0.875],
    [-0.96, 0.568, 1.008, 0.865], [0.69, 0.53, 1.003, 0.865],
    [1.33, 0.54, 0.942, 0.892], [1.84, 0.46, 0.877, 0.846], [2.123, 0.44, 0.804, 0.698],
  ], paint);
  shell(car, 'vidros e massas internas', [
    [-1.635, 0.925, 0.97, 0.68], [-0.925, 0.964, roof - 0.045, utility ? 0.66 : 0.57],
    [-0.22, 0.98, roof, 0.65], [0.245, 0.978, roof - 0.025, 0.63], [1.02, 0.931, 0.977, 0.715],
  ], glass);
  shell(car, 'teto', [
    [-1.005, roof - 0.075, roof - 0.035, 0.42], [-0.69, roof - 0.055, roof + 0.048, 0.635],
    [0.035, roof - 0.048, roof + 0.047, 0.622], [0.322, roof - 0.072, roof - 0.025, 0.515],
  ], highlight);
  for (const side of [-1, 1]) {
    for (const x of [rearAxle, frontAxle]) {
      roadWheel(car, x, 0.783 * side, radius, 0.231, rubber, trim);
      wheelArch(car, side, x, radius, 0.893, radius, highlight, rubber);
    }
    cheek(car, 'saia inferior', side, [
      [-0.983, 0.38, 0.758], [0.906, 0.346, 0.786], [0.943, 0.562, 0.869], [-0.957, 0.592, 0.867],
    ], [-0.045, 0.46, 0.856], paint);
    cheek(car, 'painel de superfície das portas', side, [
      [-0.887, 0.575, 0.868], [-0.908, 0.858, 0.842], [0.81, 0.866, 0.841], [0.879, 0.534, 0.841],
    ], [-0.05, 0.729, 0.881], paint);
    rod(car, 'pilar dianteiro', [1.00, 0.973, side * 0.63], [0.245, roof - 0.039, side * 0.529], 0.043, paint);
    rod(car, 'pilar central', [-0.362, 1.02, side * 0.63], [-0.447, roof - 0.042, side * 0.594], 0.029, dark);
    rod(car, 'pilar traseiro', [-1.56, 0.942, side * 0.60], [-0.91, roof - 0.056, side * 0.529], 0.055, paint);
    for (const x of [-0.69, 0.07]) {
      rod(car, 'maçaneta', [x, 0.86, side * 0.855], [x + 0.18, 0.864, side * 0.857], 0.012, trim);
    }
    rod(car, 'junta da porta', [-0.24, 0.59, side * 0.864], [-0.26, 0.925, side * 0.851], 0.005, dark);
    rod(car, 'suporte do retrovisor', [0.733, 1.022, side * 0.69], [0.704, 1.083, side * 0.879], 0.015, dark);
    box(car, 'retrovisor', [0.69, 1.097, side * 0.894], [0.20, 0.092, 0.134], paint);

    cheek(car, 'farol de canto', side, [
      [1.82, 0.841, 0.734], [2.10, 0.766, 0.662], [2.114, 0.659, 0.664], [1.867, 0.731, 0.792],
    ], [1.986, 0.747, 0.738], headlight);
    cheek(car, 'lanterna de canto', side, [
      [-2.121, 0.801, 0.602], [-1.875, 0.825, 0.769], [-1.879, 0.73, 0.799], [-2.128, 0.694, 0.634],
    ], [-2.024, 0.764, 0.731], taillight);
    box(car, 'lente de farol dianteiro', [2.123, 0.715, side * 0.569], [0.015, 0.087, 0.225], headlight);
    box(car, 'lente de lanterna traseira', [-2.125, 0.754, side * 0.540], [0.013, 0.077, 0.203], taillight);
  }
  box(car, 'grade dianteira', [2.126, 0.588, 0], [0.014, 0.122, 0.70], dark);
  box(car, 'barra da grade', [2.134, 0.616, 0], [0.014, 0.014, 0.66], trim);
  box(car, 'placa traseira', [-2.126, 0.626, 0], [0.018, 0.103, 0.297], plate);
  if (variant === 'taxi') {
    shell(car, 'sinal no teto', [
      [-0.332, roof + 0.039, roof + 0.13, 0.177], [0.107, roof + 0.039, roof + 0.16, 0.188],
    ], lamp('#e3d7a2', 0.13));
  }
  return car;
}

function commercialCab(vehicle, cabin, paint, glass, rubber, metal) {
  const { front, back, floor, crown, width, bus } = cabin;
  shell(vehicle, 'casco da cabine', [
    [back, floor, crown - 0.04, width * 0.96], [back + 0.25, floor - 0.024, crown, width],
    [front - 0.42, floor, crown, width], [front - 0.13, floor + 0.035, crown - 0.12, width * 0.96],
    [front, floor + 0.10, crown - 0.34, width * 0.87],
  ], paint);
  const headlight = lamp('#e3e5d8', 0.20);
  for (const side of [-1, 1]) {
    cheek(vehicle, 'vidro lateral da cabine', side, [
      [back + 0.22, crown - 0.33, width * 0.94], [front - 0.45, crown - 0.33, width * 0.942],
      [front - 0.19, crown - 0.86, width * 0.973], [back + 0.20, crown - 0.90, width * 1.003],
    ], [(front + back) / 2, crown - 0.60, width * 1.009], glass);
    rod(vehicle, 'suporte do espelho', [front - 0.35, crown - 0.91, width * 0.92 * side],
      [front - 0.09, crown - 0.94, (width + 0.20) * side], 0.026, rubber);
    box(vehicle, 'retrovisor comercial', [front - 0.09, crown - 0.99, (width + 0.19) * side],
      [0.11, 0.30, 0.124], rubber);
    box(vehicle, 'farol comercial', [front + 0.006, floor + 0.38, width * 0.617 * side],
      [0.025, 0.132, 0.354], headlight);
    box(vehicle, 'degrau', [front - (bus ? 0.79 : 0.98), floor + 0.025, side * width * 0.93],
      [0.47, 0.09, 0.166], metal);
  }
  const glassX = front + 0.009;
  const bottom = crown - 1.02;
  const top = crown - 0.405;
  const windshield = [
    [glassX, bottom, -width * 0.748], [glassX, top, -width * 0.569],
    [glassX, top, width * 0.569], [glassX, bottom, width * 0.748],
  ];
  part(vehicle, 'para-brisa panorâmico', meshGeometry(windshield, [0, 1, 2, 0, 2, 3]), glass);
  for (const side of [-1, 1]) {
    rod(vehicle, 'limpador', [glassX + 0.005, bottom + 0.035, 0.14 * side],
      [glassX + 0.007, bottom + 0.195, 0.60 * side], 0.014, rubber);
  }
  box(vehicle, 'grade do motor', [front + 0.01, floor + 0.48, 0], [0.032, 0.24, 0.99], rubber);
  box(vehicle, 'friso do para-choque', [front + 0.023, floor + 0.21, 0],
    [0.045, 0.087, width * 1.46], metal);
}

export function buildHeavyVehicle(kind, color, variant) {
  const vehicle = new THREE.Group();
  const bus = kind === 'bus';
  const flatbed = variant === 'flatbed';
  vehicle.name = bus ? 'ônibus urbano' : 'caminhão de carga';
  vehicle.userData.axles = [];
  const tint = new THREE.Color(color ?? (bus ? '#a9afac' : '#9b9c94'));
  const paint = matte(tint);
  const inset = matte(tint.clone().lerp(new THREE.Color('#515855'), 0.22));
  const glass = matte('#5a6466', 0.31);
  glass.userData.depthRole = 'glass';
  const rubber = matte('#292c2d', 0.94);
  const metal = matte('#9ca3a3', 0.56, 0.18);
  const tail = lamp('#a96057', 0.36);
  const length = bus ? 5.00 : 4.27;
  const width = bus ? 1.15 : 1.12;
  const crown = bus ? 3.10 : 2.96;
  const floor = bus ? 0.52 : 0.71;

  box(vehicle, 'chassi', [0.02, 0.62, 0], [length * 1.91, 0.39, width * 1.47], rubber);
  if (bus) {
    shell(vehicle, 'salão e saia do ônibus', [
      [-length, floor, crown - 0.12, width * 0.88], [-length + 0.26, floor, crown, width],
      [length - 1.32, floor, crown, width], [length - 1.18, floor, crown - 0.02, width * 0.97],
    ], paint);
    box(vehicle, 'teto do salão', [-0.51, crown - 0.019, 0], [8.84, 0.055, width * 1.67], paint);
    for (const side of [-1, 1]) {
      const z = side * (width + 0.013);
      box(vehicle, 'faixa de janelas', [-0.62, 1.99, z], [8.40, 0.64, 0.028], rubber);
      box(vehicle, 'faixa inferior', [-0.62, 1.13, z], [8.40, 0.17, 0.03], inset);
      for (const x of [-4.16, -3.0, -1.84, -0.68, 0.48, 1.64, 2.8]) {
        box(vehicle, 'janela do salão', [x, 1.99, z + 0.018 * side], [1.08, 0.533, 0.027], glass);
      }
      box(vehicle, 'porta do salão', [1.59, 1.40, z + 0.027 * side], [1.14, 1.65, 0.025], rubber);
      for (const x of [1.31, 1.874]) {
        box(vehicle, 'vidro da porta', [x, 1.59, z + 0.048 * side], [0.49, 1.180, 0.023], glass);
      }
    }
    box(vehicle, 'vidro traseiro', [-length - 0.008, 2.03, 0], [0.015, 0.605, width * 1.37], glass);
  } else if (flatbed) {
    box(vehicle, 'plataforma de carga', [-1.08, 1.06, 0], [6.32, 0.18, width * 2.00], paint);
    for (const side of [-1, 1]) {
      box(vehicle, 'guarda lateral da plataforma', [-1.08, 1.29, width * 0.96 * side],
        [6.33, 0.36, 0.10], inset);
    }
  } else {
    box(vehicle, 'volume da carga', [-1.22, 2.21, 0], [6.09, 2.33, width * 1.99], paint);
    for (const side of [-1, 1]) {
      const z = width * 1.002 * side;
      for (const y of [1.095, 3.386]) {
        box(vehicle, 'perfil da caixa', [-1.22, y, z], [6.10, 0.087, 0.071], inset);
      }
      for (const x of [-4.14, -3.00, -1.86, -0.72, 0.42, 1.56]) {
        box(vehicle, 'nervura da caixa', [x, 2.23, z], [0.052, 2.19, 0.041], inset);
      }
      box(vehicle, 'guarda de chassi', [-1.32, 0.604, side * width * 0.862],
        [4.08, 0.11, 0.126], metal);
      box(vehicle, 'segunda guarda de chassi', [-1.32, 0.425, side * width * 0.862],
        [4.08, 0.093, 0.106], inset);
    }
    for (const side of [-1, 1]) {
      box(vehicle, 'porta traseira', [-4.285, 2.205, side * width * 0.49],
        [0.058, 2.25, width * 0.951], inset);
      rod(vehicle, 'trava da porta', [-4.331, 1.201, side * 0.51], [-4.331, 3.264, side * 0.51],
        0.027, metal);
    }
  }
  commercialCab(vehicle, { front: length, back: bus ? 3.26 : 1.70, floor, crown, width, bus }, paint, glass, rubber, metal);
  for (const side of [-1, 1]) {
    const wheelRadius = bus ? 0.482 : 0.518;
    for (const x of bus ? [-3.17, 3.0] : [-2.64, -1.43, 2.95]) {
      roadWheel(vehicle, x, side * 0.974, wheelRadius, 0.272, rubber, metal);
      wheelArch(vehicle, side, x, wheelRadius, width + 0.034, wheelRadius, inset, rubber);
    }
    box(vehicle, 'lanterna comercial', [-length - 0.019, bus ? 0.93 : 0.98, 0.79 * side],
      [0.06, 0.119, 0.205], tail);
  }
  box(vehicle, 'para-choque traseiro', [-length + 0.07, 0.58, 0], [0.226, 0.184, width * 1.88], rubber);
  return vehicle;
}
