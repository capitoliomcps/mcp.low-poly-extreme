"""Local shot references from the same immutable edits used by the MP4 renderer."""
from pathlib import Path
import json
import math
import runpy

from paths import round_half_up, source_frame_at, source_instant


def timing(animation, first, last):
    reverse = animation.editorial_reverse
    frames = []
    for f in range(first,last+1):
        backwards = reverse and reverse.start_frame <= f <= reverse.end_frame
        scene = reverse.start_frame + reverse.end_frame - f if backwards else f
        frames.append((scene,source_instant(scene,animation)))
    runs = []
    for i, ((a,x),(b,y)) in enumerate(zip(frames,frames[1:])):
        rate = round(y-x,6) if abs(b-a)==1 else None
        if not runs or runs[-1]["rate"] != rate:
            runs.append(dict(first=i+1,last=i+2,rate=rate))
        else:
            runs[-1]["last"] = i+2
    return [x for _,x in frames],runs


def pair_seconds(pair, clock, fps):
    """Sample the visible order, including retimed cuts and reverse playback."""
    times = pair.captured_seconds
    for frame in clock:
        if times:
            i = max(0, min(frame - 1, len(times) - 1))
            k = int(i)
            seconds = times[k] + (i-k)*(times[min(k+1, len(times)-1)]-times[k])
        else:
            seconds = (frame-1)/fps
        yield seconds


def locomotion_cues(pair, clock, fps, runs):
    """Emit only events crossed by consecutive visible frames, never across jumps."""
    kinds = {"touchdown", "fall", "let_go", "trip", "reach", "grip_engaged", "grip_lost", "kneel_supported", "kneel_lost", "kneel_incomplete", "rise_complete", "rise_failed", "recover"}
    events = sorted(((pair.at + e["tick"]/pair.track.tick_hz, e)
                     for e in pair.track.events if e.get("kind") in kinds), key=lambda item: item[0])
    jumps = {edge for r in runs if r["rate"] is None
             for edge in range(r["first"], r.get("last", r["first"] + 1))}
    times = list(pair_seconds(pair, clock, fps))
    for j, (a, b) in enumerate(zip(times, times[1:]), start=1):
        if j in jumps or abs(a-b) <= 1e-9:
            continue
        for t, e in (events if b > a else reversed(events)):
            if min(a,b) + 1e-9 < t <= max(a,b) + 1e-9:
                direction = "forward" if b > a else "in reverse"
                foot = {"L": "left foot ", "R": "right foot "}.get(e.get("foot"), "")
                yield j, f"Follow {e['id']} {direction} through the recorded {foot}{e['kind'].replace('_',' ')} event."


def pair_samples(pair, clock, fps):
    for seconds in pair_seconds(pair, clock, fps):
        index = min(len(pair.track.samples)-1, max(0, int((seconds-pair.at)*60+1e-7)))
        if seconds < pair.at and getattr(pair, "locomotion", None):
            yield pair.track.samples[0].model_copy(update={"phases": ["approach"] * len(pair.actors)})
        else:
            yield pair.track.samples[index]


def pair_phases(pair, clock, fps):
    for sample in pair_samples(pair, clock, fps):
        yield sample.phases


def region_cues(pair, clock, fps):
    """Compare visible contacts so a cut or reverse never replays invisible events."""
    previous = None
    for frame, sample in enumerate(pair_samples(pair, clock, fps)):
        current = {c.id: (c.a, c.b, c.state) for c in sample.contacts if c.force_n > 0}
        if previous is None and current:
            held = ", ".join(dict.fromkeys(f"{a} / {b} ({state})" for a,b,state in current.values()))
            yield frame, "Continue existing contact for " + held + "."
        if previous is not None and current != previous:
            changes = []
            for key in sorted(previous.keys() | current.keys()):
                before, after = previous.get(key), current.get(key)
                if before == after:
                    continue
                a, b, state = after or before
                action = "release" if not after else state
                changes.append(f"{a} / {b} ({action})")
            yield frame, "Match visible contact changes for " + ", ".join(dict.fromkeys(changes)) + "."
        previous = current


