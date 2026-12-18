"""Local debug HAP signer. Only run on trusted POSIX signer, outside project/build jobs.

Configure JAVA_HOME (JDK 17), HAP_SIGN_TOOL (absolute official jar), owner-only
key_dir with hap-debug.json {keyAlias, bundleName, toolSha256}, debug.cer (leaf
first PEM chain), debug.p7b (signed debug profile), debug.p12, store.pass,
key.pass (one UTF-8 line each). No production signing, provisioning or upload.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import tempfile
import time
import zipfile

# JDK source launcher keeps both secrets off argv, environment and command logs.
_BRIDGE = """
import com.ohos.hapsigntool.HapSignTool;
import java.io.*;
import java.util.*;
import java.security.cert.*;
class Sign {
    public static void main(String[] args) throws Exception {
        try (var cert = new FileInputStream("debug.cer")) {
            for (var c : CertificateFactory.getInstance("X.509").generateCertificates(cert))
                ((X509Certificate)c).checkValidity();
        }
        var input = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        var opts = new ArrayList<String>(List.of(args));
        opts.addAll(List.of("-keystorePwd",input.readLine(),"-keyPwd",input.readLine()));
        if (!HapSignTool.processCmd(opts.toArray(String[]::new))) System.exit(2);
    }
}
"""
_FILES = ("hap-debug.json", "debug.cer", "debug.p7b", "debug.p12", "store.pass", "key.pass")
_PEM = rb"-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----"


def _require(condition, message):
    if not condition:
        raise RuntimeError(message)


def _sha(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _private(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 4 * 1024 * 1024)
    _require(valid and info.st_uid == os.getuid() and not info.st_mode & 0o077,
             "Use private signer-owned 0700 directory and 0600 regular files only")


def _certs(data):
    return [base64.b64decode(b"".join(x.split()), validate=True)
            for x in re.findall(_PEM, data, re.S)]


def _debug_profile(result, bundle, cert):
    _require(result.get("verifiedPassed") is True, "Profile signature verification failed")
    content = result["content"]
    info, validity = content["bundle-info"], content["validity"]
    _require(content["type"] == "debug" and not info.get("distribution-certificate")
             and info["bundle-name"] == bundle, "Require matching debug profile only")
    _require(validity["not-before"] <= time.time() < validity["not-after"],
             "Debug profile expired or not yet valid")
    raw = info["development-certificate"].encode("ascii")
    if not raw.startswith(b"-----BEGIN"):
        raw = base64.b64decode(b"".join(raw.split()), validate=True)
    _require((_certs(raw) or [raw])[0] == cert, "Debug certificate mismatch")


def _inspect(path):
    with zipfile.ZipFile(path) as z:
        members = z.infolist()
        names = {f.filename for f in members}
        _require(len(names) == len(members) and "module.json" in names
                 and z.getinfo("module.json").file_size < 2**20
                 and sum(f.file_size for f in members) < 2**31
                 and all(not n.startswith("/") and "\\" not in n and ".." not in n.split("/")
                         for n in names), "Invalid HAP entries")
        # HAP signatures precede the central directory. Reject ambiguous gaps too.
        last = max(members, key=lambda f: f.header_offset)
        with path.open("rb") as f:
            f.seek(last.header_offset + 26)
            name_len, extra_len = struct.unpack("<HH", f.read(4))
            end = last.header_offset + 30 + name_len + extra_len + last.compress_size
        _require(z.start_dir - end in ((12, 16) if last.flag_bits & 8 else (0,)),
                 "Expected unsigned HAP; signed or ambiguous archive")
        app = json.loads(z.read("module.json"))["app"]
        api = app["minAPIVersion"] % 1000  # e.g. HarmonyOS 60002022 -> API 22
        _require(type(api) is int and 1 <= api <= 999, "Invalid compatible API version")
        return app["bundleName"], str(api)


def _password(path):
    lines = path.read_bytes().splitlines()
    _require(len(lines) == 1 and lines[0] and b"\x00" not in lines[0],
             "Expected single-line password file")
    return lines[0].decode("utf-8").encode("utf-8") + b"\n"


def _run(java, cwd, action, args, data=b""):
    command = (["-cp", "tool.jar", "Sign.java"] if data else ["-jar", "tool.jar"])
    result = subprocess.run([java, "-Djava.io.tmpdir=.", *command, action, *args],
                            cwd=cwd, env={"HOME": str(cwd), "LANG": "C.UTF-8"},
                            input=data, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=120, check=False)
    _require(result.returncode == 0, "hap-sign-tool failed: " + action)


def _sign(source, output, key_dir):
    _require(os.name == "posix" and key_dir.is_dir(),
             "HAP blocked: configure private debug profile, certificate and keystore")
    _private(key_dir, True)
    key_dir = key_dir.resolve()
    _require(all((key_dir / n).is_file() for n in _FILES), "HAP blocked: missing debug signing files")
    for name in _FILES:
        _private(key_dir / name)
    _require(output.suffix == ".hap" and output.parent.is_dir() and not os.path.lexists(output)
             and key_dir not in output.resolve().parents, "Output must be a new .hap outside signer")
    _require(source.suffix == ".hap" and not source.is_symlink() and source.is_file()
             and 0 < source.stat().st_size < 2**31, "Expected regular unsigned .hap")
    java = Path(os.getenv("JAVA_HOME", "")) / "bin" / "java"
    tool = Path(os.getenv("HAP_SIGN_TOOL", ""))
    _require(java.is_absolute() and java.is_file() and tool.is_absolute() and tool.is_file(),
             "Set JAVA_HOME (JDK 17) and absolute HAP_SIGN_TOOL")
    cfg = json.loads((key_dir / "hap-debug.json").read_bytes())
    alias = cfg["keyAlias"]
    _require(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,127}", alias), "Invalid debug key alias")
    with tempfile.TemporaryDirectory(dir=key_dir) as tmp:
        d = Path(tmp)
        shutil.copyfile(source, d / "input.hap")
        bundle, api = _inspect(d / "input.hap")
        _require(bundle == cfg["bundleName"], "HAP bundle not configured for this signing identity")
        shutil.copyfile(tool, d / "tool.jar")
        _require(_sha(d / "tool.jar") == cfg["toolSha256"], "Signer jar hash mismatch")
        for name in ("debug.cer", "debug.p7b", "debug.p12"):
            shutil.copyfile(key_dir / name, d / name)
        cert = _certs((d / "debug.cer").read_bytes())[0]
        _run(java, d, "verify-profile", ["-inFile", "debug.p7b", "-outFile", "result.json"])
        _debug_profile(json.loads((d / "result.json").read_bytes()), bundle, cert)
        (d / "Sign.java").write_text(_BRIDGE, encoding="utf-8")
        _run(java, d, "sign-app", [
            "-mode", "localSign", "-keyAlias", alias, "-keystoreFile", "debug.p12",
            "-appCertFile", "debug.cer", "-profileFile", "debug.p7b", "-profileSigned", "1",
            "-signAlg", "SHA256withECDSA", "-compatibleVersion", api, "-inFile", "input.hap",
            "-outFile", "signed.hap"], _password(key_dir / "store.pass") + _password(key_dir / "key.pass"))
        _run(java, d, "verify-app", ["-inFile", "signed.hap", "-outCertChain", "out.cer",
                                     "-outProfile", "out.p7b"])
        _require(cert in _certs((d / "out.cer").read_bytes())
                 and _sha(d / "out.p7b") == _sha(d / "debug.p7b"), "Signed identity mismatch")
        signed = d / "signed.hap"
        evidence = {"kind": "hap", "mode": "developer-debug", "verified": True,
                    "bundleName": bundle, "deviceTrust": "unverified", "bytes": signed.stat().st_size,
                    "sha256": _sha(signed), "sourceSha256": _sha(d / "input.hap"),
                    "certificateSha256": hashlib.sha256(cert).hexdigest()}
        with tempfile.NamedTemporaryFile(dir=output.parent) as staged:
            with signed.open("rb") as stream:
                shutil.copyfileobj(stream, staged)
            staged.flush()
            os.link(staged.name, output)  # Atomic, never replace an existing file.
        return evidence


def sign(source: Path, output: Path, key_dir: Path) -> dict:
    """Sign only a matching developer-debug HAP; verification is not device trust."""
    try:
        return _sign(source, output, key_dir)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, struct.error,
            zipfile.BadZipFile, subprocess.SubprocessError):
        raise RuntimeError("HAP signing blocked: check input, developer files and SDK") from None
