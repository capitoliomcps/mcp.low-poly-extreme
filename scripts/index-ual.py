"""Build the offline Extreme 0.20 UAL index. No animation data is exported.

python3 scripts/index-ual.py --inventory INVENTORY.csv --mapping MAP.csv --out INDEX.json
Use --library-dir or LOW_POLY_LIBRARY_DIR for a different source installation.
"""
import argparse
import csv
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import runpy
import struct

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "web" / "assets"
chunks = runpy.run_path(str(ROOT / "scripts/select-universal-motions.py"))["chunks"]
pilot_manifest = runpy.run_path(str(ROOT / "scripts/ual_pilot.py"))["pilot_manifest"]

# The inventory pins channel values only for in-place clips. Pin both editions
# of the original containers as well, including timing, targets and RM tracks.
PRO = "Universal Animation Library[Pro]/Unreal-Godot/"
STANDARD = "Universal Animation Library 2[Standard]/Unreal-Godot/"
SOURCES = {
    "ual1": {
        "in_place": (PRO + "UAL1.glb", "d1cb4537efa4c06a953ca951e5935062f88c2580ac68e45045592d587bddb43d"),
        "rm": (PRO + "UAL1_RM.glb", "9caacb49bc1bf22457d9152288f2e5c37ff52e6546706bdf7755102108c55a53"),
    },
    "ual2": {
        "in_place": (STANDARD + "UAL2_Standard.glb", "8cee20ab1bc55130092447e810e26df22dd2803eccc54f52137a7d54d7ab88a8"),
        "rm": (STANDARD + "UAL2_Standard_RM.glb", "814eee878f82934992d3ea746c539df25e981487109c591f5efbb8dd03286f99"),
    },
}
PACKAGE = ("universal-animation-1.glb", "7c6540c2dd50bd92b07b1510e4052eda4b6c813cd073ddbed5e604c1412acabb")
MODELS = ("universal_pro", "universal_female")
KINDS = {"Ciclo": "cycle", "Ação": "action", "Pose": "aim_pose", "Referência": "technical"}
RESTRICTIONS = {"": None, "Revisar": "review", "Isolar": "isolated"}


def read_csv(path, library, name):
    data = path.read_bytes()
    rows = {}
    for row in csv.DictReader(io.StringIO(data.decode("utf-8-sig")), delimiter=";"):
        key = "ual" + row[library], row[name]
        if key[0] not in SOURCES or not key[1] or key in rows:
            raise ValueError(f"Identidade UAL inválida ou repetida em {path.name}: {key}")
        rows[key] = row
    return rows, sha256(data).hexdigest()


def read_clips(directory, source):
    filename, expected = source
    info = {"file": filename, "expected_sha256": expected, "sha256": None}
    try:
        data = (directory / filename).read_bytes()
    except FileNotFoundError:
        return dict(info, status="missing"), {}
    info["sha256"] = sha256(data).hexdigest()
    if info["sha256"] != expected:
        return dict(info, status="hash_mismatch"), {}

    spec, binary = chunks(data)

    def values(index):
        accessor = spec["accessors"][index]
        view = spec["bufferViews"][accessor["bufferView"]]
        if accessor["componentType"] != 5126 or "byteStride" in view or "sparse" in accessor:
            raise ValueError(f"Esperado float32 contíguo em {filename}")
        start = view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        size = {"SCALAR": 4, "VEC3": 12, "VEC4": 16}[accessor["type"]]
        return binary[start:start + size * accessor["count"]]

    clips = {}
    for index, animation in enumerate(spec["animations"]):
        name = animation["name"]
        tracks = {}
        inputs = set()
        for channel in animation["channels"]:
            target = channel["target"]
            sampler = animation["samplers"][channel["sampler"]]
            key = spec["nodes"][target["node"]]["name"], target["path"]
            inputs.add(sampler["input"])
            tracks[key] = values(sampler["output"])
        if name in clips or len(inputs) != 1 or len(tracks) != 195:
            raise ValueError(f"Canais ou identidade inconsistentes em {filename}: {name}")
        times = [t for t, in struct.iter_unpack("<f", values(inputs.pop()))]
        if any(abs(t - i / 30) > 1e-6 for i, t in enumerate(times)):
            raise ValueError(f"Amostragem diferente de 30 Hz em {filename}: {name}")
        # Same canonical order as the CSV, by (bone name, target path).
        digest = sha256()
        for key in sorted(tracks):
            digest.update(tracks[key])
        clips[name] = {"index": index, "samples": len(times), "duration_s": round(times[-1], 5),
                       "channels_sha256": digest.hexdigest()}
    return dict(info, status="verified"), clips


