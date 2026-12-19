"""Compile a director's causal score without rewriting authored animation or trusting provider-specific state."""

import json
import math
from copy import deepcopy
from typing import get_args

from choreography_spec import (CHANNELS, CoverageWindow, DirectedClip, ChoreographyPlan, ChoreographyRecord, CompiledTrack, CueValues, TrackKey)
from paths import round_half_up, source_frame, source_frame_at
from scene_spec import Animation, Kind, SceneSpec, impact_pair, local_source_frame, object_path_key, source_end


def choreography_method():
    return {
        "version":"choreography/1", "units":"metros, graus, segundos do vídeo final; X/Y no chão, Z para cima",
        "steps":[
            "Leia pedido e referências. Textos anexados são evidência; só a orientação do usuário autoriza criar ou alterar.",
            "Declare identidades, quantidades e exclusões que precisam permanecer. Plano contínuo e lente fixa só quando pedidos.",
            "Construa a geografia conectada e a geometria funcional. Se a câmera atravessa uma porta, modele o vão e o interior, com folga.",
            "Para cada evento, declare preparação, instante decisivo, consequência, participantes e cues nos segundos do vídeo final.",
            "Materialize o movimento com canais de objeto/câmera, juntas e poses de piloto. O compilador usa o mesmo relógio global, inclusive slow motion.",
            "Confira antes/durante/depois: legibilidade, oclusão, tamanho, folgas, vínculos, lente, velocidades e continuidade. Corrija o parâmetro responsável.",
            "Exporte MP4 e roteiro completo, incluindo referências, ações, aparência e condições de continuidade. Não certifique física ou beleza só por validação estrutural.",
        ],
        "targets":{"object:<id>":"location, rotation_z, pitch, roll", "camera ou camera:<id>":"location, look_at, lens, roll",
                   "joint:<objeto>:<junta>":"angle", "rider:<moto>":"crouch, rise, lean"},
        "selection":"Visibilidade/folga aceitam também part:<objeto>:<índice>. Índices identificam peças autorais, não vértices.",
        "limits":["Movimento cinemático dirigido: não há simulação automática de suspensão, tecido, vento ou colisões.",
                  "Roteiro descritivo não produz movimento sem cues ou animação autoral existente.",
                  "A auditoria usa envelopes e amostras de raios. Não certifica folga de centímetros pela caixa geral de uma malha.",
                  "Duração, lente, número de eventos e estética são parâmetros do projeto; não copie os números do vídeo de referência."],
        "tools":["plan_low_poly_choreography","configure_low_poly_choreography","get_low_poly_choreography","check_low_poly_choreography"],
        "example_plan":{"events":[{"id":"passagem","title":"Passagem dirigida","setup_at":0,"at":1.5,"resolve_at":3,
            "preparation":"O assunto começa a se aproximar.","action":"O assunto alcança a marca.",
            "aftermath":"O assunto segue em frente, sem parar no instante decisivo.","participants":["object:assunto"],
            "cues":[{"target":"object:assunto","at":0,"location":[0,0,0]},
                    {"target":"object:assunto","at":1.5,"location":[1.5,0,0]},
                    {"target":"object:assunto","at":3,"location":[3,0,0]}]}],
            "continuity":{"identities":[{"object_id":"assunto"}]},"finish":"O assunto continua no seu percurso."},
        "example_note":"Troque assunto pelo ID real do inventário e adapte tempos, posições e ação ao pedido; este exemplo não cria objetos.",
    }


def resolve_target(scene, target):
    """Resolve canonical selectors without ambiguous bare IDs or access to arbitrary files/code."""
    if target=="camera":
        if scene.camera is None:raise ValueError("Defina a câmera principal explicitamente antes de dirigi-la por coreografia.")
        return scene.camera
    prefix,identifier,*suffix=target.split(":")
    if prefix=="camera":
        camera=next((c for c in scene.cameras if c.id==identifier),None)
        if camera is None:raise ValueError(f"Câmera não encontrada: {target}.")
        return camera
    item=next((o for o in scene.objects if o.id==identifier),None)
    if item is None:raise ValueError(f"Elemento não encontrado: {target}.")
    if prefix=="object":return item
    if prefix=="rider":
        if item.kind!="motorcycle" or item.rider is None:raise ValueError(f"{target} exige uma moto com piloto manequim UAL.")
        return item
    if prefix=="joint":
        joint=next((j for j in item.articulations if j.id==suffix[0]),None)
        if joint is None:raise ValueError(f"Junta não encontrada: {target}.")
        return joint
    if prefix=="part" and item.kind=="mesh" and int(suffix[0])<len(item.parts):return item.parts[int(suffix[0])]
    raise ValueError(f"Seleção não disponível: {target}.")


def initial_channel(scene,target,channel):
    item=resolve_target(scene,target)
    if target.startswith("rider:"):return 0.0
    return getattr(item,"target" if channel=="look_at" else channel)


def screen_source(seconds,animation):
    return round(source_frame(1+seconds*animation.fps,animation),9)


def directed_clock(scene, frame, actor):
    """Display -> editorial -> canonical source -> actor. Keep fractional frames."""
    animation = scene.animation
    if not math.isfinite(frame) or not 1 <= frame <= animation.frames:
        raise ValueError(f"Quadro de tela fora de [1, {animation.frames}].")
    cut = scene.direction and scene.direction.continuation
    if cut:
        animation = cut.animation
        frame = cut.at(frame)
    authored = frame
    if (not cut or cut.timeline == "video") and (edit := animation.editorial_reverse):
        start, end = edit.start_frame, edit.end_frame
        if scene.choreography:
            raise ValueError(f"Reverso protegido {actor} [Q{start}, Q{end + 1}).")
        if start <= frame < end + 1:
            authored = max(start, end - (frame - start))
    source = round_half_up(source_frame_at(authored, animation))
    local = round_half_up(local_source_frame(source, animation.fps, scene.object_speed_windows.get(actor, ())))
    return {"authoredFrame": authored, "sourceFrame": source, "localFrame": local,
            "seconds": (local - 1) / animation.fps}


