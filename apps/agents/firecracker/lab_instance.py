#!/usr/bin/env python3
# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
"""Install or remove one parallel Firecracker lab instance without touching the existing lab.

The owner runs `install` and `uninstall` as root on the lab host. `--dry-run` only prints the plan. `--root DIR`
places every path below DIR and skips systemctl, ownership and real cgroups: a rehearsal that needs no privilege.
Nothing is downloaded: binaries are copied from an existing lab and checked against its assets.sha256, and the
guest root filesystem is rebuilt from that lab's rootfs with debugfs and mkfs.ext4.
"""
import argparse
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import platform
import posixpath
import pwd
import re
import shutil
import socket
import struct
import uuid
import stat
import subprocess
import sys
import tempfile
import time

# Must match worker.UID_SPAN: an instance owns UID_BASE .. UID_BASE+UID_SPAN-1 for its VMs.
UID_SPAN = 65536
MIN_UID_BASE = 100000
MAX_ID = 2 ** 32 - 2
# The existing lab gives VMs 300000+sequence without an upper bound; keep a wide margin.
CURRENT_LAB_UIDS = range(300000, 300000 + 1000000)
RUNNER_ID = 1000
MIB = 1024 * 1024
PREFIX = 'firecracker-lab-'
INSTANCE_PATTERN = re.compile(r'[a-z0-9][a-z0-9-]{0,23}')
PROTECTED_NAMES = frozenset({'clawdia-firecracker-lab', 'clawdia-fc-lab', 'firecracker-lab'})
# The running lab and the canonical names reserved for its future migration.
PROTECTED_PATHS = tuple(Path(path) for path in (
    '/opt/clawdia-firecracker-lab', '/var/lib/clawdia-fc-lab', '/run/clawdia-firecracker-lab',
    '/sys/fs/cgroup/clawdia-fc-lab', '/etc/systemd/system/clawdia-firecracker-lab.service',
    '/opt/firecracker-lab', '/var/lib/firecracker-lab', '/run/firecracker-lab', '/sys/fs/cgroup/firecracker-lab',
    '/etc/systemd/system/firecracker-lab.service',
))
BINARIES = ('firecracker', 'jailer', 'vmlinux')
SOURCE_ASSETS = BINARIES + ('rootfs.ext4',)
MANAGED_BY = 'apps/agents/firecracker/lab_instance.py'
# (minimum, maximum) of each quota; worker.LIMITS holds the same bounds.
QUOTAS = {
    'max_machines': ('MAX_MACHINES', 1, 64), 'vcpu': ('VCPU', 1, 8), 'memory_mib': ('MEMORY_MIB', 128, 8192),
    'disk_mib': ('DISK_MIB', 64, 16384), 'exec_timeout_s': ('EXEC_TIMEOUT_S', 1, 50),
    'output_limit': ('OUTPUT_LIMIT', 1, 32768), 'file_limit': ('FILE_LIMIT', 1, 65536),
}
IDENTITY_PARAMETERS = ('uid_base', 'client_uid', 'client_gid')


class Refusal(ValueError):
    def __init__(self, code, detail=''):
        super().__init__(f'{code}: {detail}' if detail else code)
        self.code = code


class Host:
    """Maps the real paths of an instance below --root; only '/' is the real host."""

    def __init__(self, root):
        self.root = Path(root).resolve()
        self.real = self.root == Path('/')

    def path(self, logical):
        return self.root / Path(logical).relative_to('/')


def instance_layout(instance):
    if not isinstance(instance, str) or not INSTANCE_PATTERN.fullmatch(instance) or instance.startswith('clawdia'):
        raise Refusal('invalid_instance', 'use lowercase letters, digits and hyphens (max 24), not clawdia*')
    name = PREFIX + instance
    if name in PROTECTED_NAMES:
        raise Refusal('invalid_instance', name)
    return {
        'name': name, 'unit_name': name + '.service', 'assets': Path('/opt') / name, 'state': Path('/var/lib') / name,
        'run': Path('/run') / name, 'socket': Path('/run') / name / 'worker.sock',
        'cgroup': Path('/sys/fs/cgroup') / name, 'unit': Path('/etc/systemd/system') / (name + '.service'),
    }


def refuse_current_lab(layout):
    if layout['name'] in PROTECTED_NAMES or layout['unit_name'][:-len('.service')] in PROTECTED_NAMES:
        raise Refusal('current_lab_refused', layout['name'])
    for key, value in layout.items():
        if not isinstance(value, Path):
            continue
        if not value.is_absolute() or '..' in value.parts:
            raise Refusal('current_lab_refused', f'{key} {value}')
        for protected in PROTECTED_PATHS:
            if value == protected or protected in value.parents or value in protected.parents:
                raise Refusal('current_lab_refused', f'{key} {value} overlaps {protected}')


def logical_paths(layout):
    return {key: str(layout[key]) for key in ('assets', 'state', 'run', 'socket', 'cgroup', 'unit')}


