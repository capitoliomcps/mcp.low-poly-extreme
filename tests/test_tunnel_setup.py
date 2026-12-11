"""Official tunnel-client setup verifies artifacts and preserves a working runtime on failure."""

import hashlib
import importlib.util
import io
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import zipfile


ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location("lowpoly_tunnel_setup",ROOT/"scripts"/"setup-chat-tunnel.py")
setup=importlib.util.module_from_spec(spec);spec.loader.exec_module(setup)


def binary(arch="arm64",tail=b"official"):
    value=bytearray(b"\x7fELF"+bytes([2,1])+bytes(26))
    value[18:20]=(183 if arch=="arm64" else 62).to_bytes(2,"little")
    return bytes(value)+tail


def archive(payload=None,name="tunnel-client",mode=stat.S_IFREG|0o755,extras=()):
    stream=io.BytesIO()
    with zipfile.ZipFile(stream,"w",zipfile.ZIP_DEFLATED) as zipped:
        info=zipfile.ZipInfo(name);info.create_system=3;info.external_attr=mode<<16
        zipped.writestr(info,binary() if payload is None else payload)
        for member,data in extras:zipped.writestr(member,data)
    return stream.getvalue()


def release(data,arch="arm64",tag="v0.0.21"):
    name=f"tunnel-client-{tag}-linux-{arch}.zip"
    return {"tag_name":tag,"draft":False,"prerelease":False,"assets":[{
        "name":name,"digest":"sha256:"+hashlib.sha256(data).hexdigest(),
        "browser_download_url":f"https://github.com/openai/tunnel-client/releases/download/{tag}/{name}"}]}


