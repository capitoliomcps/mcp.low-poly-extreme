"""Prepare the official Linux tunnel-client Docker context; credentials remain runtime-only."""

import argparse
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import stat
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4
import zipfile


API="https://api.github.com/repos/openai/tunnel-client/releases/"
MAX_ARCHIVE=128*1024*1024
MAX_BINARY=256*1024*1024
DOCKERFILE='''FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY tunnel-client /usr/local/bin/tunnel-client
USER nobody
ENTRYPOINT ["/usr/local/bin/tunnel-client"]
'''
DOCKERIGNORE="*\n!Dockerfile\n!tunnel-client\n"
CONTEXT_FILES={"tunnel-client","Dockerfile",".dockerignore","installed.json"}


def architecture(value=None):
    value=(value or platform.machine()).lower()
    if value in {"arm64","aarch64"}:return "arm64"
    if value in {"amd64","x86_64"}:return "amd64"
    raise ValueError("Arquitetura não suportada. Informe --arch arm64 ou --arch amd64 para o Docker Linux de destino.")


def fetch_url(url,limit,timeout):
    request=Request(url,headers={"User-Agent":"low-poly-tunnel-setup","Accept":"application/vnd.github+json" if url.startswith(API) else "application/octet-stream"})
    try:
        with urlopen(request,timeout=timeout) as response:
            content=bytearray()
            while block:=response.read(min(1024*1024,limit+1-len(content))):
                content.extend(block)
                if len(content)>limit:raise ValueError("O download oficial ultrapassou o limite de tamanho esperado.")
            return bytes(content)
    except HTTPError as error:
        raise RuntimeError(f"O GitHub respondeu HTTP {error.code}. Tente novamente explicitamente quando a conexão ou o limite da API estiver disponível.") from None
    except (URLError,TimeoutError,OSError):
        raise RuntimeError("Não foi possível baixar o cliente oficial no prazo. Nenhum segredo é necessário para esse download; tente novamente explicitamente.") from None


def release_asset(release,arch,requested="latest"):
    tag=release.get("tag_name")
    if not isinstance(tag,str) or not re.fullmatch(r"v\d+\.\d+\.\d+",tag):
        raise ValueError("A API não informou uma versão estável reconhecida do tunnel-client.")
    if release.get("draft") or release.get("prerelease"):
        raise ValueError("Use uma release estável e publicada do tunnel-client.")
    if requested!="latest" and tag!=requested:
        raise ValueError("A API devolveu outra versão do tunnel-client.")
    name=f"tunnel-client-{tag}-linux-{arch}.zip"
    candidates=[asset for asset in release.get("assets",[]) if asset.get("name")==name]
    if len(candidates)!=1:
        raise ValueError("A release não contém exatamente um ZIP Linux para a arquitetura escolhida.")
    asset=candidates[0]
    digest=asset.get("digest")
    if not isinstance(digest,str) or not re.fullmatch(r"sha256:[0-9a-f]{64}",digest):
        raise ValueError("A API não forneceu SHA-256 do arquivo oficial. A instalação foi recusada sem checksum verificável.")
    url=asset.get("browser_download_url")
    expected=f"https://github.com/openai/tunnel-client/releases/download/{tag}/{name}"
    if url!=expected:
        raise ValueError("O endereço do ZIP não corresponde à release oficial esperada.")
    return tag,name,digest,url


def verify_binary(binary,arch):
    machine=183 if arch=="arm64" else 62
    if (len(binary)<20 or binary[:4]!=b"\x7fELF" or binary[4:6]!=bytes([2,1])
            or int.from_bytes(binary[18:20],"little")!=machine):
        raise ValueError("O arquivo não é um executável Linux de 64 bits para a arquitetura escolhida.")


def binary_from_zip(archive,arch):
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
            candidates=[]
            for item in zipped.infolist():
                path=PurePosixPath(item.filename)
                mode=(item.external_attr>>16)&0xffff
                kind=stat.S_IFMT(mode)
                if (path.is_absolute() or ".." in path.parts or "\\" in item.filename
                        or kind not in {0,stat.S_IFREG,stat.S_IFDIR}):
                    raise ValueError("O ZIP contém caminhos ou vínculos não permitidos.")
                if item.filename=="tunnel-client":candidates.append(item)
            if len(candidates)!=1:
                raise ValueError("O ZIP precisa conter um único arquivo regular chamado tunnel-client na raiz.")
            item=candidates[0]
            kind=stat.S_IFMT((item.external_attr>>16)&0xffff)
            if item.is_dir() or kind not in {0,stat.S_IFREG} or not 20<=item.file_size<=MAX_BINARY or item.flag_bits&1:
                raise ValueError("O executável no ZIP tem formato ou tamanho inválido.")
            with zipped.open(item) as stream:
                binary=stream.read(MAX_BINARY+1)
            if len(binary)!=item.file_size or len(binary)>MAX_BINARY:
                raise ValueError("O executável extraído não tem o tamanho declarado.")
    except (zipfile.BadZipFile,RuntimeError,NotImplementedError):
        raise ValueError("O arquivo oficial não pôde ser lido como ZIP íntegro.") from None
    verify_binary(binary,arch)
    return binary


