import * as THREE from 'three';
import { neutralColor } from './appearance.js';
import { worldFrame } from './directed-state.js';

// Positions are metres, Extreme XYZ (Z up). The two directional sources aim
// at the world origin. A version owns the sky, fog and ACES exposure too.
const rigs = {
  platform_dusk_v1: {
    sky: 0xf5d2ac, fog: .039, exposure: 1.14,
    key: [0xffddb1, 3.45, -5, 5, 6], fill: [0xd0e4fb, 1.2, 1, -4, 3],
    ambient: [0xe7f4ff, 0xffd3ae, 1.22],
  },
  platform_diffuse_v1: {
    sky: 0xbed2de, fog: .042, exposure: 1.03,
    key: [0xe0ecf7, .85, 7, -11, 20], fill: [0xd0e4fb, .28, 1, -4, 3],
    ambient: [0xe1f1ff, 0xa99c90, 2.45],
  },
  platform_night_v1: {
    sky: 0x193049, fog: .073, exposure: .97,
    key: [0x94caff, 4.7, -5, 6, 4], fill: [0xffb979, 2.1, 3, -1, 5],
    ambient: [0x89b3e7, 0x986948, 1.37], practical: 6,
  },
};

// The preview pass neutralizes direct light, sky and fog. Hemisphere ground
// is a separate uniform and must survive preview and capture, even on errors.
function clayGround(ambient, render) {
  const ground = ambient.groundColor;
  ambient.groundColor = neutralColor(ground.clone());
  try { return render(); } finally { ambient.groundColor = ground; }
}

export function authoredLighting(scene, rig, appearance) {
  const color = hex => {
    const c = new THREE.Color(hex);
    return appearance === 'clay' ? neutralColor(c) : c;
  };
  scene.background = color(rig.sky_color);
  scene.fog = new THREE.FogExp2(color(rig.fog_color), rig.fog_density);
  const ambient = new THREE.HemisphereLight(color(rig.ambient.sky), color(rig.ambient.ground), rig.ambient.intensity);
  scene.add(ambient);
  for (const source of rig.lights) {
    const { kind, intensity, distance, location: [x, y, z] } = source;
    const tint = color(source.color);
    let light;
    if (kind === 'point') light = new THREE.PointLight(tint, intensity, distance, 2);
    else if (kind === 'spot') {
      light = new THREE.SpotLight(tint, intensity, distance, THREE.MathUtils.degToRad(source.angle),
        source.penumbra ?? .5, 2);
    } else if (kind === 'directional') light = new THREE.DirectionalLight(tint, intensity);
    else throw Error('Tipo de luz inválido.');
    light.name = source.id;
    light.position.set(x, z, -y);
    scene.add(light);
    if (kind === 'point') continue;
    const [tx, ty, tz] = source.target;
    light.target.position.set(tx, tz, -ty);
    scene.add(light.target);
    if (!source.cast_shadow) continue;
    light.castShadow = true;
    light.shadow.mapSize.set(1024, 1024);
    light.shadow.normalBias = .006;
    light.shadow.bias = -.00022;
    const camera = light.shadow.camera;
    if (kind === 'directional') {
      const half = (source.shadow_size ?? 12) / 2;
      Object.assign(camera, { left: -half, right: half, bottom: -half, top: half,
        near: .001, far: light.position.distanceTo(light.target.position) + 2 * half });
    } else {
      camera.near = .2;
      camera.far = distance;
    }
    camera.updateProjectionMatrix();
  }
  return {
    exposure: () => rig.exposure ?? 1.03,
    clay: render => clayGround(ambient, render),
    select() { throw Error('Remova light_rig antes de selecionar um preset.'); },
  };
}

