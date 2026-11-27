# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
from contextlib import ExitStack
from pathlib import Path
import stat
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import lab_instance
import lab_artifacts


class InstallerHostTests(unittest.TestCase):
    def check_host(self, machine, kvm_mode=stat.S_IFCHR):
        with ExitStack() as stack:
            stack.enter_context(patch.object(lab_instance.platform, 'machine', return_value=machine))
            stack.enter_context(patch.object(lab_instance.platform, 'system', return_value='Linux'))
            stack.enter_context(patch.object(Path, 'exists', return_value=True))
            stack.enter_context(patch.object(lab_instance.os, 'stat', return_value=SimpleNamespace(st_mode=kvm_mode)))
            stack.enter_context(patch.object(lab_instance.os, 'access', return_value=True))
            stack.enter_context(patch.object(lab_instance.shutil, 'which', return_value='/usr/bin/systemctl'))
            lab_instance.check_real_host(lab_instance.instance_layout('test'))

    def test_parallel_instance_keeps_existing_x86_64_support(self):
        self.check_host('x86_64')

    def test_parallel_instance_requires_supported_architecture_and_kvm(self):
        for machine, mode in [('riscv64', stat.S_IFCHR), ('aarch64', stat.S_IFCHR), ('x86_64', stat.S_IFREG)]:
            with self.subTest(machine=machine, mode=mode), self.assertRaises(lab_instance.Refusal):
                self.check_host(machine, mode)


def elf64(machine):
    ident = b'\x7fELF\x02\x01\x01' + bytes(9)
    return ident + struct.pack('<HHIQQQIHHHHHH', 2, machine, 1, 0, 0, 0, 0, 64, 56, 0, 64, 0, 0)


def arm_kernel():
    # The 64-byte Linux arm64 Image header has the architecture magic at offset 0x38.
    return struct.pack('<II6QII', 0x14000010, 0, 0x80000, 4096, 0xA, 0, 0, 0, 0x644D5241, 0)


class InstallerArtifactTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.assets = Path(temp.name)
        self.tree = self.assets / 'rootfs'
        self.python = self.tree / 'usr/bin/python3.12'
        self.python.parent.mkdir(parents=True)
        (self.tree / 'usr/bin/python3').symlink_to(self.python.name)

    def write_assets(self, machine, kernel):
        for program in (self.assets / 'firecracker', self.assets / 'jailer', self.python):
            program.write_bytes(elf64(machine))
            program.chmod(0o755)
        (self.assets / 'vmlinux').write_bytes(kernel)

    def test_selects_native_platform_and_pinned_release(self):
        for machine, docker, version in (
            ('x86_64', 'linux/amd64', '20261105-6ea6634994fa-0'),
            ('aarch64', 'linux/arm64', '20261125-454a9e84e707-0'),
        ):
            with self.subTest(machine=machine):
                artifacts = lab_artifacts.select_artifacts(machine)
                self.assertEqual(artifacts.docker_platform, docker)
                self.assertEqual(artifacts.kernel_key, f'firecracker-ci/{version}/{machine}/vmlinux-6.1.188')
                self.assertRegex(artifacts.release_sha256, r'^[0-9a-f]{64}$')
                self.assertRegex(artifacts.kernel_sha256, r'^[0-9a-f]{64}$')
        self.assertNotEqual(lab_artifacts.select_artifacts('x86_64').release_sha256,
                            lab_artifacts.select_artifacts('aarch64').release_sha256)
        with self.assertRaises(ValueError):
            lab_artifacts.select_artifacts('riscv64')

    def test_matching_x86_64_and_aarch64_artifacts_pass(self):
        for machine, e_machine, kernel in [('x86_64', 62, elf64(62)), ('aarch64', 183, arm_kernel())]:
            with self.subTest(machine=machine):
                self.write_assets(e_machine, kernel)
                lab_artifacts.verify_artifacts(machine, self.assets, self.tree)

    def test_absolute_python_symlink_resolves_inside_guest(self):
        link = self.tree / 'usr/bin/python3'
        link.unlink()
        link.symlink_to('/usr/bin/python3.12')
        self.write_assets(183, arm_kernel())
        lab_artifacts.verify_artifacts('aarch64', self.assets, self.tree)

    def test_all_four_artifacts_must_match_the_host(self):
        for target in (self.assets / 'firecracker', self.assets / 'jailer', self.assets / 'vmlinux', self.python):
            with self.subTest(target=target.name):
                self.write_assets(183, arm_kernel())
                target.write_bytes(elf64(62))
                with self.assertRaises(ValueError):
                    lab_artifacts.verify_artifacts('aarch64', self.assets, self.tree)