def lines(path):
    try:
        text = path.read_text()
    except FileNotFoundError:
        return []
    return [line for line in text.splitlines() if line.strip() and not line.startswith('#')]


def identity_ranges(host):
    """Every UID/GID range already given out on the host: users, groups and subordinate ranges."""
    found = []
    for kind in ('subuid', 'subgid'):
        for line in lines(host.path('/etc/' + kind)):
            try:
                name, start, count = line.split(':')[:3]
                found.append((f'{kind} {name}', int(start), int(start) + int(count)))
            except ValueError:
                continue
    for kind in ('passwd', 'group'):
        for line in lines(host.path('/etc/' + kind)):
            fields = line.split(':')
            try:
                found.append((f'{kind} {fields[0]}', int(fields[2]), int(fields[2]) + 1))
            except (ValueError, IndexError):
                continue
    if host.real:
        found += [(f'passwd {entry.pw_name}', entry.pw_uid, entry.pw_uid + 1) for entry in pwd.getpwall()]
        found += [(f'group {entry.gr_name}', entry.gr_gid, entry.gr_gid + 1) for entry in grp.getgrall()]
    return found


def other_instances(host, layout):
    for manifest in sorted(host.path('/opt').glob(PREFIX + '*/install-manifest.json')):
        try:
            data = json.loads(manifest.read_text())
        except (OSError, ValueError):
            raise Refusal('manifest_mismatch', 'cannot verify neighboring UID reservation') from None
        if manifest.parent == host.path(layout['assets']):
            continue
        params = data.get('parameters') if isinstance(data, dict) else None
        base = params.get('uid_base') if isinstance(params, dict) else None
        if (manifest.resolve() != manifest or type(base) is not int or base < MIN_UID_BASE
                or base + UID_SPAN > MAX_ID or data.get('instance') != manifest.parent.name):
            raise Refusal('manifest_mismatch', 'ambiguous neighboring UID reservation')
        yield manifest.parent.name, base


def check_uid_base(host, base, layout):
    problems = []
    if base < MIN_UID_BASE:
        problems.append(f'too_low (minimum {MIN_UID_BASE})')
    if base + UID_SPAN > MAX_ID:
        problems.append('too_high')
    start, stop = base, base + UID_SPAN
    if host.real and stop > CURRENT_LAB_UIDS.start:
        problems.append('unbounded_legacy_sequence')
    if start < CURRENT_LAB_UIDS.stop and CURRENT_LAB_UIDS.start < stop:
        problems.append(f'current_lab {CURRENT_LAB_UIDS.start}-{CURRENT_LAB_UIDS.stop - 1}')
    problems += [label for label, low, high in identity_ranges(host) if low < stop and start < high]
    for name, other in other_instances(host, layout):
        if isinstance(other, int) and other < stop and start < other + UID_SPAN:
            problems.append(f'instance {name}')
    if problems:
        raise Refusal('uid_base_collision', '; '.join(sorted(set(problems))))


def client_identity(host, uid, gid):
    if uid <= 0:
        raise Refusal('client_unknown', 'the client cannot be root')
    primary = None
    if host.real:
        try:
            primary = pwd.getpwuid(uid).pw_gid
        except KeyError:
            pass
    for line in lines(host.path('/etc/passwd')):
        fields = line.split(':')
        if len(fields) > 3 and fields[2] == str(uid):
            primary = int(fields[3])
    if primary is None:
        raise Refusal('client_unknown', f'uid {uid} does not exist')
    gid = primary if gid is None else gid
    if gid <= 0:
        raise Refusal('client_unknown', 'the client group cannot be root')
    return gid


def find_tool(name, search):
    for directory in search.split(':'):
        candidate = Path(directory or '.') / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


def open_source(path):
    """Read without updating the access time when allowed, so reading the current lab leaves no trace."""
    try:
        return os.fdopen(os.open(path, os.O_RDONLY | getattr(os, 'O_NOATIME', 0)), 'rb')
    except PermissionError:
        return open(path, 'rb')


def hash_file(path):
    digest = hashlib.sha256()
    with open_source(path) as source:
        for block in iter(lambda: source.read(MIB), b''):
            digest.update(block)
    return digest.hexdigest()


def read_checksums(path):
    found = {}
    for line in lines(path):
        match = re.fullmatch(r'([0-9a-f]{64}) [ *]?(\S+)', line.strip())
        if match:
            found[match.group(2)] = match.group(1)
    return found


