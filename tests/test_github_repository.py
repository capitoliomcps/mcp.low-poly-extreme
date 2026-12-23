"""Check publishing defaults without credentials, Docker or a network connection."""

import os
from pathlib import Path
import re
import sys
import unittest
from unittest.mock import patch

from scripts import github


ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = "capitoliomcps/mcp.low-poly-extreme"


class GitHubRepositoryTests(unittest.TestCase):
    def test_example_and_compose_target_extreme(self):
        example = (ROOT / ".env.example").read_text(encoding="utf-8")
        compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^LOW_POLY_GITHUB_REPOSITORY=(.*)$", example, re.M), [REPOSITORY])
        self.assertEqual(
            re.findall(r"^ +GITHUB_REPOSITORY: (.*)$", compose, re.M),
            ["${LOW_POLY_GITHUB_REPOSITORY:-" + REPOSITORY + "}"],
        )

    def test_publisher_default_without_compose(self):
        with (
            patch.dict(os.environ, {"GH_TOKEN": "dummy"}, clear=True),
            patch.object(sys, "argv", ["github.py", "status"]),
            patch.object(github, "api", return_value={"full_name": REPOSITORY, "html_url": ""}) as api,
            patch("builtins.print"),
        ):
            github.main()
        api.assert_called_once_with("repos/" + REPOSITORY, "dummy")
