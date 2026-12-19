import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { contactTime } from '../web/soft-contact.js';
import { engine } from './node-scene.mjs';
import { continuedPoseEvents, editorialFrameAt, roundSourceFrame } from '../web/transport-clock.js';
import { cutFrame } from '../web/directed-state.js';

function compact(track) {
  const [first, ...rest] = track;
  const { frame, ...base } = first;
  const constant = rest.every(({frame, ...pose}) => JSON.stringify(pose) === JSON.stringify(base));
  return { ...base, interpolation: 'linear', keyframes: constant ? [] : rest };
}

// Wheel travel between two ticks of a physical track, measured as the viewer rolls the wheels (forward motion only).
function forwardTravel(track, from, to) {
  let distance = 0;
  for (let k = from; k < to - 1e-9 && k + 1 < track.poses.length; k++) {
    const [x, , z, qx, qy, qz, qw] = track.poses[k], [nextX, , nextZ] = track.poses[k + 1];
    distance += ((nextX - x) * (1 - 2 * (qy * qy + qz * qz)) + (nextZ - z) * 2 * (qx * qz - qy * qw)) * Math.min(1, to - k);
  }
  return distance;
}

// scaleY places the centre of mass (0.58·scale above the pivot, as simulate-impacts.mjs builds the car).
// `back` is the wheel travel from the saved state to the cut, for the caller to take off the cut's wheel travel.
function savedMotion(THREE,track,sourceFrame,fps,scaleY=1,raw=true) {
  const xyz = v => [v.x,-v.z,v.y];
  // One-sided derivative of the last saved physical interval. Never sample an authored pose.
  const tick = (sourceFrame-track.at)*track.hz/fps;
  if (tick < 1-1e-7 || track.poses.length < 2) return null;
  const i = Math.min(track.poses.length-1, Math.floor(tick+1e-7));
  // Rapier's own state saved at or before the cut (one per whole source frame): the continuation restarts from it
  // exactly, lead_ticks before its frame 1.
  const anchor = !raw ? undefined : Array.from({length: Math.ceil(track.hz/fps) + 2}, (_, k) => i - k)
    .find(k => k >= 1 && track.rapier_state?.[k]);
  if (anchor !== undefined) {
    const [lx, ly, lz, wx, wy, wz] = track.rapier_state[anchor];
    const pose = track.poses[anchor], omega = new THREE.Vector3(wx, wy, wz);
    const arm = new THREE.Vector3(0, .58*scaleY, 0).applyQuaternion(new THREE.Quaternion().fromArray(pose, 3));
    return {velocity: xyz(new THREE.Vector3(lx, ly, lz).sub(omega.clone().cross(arm))), spin: xyz(omega),
      state: [...pose, lx, ly, lz, wx, wy, wz], lead_ticks: tick - anchor > 1e-9 ? tick - anchor : 0, back: forwardTravel(track, anchor, tick)};
  }
  const measured = Math.abs(tick-i)<1e-7 && track.pivot_motion?.[i];
  if (measured) {
    const velocity = measured.slice(0,3);
    return {velocity,spin:measured.slice(3)};
  }
  const a = track.poses[i-1], b = track.poses[i];
  const velocity = xyz(new THREE.Vector3().fromArray(b).sub(new THREE.Vector3().fromArray(a)).multiplyScalar(track.hz));
  const delta = new THREE.Quaternion().fromArray(b,3).normalize()
    .multiply(new THREE.Quaternion().fromArray(a,3).normalize().invert());
  const axis = new THREE.Vector3(delta.x,delta.y,delta.z);
  const angle = 2*Math.atan2(axis.length(),Math.abs(delta.w))*Math.sign(delta.w || 1);
  const spin = xyz(axis.normalize().multiplyScalar(angle*track.hz));
  return {velocity,spin};
}

// Pose lookup compares the unrounded mark against a nine-decimal clock.
// Project to its first visible tick, never onto the pose held at the cut.
function futurePoses(events, cut) {
  const unit = 1e9, origin = Math.round(cut * unit) - unit;
  const future = events.filter(e => e.at > cut);
  let previous = unit;
  const ticks = future.map(({at}) => {
    const nearest = Math.round(at * unit);
    const visible = nearest + (nearest / unit < at ? 1 : 0) - origin;
    // Spread coincident marks in author order, stopping at the first
    // whole frame that must already show each one.
    const limit = Math.ceil(visible / unit) * unit;
    previous = Math.min(Math.max(previous + 1, visible), limit);
    return previous;
  });
  // Pack back from that frame if spreading would cross it. At most 16
  // marks can share an interval of a billion ticks.
  let next = Infinity;
  for (let i = ticks.length - 1; i >= 0; i--) {
    next = Math.min(ticks[i], next - 1);
    future[i] = {...future[i], at:next / unit};
  }
  return future;
}

