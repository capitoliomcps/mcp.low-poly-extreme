"""Short-lived, file-scoped download tickets. The runtime secret never enters URLs."""

import hashlib
import hmac
import re
import time
from urllib.parse import quote, urlencode, urlsplit


def _scope(project, scene_id, revision, artifact_id):
    if not all(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,47}", value) for value in (project, scene_id, artifact_id)):
        raise ValueError("Identificação de download inválida.")
    if not re.fullmatch(r"[0-9a-f]{12}", revision):
        raise ValueError("Revisão de download inválida.")
    return "/".join((project, scene_id, revision, artifact_id))


def _signature(token, scope, expires):
    return hmac.new(token.encode(), f"download/1\n{scope}\n{expires}".encode(), hashlib.sha256).hexdigest()


def sign_download(base_url, token, project, scene_id, revision, artifact_id, *, now=None):
    if not token or len(token) < 32:
        return None
    parsed = urlsplit(base_url)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment or parsed.path not in {"", "/"}
            or parsed.scheme == "http" and parsed.hostname not in {"127.0.0.1", "localhost", "::1"}):
        raise ValueError("Use uma origem HTTPS ou localhost em LOW_POLY_HTTP_PUBLIC_URL.")
    scope = _scope(project, scene_id, revision, artifact_id)
    expires = int(time.time() if now is None else now) + 600
    query = urlencode({"expires": expires, "sig": _signature(token, scope, expires)})
    return base_url.rstrip("/") + "/files/" + scope + "?" + query


def verify_download(token, scope, expires, sig, *, now=None):
    try:
        if not isinstance(token, str) or len(token) < 32 or not isinstance(sig, str) or not re.fullmatch(r"[0-9a-f]{64}", sig):
            return False
        if not isinstance(expires, str) or not re.fullmatch(r"\d{1,12}", expires):
            return False
        deadline = int(expires)
        current = time.time() if now is None else now
        if not current <= deadline <= current + 900:
            return False
        normalized = _scope(**scope)
        return hmac.compare_digest(sig, _signature(token, normalized, deadline))
    except (TypeError, ValueError):
        return False