def publish_context(destination,binary,metadata):
    destination=Path(destination).expanduser().absolute()
    if destination.is_symlink():raise ValueError("A pasta do cliente não pode ser um vínculo simbólico.")
    destination=destination.resolve()
    destination.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".tunnel-setup-",dir=destination.parent) as temporary:
        stage=Path(temporary)/"context";stage.mkdir()
        (stage/"tunnel-client").write_bytes(binary);(stage/"tunnel-client").chmod(0o755)
        (stage/"Dockerfile").write_text(DOCKERFILE)
        (stage/".dockerignore").write_text(DOCKERIGNORE)
        (stage/"installed.json").write_text(json.dumps(metadata,indent=2)+"\n")
        descriptor=os.open(destination.parent,os.O_RDONLY|os.O_DIRECTORY)
        try:
            fcntl.flock(descriptor,fcntl.LOCK_EX)
            if destination.exists():
                if not destination.is_dir() or any(file.name not in CONTEXT_FILES or file.is_symlink() or not file.is_file() for file in destination.iterdir()):
                    raise ValueError("A pasta de destino contém arquivos não reconhecidos. Escolha outro --output para preservar esses arquivos.")
            backup=destination.parent/(".tunnel-previous-"+uuid4().hex)
            if destination.exists():destination.rename(backup)
            try:
                stage.rename(destination)
            except OSError:
                if backup.exists():backup.rename(destination)
                raise
            if backup.exists():shutil.rmtree(backup)
        finally:
            os.close(descriptor)


def prepare_runtime(destination,arch=None,version="latest",fetch=fetch_url):
    arch=architecture(arch)
    if version!="latest":
        version=version if version.startswith("v") else "v"+version
        if not re.fullmatch(r"v\d+\.\d+\.\d+",version):raise ValueError("Use --version latest ou uma versão como v0.0.21.")
    api=API+("latest" if version=="latest" else "tags/"+version)
    release=json.loads(fetch(api,2*1024*1024,30))
    tag,name,digest,url=release_asset(release,arch,version)
    archive=fetch(url,MAX_ARCHIVE,60)
    if hashlib.sha256(archive).hexdigest()!=digest.removeprefix("sha256:"):
        raise ValueError("O SHA-256 do download difere do informado pela API. A instalação anterior foi preservada.")
    binary=binary_from_zip(archive,arch)
    metadata={"version":tag,"asset":name,"sha256":digest,"verified":True,"architecture":arch,
              "binary_sha256":"sha256:"+hashlib.sha256(binary).hexdigest(),"source":api}
    destination=Path(destination).expanduser().absolute()
    reused=False
    if destination.is_dir() and not destination.is_symlink():
        existing=destination/"tunnel-client"
        if existing.is_file() and not existing.is_symlink():
            try:
                previous=json.loads((destination/"installed.json").read_text())
                reused=(previous.get("version")==tag and previous.get("asset")==name and previous.get("sha256")==digest
                        and previous.get("verified") is True and hashlib.sha256(existing.read_bytes()).digest()==hashlib.sha256(binary).digest())
                if reused and previous==metadata and check_runtime(destination)["verified"]:
                    return {**metadata,"output":str(destination.resolve()),"reused_verified_binary":True}
            except (OSError,ValueError,TypeError):
                pass
    publish_context(destination,binary,metadata)
    return {**metadata,"output":str(destination.resolve()),"reused_verified_binary":reused}


def check_runtime(destination):
    destination=Path(destination).expanduser().absolute()
    if destination.is_symlink():raise ValueError("A pasta do cliente não pode ser um vínculo simbólico.")
    if any(file.name not in CONTEXT_FILES for file in destination.iterdir()):
        raise ValueError("A pasta de destino contém arquivos não reconhecidos.")
    for name in CONTEXT_FILES:
        if (destination/name).is_symlink():raise ValueError("O contexto do cliente não aceita vínculos simbólicos.")
    metadata=json.loads((destination/"installed.json").read_text())
    binary=(destination/"tunnel-client").read_bytes()
    arch=metadata.get("architecture") or ("arm64" if metadata.get("asset","").endswith("linux-arm64.zip") else "amd64")
    verify_binary(binary,architecture(arch))
    digest="sha256:"+hashlib.sha256(binary).hexdigest()
    matches=metadata.get("binary_sha256")==digest
    context=(destination/"Dockerfile").read_text()==DOCKERFILE and (destination/".dockerignore").read_text()==DOCKERIGNORE
    release_record=(isinstance(metadata.get("sha256"),str) and re.fullmatch(r"sha256:[0-9a-f]{64}",metadata["sha256"]) is not None)
    return {"version":metadata.get("version"),"asset":metadata.get("asset"),"archive_sha256":metadata.get("sha256"),
            "binary_sha256":digest,"binary_checksum_recorded":bool(metadata.get("binary_sha256")),
            "verified":metadata.get("verified") is True and matches and context and release_record,"output":str(destination.resolve())}


def main(args=None):
    parser=argparse.ArgumentParser(description="Baixar e verificar o tunnel-client oficial para Docker Linux, sem acessar credenciais.")
    parser.add_argument("--arch",choices=["arm64","amd64"])
    parser.add_argument("--version",default="latest")
    parser.add_argument("--output",type=Path,default=Path(__file__).resolve().parents[1]/".docker-work"/"tunnel-runtime")
    parser.add_argument("--check",action="store_true",help="Conferir os arquivos existentes sem acessar rede ou .env.")
    options=parser.parse_args(args)
    try:
        report=check_runtime(options.output) if options.check else prepare_runtime(options.output,options.arch,options.version)
        print(json.dumps(report,ensure_ascii=False))
        return 0 if report.get("verified") else 1
    except (OSError,ValueError,KeyError,TypeError,RuntimeError) as error:
        print(str(error),file=sys.stderr)
        return 1


if __name__=="__main__":sys.exit(main())