export async function capture(spec, frame, timeline, mode, runtime = null, selectedIds = null) {
  const { fps, frames, editorial_reverse } = spec.animation;
  if (!Number.isInteger(frame) || frame < 1 || frame > frames ||
      !['video','scene'].includes(timeline) || !['pose','motion','flight','vehicles'].includes(mode))
    throw Error('Confira o quadro, a montagem e o modo de continuação.');
  if (spec.body_interaction && selectedIds && !spec.body_interaction.actors.every(id=>selectedIds.includes(id)))
    throw Error('Selecione os dois atores da interação corporal.');
  if (mode === 'flight' && !spec.flight)
    throw Error('Retomar voo exige flight-1 ou flight-2.');
  const count = mode === 'motion' ? Math.min(240, frames-frame+1) : 1;
  if (mode === 'motion' && count < 2) throw Error('No último quadro use o modo pose.');
  const unsupported = ['choreography','physics_carry','architecture','crowds']
    .find(k => spec[k] && Object.keys(spec[k]).length);
  if (unsupported || spec.objects.some(o => o.articulations?.length || o.actor?.motion ||
    o.actor?.seated_action || o.actor?.seat_exit))
    throw Error('A continuação ainda não preserva esta atuação ou construção procedural. Use Duplicar.');
  const {buildScene, preloadRiders, THREE} = runtime ?? await engine();
  await preloadRiders(spec);
  const view = buildScene(spec);
  const scene = structuredClone(spec);
  const tracks = new Map(scene.objects.map(o => [o.id, []]));
  const walks = new Map();
  const camera = [];
  if (scene.body_interaction) scene.body_interaction.captured_seconds = [];
  if (scene.fall) scene.fall.captured_seconds = [];
  if (scene.soft_contact) scene.soft_contact.captured_seconds = [];
  const authored = f => timeline === 'video' ? editorialFrameAt(f, editorial_reverse) : f;
  let sourceFrame;
  for (let i=0; i<count; i++) {
    const {focus, blur} = view.draw(authored(frame+i));
    const {source_frame, ...shot} = view.getCameraPose();
    sourceFrame ??= source_frame;
    scene.body_interaction?.captured_seconds.push(contactTime(spec.body_interaction,source_frame,fps));
    scene.fall?.captured_seconds.push(contactTime(spec.fall,source_frame,fps));
    scene.soft_contact?.captured_seconds.push(contactTime(spec.soft_contact,source_frame,fps));
    camera.push({...shot, frame:i+1, focus_distance:focus > 210 ? 0 : focus, depth_of_field:blur});
    for (const [id, track] of tracks) {
      const walk = !spec.direction && view.getWalkState(id);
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
    if (scene.body_interaction) continue; // Fixed rig roots, both skeletons live in the shared track.
    if (!(spec.direction && obj.kind === 'actor')) {
      Object.assign(obj, compact(track));
      delete obj.initial_wheel_distance;
    }
    if (walks.has(obj.id)) obj.captured_walk = walks.get(obj.id);
    if (count>1) velocities[obj.id] = track[1].location.map((v,j) => (v-track[0].location[j])*fps);
  }
  for (const key of ['active_camera','cameras','ground_paths','motion_offsets','route_redirects','pose_events',
    'physics_drop','physics_poses','impact_poses','flight','object_speed_windows','vehicle_resume','prop_resume']) delete scene[key];
  if (mode === 'vehicles') {
    const poseEvents = continuedPoseEvents(spec);
    // The preview selects a pose on the rounded source clock. Keep the raw
    // time for physical samples, wheel travel and integration.
    const eventFrame = roundSourceFrame(sourceFrame);
    const resume = new Map();
    for (const [id,track] of Object.entries(spec.impact_poses?.vehicle_tracks ?? {})) {
      const found = savedMotion(THREE,track,sourceFrame,fps,view.getSceneObject(id).scale.y);
      if (!found) continue;
      const {back = 0, ...motion} = found;
      resume.set(id,{...motion,wheel_distance:view.getWheelTravel(id)-back});
      velocities[id] = motion.velocity;
    }
    if (!resume.size) throw Error('Escolha um quadro após o impacto com reação física dos carros.');
    const directed = [];
    for (const obj of spec.objects) {
      if (selectedIds && !selectedIds.includes(obj.id)) continue;
      const key = obj.id === 'camera' ? 'object:camera' : obj.id;
      const target = scene.objects.find(o => o.id === obj.id);
      if (obj.kind === 'car' && !resume.has(obj.id)) {
        target.initial_wheel_distance = view.getWheelTravel(obj.id);
        const physical = spec.impact_poses.vehicle_tracks[obj.id];
        if (physical && physical.at <= sourceFrame)
          throw Error('Escolha o quadro seguinte para retomar “'+obj.id+'” após o contato.');
        if (spec.ground_paths?.[key] || spec.motion_offsets?.[obj.id] || spec.route_redirects?.[obj.id] ||
            obj.interpolation === 'smooth') directed.push(target);
        else target.keyframes = (obj.keyframes ?? []).filter(k => k.frame > sourceFrame)
          .map(k => ({...k,frame:k.frame-sourceFrame+1}));
      }
      if (!['cone','cube','sphere','cylinder'].includes(obj.kind)) continue;
      const events = poseEvents[obj.id];
      if (!events?.length) continue;
      const future = futurePoses(events, eventFrame);
      const current = events.findLast(e => e.at <= eventFrame);
      if (current) {
        const track = spec.impact_poses.tracks?.[obj.id]?.find(t => t.at === current.at);
        if (!track) throw Error('Falta a trilha física de “'+obj.id+'”. Use Movimento e câmera.');
        const {velocity,spin} = savedMotion(THREE,track,sourceFrame,fps,1,false) ?? {velocity:[0,0,0],spin:[0,0,0]};
        const motion = {velocity,spin};
        (scene.prop_resume ??= {})[obj.id] = motion;
        velocities[obj.id] = motion.velocity;
        future.unshift({at:1,location:target.location,rotation_z:target.rotation_z});
      }
      (scene.pose_events ??= {})[obj.id] = future;
    }
    // Sample curved paths, redirects and offsets in source time, before the old handover.
    if (directed.length) {
      const route = buildScene({...spec,impact_poses:undefined,animation:{frames,fps}});
      const n = Math.min(frames-1,240);
      for(let i=1;i<=n;i++) {
        const dt = i*(frames-1)/n;
        route.draw(sourceFrame+dt);
        for(const car of directed) {
          const node=route.getSceneObject(car.id);
          const {x,y,z}=node.position;
          const e=new THREE.Euler().setFromQuaternion(node.quaternion,'YZX');
          const deg=THREE.MathUtils.radToDeg;
          const last=car.keyframes.at(-1)?.rotation_z ?? car.rotation_z;
          const yaw=last+((deg(e.y)-last)%360+540)%360-180;
          car.keyframes.push({frame:1+dt,location:[x,-z,y],rotation_z:yaw,pitch:deg(e.z),roll:deg(e.x)});
        }
      }
    }
    // A raw restart steps on its saved 240 Hz grid from lead ticks before frame 1. A resumed or scheduled prop sets
    // frame 1 on the clock and would split that grid, so then only a cut on a saved tick restarts raw.
    // The world has one clock. Different anchors (or a legacy track) cannot share a pre-roll.
    const leads = [...resume.values()].map(m => m.lead_ticks ?? 0);
    const restartAtCut = Object.keys(scene.pose_events ?? {}).length ||
      Math.max(...leads) - Math.min(...leads) > 1e-6;
    if (restartAtCut) for (const [id, motion] of resume) if (motion.state) {
      const {back = 0, ...measured} = savedMotion(THREE,spec.impact_poses.vehicle_tracks[id],sourceFrame,fps,1,false);
      resume.set(id,{...measured,wheel_distance:view.getWheelTravel(id)-back});
      velocities[id] = measured.velocity;
    }
    scene.vehicle_resume = Object.fromEntries(resume);
  }
  if (mode === 'flight') {
    const state = view.getFlightState();
    if (!state || (!state.phase && (state.landed || state.position[2] <= 0)))
      throw Error('Escolha um quadro em voo antes do toque no piso.');
    if (state.position[2] > 100 || state.velocity.some(v => Math.abs(v) > 40))
      throw Error('O estado excede 100 m de altura ou 40 m/s por eixo. Escolha outro quadro.');
    const body = scene.objects.find(o => o.id === spec.flight.object_id);
    Object.assign(body,{location:state.position, pitch:0, roll:0,
      rotation_z:spec.objects.find(o => o.id === body.id).rotation_z ?? 0});
    scene.flight = {...spec.flight,velocity:state.velocity};
    if (state.phase) {
      body.rotation_z = state.attitude.rotation_z % 360;
      const elapsed = (spec.flight.resume?.command_time ?? 0) + (sourceFrame - 1) / fps;
      scene.flight.resume = {phase:state.phase, pitch:state.attitude.pitch, bank:state.attitude.roll,
        command_time: Math.min(elapsed, spec.flight.controls.at(-1).at)};
      const anchor = !state.landed && view.getFlightAnchor((sourceFrame - 1) / fps);
      if (anchor) {
        body.location = anchor.position;
        body.rotation_z = anchor.rotation_z % 360;
        scene.flight.velocity = anchor.velocity;
        Object.assign(scene.flight.resume,{pitch:anchor.pitch,bank:anchor.roll,tick_fraction:anchor.fraction,
          command_time:Math.min(120, elapsed, spec.flight.controls.at(-1).at + anchor.fraction/240)});
      }
    }
    velocities[body.id] = state.velocity;
  }
  scene.animation = {fps, frames: mode==='motion' ? count : frames};
  scene.camera = compact(camera);
  if (scene.direction) {
    // Flatten successive cuts. A cut of a still is still a still. Keep the
    // actor trajectory verbatim so the gait planner sees both sides of a hold.
    const previous = scene.direction.continuation;
    scene.direction.continuation = {
      animation: previous?.animation ?? structuredClone(spec.animation),
      frame: previous ? cutFrame(previous, frame) : frame,
      timeline: previous?.timeline ?? timeline,
      mode: previous?.mode === 'pose' ? 'pose' : mode,
      frames: scene.animation.frames,
    };
    const routes = {};
    for (const {actor} of scene.direction.performances) {
      const key = actor === 'camera' ? 'object:camera' : actor;
      if (Object.hasOwn(spec.ground_paths ?? {}, key)) routes[key] = structuredClone(spec.ground_paths[key]);
    }
    if (Object.keys(routes).length) scene.ground_paths = routes;
    if (spec.object_speed_windows) scene.object_speed_windows = structuredClone(spec.object_speed_windows);
  }
  // All contacts are already included in the sampled transforms.
  if (mode === 'motion' && (spec.vehicle_impact_response || spec.world_profile === 'realistic')) {
    scene.vehicle_impact_response = false;
    scene.world_rule_overrides = {...scene.world_rule_overrides, vehicle_impact_response:false};
  }
  return {scene, summary:{frame,timeline,mode,scene_frame:authored(frame),source_frame:sourceFrame,
    frames:scene.animation.frames, truncated:mode==='motion' && count<frames-frame+1,
    initial_velocity_m_s:velocities}};
}

// Re-run the complete encounter through the cut so the solver keeps its contact
// manifolds. Only accept a replay matching the saved poses at the cut. Partial car casts
// keep the contact history up to the cut and branch before the next integration step.
export async function replayEncounter(spec, result, selected) {
  const {scene,summary:{source_frame:sourceFrame}} = result;
  const cut = roundSourceFrame(sourceFrame);
  const {fps,frames} = scene.animation;
  const saved = spec.impact_poses;
  if (!saved) return;
  const keep = new Set(selected ?? spec.objects.map(o => o.id));
  const partial = spec.objects.some(o => !keep.has(o.id));
  const branch = partial ? {keep, seconds:(sourceFrame-1)/fps} : null;
  const end = sourceFrame + frames - 1;
  if (end > 7200) return;
  // Keep the original integration grid, including the samples before a fractional cut.
  // Rounding the simulation horizon up is safe only with no future handover or prop.
  // A scheduled prop can have no saved track yet if all its marks are
  // beyond the original last frame. Never round into one of those marks.
  if (!Number.isInteger(end) && (Object.keys(spec.pose_events ?? {}).length ||
      spec.objects.some(o => o.kind === 'car' && keep.has(o.id) && !scene.vehicle_resume[o.id]))) return;
  const leads = new Map(Object.entries(saved.vehicle_tracks ?? {}).map(([id, t]) =>
    [t, scene.vehicle_resume[id]?.lead_ticks ?? 0]));
  for (const t of [...Object.values(saved.vehicle_tracks ?? {}),...Object.values(saved.tracks ?? {}).flat()]) {
    if (t.at>cut) continue;
    const index = (sourceFrame-t.at)*t.hz/fps - (leads.get(t) ?? 0);
    if (Math.abs(index-Math.round(index))>1e-6) return;
  }
  const {simulateImpacts} = await import('./simulate-impacts.mjs');

  const {impact_poses, ...source} = spec;
  source.pose_events = continuedPoseEvents(spec);
  const replay = await simulateImpacts({...source,animation:{fps,frames:Math.ceil(end)}},branch);
  if (partial) {
    for (const id of Object.keys(replay.tracks)) if (!keep.has(id)) delete replay.tracks[id];
    for (const id of Object.keys(replay.vehicle_tracks ?? {}))
      if (!keep.has(id)) delete replay.vehicle_tracks[id];
    if (replay.vehicle_collisions) replay.vehicle_collisions = replay.vehicle_collisions
      .filter(e => keep.has(e.a) && keep.has(e.b));
  }
  const relative = at => roundSourceFrame(at-cut+1);
  const trim = (t, old, lead = 0, projected) => {
    if (t.at>cut) t.at=projected ?? relative(t.at);
    else {
      const index = (sourceFrame-t.at)*t.hz/fps - lead;
      const first = Math.round(index);
      if (!old || old.at !== t.at || Math.abs(index-first)>1e-6 || !old.poses[first] || !t.poses[first] ||
          t.poses[first]?.some((n,i)=>Math.abs(n-old.poses[first][i])>1e-6))
        throw Error('A simulação divergiu na emenda.');
      const length = Math.ceil((frames-1)*saved.hz/fps + lead - 1e-8)+1;
      t.at=Math.round((1-lead*fps/t.hz)*1e9)/1e9;
      t.poses=t.poses.slice(first,first+length);
      for (const key of ['pivot_motion','rapier_state']) if (t[key]) t[key]=Object.fromEntries(Object.entries(t[key])
        .filter(([k])=>k>first && k<first+t.poses.length).map(([k,v])=>[k-first,v]));
    }
    if (t.impact_at <= cut) {delete t.impact_at; delete t.car_id;}
    else if (t.impact_at != null) t.impact_at=relative(t.impact_at);
    return t;
  };
  for (const [id,t] of Object.entries(replay.vehicle_tracks ?? {}))
    trim(t,saved.vehicle_tracks?.[id],scene.vehicle_resume[id]?.lead_ticks);
  if (Object.keys(scene.vehicle_resume).some(id=>keep.has(id) && !(replay.vehicle_tracks?.[id]?.at<=1))) return;
  for (const [id,list] of Object.entries(replay.tracks)) {
    // The solver emits one segment per reachable event in author order.
    // Use the capture's projected starts, including sub-grid collisions.
    replay.tracks[id]=list.filter((t,i)=>!list[i+1] || list[i+1].at>cut)
      .map((t,i)=>trim(t,saved.tracks[id]?.find(old=>old.at===t.at),0,scene.pose_events[id][i].at));
  }
  if (replay.vehicle_collisions) replay.vehicle_collisions = replay.vehicle_collisions
    .filter(e=>e.at>cut && e.at<=end).map(e=>({...e,at:relative(e.at)}));
  return replay;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {values:v} = parseArgs({options:Object.fromEntries(['spec','frame','timeline','mode','output','selected'].map(k=>[k,{type:'string'}]))});
    const spec=JSON.parse(await readFile(v.spec,'utf8'));
    const selected=v.selected ? JSON.parse(v.selected) : null;
    const result = await capture(spec,Number(v.frame),v.timeline,v.mode,null,selected);
    if (v.mode==='vehicles') {
      try {
        result.baked_impacts=await replayEncounter(spec,result,selected);
      } catch (error) {
        result.summary.replay_warning=error.message.slice(0,240);
      }
      result.summary.contact_history=result.baked_impacts ? 'replayed' : 'restart';
    }
    await writeFile(v.output,JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode=1; }
}