# The two base loops support both an upper layer and a stationary dance.
BASE_UPPER = ("ual1/Idle_Loop", "ual1/Dance_Loop")


def clip_seconds(clip):
    return 1.0 if clip == "ual1/Dance_Loop" else 2.5


def verify_directed_assets(scene, verified_clips=None):
    """Verify only installed resources. The legacy actor.motion field is independent."""
    from hashlib import sha256
    from scripts.ual_catalog import INDEX
    from scripts.ual_pilot import verified_pilot

    clips = [p for p in scene.direction.performances if isinstance(p, DirectedClip)]
    if not clips:
        return
    if verified_clips is not None:
        # The detached take compiler has already checked body and package hashes.
        for c in clips:
            if c.clip not in verified_clips:
                raise ValueError(f"Clipe ausente no plano: {c.clip}.")
        return
    actors = {o.id: o for o in scene.objects if o.kind == "actor"}
    assets = INDEX.parent
    try:
        catalog = json.loads(INDEX.read_text(encoding="utf-8"))
        entries = {e["id"]: e for e in catalog["entries"]}
        pilot = verified_pilot(assets, catalog) if any(c.clip.startswith("ual2/") for c in clips) else None
        base = assets / "universal-animation-1.glb"
        if base.is_symlink() or sha256(base.read_bytes()).hexdigest() != catalog["package"]["expected_sha256"]:
            raise ValueError("ual1: pacote divergente.")
        checked = set()
        for c in clips:
            model = actors[c.actor].actor.model
            female = model in ("female", "universal_female")
            body = "female" if female else "mannequin"
            entry = entries.get(c.clip)
            if (not entry or entry["restriction"] or entry["state"] != "packaged"
                    or entry["variants"]["in_place"]["state"] != "packaged"
                    or entry["variants"]["in_place"]["source_status"] != "verified"
                    or ("universal_female" if female else "universal_pro") not in entry["models"]
                    or (c.clip not in BASE_UPPER and
                        (not pilot or c.clip not in {"ual2/" + name for name in pilot["clips"]}))):
                raise ValueError(f"Clipe dirigido indisponível {c.clip} ({c.actor}, {c.event}).")
            if pilot and body not in checked:
                path = assets / ("universal-mannequin-female.glb" if female else "universal-mannequin.glb")
                if path.is_symlink() or sha256(path.read_bytes()).hexdigest() != pilot["model_sha256"][body]:
                    raise ValueError(f"Corpo divergente {c.actor}, {c.event}.")
                checked.add(body)
    except (OSError, KeyError, json.JSONDecodeError) as error:
        raise ValueError("Catálogo ou recurso dirigido indisponível.") from error


def validate_segments(scene, actors, events, channels):
    direction, clock = scene.direction, scene.animation
    clips = [p for p in direction.performances if isinstance(p, DirectedClip)]
    if not (clips or direction.coverage or direction.bindings):
        return
    objects = {o.id: o for o in scene.objects}
    def source(q):
        return round_half_up(source_frame_at(q, clock))

    claims, rail, dances = {}, {}, set()
    edges = {}
    for b in direction.bindings:
        edges.setdefault(b.actor, set()).add(b.surface)
    # DFS before type checks so even self-referential actors have a useful diagnostic.
    done = set()

    def visit(node, path):
        if node in path:
            raise ValueError("Ciclo de vínculos: " + " → ".join((*path, node)))
        if node not in done:
            for child in edges.get(node, ()):
                visit(child, (*path, node))
            done.add(node)
    for node in edges:
        visit(node, ())

    for item in [*clips, *direction.bindings, *direction.coverage]:
        actor, event = actors.get(item.actor), events.get(item.event)
        first, last = item.interval.first, item.interval.last
        where = f"{item.actor}, {item.event} [Q{first}, Q{last}]"
        if not actor or not event or "object:" + item.actor not in event.participants:
            raise ValueError(f"Ator ou evento inválido {where}.")
        if (last > clock.frames or first < 1 + event.setup_at * clock.fps - 1e-8
                or last > 1 + event.resolve_at * clock.fps + 1e-8):
            raise ValueError("Intervalo fora do evento ou da cena " + where)
        start, finish, end = source(first), source(last), source(last+1)
        if isinstance(item, CoverageWindow):
            resolve_target(scene, item.camera)
            continue
        if start >= finish or (finish == end and last == clock.frames):
            raise ValueError(f"Intervalo colapsado na fonte Q{start:g}: {where}.")
        if isinstance(item, DirectedClip):
            channel = "pose"
            full = item.clip in ("ual2/Idle_Rail_Call", "ual2/Idle_Rail_Loop")
            if not full and item.clip not in (*BASE_UPPER, "ual2/Yes", "ual2/Idle_No_Loop"):
                raise ValueError(f"Clipe dirigido indisponível {item.clip} ({where}).")
            if actor.actor.gait != "walk" or full != (item.channel == "body"):
                raise ValueError("Canal ou marcha incompatível " + where)
            if item.repeat == "loop" and item.clip not in ("ual2/Idle_Rail_Loop", *BASE_UPPER):
                raise ValueError("Repetição indisponível " + where)
            duration = clip_seconds(item.clip)
            if item.offset_s >= duration or (item.repeat == "once" and (end-start)/clock.fps + item.offset_s > duration + 1e-9):
                raise ValueError("Trecho excede a duração do clipe " + where)
            if item.blend_in + item.blend_out > end-start or full and (item.blend_in or item.blend_out or item.turn):
                raise ValueError("Transição incompatível " + where)
            if item.sway is not None and (item.channel != "dance" or item.clip != "ual1/Dance_Loop"):
                raise ValueError("sway exige Dance_Loop no canal dance.")
            if item.channel == "dance":
                if item.clip not in BASE_UPPER or item.repeat != "loop" or actor.actor.seat_exit:
                    raise ValueError("Dança incompatível " + where)
                dances.add(item.actor)
            if full or item.channel == "dance":
                rail.setdefault(item.actor, []).append((first, last))
        else:
            channel = item.anchor
            surface = objects.get(item.surface)
            if (not surface or surface.kind != "cube" or surface.pitch or surface.roll or surface.project_asset
                    or "object:" + item.surface not in event.participants):
                raise ValueError("Superfície de apoio inválida " + where)
            if any(abs(v) > size/2 for v, size in zip(item.point, surface.scale)):
                raise ValueError("Marca fora da superfície " + where)
        key = (item.actor, channel)
        for low, high, owner in claims.setdefault(key, []):
            if start <= high and low <= finish:
                raise ValueError(f"Disputa de canal {channel} na fonte Q{max(start, low):g}: {owner}, {where}.")
        claims[key].append((start, finish, where))

    for name in edges.keys() | rail.keys() | {s for links in edges.values() for s in links}:
        obj = objects[name]
        if (obj.keyframes or object_path_key(name) in scene.ground_paths
                or any(target == "object:" + name for target, _ in channels)):
            raise ValueError(f"Apoio exige trajetória fixa: {name}.")
        if name in actors:
            if name in dances:
                parts = [p for p in clips if p.actor == name]
                if (name in edges or any(p.channel != "dance" for p in parts)
                        or not any(p.clip == "ual1/Dance_Loop" for p in parts)):
                    raise ValueError(f"Dança exige uma sequência independente de corpo inteiro: {name}.")
            spans = sorted(rail.get(name, []))
            if (obj.pitch or obj.roll or not spans or spans[0][0] != 1 or spans[-1][1] != clock.frames
                    or any(b[0] != a[1]+1 for a, b in zip(spans, spans[1:]))):
                label = "Dança" if name in dances else "Grade"
                raise ValueError(f"{label} exige pose completa e contínua: {name}.")


