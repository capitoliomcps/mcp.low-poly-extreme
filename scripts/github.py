"""GitHub publishing with a runtime token supplied by Docker Compose."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def api(path, token, payload=None):
    request = Request("https://api.github.com/" + path, headers={
        "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
    }, data=json.dumps(payload).encode() if payload is not None else None)
    try:
        with urlopen(request, timeout=30) as response:
            return json.load(response)
    except HTTPError as error:
        raise RuntimeError(f"GitHub respondeu HTTP {error.code}. Confira o repositório e as permissões do token.") from None
    except URLError:
        raise RuntimeError("A conexão ao GitHub falhou. Confira a rede e tente novamente.") from None


def git(*args, env=None):
    process = subprocess.run(["git", "-c", "safe.directory=/repo", "-c", "credential.helper=", *args],
                             capture_output=True, text=True, env=env)
    if process.returncode:
        # Credentials never appear in command arguments or in the remote URL.
        raise RuntimeError("O Git recusou a operação. Confira a branch, a tag e o estado do repositório.")
    return process.stdout.strip()


def main():
    parser = argparse.ArgumentParser(description="Publicação do LOW POLY DIRECTOR pelo .env do Docker.")
    parser.add_argument("action", choices=["status", "push", "release"], nargs="?", default="status")
    parser.add_argument("--branch", default="main")
    parser.add_argument("--tag")
    parser.add_argument("--notes", type=Path)
    args = parser.parse_args()
    repo = os.environ.get("GITHUB_REPOSITORY", "capitoliomcps/mcp.low-poly-extreme")
    token = os.environ.get("GH_TOKEN")
    if not token:
        raise RuntimeError("Preencha GITHUB_TOKEN no .env compartilhado usado pelo Docker.")
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise RuntimeError("Use proprietário/repositório em LOW_POLY_GITHUB_REPOSITORY.")
    remote = api("repos/" + repo, token)
    if args.action == "status":
        print(json.dumps({"repository": remote["full_name"], "url": remote["html_url"],
                          "can_push": remote.get("permissions", {}).get("push", False)}, ensure_ascii=False))
        return
    if not remote.get("permissions", {}).get("push"):
        raise RuntimeError("O token precisa de permissão de escrita neste repositório.")
    if not args.tag or not re.fullmatch(r"v\d+\.\d+\.\d+", args.tag):
        raise RuntimeError("Indique uma versão como --tag v0.2.0.")
    git("check-ref-format", "--branch", args.branch)
    head = git("rev-parse", args.branch)
    if git("rev-list", "-n", "1", args.tag) != head:
        raise RuntimeError("A tag precisa apontar para o commit da branch publicada.")
    if args.action == "push":
        if git("status", "--porcelain"):
            raise RuntimeError("Grave um commit com as alterações antes de publicar.")
        with tempfile.TemporaryDirectory(prefix="low-poly-git-") as temporary:
            askpass = Path(temporary) / "askpass"
            askpass.write_text(
                '#!/bin/sh\ncase "$1" in\n*Username*) printf "%s" "x-access-token" ;;\n'
                '*) printf "%s" "$GH_TOKEN" ;;\nesac\n'
            )
            askpass.chmod(0o700)
            env = {**os.environ, "GIT_ASKPASS": str(askpass), "GIT_TERMINAL_PROMPT": "0"}
            git("push", "--atomic", "https://github.com/" + repo + ".git",
                f"refs/heads/{args.branch}:refs/heads/{args.branch}", f"refs/tags/{args.tag}:refs/tags/{args.tag}", env=env)
        print(json.dumps({"repository": repo, "branch": args.branch, "tag": args.tag, "commit": head}))
    else:
        if not args.notes or not args.notes.is_file():
            raise RuntimeError("Indique as notas de versão com --notes ARQUIVO.")
        published = api("repos/" + repo + "/releases", token, {
            "tag_name": args.tag, "name": "LOW POLY DIRECTOR " + args.tag,
            "body": args.notes.read_text(encoding="utf-8"), "draft": False, "prerelease": False,
        })
        print(json.dumps({"release": published["html_url"], "tag": published["tag_name"]}))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