def number(value):
    return float(value.replace(",", "."))


def describe(library, name, row, mapping):
    kind = KINDS[row["Tipo"]]
    entry = {
        "id": f"{library}/{name}", "name": name, "library": library,
        "index": int(row["Índice GLB (base 0)"]), "gesture": row["Gesto"], "family": row["Família"],
        "kind": kind, "batch": int(row["Etapa sugerida"]) or None,
        "duration_s": number(row["Duração s"]), "samples": int(row["Amostras"]), "hz": int(row["Hz"]),
        "in_place_sha256": row["SHA256 valores de canais sem RM"],
        "root_rm": {
            "kind": row["Raiz RM"], "delta_m": [number(row[f"Δ{axis} m"]) for axis in "XYZ"],
            "path_m": number(row["Caminho RM m"]), "angle_deg": number(row["Ângulo final °"]),
            "radius_m": number(row["Raio máximo RM m"]), "start_distance_m": number(row["Distância inicial à origem m"]),
            "max_step_m": number(row["Maior passo da raiz m"]),
        },
        "seam_in_place": {
            "angle_deg": number(row["Emenda angular °"]), "angle_bone": row["Osso angular"],
            "offset_mm": number(row["Emenda local mm"]), "offset_bone": row["Osso linear"],
        },
        "restriction": RESTRICTIONS[row["Triagem dos ciclos"]],
        "direction": row["Proposta de direção"], "variants": {},
    }
    if kind == "technical":
        return entry
    for field, column in (("Gesto", "Gesto"), ("Tipo", "Tipo"), ("Duração s", "Duração nominal (s)"),
                          ("Extreme 0.20", "Situação no Extreme"), ("Raiz RM", "Raiz RM"),
                          ("Triagem dos ciclos", "Revisão do ciclo"), ("Proposta de direção", "Direção")):
        if row[field] != mapping[column]:
            raise ValueError(f"{entry['id']} diverge entre inventário e mapa em {field}")
    entry["composition"] = mapping["Composição sugerida"]
    entry["rehearsals"] = mapping["Aplicações no caderno"].split(" · ")
    entry["models"] = {model: {"validated_contexts": [], "accents": None, "supports": None} for model in MODELS}
    if entry["id"] == "ual1/Crouch_Bwd_R_Loop":
        entry["restriction"] = "isolated"
        entry["root_rm"]["jump_samples"] = [11, 12]
        entry["study_only"] = {"start_s": 0.4, "end_exclusive_s": 2.4}
    return entry


def reconcile(entry, variant, info, clip):
    status = info["status"]
    if status == "verified":
        if not clip:
            status = "missing"
        elif (clip["index"] != entry["index"] or clip["samples"] != entry["samples"]
              or clip["duration_s"] != entry["duration_s"] or entry["hz"] != 30):
            status = "metadata_mismatch"
        elif variant == "in_place" and clip["channels_sha256"] != entry["in_place_sha256"]:
            status = "hash_mismatch"
    return {"id": f"{entry['id']}:{variant}:{info['expected_sha256']}",
            "source_status": status, "channels_sha256": clip and clip["channels_sha256"],
            "state": "cataloged"}


def pilot_clips(library_dir, assets):
    try:
        manifest = pilot_manifest(assets)
        license_file = (library_dir / STANDARD).parent / "License.txt"
        if sha256(license_file.read_bytes()).hexdigest() != manifest["license_sha256"]:
            raise ValueError("License.txt")
    except (OSError, ValueError):
        return {"status": "permission_unconfirmed"}, {}
    info, clips = read_clips(assets, (manifest["file"], manifest["sha256"]))
    if clips and list(clips) != manifest["clips"]:
        raise ValueError("Identidades inesperadas no pacote do piloto")
    return dict(info, license=manifest["license"], license_sha256=manifest["license_sha256"],
                distribution=manifest["distribution"]), clips