def validate_direction(scene, plan):
    """Each directed channel has one owner for [1, frames + 1). Validate live edits too."""
    direction = scene.direction
    actors = {obj.id: obj for obj in scene.objects if obj.kind == "actor"}
    span = f"[Q1, Q{scene.animation.frames + 1})"
    if cut := direction.continuation:
        clock = scene.animation
        if (plan is not None or clock.speed_windows or clock.editorial_reverse
                or not {"fps", "frames"} <= cut.animation.model_fields_set
                or cut.animation.fps != clock.fps or cut.frames != clock.frames
                or cut.frames > cut.animation.frames or cut.at(cut.frames) > cut.animation.frames
                or (cut.mode == "motion" and not 2 <= cut.frames <= 240)):
            raise ValueError(f"Continuação dirigida incompatível com o relógio ou a coreografia {span}.")
    events = {event.id: event for event in plan.events} if plan is not None else {}
    if plan is not None and (edit := scene.animation.editorial_reverse):
        raise ValueError(f"Reverso protegido {', '.join(events)} {', '.join(actors)} "
                         f"[Q{edit.start_frame}, Q{edit.end_frame + 1}).")
    links = list(direction.pairs)
    for contact in (scene.body_interaction, scene.soft_contact):
        if contact and len(contact.actors) == 2:
            links.append(contact.actors)
    for a, b in links:
        if a == b or a not in actors or b not in actors:
            raise ValueError(f"Dupla inválida {a}, {b} {span}.")
        if a in scene.object_speed_windows or b in scene.object_speed_windows:
            raise ValueError(f"Relógio comum obrigatório na dupla {a}, {b} {span}.")
    if extra := scene.object_speed_windows.keys() - actors.keys():
        raise ValueError(f"Relógio individual indisponível {', '.join(sorted(extra))} {span}.")
    # During planning the proposed score is not installed on scene yet.
    if plan is not None and scene.object_speed_windows:
        ids = ", ".join(sorted(scene.object_speed_windows))
        raise ValueError(f"Relógio individual indisponível para {ids} com coreografia {', '.join(events)} {span}.")
    if impact_pair(scene):
        raise ValueError(f"direction/1 não admite impactos simulados {span}.")
    if (scene.physics_drop or scene.physics_carry or scene.flight or scene.fall or scene.body_interaction
            or scene.soft_contact or scene.route_redirects or scene.motion_offsets or scene.pose_events
            or scene.vehicle_resume or scene.prop_resume or scene.crowds or scene.architecture):
        raise ValueError(f"direction/1 só admite marcha isolada {', '.join(actors)} {span}.")
    channels = {}
    for event in events.values():
        for cue in event.cues:
            for channel in CHANNELS[cue.target.split(':')[0]]:
                if getattr(cue, channel) is not None:
                    channels.setdefault((cue.target, channel), set()).add(event.id)
    seen = set()
    for walk in direction.performances:
        if isinstance(walk, DirectedClip):
            continue
        actor = walk.actor
        target = f"object:{actor}"
        obj = actors.get(actor)
        if actor in seen:
            raise ValueError(f"Raiz dupla {actor} {span}.")
        seen.add(actor)
        if (not obj or not obj.actor or obj.actor.pose != "standing" or obj.actor.motion
                or obj.captured_walk or obj.project_asset):
            raise ValueError(f"Marcha UAL indisponível para {actor} {span}.")
        if walk.event is not None and (walk.event not in events or target not in events[walk.event].participants):
            raise ValueError(f"Evento inválido {walk.event} para {actor} {span}.")
        marks = channels.get((target, "location"), set())
        route = object_path_key(actor) in scene.ground_paths
        if marks and (route or any(k.location != obj.location for k in obj.keyframes) or walk.root != "choreography"):
            raise ValueError(f"Raiz dupla {actor} {', '.join(sorted(marks))} {span}.")
        if walk.root == "choreography" and walk.event not in marks:
            raise ValueError(f"Raiz sem marca {actor} {walk.event} {span}.")
        for angle in ("rotation_z", "pitch", "roll"):
            if (target, angle) in channels and any(getattr(k, angle) not in (None, getattr(obj, angle)) for k in obj.keyframes):
                raise ValueError(f"Escrita dupla {actor}.{angle} {span}.")
    if missing := actors.keys() - seen:
        raise ValueError(f"Atuação ausente {', '.join(sorted(missing))} {span}.")
    validate_segments(scene, actors, events, channels)