def shot_protection(plan, clip):
    """Keep the full obligations in the index. Quote only visible ranges for this angle."""
    camera = "camera:" + clip["active_camera"] if clip["active_camera"] else "camera"
    for source in plan["coverage_pending"]:
        if (source["scene_id"], source["revision"]) != (clip["scene_id"], clip["revision"]):
            continue
        for rule in source["rules"]:
            first = max(clip["first"], rule["interval"]["first"])
            last = min(clip["last"], rule["interval"]["last"])
            if rule["camera"] == camera and first <= last:
                yield dict(rule, local=dict(first=first-clip["first"]+1, last=last-clip["first"]+1))


def seat_cues(spec, clip, focus):
    """The seated transition owns this actor even without a gesture channel."""
    for obj in spec.objects:
        if obj.id not in focus or not (seat := obj.actor and obj.actor.seat_exit):
            continue
        for a, b, text in (
            (1, seat.first-1, f"Remain seated on {seat.seat}."),
            (seat.first, seat.last, f"Follow the forward weight shift and rise from {seat.seat} in place."),
            (seat.last+1, spec.animation.frames, "Remain standing at the same mark."),
        ):
            first, last = max(a, clip["first"]), min(b, clip["last"])
            if first <= last:
                yield first-clip["first"], f"{obj.id} · Q{first}–{last}. {text}"


def background_marks(spec, camera, focus):
    """Only omit a fixed background actor if its whole envelope clears the view."""
    if (not camera or camera.keyframes or getattr(camera, "event_move", None)
            or spec.animation.camera_orbit or spec.ground_paths
            or not spec.direction or spec.direction.continuation or spec.body_interaction or spec.soft_contact
            or (spec.choreography and (
                spec.choreography.tracks or any(e.cues for e in spec.choreography.plan.events)))):
        return set()
    fixed = {p.actor for p in spec.direction.performances if p.root == "trajectory"} - focus
    dx, dy, dz = (t-x for t,x in zip(camera.target, camera.location))
    horizontal = math.hypot(dx, dy)
    if not horizontal:
        return set()
    length = math.hypot(horizontal, dz)
    # A 35 mm PerspectiveCamera fits inside this cone at any aspect or roll.
    slope = math.hypot(17.5, 17.5) / camera.lens
    plane_norm = math.hypot(1, slope)
    background = set()
    for obj in spec.objects:
        if (obj.id not in fixed or obj.keyframes or obj.pitch or obj.roll
                or not obj.actor or obj.actor.motion or obj.actor.model not in ("universal_pro", "universal_female")):
            continue
        x, y, z = (p-c for p,c in zip(obj.location, camera.location))
        depth = (x*dx + y*dy + z*dz) / length
        if depth >= 0:
            continue
        # Upright UAL capsule: allow a metre of reach around the entire
        # floor-to-head segment. Test its most forward end, not just the feet.
        scale = max(obj.scale)
        radius = 1.0 * scale
        front = depth + max(0, 2.0 * scale * dz / length)
        side = abs(x*dy - y*dx) / horizontal
        # Tangency to either plane is uncertain: keep the instruction.
        if front < -radius or side - slope*front > radius * plane_norm:
            background.add(obj.id)
    return background


def gesture_blends(animation, part, clip, clock):
    """Sample the two explicit ramps in segmentAt's source clock. A cut
    truncates the displayed samples, never the duration of the original ramp.
    """
    interval = part["interval"]
    # The exclusive boundary can be one frame beyond the last display sample.
    start = round_half_up(source_frame_at(interval["first"], animation))
    stop = round_half_up(source_frame_at(interval["last"]+1, animation))
    first = max(interval["first"], clip["first"])
    last = min(interval["last"], clip["last"])
    for kind in ("blend_in", "blend_out"):
        length = part.get(kind, 0)
        if not length:
            continue
        entering = kind == "blend_in"
        samples = []
        for q in range(first, last+1):
            frame = clock[q-clip["first"]]
            delta = frame-start if entering else stop-frame
            # Include the first sample of a fade-out (full weight). A hold
            # can place its last visible sample at the exclusive boundary.
            if delta > length or (entering and delta == length):
                continue
            u = delta/length
            samples.append(dict(frame=q, source=frame, phase=u if entering else 1-u,
                                weight=u*u*(3-2*u)))
        if samples:
            yield dict(kind=kind, actor=part["actor"], event=part["event"],
                       first=samples[0]["frame"]-clip["first"]+1,
                       last=samples[-1]["frame"]-clip["first"]+1,
                       samples=samples)