export function worldLighting(scene, name, appearance) {
  if (!Object.hasOwn(rigs, name)) {
    if (name?.startsWith('platform_')) throw Error('Luz de plataforma indisponível: ' + name);
    return null;
  }
  const key = new THREE.DirectionalLight(), fill = new THREE.DirectionalLight();
  const ambient = new THREE.HemisphereLight(), practical = new THREE.PointLight(0xffcc89, 0, 4.8, 2);
  practical.position.set(.35, 2.42, -.2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -6, right: 6, top: 5, bottom: -5, near: .1, far: 32 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.normalBias = .006;
  key.shadow.bias = -.00008;
  scene.add(key, key.target, fill, fill.target, ambient, practical);

  function direction(light, [color, intensity, x, y, z]) {
    light.color.set(color);
    light.intensity = intensity;
    light.position.set(x, z, -y);
  }
  function select(id) {
    if (!Object.hasOwn(rigs, id)) throw Error('Luz de plataforma indisponível: ' + id);
    const rig = rigs[id];
    direction(key, rig.key);
    direction(fill, rig.fill);
    ambient.color.set(rig.ambient[0]);
    ambient.groundColor.set(rig.ambient[1]);
    ambient.intensity = rig.ambient[2];
    practical.intensity = rig.practical ?? 0;
    scene.background = new THREE.Color(rig.sky);
    scene.fog = new THREE.FogExp2(rig.sky, rig.fog);
    if (appearance === 'clay') {
      for (const color of [scene.background, scene.fog.color, key.color, fill.color,
        ambient.color, ambient.groundColor, practical.color]) neutralColor(color);
    }
    name = id;
  }
  select(name);
  return {
    select, exposure: () => rigs[name].exposure,
    clay: render => clayGround(ambient, render),
  };
}

// Compile once per named camera. Both bounds use the same source clock as
// the actors, including fractional seeks and holds. Never edit the base shot.
export function cameraMove(spec, key, camera) {
  if (key === 'camera' && Object.hasOwn(camera ?? {}, 'event_move')) {
    throw Error('Movimento de evento exige uma câmera nomeada.');
  }
  const move = camera?.event_move;
  if (!move) return null;
  const plan = spec.choreography?.plan;
  const event = plan?.events.find(e => e.id === move.event);
  if (!spec.direction || !event) throw Error('Evento de câmera indisponível: ' + key);
  const { fps, frames, camera_orbit } = spec.animation;
  const lock = plan.continuity;
  if (camera_orbit || camera.keyframes?.length || spec.ground_paths?.[key]
      || spec.choreography.tracks?.some(t => t.target === key)
      || plan.events.some(e => e.cues?.some(c => c.target === key))
      || (move.kind === 'zoom' && lock?.camera === key && lock.fixed_lens != null)) {
    throw Error('Controle concorrente da câmera ' + key);
  }
  const end = event.setup_at + move.duration_s;
  const first = worldFrame(spec, 1 + event.setup_at * fps), last = worldFrame(spec, 1 + end * fps);
  if (!Number.isFinite(move.duration_s) || end > event.resolve_at + 1e-9 || 1 + end * fps > frames + 1e-9
      || !(last > first)) throw Error('Janela de câmera inválida: ' + key);
  const { kind, shift_x, ratio } = move;
  if (kind === 'truck') {
    if (!Number.isFinite(shift_x) || Math.abs(shift_x) > 10000 ||
        [camera.location, camera.target].some(p => Math.abs(p[0] + shift_x) > 10000)) {
      throw Error('Deslocamento de câmera inválido: ' + key);
    }
  } else if (!['zoom', 'dolly'].includes(kind) || !Number.isFinite(ratio) || ratio <= 1 || ratio > 32
      || (kind === 'zoom' && (camera.lens ?? 32) * ratio > 250)) {
    throw Error('Óptica de câmera inválida: ' + key);
  }
  return (frame, eye, aim, lens) => {
    const u = THREE.MathUtils.clamp((frame - first) / (last - first), 0, 1);
    if (kind === 'truck') {
      const dx = shift_x * u * u * (3 - 2 * u);
      eye.x += dx;
      aim.x += dx;
      return lens;
    }
    const k = u ** 3 * (10 + u * (-15 + 6 * u));
    const distanceFraction = 1 - k * (1 - 1 / ratio);
    if (kind === 'zoom') return u === 1 ? lens * ratio : lens / distanceFraction;
    eye.lerp(aim, 1 - distanceFraction);
    return lens;
  };
}