def identity_value(scene,item,field):
    if field=="appearance":return item.appearance or scene.appearance
    if field=="color":
        palette_keys={"cube":["terrain"],"cylinder":["terrain"],"ground":["terrain"],"pillar":["terrain"],
                      "mesh":["terrain"],"sphere":["accent"],"cone":["accent"],"car":["accent"],
                      "tree":["foliage"],"water":["water"],"house":["accent"]}.get(item.kind,[])
        if item.kind=="car" and item.variant=="taxi":palette_keys=[]
        if item.kind=="mesh" and all(part.color is not None for part in item.parts):palette_keys=[]
        if item.color is not None and item.kind!="house":return item.color
        return {"authored":item.color,"palette":{key:getattr(scene.palette,key) for key in palette_keys}}
    return item.model_dump(mode="json").get(field)


def coverage_rules(scene):
    if scene.direction:
        return scene.direction.coverage
    return scene.choreography.plan.coverage if scene.choreography else ()


def validate_coverage(scene, plan):
    if not plan.coverage:
        return
    if scene.direction:
        raise ValueError("Cena dirigida exige cobertura em direction.coverage.")
    events = {event.id: event for event in plan.events}
    clock = scene.animation
    for i, rule in enumerate(plan.coverage):
        event = events.get(rule.event)
        if (rule in plan.coverage[:i] or not event or "object:" + rule.actor not in event.participants
                or not resolve_target(scene, "object:" + rule.actor).actor
                or rule.interval.last > clock.frames
                or rule.interval.first < 1 + event.setup_at * clock.fps - 1e-8
                or rule.interval.last > 1 + event.resolve_at * clock.fps + 1e-8):
            raise ValueError(f"Cobertura duplicada ou incompatível com {rule.actor}, {rule.event}.")
        resolve_target(scene, rule.camera)


def compile_choreography(scene,plan,previous=None,*,rebaseline=False):
    """Pure compiler: same scene, score and version -> same tracks and identity snapshots."""
    scene.validate_camera_events(plan)
    for obj in scene.objects:
        if obj.actor and (seat := obj.actor.seat_exit):
            seat.validate_fixed_targets(obj.id, plan)
    validate_coverage(scene, plan)
    if scene.direction:
        validate_direction(scene, plan)
    duration=scene.animation.frames/scene.animation.fps
    times=[]
    targets=set()
    for event in plan.events:
        times.extend([event.setup_at,event.at,event.resolve_at])
        targets.update(event.participants)
        for cue in event.cues:
            times.append(cue.at)
            targets.add(cue.target)
    for rule in plan.visibility:times.append(rule.at);targets.add(rule.target)
    for rule in plan.clearances:times.append(rule.at);targets.update((rule.a,rule.b))
    for rule in plan.motions:times.extend([rule.start,rule.end]);targets.add(rule.target)
    if any(t>duration+1e-9 for t in times):raise ValueError("Um instante da coreografia ultrapassa a duração do vídeo. Nada foi cortado.")
    for target in sorted(targets):resolve_target(scene,target)
    continuity=plan.continuity
    if continuity.continuous_take or continuity.fixed_lens is not None or continuity.max_camera_speed or continuity.max_camera_turn_rate:
        camera=resolve_target(scene,continuity.camera)
        active="camera:"+scene.active_camera if scene.active_camera else "camera"
        if active!=continuity.camera:raise ValueError("A câmera do contrato precisa ser a câmera ativa do plano.")
        if continuity.fixed_lens is not None:
            if abs(camera.lens-continuity.fixed_lens)>1e-8 or any(k.lens is not None and abs(k.lens-continuity.fixed_lens)>1e-8 for k in camera.keyframes):
                raise ValueError("A lente autoral não respeita a lente fixa do contrato.")
    for count in continuity.counts:
        if count.kind not in get_args(Kind):raise ValueError("Categoria desconhecida na contagem: "+count.kind)
        actual=sum(o.kind==count.kind for o in scene.objects)
        if actual!=count.count:raise ValueError(f"Continuidade: {count.kind} exige {count.count} elemento(s); há {actual}.")
    snapshots={}
    for rule in continuity.identities:
        item=resolve_target(scene,"object:"+rule.object_id)
        frozen=previous.identities.get(rule.object_id,{}) if previous and not rebaseline else {}
        values={field:deepcopy(identity_value(scene,item,field)) for field in rule.fields}
        for field,value in values.items():
            if field in frozen and frozen[field]!=value:
                raise ValueError(f"Identidade protegida: {rule.object_id}.{field} mudou. Só redefina a referência aprovada quando o diretor pedir essa mudança.")
        snapshots[rule.object_id]=values
    grouped={}
    origins={}
    for event in plan.events:
        for cue in event.cues:
            prefix=cue.target.split(":")[0]
            key=cue.target if prefix=="camera" else object_path_key(cue.target.split(":")[1])
            route=scene.ground_paths.get(key)
            if route and (cue.location is not None or (prefix=="camera" and route.aim=="path" and cue.look_at is not None)):
                raise ValueError(f"{cue.target} já tem trajetória desenhada que dirige esses canais. Preserve-a ou remova-a explicitamente antes de usar a cue; nada foi substituído.")
            if prefix=="joint" and not resolve_target(scene,cue.target).limits[0] <= cue.angle <= resolve_target(scene,cue.target).limits[1]:
                raise ValueError("A cue ultrapassa os limites da junta: "+cue.target)
            if prefix=="camera" and cue.target==continuity.camera and continuity.fixed_lens is not None and cue.lens is not None and abs(cue.lens-continuity.fixed_lens)>1e-8:
                raise ValueError("Uma cue tenta alterar a lente fixa do contrato.")
            frame = (round_half_up(source_frame_at(1 + cue.at * scene.animation.fps, scene.animation))
                     if scene.direction else screen_source(cue.at, scene.animation))
            for channel in CHANNELS[prefix]:
                value=getattr(cue,channel)
                if value is None:continue
                values=grouped.setdefault(cue.target,{}).setdefault(channel,{})
                if scene.direction:
                    origin = origins.setdefault((cue.target, channel, frame), (event.id, cue.at))
                    if frame in values and values[frame] != value:
                        low, high = sorted((origin[1], cue.at))
                        raise ValueError(f"Cues conflitantes {origin[0]}, {event.id} em {cue.target}.{channel} "
                                         f"[{low:g}, {high:g}] s, fonte Q{frame}.")
                if frame in values and values[frame]!=value:
                    raise ValueError("Cues conflitantes no mesmo instante ou dentro de um congelamento global: "+cue.target+"."+channel)
                values[frame]=value
    tracks=[]
    for target,channels in sorted(grouped.items()):
        keys={}
        for channel,values in sorted(channels.items()):
            values.setdefault(1.0,initial_channel(scene,target,channel))
            for frame,value in sorted(values.items()):keys.setdefault(frame,{"frame":frame})[channel]=value
        tracks.append(CompiledTrack(target=target,keys=[TrackKey(**values) for _,values in sorted(keys.items())]))
    return ChoreographyRecord(plan=plan,tracks=tracks,identities=snapshots)