def blend_text(blend):
    a, b = blend["samples"][0], blend["samples"][-1]
    stage = "fade-in" if blend["kind"] == "blend_in" else "fade-out"
    verb = "Continue" if a["phase"] > 0 else "Match"
    return (f"{verb} {blend['actor']} · {blend['event']} {stage} at local frames "
            f"{blend['first']}–{blend['last']} (Q{a['frame']}–{b['frame']}). "
            f"Sampled phase {a['phase']:.2%} to {b['phase']:.2%}, "
            f"pose weight {a['weight']:.2%} to {b['weight']:.2%}.")


def set_reference(modes):
    """Scope visual continuity to authored shots, including mixed-source edits."""
    notes = []
    for mode in ("color", "clay"):
        numbers = [str(i) for i, value in enumerate(modes, 1) if value == mode]
        if not numbers:
            continue
        scope = ""
        if len(numbers) != len(modes):
            scope = ("Shot " if len(numbers) == 1 else "Shots ") + ", ".join(numbers) + ": "
        note = "Preserve the visible set composition, depth and spacing as the camera moves. "
        if mode == "clay":
            note += ("Use the neutral Clay values to read forms, shadows and separation. "
                     "Take final colors and materials from the visual brief.")
        else:
            note += ("Match the visible color relationships, light direction and contrast. "
                     "Keep light anchored to the set and shadows consistent with the action.")
        notes.append(scope + note)
    return " ".join(notes)


