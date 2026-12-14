"""Run the private HTTP motor or its tunnel on the host using the existing .env."""
import argparse
import json
import os
from pathlib import Path
import sys

from dotenv import dotenv_values


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("service", choices=["http", "tunnel"])
    parser.add_argument("--env-file", type=Path, required=True)
    parser.add_argument("--tunnel-client", type=Path)
    args = parser.parse_args()
    config = dotenv_values(args.env_file)
    token = config.get("LOW_POLY_HTTP_TOKEN")
    if not token:
        parser.error("Preencha LOW_POLY_HTTP_TOKEN no .env.")
    port = int(config.get("LOW_POLY_HTTP_PORT") or 57883)
    endpoint = f"http://127.0.0.1:{port}"
    env = dict(os.environ)
    if args.service == "http":
        env.update(LOW_POLY_HTTP_HOST="127.0.0.1", LOW_POLY_HTTP_PORT=str(port),
                   LOW_POLY_HTTP_TOKEN=token, LOW_POLY_MODELING_CLIENT="openai",
                   LOW_POLY_HTTP_PUBLIC_URL=config.get("LOW_POLY_HTTP_PUBLIC_URL") or endpoint,
                   LOW_POLY_WORKSPACE_DIR=config.get("LOW_POLY_OUTPUT_DIR") or str(root / "output"))
        # Remote directory browsing is limited to the configured project roots.
        project_root = config.get("LOW_POLY_PROJECTS_DIR")
        env["LOW_POLY_PROJECT_ROOTS"] = json.dumps([project_root] if project_root else [])
        for key in ("LOW_POLY_FINDER", "LOW_POLY_FINDER_LABEL", "LOW_POLY_PROJECT_ROOTS", "LOW_POLY_RENDER_TIMEOUT_SECONDS", "LOW_POLY_CHROMIUM_PATH",
                    "LOW_POLY_FFMPEG", "LOW_POLY_NODE", "LOW_POLY_UPDATE_CHECK"):
            if config.get(key):
                env[key] = config[key]
        command = [sys.executable, str(root / "chat_http.py")]
    else:
        if not args.tunnel_client or not config.get("CONTROL_PLANE_API_KEY") or not config.get("LOW_POLY_TUNNEL_ID"):
            parser.error("Confira --tunnel-client, CONTROL_PLANE_API_KEY e LOW_POLY_TUNNEL_ID.")
        env.update(CONTROL_PLANE_API_KEY=config["CONTROL_PLANE_API_KEY"],
                   CONTROL_PLANE_TUNNEL_ID=config["LOW_POLY_TUNNEL_ID"], MCP_SERVER_URL=endpoint + "/mcp",
                   MCP_EXTRA_HEADERS="Authorization: Bearer " + token, MCP_OAUTH_DISCOVERY="disabled",
                   HEALTH_LISTEN_ADDR="127.0.0.1:57884", MCP_STARTUP_WAIT_TIMEOUT="60s")
        command = [str(args.tunnel_client.resolve()), "run"]
    os.execve(command[0], command, env)


if __name__ == "__main__":
    main()
