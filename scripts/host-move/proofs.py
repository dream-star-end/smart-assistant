"""Detached Ed25519 verification. Trust roots come from operator config, never a package."""
import os
import subprocess as sp

from snapshot import check, digest, read_metadata

SSL = "/usr/bin/openssl"
ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}


def key_bytes(path):
    data = read_metadata(path)
    der = sp.check_output([SSL, "pkey", "-pubin", "-outform", "DER"], input=data,
                          stderr=sp.DEVNULL, timeout=5, env=ENV)
    check(len(der) == 44 and der.startswith(bytes.fromhex("302a300506032b6570032100")),
          "only Ed25519 keys supported")
    return der


def pin(path):
    return digest(key_bytes(path))


def signed(raw, signature, key, expected):
    signed_der(raw, signature, key_bytes(key), expected)


def signed_der(raw, signature, der, expected):
    check(len(der) == 44 and der.startswith(bytes.fromhex("302a300506032b6570032100")),
          "only Ed25519 keys supported")
    check(digest(der) == expected and len(signature) == 64, "wrong signature or trust root")
    check(0 < len(raw) <= 8 << 20, "invalid signed input")
    # Ed25519 one-shot reads must be seekable. Never verify one path and consume
    # a second read, or allow a public key to select an OpenSSL URI/provider.
    fds, paths = [], []
    try:
        for data in (der, raw, signature):
            fd = os.memfd_create("oc-move")
            fds.append(fd)
            check(os.write(fd, data) == len(data), "short signature input")
            os.lseek(fd, 0, 0)
            paths.append("/proc/self/fd/" + str(fd))
        result = sp.run([SSL, "pkeyutl", "-verify", "-pubin", "-keyform", "DER",
                         "-rawin", "-inkey", paths[0], "-in", paths[1], "-sigfile", paths[2]],
                        env=ENV, timeout=10, pass_fds=fds, stdin=sp.DEVNULL,
                        stdout=sp.DEVNULL, stderr=sp.DEVNULL)
        check(result.returncode == 0, "invalid signature")
    finally:
        for fd in fds:
            os.close(fd)
