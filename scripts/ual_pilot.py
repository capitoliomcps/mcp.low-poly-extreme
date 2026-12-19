"""Local CC0 subset. Pin the approval, source, bodies and clip list together."""
from hashlib import sha256
import json
from pathlib import Path


def pilot_manifest(assets: Path) -> dict:
    data = (assets / "ual-pilot.json").read_bytes()
    if sha256(data).hexdigest() != "f5652c8a78605836280828d2ebd036b799ee1fa3598a4debdef5ba210681b521":
        raise ValueError("ual2: manifesto ou autorização de distribuição local divergente")
    return json.loads(data)


def read_pilot(assets: Path) -> bytes:
    manifest = pilot_manifest(assets)
    data = (assets / manifest["file"]).read_bytes()
    if sha256(data).hexdigest() != manifest["sha256"]:
        raise ValueError("ual2: SHA-256 divergente no pacote do piloto")
    return data


def verified_pilot(assets: Path, catalog: dict) -> dict:
    """Keep structural planning and scene loading on the same authorized subset."""
    manifest = pilot_manifest(assets)
    package = catalog.get("pilot", {})
    if (package.get("status") != "verified" or package.get("expected_sha256") != manifest["sha256"]
            or (assets / manifest["file"]).is_symlink()):
        raise ValueError("ual2: pacote indisponível no catálogo local.")
    read_pilot(assets)
    return manifest
