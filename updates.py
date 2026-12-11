"""Public, bounded checks of the latest stable GitHub release."""

from datetime import datetime, timezone
import json
import os
import re
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


REPOSITORY = "capitoliomcps/mcp.low-poly-extreme"
QUESTION = "Tem atualização, posso instalar?"


def version_tuple(value: str) -> tuple[int, int, int]:
    if not isinstance(value, str) or not re.fullmatch(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)", value):
        raise ValueError("Versão inválida.")
    return tuple(int(part) for part in value.split("."))


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch_latest_release() -> dict:
    request = Request(
        f"https://api.github.com/repos/{REPOSITORY}/releases/latest",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "low-poly-director-update-check",
                 "X-GitHub-Api-Version": "2022-11-28"},
    )
    with build_opener(NoRedirect).open(request, timeout=3) as response:
        raw = response.read(131073)
    if len(raw) > 131072:
        raise ValueError("Resposta de atualização muito grande.")
    return json.loads(raw)


class UpdateChecker:
    def __init__(self, installed_version: str, fetch=None):
        version_tuple(installed_version)
        self.installed_version = installed_version
        self.fetch = fetch or fetch_latest_release
        self.latest = {"status": "not_checked", "installed_version": installed_version, "update_available": False}
        self._checked = None

    def check(self, force: bool = False) -> dict:
        if os.environ.get("LOW_POLY_UPDATE_CHECK", "1").strip().lower() in {"0", "false", "off"}:
            self.latest = {"status": "disabled", "installed_version": self.installed_version,
                           "update_available": False, "message": "Consulta desativada em LOW_POLY_UPDATE_CHECK."}
            self._checked = None
            return dict(self.latest)
        ttl = 60 if self.latest["status"] == "unavailable" else 900
        if not force and self._checked is not None and time.monotonic() - self._checked < ttl:
            return dict(self.latest)
        result = {"installed_version": self.installed_version, "update_available": False,
                  "repository": f"https://github.com/{REPOSITORY}"}
        try:
            release = self.fetch()
            if not isinstance(release, dict) or release.get("draft") is not False or release.get("prerelease") is not False:
                raise ValueError("A versão disponível precisa ser uma release estável publicada.")
            tag = release["tag_name"]
            if not isinstance(tag, str) or not tag.startswith("v"):
                raise ValueError("Tag de versão inválida.")
            version = tag[1:]
            available = version_tuple(version) > version_tuple(self.installed_version)
            notes = release.get("body")
            notes = "" if notes is None else notes
            if not isinstance(notes, str):
                raise ValueError("Notas de versão inválidas.")
            result.update(
                status="update_available" if available else "up_to_date", update_available=available,
                available_version=version, tag_name=tag,
                html_url=f"https://github.com/{REPOSITORY}/releases/tag/{tag}",
                changes=notes[:12000], question=QUESTION if available else None,
            )
        except (HTTPError, URLError, OSError, ValueError, KeyError, TypeError):
            result.update(status="unavailable", message="Não foi possível consultar o GitHub. Continue usando a versão instalada e tente novamente mais tarde.")
        self._checked = time.monotonic()
        self.latest = {**result, "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        return dict(self.latest)


def startup_notice(result: dict) -> str:
    if result.get("update_available"):
        return (
            f"CONSULTA INICIAL GITHUB: instalada {result['installed_version']}, disponível {result['available_version']}. "
            f"Avise na primeira resposta desta conexão: {QUESTION} "
            "Se a pessoa aceitar, consulte as notas e apresente a atualização dessa versão. "
            "Execute a instalação quando ela for autorizada e confirme o resultado antes de anunciar sucesso. "
            "Se recusar, continue o trabalho na versão instalada."
        )
    if result.get("status") == "up_to_date":
        return "CONSULTA INICIAL GITHUB: a versão instalada acompanha ou supera a última release estável."
    return "CONSULTA INICIAL GITHUB: consulta indisponível ou desativada. Continue o trabalho com a versão instalada."
