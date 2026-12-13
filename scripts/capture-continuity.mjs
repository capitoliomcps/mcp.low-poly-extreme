import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { contactTime } from '../web/soft-contact.js';
import { engine } from './node-scene.mjs';
import { editorialFrameAt } from '../web/transport-clock.js';

function compact(track) {
  const [first, ...rest] = track;
  const { frame, ...base } = first;
  const constant = rest.every(({frame, ...pose}) => JSON.stringify(pose) === JSON.stringify(base));
  return { ...base, interpolation: 'linear', keyframes: constant ? [] : rest };
}

export async function capture(spec, frame, timeline, mode, runtime = null) {
  const { fps, frames, editorial_reverse } = spec.animation;
  if (!Number.isInteger(frame) || frame < 1 || frame > frames ||
      !['video','scene'].includes(timeline) || !['pose','motion'].includes(mode))
    throw Error('Confira o quadro, a montagem e o modo de continuação.');
  const count = mode === 'motion' ? Math.min(240, frames-frame+1) : 1;
  if (mode === 'motion' && count < 2) throw Error('No último quadro use o modo pose.');
  const unsupported = ['choreography','physics_carry','architecture','crowds']
    .find(k => spec[k] && Object.keys(spec[k]).length);
  if (unsupported || spec.objects.some(o => o.articulations?.length || o.actor?.motion ||
    o.actor?.seated_action || o.actor?.model?.startsWith('universal')))
    throw Error('A continuação ainda não preserva esta atuação ou construção procedural. Use Duplicar.');
  const {buildScene, preloadRiders, THREE} = runtime ?? await engine();
  await preloadRiders(spec);
  const view = buildScene(spec);
  const scene = structuredClone(spec);
  const tracks = new Map(scene.objects.map(o => [o.id, []]));
  const walks = new Map();
  const camera = [];
  if (scene.soft_contact) scene.soft_contact.captured_seconds = [];
  const authored = f => timeline === 'video' ? editorialFrameAt(f, editorial_reverse) : f;
  let sourceFrame;
  for (let i=0; i<count; i++) {
    const {focus, blur} = view.draw(authored(frame+i));
    const {source_frame, ...shot} = view.getCameraPose();
    sourceFrame ??= source_frame;
    scene.soft_contact?.captured_seconds.push(contactTime(spec.soft_contact,source_frame,fps));
    camera.push({...shot, frame:i+1, focus_distance:focus > 210 ? 0 : focus, depth_of_field:blur});
    for (const [id, track] of tracks) {
      const walk = view.getWalkState(id);
      if (walk) {
        if (!walks.has(id)) walks.set(id, []);
        walks.get(id).push(walk);
      }
      const obj = view.getSceneObject(id);
      if (!obj) throw Error('Objeto indisponível na captura: '+id);
      const {x,y,z} = obj.position;
      const angles = new THREE.Euler().setFromQuaternion(obj.quaternion,'YZX');
      const deg = THREE.MathUtils.radToDeg;
      track.push({frame:i+1,location:[x,-z,y],rotation_z:deg(angles.y),pitch:deg(angles.z),roll:deg(angles.x)});
    }
  }
  const velocities = {};
  for (const obj of scene.objects) {
    const track = tracks.get(obj.id);
    Object.assign(obj, compact(track));
    if (walks.has(obj.id)) obj.captured_walk = walks.get(obj.id);
    if (count>1) velocities[obj.id] = track[1].location.map((v,j) => (v-track[0].location[j])*fps);
  }
  for (const key of ['active_camera','cameras','ground_paths','motion_offsets','route_redirects','pose_events',
    'physics_drop','physics_poses','impact_poses','flight','object_speed_windows']) delete scene[key];
  scene.animation = {fps, frames: mode==='pose' ? frames : count};
  scene.camera = compact(camera);
  // All contacts are already included in the sampled transforms.
  if (mode === 'motion' && (spec.vehicle_impact_response || spec.world_profile === 'realistic')) {
    scene.vehicle_impact_response = false;
    scene.world_rule_overrides = {...scene.world_rule_overrides, vehicle_impact_response:false};
  }
  return {scene, summary:{frame,timeline,mode,scene_frame:authored(frame),source_frame:sourceFrame,
    frames:scene.animation.frames, truncated:mode==='motion' && count<frames-frame+1,
    initial_velocity_m_s:velocities}};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values:v} = parseArgs({options:Object.fromEntries(['spec','frame','timeline','mode','output'].map(k=>[k,{type:'string'}]))});
    const result = await capture(JSON.parse(await readFile(v.spec,'utf8')),Number(v.frame),v.timeline,v.mode);
    await writeFile(v.output,JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode=1; }
}
