"""Start the installed LOW POLY engine directly on the user's computer."""
import json
import os
from pathlib import Path
import sys


def config_path():
    return Path(os.environ.get("LOW_POLY_CHAT_CONFIG", Path.home()/".config"/"low-poly-director"/"chat.json"))


def launch_command(settings):
    project = Path(settings["project_directory"]).expanduser().resolve()
    engine = project / "server.py"
    if not engine.is_file():
        raise ValueError("Confira a pasta da instalação do LOW POLY.")
    python = settings.get("python", sys.executable)
    return [python, str(engine)]


def main():
    try:
        settings = json.loads(config_path().read_text(encoding="utf-8"))
        command = launch_command(settings)
        os.environ["LOW_POLY_MODELING_CLIENT"] = "openai"
        os.execv(command[0], command)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"Falha ao iniciar o motor local: {error}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