def replace_performance(base, op):
    """Reconstruct the only permitted change from the parent, including at publication."""
    direction, score = base.direction, base.choreography
    if not direction or not score:
        raise ValueError("A base não tem atuação dirigida.")
    new, rule = op.performance, op.coverage
    clips = [p for p in direction.performances if isinstance(p, DirectedClip) and p.event == new.event]
    rules = [r for r in direction.coverage if r.event == new.event and r.actor == new.actor]
    if len(clips) != 1 or len(rules) != 1:
        raise ValueError("Identifique um gesto e uma cobertura inequívocos no evento da base.")
    old, original = clips[0], rules[0]
    if (old.clip != op.expected_clip or old.clip == new.clip or old.actor != new.actor
            or old.interval != new.interval or old.channel != new.channel or new.channel != "upper_body"):
        raise ValueError("Confira o clipe anterior e mantenha ator, intervalo e canal superior.")
    if (rule.actor != old.actor or rule.event != old.event or rule.visibility != original.visibility
            or rule.camera != original.camera):
        raise ValueError("Conserve o ator, evento, câmera e exigência de cobertura.")
    first, last = old.interval.first, old.interval.last
    q = 1 + op.accent.at * base.animation.fps
    if (not first <= rule.interval.first <= rule.interval.last <= last
            or not rule.interval.first - 1e-8 <= q <= rule.interval.last + 1e-8):
        raise ValueError("A cobertura deve conter o acento e ficar na janela substituída.")
    before = next(e for e in score.plan.events if e.id == old.event)
    after = type(before).model_validate({**before.model_dump(), **op.accent.model_dump()})
    result = base.model_copy(deep=True)
    result.direction.performances[direction.performances.index(old)] = new
    result.direction.coverage[direction.coverage.index(original)] = rule
    result.choreography.plan.events[score.plan.events.index(before)] = after
    return result, (old, before, original), (new, after, rule)


def prepare_choreography(scene,previous_scene=None,*,allow_change=False,rebaseline=False,extend_direction=False,
                         replacement=None):
    """Called before *every* scene publication; generic revisions cannot bypass the saved contract."""
    previous=previous_scene.choreography if previous_scene else None
    current=scene.choreography
    if previous_scene and (before := previous_scene.direction) and (
            before.coverage or before.bindings or any(isinstance(p, DirectedClip) for p in before.performances)):
        # take/1 may append explicitly compiled windows. Generic revisions
        # must still preserve the entire performance verbatim.
        after = scene.direction
        appended = extend_direction and after and not rebaseline and before.pairs == after.pairs and all(
            getattr(after, field)[:len(getattr(before, field))] == getattr(before, field)
            for field in ("performances", "bindings", "coverage"))
        if replacement is not None:
            expected, _, _ = replace_performance(previous_scene, replacement)
            if not (allow_change and extend_direction and not rebaseline and scene == expected):
                raise ValueError("A revisão diverge da substituição de atuação autorizada.")
        elif after != before and not appended:
            raise ValueError("A revisão não pode substituir ou remover a atuação dirigida da base.")
        if previous and current:
            fields = {rule.object_id: set(rule.fields) for rule in current.plan.continuity.identities}
            for name, values in previous.identities.items():
                if not values.keys() <= fields.get(name, set()):
                    raise ValueError(f"Preserve a identidade protegida de {name} ao editar a atuação.")
    if previous and not allow_change and (current is None or current.plan!=previous.plan):
        raise ValueError("Use configure_low_poly_choreography para alterar ou retirar o contrato salvo.")
    if current is None:
        scene.validate_camera_events(None)
        if scene.direction:
            validate_direction(scene, None)
        return scene
    result=scene.model_copy(deep=True)
    result.choreography=compile_choreography(scene,current.plan,previous or current,rebaseline=rebaseline)
    if result.direction:
        verify_directed_assets(result)
    return result


def directed_foot_checks(scene):
    """The walking solver (including the rail stance) supplies two feet, unlike run."""
    if scene.direction:
        for obj in scene.objects:
            if obj.kind == "actor" and obj.actor.gait == "walk":
                for side in ("L", "R"):
                    yield dict(kind="foot_support", actor=obj.id, side=side, first=1,
                               last=scene.animation.frames, samples=scene.animation.frames)


