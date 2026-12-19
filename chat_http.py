"""Optional authenticated HTTP transport for Chat clients; the existing stdio entry point is unchanged."""

from dataclasses import dataclass, field
import hmac
import os
import re
import sys
from typing import Mapping
from urllib.parse import parse_qsl, urlsplit

from mcp.server.transport_security import TransportSecuritySettings
from starlette.responses import PlainTextResponse, Response
from starlette.routing import Route
import uvicorn

import server
from take_plan import http_connection
from take_rehearsal import principal
from take_commit import principal as writer
from chat_media import get_artifact, read_artifact


_TOKEN = re.compile(r"[A-Za-z0-9._~+/-]+={0,2}")
_DOWNLOAD = re.compile(r"/files/(?P<project>[a-z0-9][a-z0-9_-]{0,47})/(?P<scene_id>[a-z0-9][a-z0-9_-]{0,47})/"
                       r"(?P<revision>[0-9a-f]{12})/(?P<artifact_id>[a-z0-9][a-z0-9-]{0,79})")
_DEFAULT_HOSTS = ("localhost", "localhost:*", "127.0.0.1", "127.0.0.1:*", "[::1]", "[::1]:*", "chat-http:8000")


@dataclass(frozen=True)
class HTTPSettings:
    token: str = field(repr=False)
    host: str = "127.0.0.1"
    port: int = 8000
    allowed_hosts: tuple[str, ...] = _DEFAULT_HOSTS
    allowed_origins: tuple[str, ...] = ()


def _authority(value: str) -> bool:
    try:
        parsed = urlsplit("http://" + value)
        port = parsed.port
        return bool(parsed.hostname and not parsed.username and not parsed.password and not parsed.path
                    and not parsed.query and not parsed.fragment and parsed.netloc == value
                    and not any(character.isspace() for character in value)
                    and not any(character in value for character in ("*", "\\", ",", "@"))
                    and (port is None or 1 <= port <= 65535))
    except ValueError:
        return False


def _origin(value: str) -> bool:
    try:
        parsed = urlsplit(value)
        return parsed.scheme in {"http", "https"} and _authority(parsed.netloc) and not parsed.path and not parsed.query and not parsed.fragment
    except ValueError:
        return False


def load_settings(environ: Mapping[str, str] | None = None) -> HTTPSettings:
    env = os.environ if environ is None else environ
    token = env.get("LOW_POLY_HTTP_TOKEN", "")
    if len(token) < 32 or not _TOKEN.fullmatch(token):
        raise ValueError("Preencha LOW_POLY_HTTP_TOKEN no .env do Docker com um token Bearer de pelo menos 32 caracteres.")
    host = env.get("LOW_POLY_HTTP_HOST", "127.0.0.1")
    if not host or not re.fullmatch(r"[A-Za-z0-9.:-]+", host):
        raise ValueError("Confira LOW_POLY_HTTP_HOST no .env do Docker.")
    try:
        raw_port = env.get("LOW_POLY_HTTP_PORT", "8000")
        if not raw_port.isdecimal():
            raise ValueError
        port = int(raw_port)
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError:
        raise ValueError("Use LOW_POLY_HTTP_PORT entre 1 e 65535 no .env do Docker.") from None
    hosts = tuple(value.strip().lower() for value in env.get("LOW_POLY_HTTP_ALLOWED_HOSTS", ",".join(_DEFAULT_HOSTS)).split(",") if value.strip())
    if not hosts or any(not _authority(value[:-2] + ":1" if value.endswith(":*") else value) for value in hosts):
        raise ValueError("LOW_POLY_HTTP_ALLOWED_HOSTS exige hosts explícitos, com porta exata ou :*; não use um host curinga.")
    origins = tuple(value.strip() for value in env.get("LOW_POLY_HTTP_ALLOWED_ORIGINS", "").split(",") if value.strip())
    if any(not _origin(value) for value in origins):
        raise ValueError("LOW_POLY_HTTP_ALLOWED_ORIGINS exige origens HTTP/HTTPS exatas, sem caminhos nem curingas.")
    return HTTPSettings(token=token, host=host, port=port, allowed_hosts=hosts, allowed_origins=origins)


class ConnectionScope:
    """Keep discovery and planning tied to the same registry, including filtered deployments."""

    def __init__(self, app, connection, owner, writer_id):
        self.writer_id = writer_id
        self.owner = owner
        self.app, self.connection = app, connection

    async def __call__(self, scope, receive, send):
        token = http_connection.set(self.connection)
        user = principal.set(self.owner)
        author = writer.set(self.writer_id)
        try:
            await self.app(scope, receive, send)
        finally:
            writer.reset(author)
            principal.reset(user)
            http_connection.reset(token)


