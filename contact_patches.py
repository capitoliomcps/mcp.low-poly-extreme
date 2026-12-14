"""Persistent visual patches over immutable per-region impulses, sampled at 60 Hz."""
from math import dist


def _components(contacts, previous):
    # Hysteresis in metres. Separate body regions share tissue only when
    # they have one participant in common and face the same way.
    groups = []
    for c in sorted(contacts, key=lambda row: row["id"]):
        if c["force_n"] <= 0:
            continue
        merged = [c]
        for group in groups.copy():
            if any(_near(c, member, previous) for member in group):
                groups.remove(group)
                merged.extend(group)
        groups.append(merged)
    return sorted(groups, key=lambda g: min(c["id"] for c in g))


def _near(c, other, previous):
    if not {c["a"], c["b"]}.intersection((other["a"], other["b"])):
        return False
    if c.get("self", False) != other.get("self", False):
        return False
    same = previous.get(c["id"]) and previous.get(c["id"]) == previous.get(other["id"])
    return (dist(c["point"], other["point"]) <= (.05 if same else .04)
            and sum(a*b for a, b in zip(c["normal"], other["normal"])) > .5)


def annotate_patches(track):
    """Keep force histories on their original pairs. IDs carry lineage only."""
    previous, counter = {}, 0
    events = track.setdefault("events", [])
    for i, sample in enumerate(track["samples"]):
        groups = _components(sample.get("contacts", []), previous)
        owners = {}
        for j, group in enumerate(groups):
            for c in group:
                owner = previous.get(c["id"])
                if owner:
                    owners.setdefault(owner, {}).setdefault(j, []).append(c["force_n"])
        # The largest overlap inherits the old patch. Ties use load, then stable order.
        heir = {p: max(scores, key=lambda j: (len(scores[j]), sum(scores[j]), -j))
                for p, scores in owners.items()}
        current = {}
        tick = round(i * track["tick_hz"] / track["sample_hz"])
        for j, group in enumerate(groups):
            parents = sorted(p for p, scores in owners.items() if j in scores)
            inherited = [p for p in parents if heir[p] == j]
            if inherited:
                patch = inherited[0]
                if len(inherited) > 1:
                    events.append(dict(tick=tick, kind="merge", id=f"patch-{patch}",
                                       merged_from=[f"patch-{p}" for p in inherited[1:]]))
            else:
                counter += 1
                patch = counter
                if parents:
                    events.append(dict(tick=tick, kind="split", id=f"patch-{patch}",
                                       parent_id=f"patch-{parents[0]}"))
            for c in group:
                current[c["id"]] = patch
                c["patch_id"] = f"patch-{patch}"
        previous = current
    events.sort(key=lambda e: e["tick"])