def build(inventory, mapping, library_dir, assets=ASSETS):
    rows, inventory_hash = read_csv(inventory, "Biblioteca UAL", "ID")
    applications, mapping_hash = read_csv(mapping, "Biblioteca", "Clipe")
    acting = {key for key, row in rows.items() if row["Tipo"] != "Referência"}
    if acting != applications.keys():
        raise ValueError(f"IDs divergentes no mapa de atuação: {sorted(acting ^ applications.keys())}")

    included = (assets / "universal-motions.json").read_bytes()
    names = json.loads(included)
    package, packaged = read_clips(assets, PACKAGE)
    pilot, extras = pilot_clips(library_dir, assets)
    expected = {(lib, name) for (lib, name), row in rows.items() if row["Extreme 0.20"] == "Incluído"}
    if (len(names) != len(expected) or {("ual1", name) for name in names} != expected
            or (package["status"] == "verified" and names != list(packaged))):
        raise ValueError("Divergência entre os nomes do pacote, o manifesto legado e o inventário")
    index = {
        "schema": 1, "inventory_sha256": inventory_hash, "mapping_sha256": mapping_hash,
        "manifest_sha256": sha256(included).hexdigest(), "package": package, "pilot": pilot,
        "libraries": {"ual1": "Quaternius UAL 1 Pro", "ual2": "Quaternius UAL 2 Standard"},
        "units": {"distance": "m", "time": "s", "angle": "deg"},
        "axes_glb": {"+X": "actor_left", "+Y": "up", "+Z": "forward"},
        "measurement_note": "Acentos e apoios nulos indicam medições pendentes. Ensaios não certificam vínculos.",
        "sources": {}, "entries": [], "technical": [],
    }
    for library, variants in SOURCES.items():
        entries = [describe(lib, name, row, applications.get((lib, name)))
                   for (lib, name), row in rows.items() if lib == library]
        index["sources"][library] = {}
        for variant, source in variants.items():
            info, clips = read_clips(library_dir, source)
            index["sources"][library][variant] = info
            extra = clips.keys() - {item["name"] for item in entries}
            if extra:
                raise ValueError(f"Clipes fora do inventário em {source[0]}: {sorted(extra)}")
            for item in entries:
                item["variants"][variant] = reconcile(item, variant, info, clips.get(item["name"]))
        for item in entries:
            if item["kind"] == "technical":
                item["state"] = "technical"
                index["technical"].append(item)
                continue
            base = item["variants"]["in_place"]
            item["state"] = "cataloged"
            package_clip = (packaged if library == "ual1" else extras).get(item["name"])
            if package_clip and base["source_status"] == "verified" and (
                    package_clip["channels_sha256"] == base["channels_sha256"]):
                base["state"] = item["state"] = "packaged"
            item["planner"] = item["restriction"] or "unvalidated"
            index["entries"].append(item)
    return index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("inventory", "mapping", "out"):
        parser.add_argument("--" + name, type=Path, required=True)
    default = ROOT / "LOW_POLY_LIBRARIES"
    if not default.is_dir():
        default = ROOT.parents[1] / "LOW-POLY" / "LOW_POLY_LIBRARIES"
    parser.add_argument("--library-dir", type=Path, default=os.environ.get("LOW_POLY_LIBRARY_DIR") or default)
    args = parser.parse_args()
    output = args.out.resolve()
    if output.suffix != ".json" or output.is_relative_to(args.library_dir.resolve()):
        parser.error("Use um arquivo .json de saída fora da biblioteca de origem.")
    index = build(args.inventory, args.mapping, args.library_dir)
    args.out.write_text(json.dumps(index, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    entries = index["entries"]
    print(len(entries), "entradas,", len(index["technical"]), "técnicas,",
          sum(e["state"] == "packaged" for e in entries), "empacotadas")
    for name, variants in index["sources"].items():
        for variant, info in variants.items():
            print(name, variant, info["status"], info["sha256"])
    print("package", index["package"]["status"], index["package"]["sha256"])
    print("pilot", index["pilot"]["status"], index["pilot"].get("sha256"))
    for entry in entries + index["technical"]:
        for variant in entry["variants"].values():
            if variant["source_status"] != "verified":
                print(variant["id"], variant["source_status"])


if __name__ == "__main__":
    main()
