#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
python=${LOW_POLY_PYTHON:-"$root/.venv/bin/python"}

if ! command -v "$python" >/dev/null 2>&1; then
    printf '%s\n' 'Python do LOW POLY DIRECTOR não encontrado. Crie .venv, instale requirements.txt ou configure LOW_POLY_PYTHON.' >&2
    exit 1
fi

if ! "$python" -c 'import sys; sys.version_info >= (3, 11) or sys.exit(1); import mcp, pydantic, PIL, dotenv' >/dev/null 2>&1; then
    printf '%s\n' 'Use Python 3.11 ou superior e instale requirements.txt no Python escolhido.' >&2
    exit 1
fi

exec "$python" "$root/server.py" "$@"
