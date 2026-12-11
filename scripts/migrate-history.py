"""Validate or create a compact copy of one legacy project."""

import argparse
from dataclasses import asdict
import json
from pathlib import Path
import re
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from revision_store import LEGACY_DERIVED_PREFIXES, RevisionStore, RevisionStoreError


def convert(source: Path, destination: Path, *, dry_run: bool) -> dict:
    if not source.is_dir() or source.is_symlink():
        raise ValueError("A origem deve ser uma pasta de projeto sem vínculos simbólicos.")
    source = source.resolve()
    destination = destination.parent.resolve() / destination.name
    if destination.exists() or destination.is_symlink() or destination.is_relative_to(source):
        raise ValueError("Escolha uma pasta nova fora da origem, sem vínculos simbólicos.")
    if source.name != destination.name:
        raise ValueError("Use o mesmo nome de projeto na pasta de destino.")
    if (source / ".history").exists():
        raise ValueError("A origem já usa o histórico compacto. Copie o projeto inteiro com o MCP fechado.")
    skipped = []

    with tempfile.TemporaryDirectory(prefix=".migrando-", dir=None if dry_run else destination.parent) as workspace:
        staged = Path(workspace) / "project"
        store = RevisionStore(staged / ".history")
        report = store.import_project(source, destination.name,
                                      derived_prefixes=(*LEGACY_DERIVED_PREFIXES, "chat-preview/", "jobs/"))
        scenes = store.scenes(destination.name)
        checks = {scene: asdict(store.verify(destination.name, scene)) for scene in scenes}
        ok = bool(scenes) and not (report.conflicts or report.errors) and all(item["ok"] for item in checks.values())
        stats = store.stats()
        public_files = [Path(scene, name) for scene in scenes for name in ("camera-cards.json", "trajectories.json")]
        references = source / "references"
        if references.is_dir() and not references.is_symlink():
            public_files.extend(Path("references", entry.name, name) for entry in references.iterdir()
                                if re.fullmatch(r"[a-f0-9]{32}", entry.name) for name in ("metadata.json", "image"))
        for relative in public_files:
            file = source / relative
            if file != file.resolve():
                skipped.append(relative.as_posix())
            elif file.is_file() and ok and not dry_run:
                target = staged / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(file, target)
        if ok and not dry_run:
            for scene in scenes:
                (staged / scene).mkdir(exist_ok=True)
            destination.mkdir()
            try:
                staged.rename(destination)
            except OSError:
                destination.rmdir()
                raise
        return {"ok": ok, "dry_run": dry_run, "stats": stats, "import": asdict(report), "verify": checks,
                "skipped_links": skipped}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Pasta original do projeto.")
    parser.add_argument("destination", type=Path, help="Pasta nova em outro workspace. O nome final é o slug do projeto.")
    parser.add_argument("--dry-run", action="store_true", help="Verifica uma conversão temporária sem criar o destino.")
    args = parser.parse_args()
    try:
        result = convert(args.source, args.destination, dry_run=args.dry_run)
    except (OSError, RevisionStoreError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
