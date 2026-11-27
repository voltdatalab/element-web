# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
"""Pinned native artifacts for the standard Firecracker lab installer."""
import argparse
from collections import deque
from dataclasses import dataclass
import os
from pathlib import Path
import sys


@dataclass(frozen=True)
class Artifacts:
    docker_platform: str
    elf_machine: int
    release_sha256: str
    kernel_key: str
    kernel_sha256: str


# Official v1.18.0 release archives and the uncompressed Firecracker CI guest kernels.
ARTIFACTS = {
    'x86_64': Artifacts(
        'linux/amd64', 62,
        '1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd',
        'firecracker-ci/20261105-6ea6634994fa-0/x86_64/vmlinux-6.1.188',
        '31fe88d6c72b93d5c9c63cca599ccadec49fd35673bbfd04850d6c00ff27f032',
    ),
    'aarch64': Artifacts(
        'linux/arm64', 183,
        '2a6130ff0338901ff9d7fbd73ce046c6b1c6123889dc84a34d678aa53bd0c0c2',
        'firecracker-ci/20261125-454a9e84e707-0/aarch64/vmlinux-6.1.188',
        '1e92460f556e7f63fd7ce5c7e5e3b485a1a858af8303c4f8891a0d7ea1dc289f',
    ),
}


def select_artifacts(machine):
    if machine not in ARTIFACTS:
        raise ValueError(f'unsupported Firecracker lab architecture: {machine}')
    return ARTIFACTS[machine]


def guest_file(tree, guest_path):
    """Resolve absolute and relative symlinks with the exported guest tree as /."""
    parts = deque(Path(guest_path).parts)
    current = tree
    links = 0
    while parts:
        part = parts.popleft()
        if part == '/':
            current = tree
        elif part == '..':
            if current != tree:
                current = current.parent
        elif (current / part).is_symlink():
            links += 1
            if links > 40:
                raise ValueError(f'too many guest symlinks: {guest_path}')
            parts.extendleft(reversed(Path(os.readlink(current / part)).parts))
        else:
            current = current / part
    return current


def verify_artifacts(machine, directory, rootfs_tree):
    spec = select_artifacts(machine)
    python = guest_file(rootfs_tree, '/usr/bin/python3')
    for path in (directory / 'firecracker', directory / 'jailer', directory / 'vmlinux', python):
        with path.open('rb') as stream:
            header = stream.read(64)
        if path == directory / 'vmlinux' and machine == 'aarch64':
            valid = len(header) == 64 and header[56:60] == b'ARM\x64'
        else:
            valid = (len(header) == 64 and header.startswith(b'\x7fELF\x02\x01\x01')
                     and int.from_bytes(header[18:20], 'little') == spec.elf_machine)
        if not valid:
            raise ValueError(f'{path} does not match {machine}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    select = commands.add_parser('select')
    select.add_argument('machine')
    verify = commands.add_parser('verify')
    verify.add_argument('machine')
    verify.add_argument('directory', type=Path)
    verify.add_argument('rootfs_tree', type=Path)
    args = parser.parse_args()
    if args.command == 'select':
        spec = select_artifacts(args.machine)
        print(spec.docker_platform, spec.release_sha256, spec.kernel_key, spec.kernel_sha256)
    else:
        verify_artifacts(args.machine, args.directory, args.rootfs_tree)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