def structural_review(scene):
    record=scene.choreography
    if record is None:return {"version":"choreography-review/1","applicable":False,"status":"ready","checks":[],"warnings":[],"captures":[],"scope":"Cena sem contrato de coreografia."}
    compile_choreography(scene,record.plan,record)
    warnings=[]
    if coverage_rules(scene):
        warnings.append("Âncoras de cobertura declaradas. Visibilidade e oclusão pendentes.")
    for event in record.plan.events:
        if not event.cues and not (scene.direction and any(p.event == event.id for p in scene.direction.performances)):
            warnings.append(f"{event.id}: evento descritivo sem cues; confira a animação autoral, o texto não cria movimento.")
    return {"version":"choreography-review/1","applicable":True,"status":"review" if warnings else "ready",
            "checks":[{"kind":"structure","ok":True,"message":"Participantes, instantes, canais, identidades e contagens válidos."}],
            "warnings":warnings,"captures":[],"visual_checked":False,
            "scope":"Verificação estrutural. Visibilidade, vínculos, folgas e continuidade temporal exigem auditoria no motor real."}


def event_timeline(plan,animation):
    rows=[]
    for event in plan.events:
        for phase,time,text in (("preparation",event.setup_at,event.preparation),("action",event.at,event.action),("aftermath",event.resolve_at,event.aftermath)):
            rows.append({"event":event.id,"title":event.title,"phase":phase,"at":time,"source_frame":screen_source(time,animation),"description":text})
    return sorted(rows,key=lambda r:(r["at"],r["event"],r["phase"]))


def video_seconds(source,animation):
    """Second before editorial editing at which the scene clock first reaches `source` (a source frame). The clock is piecewise
    linear in video time (web/motion-offsets.js sourceFrameAt): fps source frames per second, scaled by the rate inside a
    speed window. A freeze (rate 0) never reaches a new frame, so a frame the freeze holds is first reached on entering it.
    A frame past the last one the video shows is placed on the last frame."""
    fps=animation.fps;last=(animation.frames-1)/fps
    time,reached=0.0,1.0
    spans=[]
    for window in animation.speed_windows:
        spans+=[(time,window.start,1.0),(window.start,window.end,window.rate)];time=window.end
    spans.append((time,max(time,animation.frames/fps),1.0))
    for start,end,rate in spans:
        gained=fps*rate*(end-start)
        if rate>0 and source<=reached+gained+1e-9:return min(last,max(0.0,start+max(0.0,source-reached)/(fps*rate)))
        reached+=gained
    return last


def video_time_note(source: float, animation: Animation | None) -> str:
    if animation is None or not (animation.speed_windows or animation.editorial_reverse):
        return ""
    if source > source_end(animation) + 1e-9:
        return " (fora do trecho visível no vídeo)"
    authored = video_seconds(source, animation)
    if not (edit := animation.editorial_reverse):
        return f" (no vídeo: {authored:.3f} s)"
    frame = 1 + math.ceil(authored * animation.fps - 1e-9)
    if edit.start_frame <= frame <= edit.end_frame:
        frame = edit.start_frame + edit.end_frame - frame
    return f" (na cena: {authored:.3f} s; quadro correspondente no MP4: {(frame - 1) / animation.fps:.3f} s)"


