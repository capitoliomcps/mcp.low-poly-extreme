"""Index the user's optional local library and convert CC0 nature OBJ into scene geometry."""

from collections import Counter
import json
import math
import os
from pathlib import Path
import re
import struct


ROOT = Path(os.environ.get("LOW_POLY_LIBRARY_DIR", Path(__file__).resolve().parent / "LOW_POLY_LIBRARIES"))
NATURE = ROOT / "Ultimate Nature Pack by Quaternius" / "OBJ"
VEHICLES = ROOT / "Low Poly Vehicles Package-Optimized Godot" / "Awbmecreations" / "Models"
PRO_ANIMATIONS = ROOT / "Universal Animation Library[Pro]" / "Unreal-Godot" / "UAL1.glb"


def _nature_category(name: str) -> str:
    if "Tree" in name or name.startswith("Willow"):
        return "trees"
    if name.startswith("Rock"):
        return "rocks"
    if name.startswith(("Grass", "Plant", "Flowers", "Wheat", "Corn", "Cactus")):
        return "plants"
    return "nature_props"


def catalog(category: str = "all", search: str = "", limit: int = 50) -> dict:
    """Return stable IDs without publishing library files or reading unknown .blend files."""
    items = []
    if category in {"all", "nature", "trees", "rocks", "plants", "nature_props"} and NATURE.is_dir():
        for path in sorted(NATURE.glob("*.obj")):
            subtype = _nature_category(path.stem)
            if category not in {"all", "nature", subtype}:
                continue
            items.append({"id": "nature:" + path.stem, "name": path.stem, "category": subtype,
                          "license": "CC0-1.0", "shareable": True, "format": "OBJ"})
    if category in {"all", "vehicles"} and VEHICLES.is_dir():
        for path in sorted(VEHICLES.glob("*.glb")):
            items.append({"id": "vehicle:" + path.stem, "name": path.stem, "category": "vehicles",
                          "license": "Awbmecreations restricted", "shareable": False, "format": "GLB"})
    if search:
        word = search.casefold()
        items = [item for item in items if word in item["name"].casefold()]
    summary = Counter(item["category"] for item in items)
    return {"available": ROOT.is_dir(), "total": len(items), "categories": dict(summary),
            "assets": items[:limit], "truncated": len(items) > limit,
            "nature_source": "https://quaternius.com/packs/ultimatenature.html",
            "vehicle_source": "https://awbmecreations.itch.io/low-poly-vehicles-optimized-package",
            "local_only": ["vehicles", "unknown Blender packs"],
            "next_tool": "add_low_poly_vehicle_asset" if category == "vehicles" else "add_low_poly_nature_asset"}


def vehicle_path(asset_id: str) -> Path:
    """Resolve a catalog ID by exact name; user text never becomes a filesystem path."""
    if not asset_id.startswith("vehicle:"):
        raise ValueError("Use um ID vehicle: do catálogo local.")
    name = asset_id.split(":", 1)[1]
    for path in VEHICLES.glob("*.glb"):
        if path.stem == name and path.is_file() and path == path.resolve() and path.stat().st_size <= 5_000_000:
            return path
    raise ValueError("Veículo não encontrado ou inválido na biblioteca local.")


def pro_motions() -> list[str]:
    if not PRO_ANIMATIONS.is_file():
        return []
    with PRO_ANIMATIONS.open("rb") as file:
        if file.read(4) != b"glTF":
            raise ValueError("The local animation library is not a GLB file")
        file.seek(12)
        length, kind = struct.unpack("<I4s", file.read(8))
        if kind != b"JSON":
            raise ValueError("The local animation library has no JSON chunk")
        spec = json.loads(file.read(length))
    return [item["name"] for item in spec.get("animations", [])]


def _colors(path: Path) -> dict[str, str]:
    colors = {}
    current = None
    if not path.is_file():
        raise ValueError("The nature model has no material file")
    for line in path.read_text(errors="replace").splitlines():
        words = line.split()
        if words[:1] == ["newmtl"]:
            current = " ".join(words[1:])
        elif words[:1] == ["Kd"] and current and len(words) >= 4:
            values = [round(255 * max(0, min(1, float(value))) ** (1 / 2.2)) for value in words[1:4]]
            colors[current] = "#" + "".join(f"{value:02x}" for value in values)
    return colors


def nature_parts(name: str) -> tuple[list[dict], float]:
    if not re.fullmatch(r"[A-Za-z0-9_]+", name):
        raise ValueError("Use o ID de um modelo nature do catálogo.")
    path = NATURE / (name + ".obj")
    if not path.is_file():
        raise ValueError("Modelo de natureza não encontrado na biblioteca local.")
    colors = _colors(path.with_suffix(".mtl"))
    lines = path.read_text(errors="replace").splitlines()
    vertices = [tuple(map(float, line.split()[1:4])) for line in lines if line.startswith("v ")]
    if not vertices or any(not all(math.isfinite(value) for value in point) for point in vertices):
        raise ValueError("O modelo de natureza não tem vértices válidos.")
    base_y = min(point[1] for point in vertices)
    height = max(point[1] for point in vertices) - base_y
    if height <= 0:
        raise ValueError("O modelo de natureza precisa ter altura positiva.")
    parts, current, indexed, faces, local = [], None, {}, [], []

    def flush():
        nonlocal indexed, faces, local
        if faces:
            parts.append({"vertices": local, "faces": faces, "color": colors.get(current, "#8d967e")})
        indexed, faces, local = {}, [], []

    for line in lines:
        words = line.split()
        if not words:
            continue
        if words[0] == "usemtl":
            flush()
            current = " ".join(words[1:])
        elif words[0] == "f":
            global_indices = []
            for word in words[1:]:
                raw = int(word.split("/")[0])
                index = raw - 1 if raw > 0 else len(vertices) + raw
                if not 0 <= index < len(vertices):
                    raise ValueError("Face OBJ aponta fora dos vértices.")
                global_indices.append(index)
            if not 3 <= len(global_indices) <= 16:
                raise ValueError("Face OBJ fora do limite do motor.")
            if len(faces) >= 512 or len(indexed) + len(set(global_indices) - indexed.keys()) > 512:
                flush()
            face = []
            for index in global_indices:
                if index not in indexed:
                    x, y, z = vertices[index]
                    indexed[index] = len(local)
                    local.append([x, -z, y - base_y])
                face.append(indexed[index])
            faces.append(face)
    flush()
    if len(parts) > 24 or sum(len(part["vertices"]) for part in parts) > 64_000:
        raise ValueError("O modelo ultrapassa o limite de peças ou vértices da cena.")
    return parts, height