class BearerGuard:
    """Authenticate before reading a request body; never log credentials or attacker-controlled headers."""

    def __init__(self, app, settings: HTTPSettings):
        self.app = app
        self.settings = settings
        self.expected = settings.token.encode("ascii")

    def signed_download(self, scope) -> bool:
        if scope.get("method") not in {"GET", "HEAD"}:
            return False
        match = _DOWNLOAD.fullmatch(scope.get("path", ""))
        if match is None:
            return False
        try:
            query = parse_qsl(scope.get("query_string", b"").decode("ascii"), keep_blank_values=True, strict_parsing=True)
            if len(query) != 2 or {key for key, _ in query} != {"expires", "sig"}:
                return False
            fields = dict(query)
            if not re.fullmatch(r"[0-9]{1,12}", fields["expires"]):
                return False
            from download_links import verify_download
            return verify_download(self.settings.token, match.groupdict(), fields["expires"], fields["sig"])
        except (ValueError, UnicodeError, ImportError):
            return False

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        raw = scope.get("headers", [])
        values = lambda key: [value for name, value in raw if name.lower() == key]
        authorizations = values(b"authorization")
        supplied = b""
        if len(authorizations) == 1:
            scheme, separator, credential = authorizations[0].partition(b" ")
            if separator and scheme.lower() == b"bearer":
                supplied = credential
        authenticated = hmac.compare_digest(supplied, self.expected)
        if not authenticated and not self.signed_download(scope):
            await PlainTextResponse("Não autorizado.", status_code=401,
                                    headers={"WWW-Authenticate": 'Bearer realm="low-poly-director"', "Cache-Control": "no-store"})(scope, receive, send)
            return
        try:
            hosts = values(b"host")
            host = hosts[0].decode("ascii").lower() if len(hosts) == 1 else ""
            host_ok = _authority(host) and any(host == allowed or (allowed.endswith(":*") and host.startswith(allowed[:-1]))
                                               for allowed in self.settings.allowed_hosts)
            origins = values(b"origin")
            origin_ok = not origins or (len(origins) == 1 and origins[0].decode("ascii") in self.settings.allowed_origins)
        except UnicodeError:
            host_ok = origin_ok = False
        if not host_ok or not origin_ok:
            # SDK's validator logs rejected header values; reject generically before it sees them.
            await PlainTextResponse("Origem ou host não autorizado.", status_code=403 if host_ok else 421,
                                    headers={"Cache-Control": "no-store"})(scope, receive, send)
            return
        await self.app(scope, receive, send)


async def _download(request):
    match = _DOWNLOAD.fullmatch(request.url.path)
    if match is None:
        return PlainTextResponse("Arquivo indisponível.", status_code=404)
    fields = match.groupdict()
    try:
        revision = server.revision_path(fields["project"], fields["scene_id"], fields["revision"])
        stored = server.stored_artifacts(revision)
        entry = get_artifact(revision, fields["artifact_id"], stored)
        contents = b"" if request.method == "HEAD" else read_artifact(revision, fields["artifact_id"], stored)
        # Names come from a fixed artifact allowlist, never from query strings or arbitrary paths.
        name = re.sub(r"[^A-Za-z0-9._-]", "_", entry["name"])
        return Response(contents, media_type=entry["mimeType"], headers={
            "Content-Disposition": f'attachment; filename="{name}"',
            "Content-Length": str(entry["size"] if request.method == "HEAD" else len(contents)),
            "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        })
    except (ValueError, FileNotFoundError):
        return PlainTextResponse("Arquivo indisponível.", status_code=404, headers={"Cache-Control": "no-store"})


def create_app(settings: HTTPSettings | None = None, *, connection=None):
    connection = connection or server.mcp
    settings = settings or load_settings()
    # Validate explicit objects as well: callers cannot accidentally create an anonymous/broad-host app.
    settings = load_settings({"LOW_POLY_HTTP_TOKEN": settings.token, "LOW_POLY_HTTP_HOST": settings.host,
                              "LOW_POLY_HTTP_PORT": str(settings.port), "LOW_POLY_HTTP_ALLOWED_HOSTS": ",".join(settings.allowed_hosts),
                              "LOW_POLY_HTTP_ALLOWED_ORIGINS": ",".join(settings.allowed_origins)})
    app = connection.streamable_http_app(json_response=True, stateless_http=True, host=settings.host,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=True,
            allowed_hosts=list(settings.allowed_hosts), allowed_origins=list(settings.allowed_origins)))
    app.router.routes.append(Route("/files/{project}/{scene_id}/{revision}/{artifact_id}", _download, methods=["GET", "HEAD"]))
    # One authenticated principal per HTTP deployment. No client-supplied user ID.
    writer_id = hmac.digest(settings.token.encode("ascii"), b"low-poly/take-writer/1", "sha256").hex()
    app.add_middleware(ConnectionScope, connection=connection, owner=object(), writer_id=writer_id)
    app.add_middleware(BearerGuard, settings=settings)
    return app


def main():
    settings = load_settings()
    result = server.update_checker.check()
    server.mcp._lowlevel_server.instructions = server.startup_notice(result) + "\n" + (server.mcp.instructions or "")
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, access_log=False,
                proxy_headers=False, server_header=False, log_config=None)


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
