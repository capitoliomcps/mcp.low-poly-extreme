"""Select CC0 Quaternius UAL clips without Blender or a 3D application.

Usage: python3 scripts/select-universal-motions.py SOURCE.glb OUTPUT.glb [clip ...]
       python3 scripts/select-universal-motions.py --mannequin SOURCE.glb OUTPUT.glb
       python3 scripts/select-universal-motions.py --pilot STANDARD_DIR OUTPUT_DIR
"""

import copy
from hashlib import sha256
import json
from pathlib import Path
import runpy
import struct
import sys


DEFAULT_CLIPS = (
    "Idle_Loop", "Idle_LookAround_Loop", "Idle_Talking_Loop", "Walk_Loop",
    "Walk_Formal_Loop", "Jog_Fwd_Loop", "Sprint_Loop", "Turn90_L", "Turn90_R",
    "Sitting_Idle_Loop", "Sitting_Talking_Loop", "Driving_Loop",
    "Crouch_Idle_Loop", "Crouch_Fwd_Loop", "Crawl_Fwd_Loop",
    "Jump_Start", "Jump_Loop", "Jump_Land", "PickUp_Table", "Interact",
    "Dance_Loop", "Crying", "Celebration", "Push_Loop",
)


def chunks(data: bytes) -> tuple[dict, bytes]:
    if data[:4] != b"glTF" or struct.unpack_from("<I", data, 4)[0] != 2:
        raise ValueError("Expected a glTF 2.0 binary asset")
    position = 12
    found = {}
    while position < len(data):
        length, kind = struct.unpack_from("<I4s", data, position)
        position += 8
        found[kind] = data[position:position + length]
        position += length
    return json.loads(found[b"JSON"]), found[b"BIN\0"]


def padded(data: bytes, fill: bytes = b"\0") -> bytes:
    return data + fill * (-len(data) % 4)


def select(data: bytes, names: tuple[str, ...]) -> bytes:
    source, binary = chunks(data)
    available = {item["name"]: item for item in source.get("animations", [])}
    missing = set(names) - available.keys()
    if missing:
        raise ValueError("Animations missing from source: " + ", ".join(sorted(missing)))
    result = {
        "asset": source["asset"], "scene": source.get("scene", 0),
        "scenes": copy.deepcopy(source.get("scenes", [{"nodes": [0]}])),
        "nodes": [{key: copy.deepcopy(value) for key, value in node.items()
                   if key in {"name", "children", "translation", "rotation", "scale", "matrix"}}
                  for node in source["nodes"]],
        "animations": [copy.deepcopy(available[name]) for name in names],
        "buffers": [{"byteLength": 0}], "bufferViews": [], "accessors": [],
    }
    return pack(result, source, binary)


def mannequin(data: bytes) -> bytes:
    """Keep the original UAL skinned mesh, hierarchy and material slots."""
    source, binary = chunks(data)
    if source.get("textures") or any("targets" in p for m in source["meshes"] for p in m["primitives"]):
        raise ValueError("Expected the untextured UAL mannequin without morph targets")
    result = {key: source[key] for key in ("asset", "scene", "scenes", "nodes", "meshes", "skins", "materials")}
    result.update(buffers=[{"byteLength": 0}], bufferViews=[], accessors=[])
    return pack(result, source, binary)


def pack(result: dict, source: dict, binary: bytes) -> bytes:
    """Copy only the data referenced by the selected clips or the mannequin."""
    accessor_map = {}
    view_map = {}
    compact = bytearray()

    def remap(old_index: int) -> int:
        if old_index not in accessor_map:
            accessor = copy.deepcopy(source["accessors"][old_index])
            if "sparse" in accessor or "bufferView" not in accessor:
                raise ValueError("Sparse or implicit accessors are unsupported")
            old_view = accessor["bufferView"]
            if old_view not in view_map:
                view = copy.deepcopy(source["bufferViews"][old_view])
                if view.get("buffer", 0) != 0:
                    raise ValueError("Only a single GLB binary buffer is supported")
                start, length = view.get("byteOffset", 0), view["byteLength"]
                view["byteOffset"] = len(compact)
                view_map[old_view] = len(result["bufferViews"])
                result["bufferViews"].append(view)
                compact.extend(padded(binary[start:start + length]))
            accessor["bufferView"] = view_map[old_view]
            accessor_map[old_index] = len(result["accessors"])
            result["accessors"].append(accessor)
        return accessor_map[old_index]

    for animation in result.get("animations", []):
        for sampler in animation["samplers"]:
            for field in ("input", "output"):
                sampler[field] = remap(sampler[field])
    for mesh in result.get("meshes", []):
        for primitive in mesh["primitives"]:
            if "indices" in primitive:
                primitive["indices"] = remap(primitive["indices"])
            for key, index in primitive["attributes"].items():
                primitive["attributes"][key] = remap(index)
    for skin in result.get("skins", []):
        skin["inverseBindMatrices"] = remap(skin["inverseBindMatrices"])
    result["buffers"][0]["byteLength"] = len(compact)
    document = padded(json.dumps(result, separators=(",", ":")).encode(), b" ")
    return (b"glTF" + struct.pack("<II", 2, 12 + 8 + len(document) + 8 + len(compact))
            + struct.pack("<I4s", len(document), b"JSON") + document
            + struct.pack("<I4s", len(compact), b"BIN\0") + compact)


def pilot(source: Path, directory: Path) -> None:
    """Never touch universal-motions.json or write inside the source library."""
    pilot_manifest = runpy.run_path(str(Path(__file__).with_name("ual_pilot.py")))["pilot_manifest"]
    manifest = pilot_manifest(Path(__file__).resolve().parents[1] / "web/assets")
    target = directory / manifest["file"]
    if directory.resolve().is_relative_to(source.resolve()) or target.is_symlink():
        raise ValueError("Use uma pasta de saída fora da biblioteca UAL 2.")
    def verified(name, key):
        data = (source / name).read_bytes()
        if sha256(data).hexdigest() != manifest[key]:
            raise ValueError(f"ual2: SHA-256 divergente em {name}")
        return data

    verified("License.txt", "license_sha256")
    result = select(verified(manifest["source"], "source_sha256"), tuple(manifest["clips"]))
    if sha256(result).hexdigest() != manifest["sha256"]:
        raise ValueError("ual2: SHA-256 divergente após a extração")
    directory.mkdir(parents=True, exist_ok=True)
    target.write_bytes(result)
    print("ual2", manifest["clips"], len(result), "bytes", target)


def main() -> None:
    if sys.argv[1:2] == ["--pilot"]:
        if len(sys.argv) != 4:
            raise SystemExit(__doc__)
        pilot(*map(Path, sys.argv[2:]))
        return
    if sys.argv[1:2] == ["--mannequin"]:
        if len(sys.argv) != 4:
            raise SystemExit(__doc__)
        source, target = map(Path, sys.argv[2:])
        target.write_bytes(mannequin(source.read_bytes()))
        print("Mannequin", target.stat().st_size, "bytes", target)
        return
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    source, target = map(Path, sys.argv[1:3])
    names = tuple(sys.argv[3:]) or DEFAULT_CLIPS
    target.write_bytes(select(source.read_bytes(), names))
    target.with_name("universal-motions.json").write_text(json.dumps(names, ensure_ascii=False, indent=2) + "\n")
    print(len(names), "clips", target.stat().st_size, "bytes", target)


if __name__ == "__main__":
    main()