def write_guides(plan, out, captured, model, look):
    tools = runpy.run_path(str(Path(__file__).parent/"scripts/video-guide.py"))
    label = tools["PROVIDERS"][model][0].format(n=1)
    fps = plan["fps"]
    index = dict(plan,model=model,guide_version=3,warnings=list(plan.get("warnings", [])))
    shots, events, contexts, modes = [], [], [], []
    identity = "Preserve subject count, relative scale, screen direction and identity across cuts."

    def save(stem, count, segments, cues, context, references):
        video = out/(stem+".mp4")
        data = dict(title=f"Cinematic reference {video.name} · {plan['mode']}",duration=count/fps,format=aspect,
                    mode=plan["mode"], guide_version=index["guide_version"], video=video.name, sha256=tools["sha256"](video),
                    export_sha256=plan["export_sha256"],
                    fps=fps,look=look+" "+context,identity=identity,shots=segments,events=cues)
        if reference := set_reference(references):
            # Preserve the original look prefix used to verify export options.
            data["look"] = (f"{look} {reference} Preserve silhouettes, entrances, exits and screen direction. "
                            f"Sound design and facial expression are finishing notes only. {context}").rstrip()
            data["direction"] = {"set_reference": reference}
        if "edit_sha256" in plan:
            data.update(project=plan["project"],version=plan["version"],edit_sha256=plan["edit_sha256"])
            if stem != "scene":
                data["source"] = clip
                data["protection"] = protection
                # The source retains all channels. The brief uses shot-local
                # instructions, never phases from a later shot.
                data["action_context"] = [c["action"] for c in sorted(cues, key=lambda c:c["time"])]
                data["title"] += (f" · {clip['scene_id']} / {clip['revision']} · {clip['active_camera'] or 'main'}"
                                  f" · Q{clip['first']}–{clip['last']} · {plan['export_sha256'][:12]}")
        (out/(stem+".json")).write_text(json.dumps(data,indent=2),encoding="utf8")
        for layer in ("motion","context","combined"):
            text = tools["prompt"](data,label,None,layer)
            if layer == "context" and "action_context" in data and (protection or cues):
                text += "\n" + "\n".join([segments[0]["action"], *data["action_context"]]) + "\n"
            (out/f"{stem}-{layer}.txt").write_text(text,encoding="utf8")
        if count/fps < 2 or count/fps > 30:
            index["warnings"].append(f"{stem}: duração fora da faixa de referência de 2–30 s do piloto.")

    for i, clip in enumerate(plan["clips"],1):
        spec, _, poses, _ = captured[clip["scene_id"], clip["revision"]]
        aspect = f"{spec.width}x{spec.height} at {fps} fps"
        camera = next((c for c in spec.cameras if c.id==clip["active_camera"]),spec.camera)
        clock,runs = timing(spec.animation,clip["first"],clip["last"])
        clip["source_frames_map"] = clock
        clip["tempo"] = runs
        protection = list(shot_protection(plan, clip))
        focus = {r["actor"] for r in protection}
        background = background_marks(spec, camera, focus)
        elements = [o for o in spec.objects if o.id not in background and (not focus or o.id in focus)]
        authored = spec.light_rig is not None or spec.scenery is not None
        mode = "clay" if plan["mode"] == "clay" or spec.appearance == "clay" else "color"
        modes.append(mode if authored else None)
        # The object inventory is not a visibility report. Only name subjects
        # with coverage on this angle when describing an authored set.
        subjects = ", ".join(f"{o.id} ({o.kind})" for o in elements if focus or not authored)
        if authored:
            context = f"Shot {i}: Focus on {subjects}." if subjects else ""
        else:
            context = f"Shot {i}: {spec.preset} setting. " + ", ".join(
                f"{o.id} ({o.kind}{' '+o.color if o.color else ''})" for o in elements)
            if "lighting" in clip:
                context += (f". Lighting {clip['lighting']}. Sound design and facial expression are finishing notes only. "
                            "Preserve silhouettes, entrances, exits and screen direction.")
        contexts.append(context)
        action = f"Match camera {clip['active_camera'] or 'main'}"
        if camera:
            action += f" and its {camera.lens:g} mm base lens"
        action += ". Follow the visible framing and action frame by frame."
        if subjects:
            action += (" Focus on " if focus else " Scene elements: ")+subjects+"."
        if spec.body_interaction:
            if getattr(spec.body_interaction, "locomotion", None):
                action += " Match gait, weight shifts, floor contacts and recovery. Continue through cuts without restarting the action."
            else:
                action += " Preserve both actors, visible contacts, balance and momentum. Do not repeat the interaction at a cut."
        if spec.fall:
            action += " Match the visible body motion, momentum and floor contacts. Do not restart a fall at a cut."
        if contact := spec.soft_contact:
            action += (" Match both right palms frame by frame. Preserve local pressure, release and "
                       "elbow motion as shown. Never repeat a gesture across a cut.")
            if contact.body_response == "recovery":
                action += (" Follow the visible right-foot recovery and weight shift exactly. "
                           "Keep the left feet planted. Do not add steps.")
        if spec.object_speed_windows:
            action += " Preserve independent subject speeds as shown."
        offset = clip["start_frame"]-1
        cues = []

        def cue(frame, text, **details):
            cues.append(dict(id=f"shot-{i}-{len(cues)+1}",time=frame/fps,action=text,**details))

        if "edit_sha256" in plan:
            action += (f" Source Q{clip['first']}–{clip['last']}. Preserve the exact entry and exit poses, "
                       "screen direction and silhouettes. Never mirror the hands or restart a gesture across a cut.")
            if protection:
                action += " Preserve the visible cast and crop. Keep offscreen action outside the frame."
                for frame, text in seat_cues(spec, clip, focus):
                    cue(frame, text)
            for rule in protection:
                window = rule["local"]
                action += (f" {rule['visibility'].capitalize()} visibility for {rule['event']}: "
                           f"{rule['actor']} {rule['anchor'].replace('_', ' ')} "
                           f"at local frames {window['first']}–{window['last']}.")
            for part in clip["gestures"]:
                if part["actor"] in background:
                    continue
                interval = part["interval"]
                start, end = max(clip["first"],interval["first"]), min(clip["last"],interval["last"])
                intention = {
                    "ual2/Idle_Rail_Call": "Call once with the right hand, keeping the left forearm on the rail.",
                    "ual2/Yes": "Confirm with the left thumb.",
                    "ual2/Idle_No_Loop": "Refuse with a head shake.",
                    "ual1/Dance_Loop": "Keep the dance rhythm and alternating arm movements as shown.",
                    "ual1/Idle_Loop": "Hold the pause and follow the recorded head movement.",
                }.get(part["clip"], "Follow the recorded gesture.")
                if part.get("channel") == "dance" and part["clip"] == "ual1/Dance_Loop":
                    intention = ("Keep the full weight transfer, pelvic sway and knee flexion. "
                                 "Preserve the foot placements and the timing of the shoulders and hands.")
                prefix = "Continue" if start > interval["first"] else "Match"
                cue(start-clip["first"], f"{prefix} {part['actor']} · {part['event']} · {part['clip']} · Q{start}–{end} "
                    f"through local frame {end-clip['first']+1}. {intention}")
                for blend in gesture_blends(spec.animation, part, clip, clock):
                    cue(blend["first"]-1, blend_text(blend), blend=blend)
            offscreen = {"object:"+actor for actor in background}
            for accent in clip["accents"]:
                if offscreen and spec.choreography and any(
                        e.id == accent["event"] and e.participants and set(e.participants) <= offscreen
                        for e in spec.choreography.plan.events):
                    continue
                cue(accent["local"]-1, f"Accent {accent['event']} at local frame {accent['local']} "
                    f"(source Q{accent['frame']}, edit Q{accent['output']}).")
            for binding in (plan["sources"][clip["source_index"]]["manifest"] or {}).get("bindings", []):
                if binding["actor"] in background:
                    continue
                a,b = binding["interval"]["first"],binding["interval"]["last"]
                if a<=clip["last"] and b>=clip["first"]:
                    cue(max(a-clip["first"],0), f"Keep {binding['actor']} {binding['anchor']} on "
                        f"{binding['surface']} through local frame {min(b,clip['last'])-clip['first']+1}.")
        for run in runs:
            rate = run["rate"]
            if rate == 1:
                continue
            direction = ("Follow the editorial jump" if rate is None else
                         "Freeze the full image" if not rate else
                         f"Play {'backward' if rate<0 else 'forward'} at {abs(rate):g}×")
            cue(run["first"]-1,f"{direction} for {(run['last']-run['first'])/fps:.3f} s.")
        if spec.body_interaction and spec.body_interaction.track:
            pair = spec.body_interaction
            previous = None
            if getattr(pair, "multicontact", None):
                action += " Keep simultaneous contact patches, compression and sliding consistent across cuts."
                for j, change in region_cues(pair, clock, fps):
                    cue(j, change)
            if getattr(pair, "locomotion", None):
                for j, change in locomotion_cues(pair, clock, fps, runs):
                    cue(j, change)
            for j, phases in enumerate(pair_phases(pair, clock, fps)):
                if previous is not None and previous != phases:
                    changes = [f"{actor} ({phase})" for actor, old, phase in zip(pair.actors, previous, phases)
                               if phase != old]
                    cue(j, "Follow the visible change of support for " + ", ".join(changes) + ".")
                previous = phases
        if saved := poses.get("impact_poses"):
            hits = list(saved.get("vehicle_collisions",[]))
            hits.extend(dict(a=seg.get("car_id") or "vehicle",b=obj,at=seg["impact_at"])
                        for obj,segments in saved.get("tracks",{}).items()
                        for seg in segments if seg.get("impact_at") is not None)
            for hit in hits:
                for j,x in enumerate(clock):
                    at = hit["at"]
                    if (j == 0 and x == at) or (j and (clock[j-1]<at<=x or clock[j-1]>at>=x)
                                                  and abs(clock[j-1]-x)<=4.000001):
                        cue(j,f"Match contact between {hit['a']} and {hit['b']} as shown.")
        save(f"shot-{i:03}",len(clock),[dict(start=0,end=len(clock)/fps,action=action)],cues,context,[modes[-1]])
        events.extend(dict(c,time=(offset+round(c["time"]*fps))/fps) for c in cues)
        if shots:
            shots[-1]["end"] = offset/fps
            effect = dict(cut="Hard cut",dissolve="Cross-dissolve",black="Fade through black",
                          white="Fade through white")[clip["transition"]]
            duration = clip["transition_frames"]/fps
            action = effect + (f" over {duration:.3f} s, keeping both shots moving" if duration else "")+". "+action
        shots.append(dict(start=offset/fps,end=clip["end_frame"]/fps,action=action))
    save("scene",plan["frames"],shots,events," ".join(filter(None, contexts)),modes)
    return index
