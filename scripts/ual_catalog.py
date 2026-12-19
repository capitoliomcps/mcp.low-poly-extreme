"""Read only the generated UAL metadata. Source status is an indexing snapshot."""
import json
from pathlib import Path
import unicodedata

INDEX = Path(__file__).resolve().parents[1] / "web/assets/ual-catalog.json"


def _fold(text):
    return "".join(c for c in unicodedata.normalize("NFD", text.casefold().strip())
                   if not unicodedata.combining(c))


def discover(library="", family="", body="", gesture="", state=""):
    """Find clips without resolving an ambiguous alias or authorizing playback."""
    catalog = json.loads(INDEX.read_text(encoding="utf-8"))
    pilot_status = catalog.get("pilot", {}).get("status", "missing")
    # Public checkouts include the index, but not the optional local pilot.
    # Do not open a GLB during discovery. Playback verifies the actual bytes.
    if pilot_status == "verified":
        path = INDEX.parent / catalog["pilot"]["file"]
        if path.is_symlink() or not path.is_file():
            pilot_status = "missing"
    library = str(library).casefold().strip()
    library = {"1": "ual1", "2": "ual2"}.get(library, library)
    family, gesture = _fold(family), gesture.casefold().strip()
    # The study also used ual2:Yes. Return the canonical take/1 ID ual2/Yes.
    if gesture.startswith(("ual1:", "ual2:")):
        gesture = gesture.replace(":", "/", 1)
    entries = catalog["entries"] + catalog["technical"]
    # Recognize aliases before applying filters. An excluded Idle_Loop must
    # never turn into a search for e.g. Zombie_Idle_Loop.
    alias = any(gesture == e["name"].casefold() for e in entries)
    items = []
    for entry in entries:
        if library not in ("", "all", entry["library"]) or (family and family != _fold(entry["family"])):
            continue
        models = entry.get("models", {})
        if body:
            if body not in models:
                continue
            entry["models"] = models = {body: models[body]}

        # A qualified identity must match in full, including the pinned digest.
        variants = entry["variants"]
        base = variants["in_place"]
        if entry["state"] == "packaged" and (
                base["state"] != "packaged" or base["source_status"] != "verified"
                or base["channels_sha256"] != entry["in_place_sha256"]
                or (entry["library"] == "ual2" and pilot_status != "verified")):
            base["state"] = entry["state"] = "cataloged"
        if ":" in gesture:
            variants = {k: v for k, v in variants.items() if gesture == v["id"].casefold()}
            if not variants:
                continue
            entry["variants"] = variants
            if entry["kind"] != "technical":
                entry["state"] = next(iter(variants.values()))["state"]
        elif "/" in gesture or alias:
            if gesture not in (entry["id"].casefold(), entry["name"].casefold()):
                continue
        else:
            if entry["kind"] == "technical" and state != "technical":
                continue
            if _fold(gesture) not in _fold(entry["gesture"]) and gesture not in entry["name"].casefold():
                continue

        states = {"", "all", entry["state"], entry["restriction"]}
        states.update(v["source_status"] for v in variants.values())
        if (entry["state"] == "packaged" and not entry["restriction"]
                and any(m["validated_contexts"] for m in models.values())):
            states.add("validated")
        if state in states:
            items.append(entry)

    return {"schema": catalog["schema"], "total": len(items), "ambiguous": alias and len(items) > 1,
            "libraries": catalog["libraries"], "package_status": catalog["package"]["status"],
            "pilot_status": pilot_status,
            "units": catalog["units"], "axes_glb": catalog["axes_glb"],
            "measurement_note": catalog["measurement_note"], "items": items}
