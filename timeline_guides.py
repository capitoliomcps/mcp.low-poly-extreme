"""Local Clay references from the same immutable edits used by the MP4 renderer."""
from pathlib import Path
import json
import runpy

from paths import source_instant
from scene_spec import SceneSpec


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


def pair_samples(pair, clock, fps):
    """Sample the visible order, including retimed cuts and reverse playback."""
    times = pair.captured_seconds
    for frame in clock:
        if times:
            i = max(0, min(frame - 1, len(times) - 1))
            k = int(i)
            seconds = times[k] + (i-k)*(times[min(k+1, len(times)-1)]-times[k])
        else:
            seconds = (frame-1)/fps
        index = min(len(pair.track.samples)-1, max(0, int((seconds-pair.at)*60+1e-7)))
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


def write_guides(api, plan, out, model, look):
    tools = runpy.run_path(str(Path(__file__).parent/"scripts/video-guide.py"))
    label = tools["PROVIDERS"][model][0].format(n=1)
    fps = plan["fps"]
    index = dict(plan,model=model,files=[],warnings=[])
    shots, events, contexts = [], [], []
    identity = "Preserve subject count, relative scale, screen direction and identity across cuts."

    def save(stem, count, segments, cues, context):
        video = out/(stem+".mp4")
        data = dict(title="Cinematic reference "+stem,duration=count/fps,format=aspect,
                    fps=fps,look=look+" "+context,identity=identity,shots=segments,events=cues)
        (out/(stem+".json")).write_text(json.dumps(data,indent=2),encoding="utf8")
        for layer in ("motion","context","combined"):
            text = tools["prompt"](data,label,None,layer)
            (out/f"{stem}-{layer}.txt").write_text(text,encoding="utf8")
        index["files"].append(dict(video=video.name,sha256=tools["sha256"](video),frames=count))
        if count/fps < 2 or count/fps > 30:
            index["warnings"].append(f"{stem}: duração fora da faixa de referência de 2–30 s do piloto.")

    for i, clip in enumerate(plan["clips"],1):
        path = api.revision_path(plan["project"],clip["scene_id"],clip["revision"])
        spec = SceneSpec.model_validate(api.read_json(path/"scene.json"))
        aspect = f"{spec.width}x{spec.height} at {fps} fps"
        camera = next((c for c in spec.cameras if c.id==clip["active_camera"]),spec.camera)
        clock,runs = timing(spec.animation,clip["first"],clip["last"])
        clip["source_frames_map"] = clock
        clip["tempo"] = runs
        subjects = ", ".join(f"{o.id} ({o.kind})" for o in spec.objects)
        context = f"Shot {i}: {spec.preset} setting. " + ", ".join(
            f"{o.id} ({o.kind}{' '+o.color if o.color else ''})" for o in spec.objects)
        contexts.append(context)
        action = f"Match camera {clip['active_camera'] or 'main'}"
        if camera:
            action += f" and its {camera.lens:g} mm base lens"
        action += ". Follow the visible framing and action frame by frame."
        if subjects:
            action += " Scene elements: "+subjects+"."
        if spec.body_interaction:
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

        def cue(frame, text):
            cues.append(dict(id=f"shot-{i}-{len(cues)+1}",time=frame/fps,action=text))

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
            if pair.multicontact:
                action += " Keep simultaneous contact patches, compression and sliding consistent across cuts."
                for j, change in region_cues(pair, clock, fps):
                    cue(j, change)
            for j, phases in enumerate(pair_phases(pair, clock, fps)):
                if previous is not None and previous != phases:
                    changes = [f"{actor} ({phase})" for actor, old, phase in zip(pair.actors, previous, phases)
                               if phase != old]
                    cue(j, "Follow the visible change of support for " + ", ".join(changes) + ".")
                previous = phases
        if impacts := api.revision_impacts_path(path):
            saved = api.read_json(impacts)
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
        save(f"shot-{i:03}",len(clock),[dict(start=0,end=len(clock)/fps,action=action)],cues,context)
        events.extend(dict(c,time=(offset+round(c["time"]*fps))/fps) for c in cues)
        if shots:
            shots[-1]["end"] = offset/fps
            effect = dict(cut="Hard cut",dissolve="Cross-dissolve",black="Fade through black",
                          white="Fade through white")[clip["transition"]]
            duration = clip["transition_frames"]/fps
            action = effect + (f" over {duration:.3f} s, keeping both shots moving" if duration else "")+". "+action
        shots.append(dict(start=offset/fps,end=clip["end_frame"]/fps,action=action))
    save("scene",plan["frames"],shots,events," ".join(contexts))
    (out/"index.json").write_text(json.dumps(index,indent=2),encoding="utf8")
    return index
