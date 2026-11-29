# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
"""Build the API-only context from an immutable Git tree (no image or service operations)."""
import hashlib
import io
import pathlib
import subprocess
import sys
import tarfile


def git(*args):
    return subprocess.check_output(["git", *args])


def build(revision, destination):
    tree = git("rev-parse", "--verify", "--end-of-options", revision + "^{tree}").decode().strip()
    roots = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", "apps/agents/package.json",
             "apps/agents/Dockerfile", "apps/agents/Dockerfile.dockerignore", "apps/agents/src"]
    files = {"captain-definition": b'{"schemaVersion":2,"dockerfilePath":"./apps/agents/Dockerfile"}\n'}
    for entry in git("ls-tree", "-rz", tree, "--", *roots).split(b"\0"):
        if not entry:
            continue
        metadata, name = entry.decode().split("\t", 1)
        mode, kind, blob = metadata.split()
        if kind != "blob" or mode != "100644":
            raise ValueError("unexpected API context entry")
        files[name] = git("cat-file", "blob", blob)
    with tarfile.open(destination, "x:", format=tarfile.GNU_FORMAT) as archive:
        for name, data in sorted(files.items()):
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = 0o644
            archive.addfile(item, io.BytesIO(data))
    with tarfile.open(destination) as archive:
        if archive.getnames() != sorted(files):
            raise ValueError("context member mismatch")
        for name, data in sorted(files.items()):
            member = archive.extractfile(name)
            if member is None or member.read() != data:
                raise ValueError("context content mismatch")
            print(hashlib.sha256(data).hexdigest(), "", name)


if __name__ == "__main__":
    build(sys.argv[1], pathlib.Path(sys.argv[2]))
