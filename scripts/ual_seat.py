"""Read the authorized local UAL1 in-place exit. Never stage the source library."""
from hashlib import sha256
import os
from pathlib import Path
import runpy
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "d1cb4537efa4c06a953ca951e5935062f88c2580ac68e45045592d587bddb43d"
VARIANT = "ual1/Sitting_Exit:in_place:" + SOURCE
LICENSE = "6d01f55c6e4c49a2c9963e147e561945ae2c83958c8ca667d90a6bffdbfac061"
SUBSET = "e6881d1565e268734acdb4fcd1ec54e7a21a63c39a44465476011d7098e81a4a"
BASE = "7c6540c2dd50bd92b07b1510e4052eda4b6c813cd073ddbed5e604c1412acabb"
MODEL = "a4862f4bcdf6471730efc89aaa489cd7d69098361e3568eb320138dc3b296760"


def checked(path, expected):
    try:
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Sitting_Exit: {path.name} ausente ou vínculo inválido. Confira LOW_POLY_LIBRARY_DIR.")
        data = path.read_bytes()
    except OSError:
        raise ValueError(f"Sitting_Exit: {path.name} indisponível.") from None
    if sha256(data).hexdigest() != expected:
        raise ValueError(f"Sitting_Exit: SHA-256 divergente em {path.name}.")
    return data


def read_exit():
    folder = Path(os.environ.get("LOW_POLY_LIBRARY_DIR", ROOT / "LOW_POLY_LIBRARIES"))
    pro = folder / "Universal Animation Library[Pro]"
    checked(pro / "License.txt", LICENSE)
    data = checked(pro / "Unreal-Godot/UAL1.glb", SOURCE)
    checked(ROOT / "web/assets/universal-animation-1.glb", BASE)
    checked(ROOT / "web/assets/universal-mannequin.glb", MODEL)
    select = runpy.run_path(str(ROOT / "scripts/select-universal-motions.py"))["select"]
    subset = select(data, ("Sitting_Exit",))
    if sha256(subset).hexdigest() != SUBSET:
        raise ValueError("Sitting_Exit: SHA-256 divergente na seleção local.")
    return subset


def availability():
    result = dict(clip=VARIANT, sha256=SUBSET, hz=30, samples=32, duration_s=31/30,
                  model="universal_pro", binding="actor.seat_exit", license="CC0-1.0",
                  license_sha256=LICENSE, local_only=True, packaged=False)
    try:
        read_exit()
    except ValueError as error:
        return dict(result, available=False, reason=str(error))
    return dict(result, available=True)


if __name__ == "__main__":
    try:
        sys.stdout.buffer.write(read_exit())
    except ValueError as error:
        sys.exit(str(error))