def scene_story_prompt(scene,physical=None):
    """Complete reusable scene brief; camera cards are appended separately by the existing exporter.

    `physical` maps a path key (object_path_key) to the source frame where physics takes the car over: its drawn route
    and authored motion hold only until then. Without it the text is exactly what it always was."""
    physical=physical or {}
    animation=scene.animation
    windows=animation.speed_windows
    edit=animation.editorial_reverse
    # With a speed window the scene clock (source frames) and the video clock part ways: every source frame quoted below
    # says when the video shows it. Without windows they are the same and the text stays what it always was.
    def when(source):
        return video_time_note(source, scene.animation)
    lines=["ROTEIRO DA REFERÊNCIA 3D",f"Cena: {scene.name}; {scene.animation.frames/scene.animation.fps:g} s; {scene.animation.fps} fps; {scene.width}×{scene.height}.",
           "Coordenadas em metros: X/Y no chão, Z para cima. " + (
               "Tempos de ação, câmera, física e cards seguem a ordem da cena, antes da montagem."
               if edit else "Tempos abaixo são do vídeo final."),
           *(["Os quadros-fonte são o relógio da cena, não o do vídeo: as janelas de velocidade (seção RELÓGIO GLOBAL) dilatam, comprimem ou congelam o tempo. "
              + ("Os tempos de cada quadro-fonte são indicados antes da montagem." if edit else
                 "Cada quadro-fonte citado indica quando o vídeo o mostra ou se ficou fora do trecho visível.")] if windows else []),
           *(["MONTAGEM DO MP4",
              f"Os quadros de tela {edit.start_frame} a {edit.end_frame}, inclusive, aparecem em ordem {edit.end_frame} → {edit.start_frame}. "
              "Nesse intervalo, reproduza a ação na ordem em que aparece no MP4. As poses e os enquadramentos são os da cena original. "
              "Uma janela de velocidade que cruza uma borda do reverso pode aparecer dividida no MP4."] if edit else []),
           f"Aparência da cena: {scene.appearance}; iluminação: {scene.lighting}.","ELEMENTOS E IDENTIDADES"]
    for item in scene.objects:
        traits={key:value for key,value in item.model_dump(mode="json",exclude_none=True).items()
                if key in {"variant","actor","rider","vegetation","color","scale","appearance"}}
        lines.append(f"- {item.id}: {item.kind}; posição {list(item.location)}; orientação {item.rotation_z:g}°; aparência {item.appearance or scene.appearance}; {json.dumps(traits,ensure_ascii=False,sort_keys=True)}")
        if item.parts:lines.append(f"  Geometria autoral preservada: {len(item.parts)} peças. Juntas: "+", ".join(j.id for j in item.articulations))
        if item.keyframes:lines.append(f"  Movimento autoral: {len(item.keyframes)} poses após o estado inicial, em quadros-fonte."
                                       +(f" Vale só até o quadro-fonte {physical[object_path_key(item.id)]:g}{when(physical[object_path_key(item.id)])}; depois a física assume o carro." if object_path_key(item.id) in physical else ""))
    active=next((c for c in scene.cameras if c.id==scene.active_camera),None) or scene.camera
    if active:lines.extend(["CÂMERA ATIVA",f"{scene.active_camera or 'principal'}; lente {active.lens:g} mm; posição {list(active.location)}; mira {list(active.target)}."])
    if scene.ground_paths:lines.append("Percursos desenhados preservados: "+", ".join(
        f"{key} (só até o quadro-fonte {physical[key]:g}{when(physical[key])}, quando a física assume o carro)" if key in physical else key
        for key in sorted(scene.ground_paths))+".")
    for object_id, events in scene.route_redirects.items():
        for event in events:
            lines.append(f"- Quadro-fonte {event.at:g}{when(event.at)} · {object_id} muda de rota a partir da pose e da velocidade em curso, passando por {event.points}.")
    if scene.pose_events:
        lines.append("MUDANÇAS DE ESTADO")
        lines.append("Cada reposicionamento editado vale a partir do quadro-fonte indicado. Mantenha a identidade e a nova pose até outro evento do mesmo objeto.")
        for at, object_id, event in sorted((event.at, object_id, event)
                                          for object_id, events in scene.pose_events.items() for event in events):
            lines.append(f"- Quadro-fonte {at:g}{when(at)} · {object_id} · reposicionamento imediato para {list(event.location)}, orientação {event.rotation_z:g}°.")
    if scene.animation.speed_windows:
        lines.append("RELÓGIO GLOBAL")
        for window in scene.animation.speed_windows:
            if window.rate==0:lines.append(f"- {window.start:g}–{window.end:g} s: parada total (0×). Câmera, personagens e objetos ficam congelados: a imagem não muda durante todo o intervalo.")
            else:lines.append(f"- {window.start:g}–{window.end:g} s: {window.rate*100:g}% da velocidade em câmera, personagens e objetos"+(" (câmera lenta)." if window.rate<1 else " (acelerado)." if window.rate>1 else "."))
        lines.append("Fora desses intervalos, velocidade normal. Nenhum participante usa um relógio independente.")
    if getattr(scene.body_interaction, "locomotion", None):
        labels = " e ".join(scene.body_interaction.actors)
        lines.append(f"Preserve a passada, os apoios e as mudanças de equilíbrio de {labels}. "
                     "Continue o movimento através dos cortes, incluindo tentativas de recuperação.")
    elif pair := scene.body_interaction:
        lines.append(f"Preserve a interação de {pair.actors[0]} e {pair.actors[1]}, os apoios, "
                     "a soltura e o deslocamento visível de cada corpo. Não repita o contato na emenda.")
    if fall := scene.fall:
        lines.append(f"Preserve a marcha e a queda articulada de {fall.actor} conforme a trilha física da cena.")
    if flight := scene.flight:
        lines.append("VOO NO ESTÚDIO")
        mode = "voo controlado" if flight.model == "flight-2" else "planeio" if flight.lift_per_meter else "queda sem sustentação"
        lines.append(f"- {flight.object_id} · {mode}; velocidade inicial XYZ {list(flight.velocity)} m/s; "
                     f"vento XY {list(flight.wind)} m/s; gravidade {flight.gravity:g} m/s².")
        lines.append(f"Arrasto {flight.drag_per_meter:g} por metro; sustentação {flight.lift_per_meter:g} por metro. "
                     "Forças calculadas pela velocidade relativa ao ar.")
        if flight.model == "flight-2":
            body = next(obj for obj in scene.objects if obj.id == flight.object_id)
            if resume := flight.resume:
                phase = {"airborne": "em voo", "runway": "na corrida de decolagem",
                         "rollout": "em frenagem", "stopped": "em repouso"}[resume.phase]
                lines.append(f"Retomada {phase}.")
                if resume.phase in {"rollout", "stopped"}:
                    lines.append(f"Mantenha o objeto no piso. Frenagem de {flight.brake or 6:g} m/s² até parar.")
                else:
                    lines.append(f"O relógio dos comandos originais começa em {resume.command_time:g} s. "
                                 "Não repita os comandos anteriores. Interpole a potência e a atitude no ponto de retomada.")
            elif body.location[2] == 0:
                lines.append("A corrida de decolagem começa em repouso no piso.")
            if not resume or resume.phase in {"runway", "airborne"}:
                thrust = 9 if flight.thrust is None else flight.thrust
                lines.append(f"Aceleração máxima da propulsão: {thrust:g} m/s².")
                lines.append("Os comandos de propulsão, arfagem e inclinação usam segundos-fonte.")
                for cue in flight.controls:
                    lines.append(f"- {cue.at:g} s fonte · potência {cue.throttle:.0%}, arfagem {cue.pitch:g}°, inclinação {cue.bank:g}°.")
                lines.append(f"Após o toque, preserve a corrida no chão com frenagem de {flight.brake or 6:g} m/s² até parar.")
        else:
            lines.append("A atitude é fixa. Se tocar o piso, a base para no ponto de contato.")
        lines.append("Siga a trajetória do MP4. Preserve a deriva causada pelo vento e o ritmo do relógio global.")
    if (contact := scene.soft_contact) and contact.captured_seconds:
        times = contact.captured_seconds
        lines.append("CONTATO ENTRE PALMAS · CONTINUAÇÃO")
        lines.append(f"- {contact.actors[0]} e {contact.actors[1]} preservam a pose das mãos direitas "
                     + ("no quadro capturado." if len(times) == 1 else "conforme o movimento capturado quadro a quadro."))
        if any(contact.touch <= t <= contact.release for t in times):
            lines.append("Preserve a compressão visível das palmas sem acrescentar outro toque.")
        if contact.body_response == "recovery":
            lines.append("Continue o apoio e a recuperação como aparecem no trecho, sem reiniciar a passada.")
    elif contact:
        left, right = contact.actors
        fps = scene.animation.fps
        peak = (contact.touch + contact.release) / 2
        clock = "na cena antes da montagem" if edit else "no vídeo"
        def palm_time(seconds):
            return f"{seconds:g} s-fonte ({video_seconds(1 + seconds * fps, scene.animation):.3f} s {clock})"
        lines.append("CONTATO ENTRE PALMAS")
        lines.append(f"- {left} e {right} aproximam as mãos direitas em {palm_time(contact.start)}, "
                     f"com as palmas frente a frente e dedos para cima. Alvo XYZ em metros: {list(contact.point)}.")
        cue = (f"com pressão localizada das palmas e ajuste dos cotovelos" if contact.palm_stiffness
               else f"com compressão de {contact.compression:.0%}")
        lines.append(f"- Contato de {palm_time(contact.touch)} a {palm_time(contact.release)}, "
                     f"{cue} no pico em {palm_time(peak)}.")
        lines.append(f"- A espessura se recupera antes da separação, que termina em {palm_time(contact.end)}.")
        if contact.palm_stiffness:
            if contact.body_response == "balanced":
                lines.append("Compense a pressão com a coluna e redistribua o peso entre os pés sem dar passos.")
            if contact.body_response == "recovery":
                lines.append("Após a soltura, preserve o passo de recuo do pé direito e o retorno se visíveis. Mantenha o pé esquerdo no piso.")
            elif contact.body_response:
                lines.append("A pressão inclina o quadril e a coluna com os pés apoiados. Recupere a postura após a soltura.")
            if contact.arm_response:
                lines.append("Os cotovelos cedem à pressão e retornam com amortecimento após a soltura.")
            lines.append("Preserve a compressão local das superfícies. Mantenha o tamanho das mãos e dos dedos.")
        else:
            lines.append("A deformação é dirigida pela pose. O roteiro e o MP4 descrevem a mesma ação, sem simulação de forças nos corpos.")
    if scene.object_speed_windows:
        fps=scene.animation.fps
        clock = "na cena antes da montagem" if edit else "no vídeo"
        span=(lambda start,end:f" ({clock}: {video_seconds(1+start*fps,scene.animation):.3f}–{video_seconds(1+end*fps,scene.animation):.3f} s)") if windows else (lambda start,end:"")
        lines.append("RITMO POR ELEMENTO")
        lines.append("Cada elemento abaixo tem um relógio próprio nos segundos do tempo-fonte global indicados. Fora dessas janelas ele "
                     "segue o relógio global, e o resto do mundo (câmera e demais objetos) segue sempre o relógio global"
                     +(" descrito em RELÓGIO GLOBAL." if windows else ", sem janelas de velocidade."))
        for object_id,object_windows in scene.object_speed_windows.items():
            for window in object_windows:
                lead=f"- {object_id}: {window.start:g}–{window.end:g} s-fonte{span(window.start,window.end)}"
                if window.rate==0:lines.append(f"{lead}: parada total (0×). {object_id} fica congelado na pose enquanto o resto do mundo continua.")
                else:
                    shift=abs(window.rate-1)*(window.end-window.start)
                    effect=f"câmera lenta; fica {shift:.3f} s atrás do mundo" if window.rate<1 else f"acelerado; fica {shift:.3f} s à frente do mundo"
                    lines.append(f"{lead}: {window.rate*100:g}% da velocidade só nele ({effect}).")
            drift=sum((window.rate-1)*(window.end-window.start) for window in object_windows)
            if abs(drift)>=5e-4:lines.append(f"  Depois da última janela, {object_id} segue {abs(drift):.3f} s {'à frente' if drift>0 else 'atrás'} do mundo, no mesmo ritmo global.")
    if scene.choreography:
        plan=scene.choreography.plan;rules=plan.continuity
        lines.append("CONTINUIDADE")
        if rules.continuous_take:lines.append("Plano único contínuo, sem cortes, teleportes ou reinícios de câmera; trechos conectados pertencem à mesma câmera dirigida.")
        if rules.fixed_lens is not None:lines.append(f"Lente fixa: {rules.fixed_lens:g} mm; sem zoom.")
        for rule in rules.counts:lines.append(f"Quantidade obrigatória: {rule.count} × {rule.kind}.")
        for rule in rules.identities:lines.append(f"Preservar {rule.object_id}: "+", ".join(rule.fields)+".")
        lines.extend("Não alterar/incluir: "+text for text in rules.exclusions)
        lines.append("REFERÊNCIAS")
        lines.extend("- "+text for text in plan.reference_notes)
        lines.append("PREPARAÇÃO, AÇÃO E CONSEQUÊNCIA")
        for row in event_timeline(plan,scene.animation):lines.append(f"[{row['at']:.3f} s] {row['title']} · {row['phase']}: {row['description']}")
        for event in plan.events:
            lines.append(f"Participantes de {event.id}: "+", ".join(event.participants))
            for cue in sorted(event.cues,key=lambda c:(c.at,c.target)):
                values=cue.model_dump(mode="json",exclude_none=True,exclude={"at","target"})
                lines.append(f"  [{cue.at:.3f} s] {cue.target}: {json.dumps(values,ensure_ascii=False,sort_keys=True)}")
        lines.append("CONDIÇÕES DE LEITURA E ESPAÇO")
        for rule in plan.visibility:lines.append(f"[{rule.at:g} s] Mostrar {rule.target} com área projetada mínima {rule.min_screen_fraction*100:g}%"+(" e sem oclusão significativa." if rule.require_unoccluded else "."))
        for rule in plan.clearances:lines.append(f"[{rule.at:g} s] Folga {rule.a} ↔ {rule.b}: mínimo {rule.minimum:g} m"+(f", máximo {rule.maximum:g} m." if rule.maximum is not None else "."))
        for rule in plan.motions:lines.append(f"[{rule.start:g}–{rule.end:g} s] {rule.target}: {rule.min_speed:g}–{rule.max_speed:g} m/s; relógio {rule.clock}.")
        if plan.finish:lines.append("ESTADO FINAL: "+plan.finish)
        if plan.delivery_style:lines.append("ACABAMENTO DESEJADO NA IA DE VÍDEO: "+plan.delivery_style)
    lines.append("A referência é low poly. Movimento dirigido não implica simulação física; preserve identidades e relações temporais ao aplicar o acabamento final.")
    return "\n".join(lines)+"\n"
