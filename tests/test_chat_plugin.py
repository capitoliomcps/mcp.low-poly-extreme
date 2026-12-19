"""Desktop package stays portable and its installer delegates narrowly to the plugin CLI."""

import importlib.util
import json
import os
from pathlib import Path
import sys
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT=Path(__file__).resolve().parents[1]
PLUGIN=ROOT/"plugins"/"low-poly-chat"


def module(name,path):
    spec=importlib.util.spec_from_file_location(name,path)
    value=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


launcher=module("lowpoly_chat_launcher",PLUGIN/"launch.py")
installer=module("lowpoly_chat_installer",ROOT/"scripts"/"install-chat-plugin.py")


class ChatPluginTests(unittest.TestCase):
    def setUp(self):
        self.folder=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.project=self.folder/"My Low Poly $(must not run)"
        self.project.mkdir()
        for name in ("compose.yaml","server.py","package.json"):
            (self.project/name).write_text("{}")
        (self.project/".agents"/"plugins").mkdir(parents=True)
        (self.project/".agents"/"plugins"/"marketplace.json").write_text("{}")
        self.env=self.folder/"shared credentials.env"
        self.env.write_text("PRIVATE_SENTINEL=not-for-package\n")
        self.docker=self.folder/"docker"
        self.docker.write_text("#!/bin/sh\nexit 0\n");self.docker.chmod(0o700)

    def test_manifests_and_marketplace_have_the_same_portable_local_server(self):
        manifest=json.loads((PLUGIN/"plugin.json").read_text())
        legacy=json.loads((PLUGIN/".codex-plugin"/"plugin.json").read_text())
        portable=json.loads((PLUGIN/"mcp.json").read_text())
        compat=json.loads((PLUGIN/".mcp.json").read_text())
        self.assertEqual(manifest["name"],legacy["name"])
        self.assertEqual(manifest["version"],legacy["version"])
        self.assertTrue(manifest["extensions"]["com.openai"]["requires_local_executor"])
        self.assertTrue(legacy["requires_local_executor"])
        self.assertEqual(portable["mcpServers"],compat["mcpServers"])
        server=portable["mcpServers"]["low-poly-chat"]
        self.assertEqual(server["type"],"stdio")
        self.assertEqual(server["args"],["${PLUGIN_ROOT}/launch.py"])
        self.assertEqual(server["cwd"],"${PLUGIN_ROOT}")
        self.assertNotIn("env",server)
        catalog=json.loads((ROOT/".agents"/"plugins"/"marketplace.json").read_text())
        entry=next(p for p in catalog["plugins"] if p["name"]==manifest["name"])
        self.assertEqual((ROOT/entry["source"]["path"]).resolve(),PLUGIN)
        self.assertTrue((PLUGIN/manifest["extensions"]["com.openai"]["onboardingSkill"]).is_file())
        self.assertEqual({p.name for p in PLUGIN.iterdir()},
                         {"plugin.json","mcp.json",".mcp.json",".codex-plugin","launch.py","skills"})

    def test_onboarding_and_server_share_directing_safeguards(self):
        from direction_method import director_instructions

        manifest=json.loads((PLUGIN/"plugin.json").read_text())
        onboarding=manifest["extensions"]["com.openai"]["onboardingSkill"]
        skill=(PLUGIN/onboarding).read_text(encoding="utf-8")
        for marker in ("subtexto", "assumptions", "list_low_poly_character_motions",
                       "evidência de carga", "get_low_poly_timeline", "save_low_poly_timeline",
                       "expected_version", "guia de geração", "context.film_studies", "ensaio sem rosto", "aprovação artística"):
            with self.subTest(marker=marker):
                self.assertIn(marker, skill)
                self.assertIn(marker, director_instructions())

    def test_launcher_passes_paths_as_argv_without_reading_credentials_or_using_a_shell(self):
        settings=installer.settings_for(self.project,self.env,self.docker)
        with patch.object(Path,"read_text",side_effect=AssertionError("Launcher must not read env content")):
            command=launcher.launch_command(settings)
        self.assertEqual(command,[sys.executable,str(self.project/"server.py")])
        self.assertNotIn("not-for-package",json.dumps(command))

    def test_settings_are_atomic_private_and_not_written_inside_plugin(self):
        settings=installer.settings_for(self.project,self.env,self.docker)
        target=self.folder/"user-config"/"chat.json"
        installer.write_settings(target,settings)
        self.assertEqual(json.loads(target.read_text()),settings)
        self.assertEqual(stat.S_IMODE(target.stat().st_mode),0o600)
        self.assertFalse(list(target.parent.glob(".chat-*")))
        outside=self.folder/"outside";outside.write_text("keep")
        target.unlink();target.symlink_to(outside)
        with self.assertRaises(ValueError):installer.write_settings(target,settings)
        self.assertEqual(outside.read_text(),"keep")

    def test_legacy_settings_use_host_and_do_not_require_docker_or_env(self):
        legacy = {"project_directory": str(self.project), "env_file": str(self.env), "docker": str(self.docker)}
        self.env.unlink()
        self.docker.unlink()
        self.assertEqual(launcher.launch_command(legacy), [sys.executable, str(self.project / "server.py")])
        with self.assertRaises(ValueError):
            launcher.launch_command({**legacy, "project_directory": str(self.folder)})

    def test_installer_uses_supported_cli_and_verifies_only_its_plugin(self):
        calls=[]
        def run(command,**options):
            calls.append(command)
            self.assertEqual(options["cwd"],str(self.project))
            self.assertNotIn("shell",options)
            if command[2:4]==["marketplace","list"]:result={"marketplaces":[]}
            elif command[2:3]==["list"]:
                result={"installed":[{"pluginId":"unrelated@other","installed":True,"enabled":True},
                                     {"pluginId":installer.PLUGIN_ID,"installed":True,"enabled":True}]}
            else:result={}
            return subprocess.CompletedProcess(command,0,json.dumps(result),"")
        with patch.object(installer.subprocess,"run",side_effect=run):
            result=installer.install(self.project,"codex")
        self.assertEqual(calls[1],["codex","plugin","marketplace","add",str(self.project),"--json"])
        self.assertEqual(calls[2],["codex","plugin","add",installer.PLUGIN_ID,"--json"])
        self.assertTrue(result["installed"])
        self.assertFalse(result["chat_mode_verified"])
        self.assertFalse(any("remove" in command or "config" in command for command in calls))

    def test_existing_catalog_from_another_folder_is_not_overwritten(self):
        result={"marketplaces":[{"name":"capitolio-low-poly","root":str(self.folder/"other")} ]}
        with patch.object(installer.subprocess,"run",return_value=subprocess.CompletedProcess([],0,json.dumps(result),"")) as run:
            with self.assertRaisesRegex(ValueError,"outra pasta"):
                installer.install(self.project,"codex")
            self.assertEqual(run.call_count,1)

    def test_check_is_read_only_and_configure_only_does_not_install(self):
        target=self.folder/"chat.json"
        args=["--project-directory",str(self.project),"--env-file",str(self.env),"--docker",str(self.docker),"--config",str(target)]
        with patch.object(installer,"install",side_effect=AssertionError("No plugin mutations expected")):
            self.assertEqual(installer.main([*args,"--check"]),0)
            self.assertFalse(target.exists())
            self.assertEqual(installer.main([*args,"--configure-only"]),0)
            self.assertTrue(target.is_file())
