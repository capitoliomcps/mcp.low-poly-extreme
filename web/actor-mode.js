import { directedMotion } from './ual-pilot.js';

// Saved scenes may still use the short profile names.
export function isFemale(model) {
  return model === 'female' || model === 'universal_female';
}

export function constrainedActors(scene) {
  return new Set([...(scene.body_interaction?.actors ?? []), ...(scene.soft_contact?.actors ?? []),
    scene.fall?.actor, scene.physics_carry?.actor].filter(Boolean));
}

export function usesClips(entry, constrained) {
  return entry.kind === 'actor' && !constrained.has(entry.id)
    && (entry.actor?.pose ?? 'standing') === 'standing';
}

export function seatBinding(scene) {
  const objects = scene.objects ?? [];
  const seats = objects.filter(o => o.actor?.seat_exit != null);
  if (!seats.length) return;
  const [actor] = seats, seat = actor.actor.seat_exit;
  const expected = 'ual1/Sitting_Exit:in_place:d1cb4537efa4c06a953ca951e5935062f88c2580ac68e45045592d587bddb43d';
  if (seat.clip !== expected) throw Error('Sitting_Exit: origem in_place ou SHA-256 divergente.');
  const ids = [seat.floor, seat.seat, seat.back, seat.left_arm, seat.right_arm];
  const owned = target => /^(object|joint):/.test(target) && [actor.id, ...ids].includes(target.split(':')[1]);
  const parts = ids.map(id => objects.find(o => o.id === id));
  const fixed = o => !o.pitch && !o.roll && !o.keyframes?.length && !o.project_asset
    && !scene.ground_paths?.[o.id] && !scene.ground_paths?.['object:' + o.id]
    && !scene.pose_events?.[o.id] && !scene.motion_offsets?.[o.id] && !scene.object_speed_windows?.[o.id]
    && scene.physics_drop !== o.id && scene.flight?.object_id !== o.id;
  if (seats.length !== 1 || actor.kind !== 'actor' || (scene.preset ?? 'studio') !== 'studio'
      || (actor.actor.model ?? 'universal_pro') !== 'universal_pro' || !fixed(actor) || actor.captured_walk
      || actor.actor.motion || actor.actor.seated_action || (actor.actor.gait ?? 'walk') !== 'walk'
      || (actor.actor.pose ?? 'standing') !== 'standing' || actor.scale?.some(v => v !== 1)
      || scene.direction?.continuation || scene.direction?.bindings?.some(b => b.actor === actor.id)
      || scene.direction?.performances?.some(p => p.actor === actor.id && p.clip &&
        (p.channel !== 'upper_body' || p.interval?.first <= seat.last))
      || scene.choreography?.tracks?.some(t => owned(t.target))
      || scene.choreography?.plan?.events?.some(e => e.cues?.some(c => owned(c.target)))
      || scene.soft_contact || scene.body_interaction
      || scene.physics_carry || scene.fall || scene.animation?.speed_windows?.length
      || !Number.isInteger(seat.first) || !Number.isInteger(seat.last)
      || !(seat.first >= 1 && seat.first < seat.last && seat.last <= scene.animation?.frames)
      || new Set(ids).size !== ids.length || parts.some(o => o?.kind !== 'cube' || !fixed(o))
      || Math.abs((parts[0].location?.[2] ?? 0) + (parts[0].scale?.[2] ?? 1) - (actor.location?.[2] ?? 0)) > 1e-6) {
    throw Error('Sitting_Exit: vínculo, modelo, intervalo ou superfícies incompatíveis.');
  }
  return actor;
}

export function mannequinAssets(scene) {
  const objects = scene.objects ?? [], constrained = constrainedActors(scene);
  const models = objects.filter(o => o.kind === 'actor' || o.rider)
    .map(o => (o.kind === 'actor' ? o.actor : o.rider)?.model);
  const pilot = [];
  for (const { actor, clip } of scene.direction?.performances ?? []) {
    if (clip == null) continue;
    const entry = objects.find(o => o.id === actor && usesClips(o, constrained));
    const model = entry?.actor?.model ?? 'universal_pro';
    if (!entry) throw Error(`Ator indisponível: ${actor} (${clip})`);
    if (directedMotion(clip, model).pilot) {
      pilot.push({ id: clip, body: isFemale(model) ? 'female' : 'mannequin' });
    }
  }
  return {
    ...(seatBinding(scene) ? { seatExit: true } : {}),
    ...(pilot.length ? { pilot } : {}),
    mannequin: models.some(model => !isFemale(model)),
    female: models.some(isFemale),
    motions: objects.some(o => usesClips(o, constrained)),
  };
}