def write_if_changed(path, data, mode):
    """Atomic write that leaves an identical file untouched, so a repeated install changes nothing."""
    if path.is_symlink():
        raise Refusal('unexpected_symlink', str(path))
    if path.is_file() and path.read_bytes() == data and stat.S_IMODE(path.stat().st_mode) == mode:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.parent / f'.{path.name}.partial'
    temp.unlink(missing_ok=True)
    try:
        with temp.open('xb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(temp, mode)
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        temp.unlink(missing_ok=True)
    return True


def copy_verified(source, target, expected, mode):
    temp = target.parent / f'.{target.name}.partial'
    temp.unlink(missing_ok=True)
    digest = hashlib.sha256()
    try:
        with open_source(source) as origin, temp.open('xb') as out:
            for block in iter(lambda: origin.read(MIB), b''):
                digest.update(block)
                out.write(block)
            out.flush()
            os.fsync(out.fileno())
        if digest.hexdigest() != expected:
            raise Refusal('asset_hash_mismatch', f'{source} changed while copying')
        os.chmod(temp, mode)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def add_runner(tree):
    """Give the guest an unprivileged `runner` user (uid/gid 1000) for exec."""
    for name, line in (('passwd', f'runner:x:{RUNNER_ID}:{RUNNER_ID}:runner:/tmp:/sbin/nologin'),
                       ('group', f'runner:x:{RUNNER_ID}:')):
        path = tree / 'etc' / name
        if path.is_symlink():
            raise Refusal('rootfs_unexpected_symlink', 'etc/' + name)
        text = path.read_text()
        entries = [entry.split(':') for entry in text.splitlines() if entry and not entry.startswith('#')]
        if any(len(fields) > 2 and fields[2] == str(RUNNER_ID) and fields[0] != 'runner' for fields in entries):
            raise Refusal('rootfs_runner_conflict', f'id {RUNNER_ID} already used in etc/{name}')
        current = [fields for fields in entries if fields[0] == 'runner']
        if current:
            if current[0][2] != str(RUNNER_ID):
                raise Refusal('rootfs_runner_conflict', 'runner has another id')
            continue
        if text and not text.endswith('\n'):
            text += '\n'
        path.write_text(text + line + '\n')


def executable_in_tree(tree, relative):
    """Follow links as the guest would, with the tree as its root, and require an executable regular file."""
    # Guest paths are absolute; normpath of an absolute path cannot climb above '/', as in the guest.
    guest = posixpath.normpath('/' + relative)
    for _ in range(8):
        path = tree / guest.lstrip('/')
        if not path.is_symlink():
            break
        guest = posixpath.normpath(posixpath.join(posixpath.dirname(guest), os.readlink(path)))
    else:
        return False
    try:
        info = path.lstat()
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and bool(info.st_mode & 0o111)


def place(source, target, mode):
    if target.is_symlink() or target.exists():
        target.unlink()
    shutil.copyfile(source, target)
    os.chmod(target, mode)


def build_rootfs(assets, source_image, source_dir, size_mib, debugfs, mkfs, record_hash):
    """Rebuild the guest disk offline: current tree + this guest.py/init + runner user."""
    build = Path(tempfile.mkdtemp(prefix='.build-', dir=assets))
    try:
        tree = build / 'tree'
        tree.mkdir(mode=0o755)
        if re.search(r'[\s"\'\\]', str(tree)):
            raise Refusal('unsafe_build_path', str(tree))
        subprocess.run([debugfs, '-R', f'rdump / {tree}', str(source_image)], check=True, capture_output=True)
        missing = [name for name in ('etc/passwd', 'etc/group', 'usr/bin/python3')
                   if not os.path.lexists(tree / name)]
        if missing:
            raise Refusal('rootfs_extract_incomplete', ', '.join(missing))
        if not executable_in_tree(tree, 'usr/bin/python3'):
            raise Refusal('rootfs_extract_incomplete', 'usr/bin/python3 is not an executable file after extraction')
        place(source_dir / 'guest.py', tree / 'guest.py', 0o644)
        place(source_dir / 'init.sh', tree / 'init', 0o755)
        (tree / 'workspace').mkdir(mode=0o755, exist_ok=True)
        add_runner(tree)
        image = build / 'rootfs.ext4'
        with image.open('xb') as out:
            out.truncate(size_mib * MIB)
        subprocess.run([mkfs, '-q', '-F', '-d', str(tree), str(image)], check=True, capture_output=True)
        os.chmod(image, 0o444)
        digest = hash_file(image)
        with image.open('rb') as stream:
            os.fsync(stream.fileno())
        record_hash(digest)
        os.replace(image, assets / 'rootfs.ext4')
        return digest
    finally:
        shutil.rmtree(build)


def render_environment(layout, params):
    values = {
        'STATE': layout['state'], 'ASSETS': layout['assets'], 'SOCKET': layout['socket'], 'CGROUP': layout['cgroup'],
        'CLIENT_UID': params['client_uid'], 'CLIENT_GID': params['client_gid'], 'UID_BASE': params['uid_base'],
        **{variable: params[key] for key, (variable, _, _) in QUOTAS.items()},
    }
    body = ''.join(f'FIRECRACKER_LAB_{key}={value}\n' for key, value in values.items())
    return f'# Generated by {MANAGED_BY} for {layout["name"]}.\n' + body


def render_unit(source_dir, layout):
    text = (source_dir / 'firecracker-lab-instance.service.in').read_text()
    return text.replace('@ASSETS@', str(layout['assets'])).replace('@NAME@', layout['name'])


def manifest_json(manifest):
    return (json.dumps(manifest, indent=2, sort_keys=True) + '\n').encode()


def resource_identity(host, layout, key):
    path = host.path(layout[key])
    if path.resolve() != path:
        raise Refusal('instance_paths_unmanaged', key)
    info = path.lstat()
    kind = stat.S_ISREG if key == 'unit' else stat.S_ISDIR
    if not kind(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise Refusal('instance_paths_unmanaged', key)
    return [info.st_dev, info.st_ino]


def load_manifest(host, layout):
    for key in ('assets', 'state', 'unit', 'run', 'cgroup'):
        candidate = host.path(layout[key])
        if candidate.resolve() != candidate:
            raise Refusal('instance_paths_unmanaged', key)
    path = host.path(layout['assets']) / 'install-manifest.json'
    if path.is_symlink():
        raise Refusal('manifest_mismatch', 'linked manifest')
    if not path.exists():
        return None
    try:
        manifest = json.loads(path.read_text())
    except ValueError:
        raise Refusal('manifest_mismatch', 'unreadable install-manifest.json') from None
    if (manifest.get('managed_by') != MANAGED_BY or manifest.get('instance') != layout['name']
            or manifest.get('paths') != logical_paths(layout)):
        raise Refusal('manifest_mismatch', 'install-manifest.json does not describe this instance')
    objects = manifest.get('objects', {})
    runtime_changed = host.real and manifest.get('runtime_boot') != Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    for key in ('assets', 'state', 'unit', 'run', 'cgroup'):
        target = host.path(layout[key])
        if key in ('run', 'cgroup') and runtime_changed:
            if os.path.lexists(target):
                raise Refusal('instance_paths_unmanaged', f'{key}: runtime activation not verified')
            continue
        phase = manifest.get('publishing', {}).get(key)
        if phase and not os.path.lexists(target):
            continue  # Finish from the pinned staging object; never adopt the final name alone.
        if phase and os.path.lexists(target) and phase.get('identity') == resource_identity(host, layout, key):
            continue
        if manifest.get('status') == 'uninstalling' and not host.path(layout[key]).exists():
            continue
        if key in objects or host.path(layout[key]).exists():
            if objects.get(key) != resource_identity(host, layout, key):
                raise Refusal('instance_paths_unmanaged', key)
    return manifest


def publish_resource(host, layout, key, manifest, data=None):
    target = host.path(layout[key])
    journal = host.path(layout['assets']) / 'install-manifest.json'
    phases = manifest.setdefault('publishing', {})
    objects = manifest['objects']
    exists = os.path.lexists(target)
    if key not in phases and exists:
        if resource_identity(host, layout, key) != objects.get(key):
            raise Refusal('instance_paths_unmanaged', key)
        if data is None or target.read_bytes() == data:
            return False
    stage_name = layout[key].with_name('.' + layout[key].name + '.installing')
    stage = host.path(stage_name)
    if key not in phases:
        phases[key] = {'identity': None}
        write_if_changed(journal, manifest_json(manifest), 0o644)
    phase = phases[key]
    if phase['identity'] is None:
        if os.path.lexists(stage):
            raise Refusal('instance_paths_unmanaged', f'{key}: staging identity pending')
        if data is None:
            stage.mkdir(mode=0o700 if key == 'state' else 0o755, parents=True)
        else:
            write_if_changed(stage, data, 0o644)
        phase['identity'] = resource_identity(host, {**layout, key: stage_name}, key)
        write_if_changed(journal, manifest_json(manifest), 0o644)
    if not exists or resource_identity(host, layout, key) != phase['identity']:
        if exists and resource_identity(host, layout, key) != objects.get(key):
            raise Refusal('instance_paths_unmanaged', key)
        if resource_identity(host, {**layout, key: stage_name}, key) != phase['identity']:
            raise Refusal('instance_paths_unmanaged', key)
        os.replace(stage, target)
    objects[key] = resource_identity(host, layout, key)
    del phases[key]
    write_if_changed(journal, manifest_json(manifest), 0o644)
    return True


def present_paths(host, layout):
    keys = ('assets', 'state', 'run', 'cgroup', 'unit')
    return [str(layout[key]) for key in keys if host.path(layout[key]).exists() or host.path(layout[key]).is_symlink()]


def systemctl(host, command, done, skipped, check=True):
    text = 'systemctl ' + ' '.join(command)
    if not host.real:
        skipped.append(text)
        return
    result = subprocess.run(['systemctl', *command], check=check, capture_output=True)
    (skipped if result.returncode else done).append(text)


def confirm_controller_stopped(unit):
    result = subprocess.run(['systemctl', 'show', '--all', '--property=ActiveState,MainPID,ControlPID,Job', unit],
                            capture_output=True, check=True, text=True)
    fields = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    if (fields.get('ActiveState') != 'inactive' or fields.get('MainPID') != '0'
            or fields.get('ControlPID') != '0' or fields.get('Job') not in ('', '0')):
        raise Refusal('controller_stop_uncertain', 'unit state is not confirmed; disks were kept')


def check_real_host(layout):
    problems = []
    if platform.machine() == 'aarch64':
        problems.append('parallel installations require x86_64; use install-lab.sh for a fresh ARM64 lab')
    elif platform.machine() != 'x86_64':
        problems.append('not x86_64')
    if not Path('/dev/kvm').exists() or not stat.S_ISCHR(os.stat('/dev/kvm').st_mode):
        problems.append('/dev/kvm missing')
    if not os.access('/usr/bin/python3', os.X_OK):
        problems.append('/usr/bin/python3 missing')
    if not shutil.which('systemctl'):
        problems.append('systemctl missing')
    if problems:
        raise Refusal('host_unsupported', ', '.join(problems))


def install(args):
    host = Host(args.root)
    layout = instance_layout(args.instance)
    refuse_current_lab(layout)
    if host.real and not args.dry_run and os.geteuid() != 0:
        raise Refusal('root_required', 'run install as root, or rehearse with --dry-run or --root DIR')
    os.umask(0o022)
    source_dir = Path(args.source_dir).resolve()
    assets = host.path(layout['assets'])
    assets_from = Path(args.assets_from).resolve()
    for key in ('assets', 'state', 'run', 'cgroup'):
        target = host.path(layout[key]).resolve()
        if assets_from == target or target in assets_from.parents:
            raise Refusal('assets_source_is_target', str(assets_from))
    if host.real and not args.dry_run:
        check_real_host(layout)
    for key, (_, low, high) in QUOTAS.items():
        if not low <= getattr(args, key) <= high:
            raise Refusal('invalid_quota', f'{key} must be between {low} and {high}')
    if not 64 <= args.rootfs_mib <= 4096:
        raise Refusal('invalid_quota', 'rootfs_mib must be between 64 and 4096')
    client_gid = client_identity(host, args.client_uid, args.client_gid)
    check_uid_base(host, args.uid_base, layout)
    if host.path('/opt').exists() and host.path('/var/lib').exists() and \
            host.path('/opt').stat().st_dev != host.path('/var/lib').stat().st_dev:
        raise Refusal('assets_and_state_on_different_filesystems', 'the worker hard-links assets into each jail')
    manifest = load_manifest(host, layout)
    if manifest is None and present_paths(host, layout):
        raise Refusal('instance_paths_unmanaged', ', '.join(present_paths(host, layout)))
    params = {'uid_base': args.uid_base, 'client_uid': args.client_uid, 'client_gid': client_gid,
              'rootfs_mib': args.rootfs_mib, **{key: getattr(args, key) for key in QUOTAS}}
    if manifest and manifest.get('status') == 'uninstalling':
        raise Refusal('cleanup_pending', 'finish uninstall before installing')
    if manifest and any(manifest['parameters'].get(key) != params[key]
                        for key in (*IDENTITY_PARAMETERS, 'vcpu', 'memory_mib', 'disk_mib', 'rootfs_mib')):
        raise Refusal('instance_parameters_changed', 'identity, machine and image dimensions cannot change in place')
    if manifest and params['max_machines'] < manifest['parameters']['max_machines']:
        raise Refusal('instance_parameters_changed', 'cannot lower admission capacity in place')
    checksums = read_checksums(assets_from / 'assets.sha256')
    missing = [name for name in SOURCE_ASSETS if name not in checksums or not (assets_from / name).is_file()]
    if missing:
        raise Refusal('assets_manifest_incomplete', ', '.join(missing))
    image_inputs = {name: hash_file(source_dir / name) for name in ('guest.py', 'init.sh')}
    image_inputs.update(source=checksums['rootfs.ext4'], size=args.rootfs_mib)
    if manifest and manifest.get('image_inputs') != image_inputs:
        raise Refusal('asset_conflict', 'different image inputs; no in-place replacement')
    rootfs = assets / 'rootfs.ext4'
    build_needed = not (manifest and manifest['files'].get('rootfs.ext4') and rootfs.exists())
    tools = {name: find_tool(name, args.tool_path) for name in ('debugfs', 'mkfs.ext4')} if build_needed else {}
    unit = layout['unit_name']
    shown = {key: str(value) for key, value in layout.items()}
    actions = [
        f'verify sha256 of {", ".join(str(assets_from / name) for name in SOURCE_ASSETS)} against assets.sha256',
        f'create {shown["assets"]} (0755) with install-manifest.json',
        *[f'copy {assets_from / name} to {shown["assets"]}/{name} and verify its sha256' for name in BINARIES],
        (f'extract {assets_from / "rootfs.ext4"} with debugfs rdump, add guest.py, init and user runner '
         f'(uid {RUNNER_ID}), build {shown["assets"]}/rootfs.ext4 with mkfs.ext4 -d ({args.rootfs_mib} MiB)'
         if build_needed else f'keep {shown["assets"]}/rootfs.ext4 (sha256 recorded)'),
        f'write {shown["assets"]}/worker.py, instance.env and assets.sha256',
        f'create {shown["state"]} (0700)',
        f'write {shown["unit"]}',
        'systemctl daemon-reload',
        f'systemctl enable --now {unit}',
    ]
    if args.dry_run:
        print(json.dumps({'instance': layout['name'], 'paths': logical_paths(layout), 'parameters': params,
                          'tools': tools, 'actions': actions}, indent=2, sort_keys=True))
        return
    absent = [name for name, path in tools.items() if not path]
    if absent:
        raise Refusal('missing_tool', f'{" and ".join(absent)} not found: install the e2fsprogs package '
                                      '(debugfs, mkfs.ext4) and run again; nothing was downloaded or installed')
    for name in SOURCE_ASSETS:
        if hash_file(assets_from / name) != checksums[name]:
            raise Refusal('asset_hash_mismatch', f'{assets_from / name} differs from assets.sha256')
    reinstall = manifest is not None
    changed = False
    assets.mkdir(mode=0o755, parents=True, exist_ok=True)
    manifest_path = assets / 'install-manifest.json'
    if manifest is None:
        manifest = {'managed_by': MANAGED_BY, 'instance': layout['name'], 'status': 'installing',
                    'paths': logical_paths(layout), 'parameters': params, 'files': {},
                    'objects': {'assets': resource_identity(host, layout, 'assets')}, 'image_inputs': image_inputs}
        changed |= write_if_changed(manifest_path, manifest_json(manifest), 0o644)
    for name in BINARIES:
        target = assets / name
        if target.exists():
            if hash_file(target) != checksums[name]:
                raise Refusal('asset_conflict', f'{target} differs from {assets_from}/assets.sha256')
            continue
        copy_verified(assets_from / name, target, checksums[name], 0o444 if name == 'vmlinux' else 0o755)
        changed = True
    if rootfs.exists():
        if hash_file(rootfs) != manifest['files'].get('rootfs.ext4'):
            raise Refusal('asset_conflict', f'{rootfs} differs from install-manifest.json')
    else:
        def record_hash(digest):
            manifest['files']['rootfs.ext4'] = digest
            write_if_changed(manifest_path, manifest_json(manifest), 0o644)
        build_rootfs(assets, assets_from / 'rootfs.ext4', source_dir, args.rootfs_mib,
                     tools['debugfs'], tools['mkfs.ext4'], record_hash)
        changed = True
    worker_code = (source_dir / 'worker.py').read_bytes()
    changed |= write_if_changed(assets / 'worker.py', worker_code, 0o644)
    changed |= write_if_changed(assets / 'instance.env', render_environment(layout, params).encode(), 0o644)
    manifest['files'].update({name: checksums[name] for name in BINARIES})
    manifest['files']['worker.py'] = hashlib.sha256(worker_code).hexdigest()
    listing = ''.join(f'{manifest["files"][name]}  {name}\n'
                      for name in ('firecracker', 'jailer', 'vmlinux', 'rootfs.ext4', 'worker.py'))
    changed |= write_if_changed(assets / 'assets.sha256', listing.encode(), 0o644)
    if host.real:
        boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
        if boot != manifest.get('runtime_boot'):
            for key in ('run', 'cgroup'):
                manifest['objects'].pop(key, None)
                manifest.get('publishing', {}).pop(key, None)
            manifest['runtime_boot'] = boot
            write_if_changed(manifest_path, manifest_json(manifest), 0o644)
    for key in ('state', 'unit', 'run', 'cgroup'):
        changed |= publish_resource(host, layout, key, manifest,
                                    render_unit(source_dir, layout).encode() if key == 'unit' else None)
    manifest.update({'status': 'installed', 'parameters': params})
    changed |= write_if_changed(manifest_path, manifest_json(manifest), 0o644)
    done, skipped = [], []
    if args.no_start:
        skipped += ['systemctl daemon-reload', f'systemctl enable --now {unit}']
    else:
        systemctl(host, ['daemon-reload'], done, skipped)
        systemctl(host, ['enable', '--now', unit], done, skipped)
        if reinstall and changed:
            # VMs keep running (KillMode=process) and the restarted worker adopts them.
            systemctl(host, ['restart', unit], done, skipped)
    socket_ready = None
    if host.real and not args.no_start:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
                    connection.settimeout(1)
                    connection.connect(str(layout['socket']))
                    _, uid, _ = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                    if uid != 0:
                        raise Refusal('instance_identity', 'worker UID mismatch')
                    request = {'agentId': str(uuid.uuid4()), 'op': 'instance', 'requestId': 'install-readiness'}
                    connection.sendall(json.dumps(request).encode() + b'\n')
                    reply = json.loads(connection.makefile('rb').readline(4096))
                    info = reply.get('result', {})
                    if (reply.get('ok') is not True or info.get('instance') != layout['name']
                            or info.get('isolation') != 'microvm' or info.get('maxMachines') != params['max_machines']):
                        raise Refusal('instance_identity', 'worker response mismatch')
                    socket_ready = True
                    break
            except (FileNotFoundError, ConnectionRefusedError, TimeoutError):
                time.sleep(0.2)
        if not socket_ready:
            raise Refusal('instance_not_ready', 'files installed but worker did not confirm readiness')
    print(json.dumps({'instance': layout['name'], 'changed': changed, 'paths': logical_paths(layout),
                      'files': manifest['files'], 'done': done, 'skipped': skipped, 'socketReady': socket_ready},
                     indent=2, sort_keys=True))


def cgroup_processes(cgroup):
    pids = []
    for directory, _, files in os.walk(cgroup):
        if 'cgroup.procs' in files:
            pids += [int(pid) for pid in (Path(directory) / 'cgroup.procs').read_text().split() if pid.isdigit()]
    return pids


def jail_processes(state):
    """Processes whose root directory lies inside this instance's jails (real host only)."""
    jails = str(state / 'jails') + '/'
    found = []
    for entry in Path('/proc').iterdir():
        if entry.name.isdigit():
            try:
                if (os.readlink(entry / 'root') + '/').startswith(jails):
                    found.append(int(entry.name))
            except (FileNotFoundError, ProcessLookupError):
                continue
    return found


def confirm_no_allocations(state):
    import sqlite3
    db = state / 'machines.sqlite'
    if db.exists():
        try:
            connection = sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)
            try:
                if connection.execute("SELECT 1 FROM retired_machines WHERE archive_path != '' LIMIT 1").fetchone():
                    # Keep the archive and its index together; do not resolve historical paths to decide ownership.
                    raise Refusal('instance_stop_uncertain', 'archive inventory remains; state was kept')
                for table in ('machines', 'launches', 'suite_round'):
                    if connection.execute(f'SELECT 1 FROM {table} LIMIT 1').fetchone():
                        raise Refusal('instance_stop_uncertain', 'allocation or launch remains; disks were kept')
            finally:
                connection.close()
        except sqlite3.Error:
            raise Refusal('instance_stop_uncertain', 'machine inventory unavailable; disks were kept') from None
    if any(state.glob('*.ext4')) or any(state.glob('*.preparing')) or any((state / 'jails/firecracker').glob('*')):
        raise Refusal('instance_stop_uncertain', 'unreconciled machine files; disks were kept')


def uninstall(args):
    host = Host(args.root)
    layout = instance_layout(args.instance)
    refuse_current_lab(layout)
    if host.real and not args.dry_run and os.geteuid() != 0:
        raise Refusal('root_required', 'run uninstall as root, or rehearse with --dry-run or --root DIR')
    manifest = load_manifest(host, layout)
    if manifest is None:
        if present_paths(host, layout):
            raise Refusal('instance_paths_unmanaged', ', '.join(present_paths(host, layout)))
        print(json.dumps({'instance': layout['name'], 'actions': [], 'done': [], 'skipped': []}, indent=2))
        return
    shown = {key: str(value) for key, value in layout.items()}
    unit = layout['unit_name']
    actions = [f'systemctl disable --now {unit}', 'verify empty machine inventory',
               f'wait until no process remains in {shown["cgroup"]}', f'remove {shown["unit"]}',
               'systemctl daemon-reload', f'remove {shown["cgroup"]}', f'remove {shown["run"]}',
               f'remove {shown["state"]}', f'remove {shown["assets"]}']
    if args.dry_run:
        print(json.dumps({'instance': layout['name'], 'actions': actions}, indent=2))
        return
    done, skipped = [], []
    if host.real:
        roots = [host.path(layout[key]) for key in ('assets', 'state', 'run', 'cgroup', 'unit')]
        for line in Path('/proc/self/mountinfo').read_text().splitlines():
            mount = Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), line.split()[4]))
            if any(root == mount or root in mount.parents for root in roots):
                raise Refusal('instance_paths_unmanaged', 'unexpected mount inside instance')
    if manifest.get('publishing'):
        raise Refusal('instance_paths_unmanaged', 'resource publication pending; finish reconciliation first')
    # Do not stop the controller underneath a request that already passed admission.
    fd = os.open(host.path(layout['assets']), os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refusal('instance_stop_uncertain', 'request in progress; retry before stopping') from None
        confirm_no_allocations(host.path(layout['state']))
        manifest['status'] = 'uninstalling'
        write_if_changed(host.path(layout['assets']) / 'install-manifest.json', manifest_json(manifest), 0o644)
        if host.path(layout['state']).is_dir():
            write_if_changed(host.path(layout['state']) / 'uninstall.pending', b'uninstalling\n', 0o600)
    finally:
        os.close(fd)
    if host.path(layout['unit']).exists():
        systemctl(host, ['disable', '--now', unit], done, skipped)
    if host.real:
        confirm_controller_stopped(unit)
    # KillMode=process leaves VMMs alive after the service stops; they all live in the instance cgroup.
    cgroup = host.path(layout['cgroup'])
    if cgroup.is_symlink() or any(host.path(layout[key]).resolve() != host.path(layout[key])
                                  for key in ('assets', 'run', 'state', 'unit', 'cgroup')):
        raise Refusal('instance_paths_unmanaged', 'cannot verify instance path')
    if cgroup.is_dir():
        # An occupant is not attributed merely by being under this path. Never signal the whole tree.
        deadline = time.monotonic() + args.kill_timeout_s
        while cgroup_processes(cgroup) and time.monotonic() < deadline:
            time.sleep(0.1)
        remaining = cgroup_processes(cgroup)
        if remaining:
            raise Refusal('instance_processes_remaining', f'{remaining[:10]}; disks were kept')
        done.append(f'wait until no process remains in {shown["cgroup"]}')
    if host.real and cgroup.exists():
        fields = dict(line.split() for line in (cgroup / 'cgroup.events').read_text().splitlines())
        if fields.get('populated') != '0':
            raise Refusal('instance_stop_uncertain', 'cgroup tree is not confirmed empty')
    if host.real:
        remaining = jail_processes(host.path(layout['state']))
        if remaining:
            raise Refusal('instance_processes_remaining', f'{remaining[:10]} inside the jails; disks were kept')
    confirm_no_allocations(host.path(layout['state']))
    done.append('verify empty machine inventory')
    unit_path = host.path(layout['unit'])
    if unit_path.exists() or unit_path.is_symlink():
        unit_path.unlink()
        done.append(f'remove {shown["unit"]}')
        systemctl(host, ['daemon-reload'], done, skipped)
        systemctl(host, ['reset-failed', unit], done, skipped, check=False)
    if cgroup.is_dir():
        if host.real:
            # cgroupfs only allows rmdir, deepest directories first.
            for directory, _, _ in sorted(os.walk(cgroup), key=lambda entry: -len(Path(entry[0]).parts)):
                os.rmdir(directory)
        else:
            shutil.rmtree(cgroup)
        done.append(f'remove {shown["cgroup"]}')
    for key in ('run', 'state', 'assets'):
        path = host.path(layout[key])
        if path.is_symlink():
            path.unlink()
        elif path.exists():
            shutil.rmtree(path)
        else:
            continue
        done.append(f'remove {shown[key]}')
    print(json.dumps({'instance': layout['name'], 'done': done, 'skipped': skipped}, indent=2))


def parser():
    main = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = main.add_subparsers(dest='command', required=True)
    for name in ('install', 'uninstall'):
        command = commands.add_parser(name)
        command.add_argument('--instance', required=True, help='suffix of firecracker-lab-<instance>, e.g. factory')
        command.add_argument('--root', default='/', help='rehearse below this directory instead of the real host')
        command.add_argument('--dry-run', action='store_true', help='print the plan and change nothing')
        if name == 'uninstall':
            command.add_argument('--kill-timeout-s', type=float, default=20)
            continue
        command.add_argument('--client-uid', type=int, required=True)
        command.add_argument('--client-gid', type=int, help='defaults to the primary group of --client-uid')
        command.add_argument('--uid-base', type=int, required=True)
        command.add_argument('--assets-from', required=True, help='existing lab directory with assets.sha256')
        command.add_argument('--max-machines', type=int, default=2)
        command.add_argument('--vcpu', type=int, default=1)
        command.add_argument('--memory-mib', type=int, default=256)
        command.add_argument('--disk-mib', type=int, default=256)
        command.add_argument('--exec-timeout-s', type=int, default=30)
        command.add_argument('--output-limit', type=int, default=32768)
        command.add_argument('--file-limit', type=int, default=65536)
        command.add_argument('--rootfs-mib', type=int, default=256)
        command.add_argument('--no-start', action='store_true', help='install files but do not start the service')
        command.add_argument('--source-dir', default=str(Path(__file__).resolve().parent))
        command.add_argument('--tool-path', default=os.environ.get('PATH', '') + ':/usr/sbin:/sbin')
    return main


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        host = Host(args.root)
        if host.real and not args.dry_run and os.geteuid() != 0:
            raise Refusal('root_required')
        # Serialize all instance managers, including UID reservations, on the same existing directory.
        fd = os.open(host.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            (install if args.command == 'install' else uninstall)(args)
        finally:
            os.close(fd)
    except Refusal as refusal:
        print(f'erro: {refusal}', file=sys.stderr)
        return 1
    except (OSError, subprocess.CalledProcessError) as error:
        print(f'erro: operation_failed: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