class TunnelSetupTests(unittest.TestCase):
    def setUp(self):
        self.root=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.destination=self.root/"tunnel-runtime"

    def fake(self,data=None,metadata=None):
        data=data or archive()
        metadata=metadata or release(data)
        calls=[]
        def fetch(url,limit,timeout):
            calls.append((url,limit,timeout))
            return json.dumps(metadata).encode() if url.startswith(setup.API) else data
        return fetch,calls

    def install(self,**kwargs):
        fetch,_=self.fake(**kwargs)
        return setup.prepare_runtime(self.destination,"arm64",fetch=fetch)

    def snapshot(self):
        return {file.name:file.read_bytes() for file in self.destination.iterdir()}

    def test_verified_official_release_prepares_only_runtime_files_and_reuses_it(self):
        fetch,calls=self.fake()
        report=setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
        self.assertEqual(set(self.snapshot()),setup.CONTEXT_FILES)
        self.assertEqual((self.destination/"tunnel-client").read_bytes(),binary())
        self.assertEqual(stat.S_IMODE((self.destination/"tunnel-client").stat().st_mode),0o755)
        self.assertEqual(report["binary_sha256"],"sha256:"+hashlib.sha256(binary()).hexdigest())
        self.assertEqual(report["version"],"v0.0.21")
        self.assertTrue(setup.check_runtime(self.destination)["verified"])
        self.assertEqual(calls[0],(setup.API+"latest",2*1024*1024,30))
        self.assertEqual(calls[1][1:],(setup.MAX_ARCHIVE,60))
        initial=(self.destination/"tunnel-client").stat().st_ino
        repeated=setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
        self.assertTrue(repeated["reused_verified_binary"])
        self.assertEqual((self.destination/"tunnel-client").stat().st_ino,initial)
        self.assertFalse(list(self.root.glob(".tunnel-*")))

    def test_missing_or_wrong_api_digest_preserves_existing_installation(self):
        self.install();before=self.snapshot();data=archive()
        for digest in (None,"", "sha256:"+"0"*64):
            metadata=release(data);metadata["assets"][0]["digest"]=digest
            fetch,calls=self.fake(data,metadata)
            with self.subTest(digest=digest),self.assertRaises(ValueError):
                setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
            self.assertEqual(before,self.snapshot())
            self.assertEqual(len(calls),2 if digest and digest.startswith("sha256:") else 1)

    def test_archive_traversal_symlinks_duplicate_and_wrong_architecture_fail_closed(self):
        self.install();before=self.snapshot()
        bad=[archive(name="../tunnel-client"),archive(name="/tunnel-client"),
             archive(mode=stat.S_IFLNK|0o777),archive(mode=stat.S_IFDIR|0o755),archive(extras=[("../outside",b"private")]),
             archive(payload=binary("amd64")),archive(payload=b"#!/bin/sh\necho invalid"),
             archive(name="folder/tunnel-client")]
        for data in bad:
            fetch,_=self.fake(data)
            with self.subTest(size=len(data)),self.assertRaises(ValueError):
                setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
            self.assertEqual(before,self.snapshot())
        self.assertFalse((self.root/"outside").exists())

    def test_untrusted_release_or_download_url_is_refused_before_download(self):
        data=archive()
        for change in ({"draft":True},{"prerelease":True},{"tag_name":"../../bad"}):
            metadata={**release(data),**change}
            fetch,calls=self.fake(data,metadata)
            with self.subTest(change=change),self.assertRaises(ValueError):
                setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
            self.assertEqual(len(calls),1)
            self.assertFalse(self.destination.exists())
        metadata=release(data)
        metadata["assets"][0]["browser_download_url"]="https://example.com/fake.zip"
        fetch,calls=self.fake(data,metadata)
        with self.assertRaises(ValueError):setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
        self.assertEqual(len(calls),1)

    def test_explicit_tag_and_architecture_use_linux_asset_even_on_mac(self):
        data=archive(binary("amd64"))
        fetch,calls=self.fake(data,release(data,"amd64"))
        with patch.object(setup.platform,"machine",return_value="x86_64"):
            result=setup.prepare_runtime(self.destination,version="0.0.21",fetch=fetch)
        self.assertEqual(result["architecture"],"amd64")
        self.assertEqual(calls[0][0],setup.API+"tags/v0.0.21")
        self.assertIn("linux-amd64",calls[1][0])

    def test_check_is_offline_and_detects_corruption_without_env_access(self):
        self.install()
        with patch.object(setup,"fetch_url",side_effect=AssertionError("Offline check made a network request")):
            result=setup.check_runtime(self.destination)
        self.assertTrue(result["verified"])
        (self.destination/"tunnel-client").write_bytes(binary(tail=b"changed"))
        self.assertFalse(setup.check_runtime(self.destination)["verified"])
        metadata=json.loads((self.destination/"installed.json").read_text());metadata.pop("binary_sha256")
        (self.destination/"installed.json").write_text(json.dumps(metadata))
        self.assertFalse(setup.check_runtime(self.destination)["verified"])

    def test_unknown_files_and_symlink_destination_are_preserved(self):
        self.install();(self.destination/"unrelated.txt").write_text("keep")
        with self.assertRaisesRegex(ValueError,"não reconhecidos"):self.install()
        self.assertEqual((self.destination/"unrelated.txt").read_text(),"keep")
        linked=self.root/"linked";linked.symlink_to(self.destination,target_is_directory=True)
        fetch,_=self.fake()
        with self.assertRaisesRegex(ValueError,"vínculo"):
            setup.prepare_runtime(linked,"arm64",fetch=fetch)

    def test_atomic_publication_restores_previous_context_if_publish_fails(self):
        self.install();before=self.snapshot();original=Path.rename
        def rename(path,target):
            if path.name=="context":raise OSError("simulated publication failure")
            return original(path,target)
        data=archive(binary(tail=b"new verified release"))
        fetch,_=self.fake(data)
        with patch.object(Path,"rename",autospec=True,side_effect=rename),self.assertRaises(OSError):
            setup.prepare_runtime(self.destination,"arm64",fetch=fetch)
        self.assertEqual(self.snapshot(),before)
        self.assertFalse(list(self.root.glob(".tunnel-*")))
