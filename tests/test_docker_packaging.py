"""Keep the Docker runtime's explicit copy list in sync with the MCP server."""
import ast
from pathlib import Path
import shlex


ROOT = Path(__file__).resolve().parents[1]


def test_local_server_modules_reach_docker_runtime():
    # Include function-local imports and follow dependencies at the project root.
    local = {path.stem: path for path in ROOT.glob("*.py")}
    todo, required = ["server"], set()
    while todo:
        name = todo.pop()
        if name not in local or local[name].name in required:
            continue
        required.add(local[name].name)
        for node in ast.walk(ast.parse(local[name].read_text(encoding="utf-8"))):
            if isinstance(node, ast.Import):
                todo.extend(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                todo.append(node.module.split(".")[0])

    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    runtime = dockerfile.rsplit("\nFROM ", 1)[-1].replace("\\\n", " ")
    copied = set()
    for line in runtime.splitlines():
        if line.startswith("COPY ") and "--from=" not in line:
            _, *sources, destination = shlex.split(line)
            if destination in (".", "./", "/app", "/app/"):
                copied.update(sources)
    rules = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    allowed = {rule[1:] for rule in rules if rule.startswith("!")}
    assert not required - copied, f"Missing from Dockerfile COPY: {sorted(required - copied)}"
    assert not required - allowed, f"Missing from .dockerignore: {sorted(required - allowed)}"
