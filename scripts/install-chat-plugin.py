"""Configure and install the local LOW POLY plugin through the supported Codex plugin commands."""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


PLUGIN_ID="low-poly-chat@capitolio-low-poly"
DEFAULT_CONFIG=Path.home()/".config"/"low-poly-director"/"chat.json"


def settings_for(project,env_file=None,docker=None):
    project=Path(project).expanduser().resolve()
    if not all((project/name).is_file() for name in ("compose.yaml","server.py","package.json",".agents/plugins/marketplace.json")):
        raise ValueError("Escolha a pasta da instalação completa do LOW POLY DIRECTOR.")
    return {"project_directory":str(project),"python":sys.executable}


def write_settings(path,settings):
    path=Path(path).expanduser()
    if path.is_symlink():
        raise ValueError("A configuração do plugin não pode ser um vínculo simbólico.")
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w",encoding="utf-8",prefix=".chat-",dir=path.parent,delete=False) as stream:
        json.dump(settings,stream,indent=2,ensure_ascii=False);stream.write("\n")
        pending=Path(stream.name)
    try:
        pending.chmod(0o600)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def install(project,codex=None):
    codex=codex or shutil.which("codex")
    if not codex:
        raise ValueError("O comando codex não foi encontrado. A configuração ficou pronta; instale pelo diretório de plugins do aplicativo.")
    command=[str(codex),"plugin"]
    options={"cwd":str(project),"capture_output":True,"text":True,"check":True}
    sources=json.loads(subprocess.run([*command,"marketplace","list","--json"],**options).stdout)
    existing=next((entry for entry in sources.get("marketplaces",[]) if entry.get("name")=="capitolio-low-poly"),None)
    if existing:
        if Path(existing["root"]).resolve()!=Path(project).resolve():
            raise ValueError("Já existe um catálogo capitolio-low-poly de outra pasta. Mantenha-o ou remova-o explicitamente antes de trocar a instalação.")
    else:
        subprocess.run([*command,"marketplace","add",str(project),"--json"],**options)
    subprocess.run([*command,"add",PLUGIN_ID,"--json"],**options)
    listed=json.loads(subprocess.run([*command,"list","--json"],**options).stdout)
    plugin=next((entry for entry in listed.get("installed",[]) if entry.get("pluginId")==PLUGIN_ID),None)
    if not plugin or not plugin.get("installed") or not plugin.get("enabled"):
        raise RuntimeError("O cliente não confirmou a instalação e habilitação do plugin.")
    return {"plugin":PLUGIN_ID,"installed":True,"enabled":True,"surface":"local-executor",
            "chat_mode_verified":False,"next":"Abra uma conversa com execução local. Para Chat hospedado, selecione o plugin do túnel."}


def main(args=None):
    parser=argparse.ArgumentParser(description="Instalar LOW POLY — Chat local sem copiar credenciais para o plugin.")
    parser.add_argument("--project-directory",type=Path,default=Path(__file__).resolve().parents[1])
    parser.add_argument("--env-file",type=Path)
    parser.add_argument("--config",type=Path,default=DEFAULT_CONFIG)
    parser.add_argument("--docker")
    parser.add_argument("--codex")
    parser.add_argument("--check",action="store_true",help="Conferir os caminhos sem gravar ou instalar.")
    parser.add_argument("--configure-only",action="store_true",help="Gravar apenas os caminhos, sem alterar o cadastro de plugins.")
    options=parser.parse_args(args)
    try:
        settings=settings_for(options.project_directory,options.env_file,options.docker)
        if options.check:
            print(json.dumps({"configured_paths_valid":True,"config":str(options.config.expanduser()),"plugin":PLUGIN_ID},ensure_ascii=False))
            return 0
        write_settings(options.config,settings)
        result={"configured":True,"config":str(options.config.expanduser()),"plugin":PLUGIN_ID,"chat_mode_verified":False}
        if not options.configure_only:
            result.update(install(Path(settings["project_directory"]),options.codex))
        print(json.dumps(result,ensure_ascii=False))
        return 0
    except subprocess.CalledProcessError:
        print("O cliente recusou o cadastro do plugin. Os caminhos foram configurados; confira o diretório de plugins do aplicativo.",file=sys.stderr)
    except (OSError,ValueError,KeyError,TypeError,RuntimeError) as error:
        print(str(error),file=sys.stderr)
    return 1


if __name__=="__main__":
    sys.exit(main())
