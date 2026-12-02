# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
"""Trusted host controller. Only UUID-bound guest operations cross this socket.

Locks: a per-VM lock serializes everything that boots, stops or changes a VM's generation; the database lock is the
innermost one and is held only for short statements and transactions. `cancel`, `run_status` and `ack` never take the
VM lock. The run lease (at most one command in the installation) is a row, taken and given back only inside
transactions that also record the reason.
"""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import socketserver
import stat
import sqlite3
import struct
import subprocess
import threading
import time
import uuid

def lab_configuration(environ=None, exists=None):
    environ = os.environ if environ is None else environ
    exists = Path.exists if exists is None else exists
    current_state = Path('/var/lib/firecracker-lab')
    legacy_state = Path('/var/lib/clawdia-fc-lab')
    explicit = environ.get('FIRECRACKER_LAB_STATE', environ.get('CLAWDIA_FC_STATE'))
    if explicit is None and exists(current_state) and exists(legacy_state):
        raise ValueError('ambiguous_lab_state: set FIRECRACKER_LAB_STATE explicitly')
    legacy = (explicit == str(legacy_state)
              or ('CLAWDIA_FC_STATE' in environ and 'FIRECRACKER_LAB_STATE' not in environ)
              or (explicit is None and exists(legacy_state)))
    base = Path(explicit) if explicit is not None else legacy_state if legacy else current_state
    defaults = {
        'STATE': base,
        'ASSETS': Path('/opt/clawdia-firecracker-lab' if legacy else '/opt/firecracker-lab'),
        'SOCKET': Path('/run/clawdia-firecracker-lab/worker.sock' if legacy else '/run/firecracker-lab/worker.sock'),
        'CGROUP': Path('/sys/fs/cgroup/clawdia-fc-lab' if legacy else '/sys/fs/cgroup/firecracker-lab'),
    }
    paths = {key: Path(environ.get('FIRECRACKER_LAB_' + key, environ.get('CLAWDIA_FC_' + key, str(value))))
             for key, value in defaults.items()}
    paths['CLIENT_UID'] = int(environ.get('FIRECRACKER_LAB_CLIENT_UID', environ.get('CLAWDIA_FC_CLIENT_UID', '1000')))
    paths['MAX_MACHINES'] = int(environ.get('FIRECRACKER_LAB_MAX_MACHINES', environ.get('CLAWDIA_FC_MAX_MACHINES', '4')))
    return paths


_config = lab_configuration()
BASE, ASSETS, SOCKET, CGROUP = (_config[key] for key in ('STATE', 'ASSETS', 'SOCKET', 'CGROUP'))
ALLOWED_UID, MAX_MACHINES = (_config[key] for key in ('CLIENT_UID', 'MAX_MACHINES'))

DISK_BYTES = 256 * 1024 * 1024
COMMAND_LIMIT = 4096
TIMEOUT_MAX = 120
# The last seconds before the deadline belong to reconciliation (cancel, run_status, release).
RECONCILE_SECONDS = 20
# Cleanup in the guest, the done record and the answer, after the command's own timeout.
DISPATCH_MARGIN = 5
CGROUP_SECONDS = 5
OPERATOR_UID = 0
# Codes the service may see; anything else is the generic failure.
CODES = {'vm_quarantined', 'vm_maintenance', 'vm_busy', 'machine_retired', 'machine_capacity_exceeded',
         'request_conflict', 'unauthorized_operator', 'disk_unverified'}
# Disposable file the rollback probe writes. Created before the first pre-v2 copy, so the restored disk has it; the
# guest refuses hidden names, hence no leading dot. The agent's own files are only ever read by a probe.
PROBE_SENTINEL = 'clawdia-probe'
PROBE_SENTINEL_CONTENT = 'Sentinela da sonda de manutenção do Element Agents. Pode ser apagada.\n'
MAINTENANCE_OPS = {'maintenance_begin', 'maintenance_snapshot', 'maintenance_journal', 'maintenance_swap',
                   'maintenance_probe', 'maintenance_rollback', 'maintenance_end', 'maintenance_status'}
_ZERO = bytes(1 << 20)


def identity(value):
    if not isinstance(value, str) or str(uuid.UUID(value)) != value:
        raise ValueError('invalid_agent')
    return value


def reset_jail_devices(root, cgroup):
    # Jailer creates these nodes exclusively, so a stopped jail needs fresh ones.
    processes = cgroup / 'cgroup.procs'
    if processes.exists() and processes.read_text().strip():
        raise ValueError('machine_still_running')
    devices = [('dev/net/tun', 10, 200), ('dev/kvm', 10, 232), ('dev/urandom', 1, 9)]
    present = []
    for relative, major, minor in devices:
        path = root / relative
        if any(parent.is_symlink() for parent in (root / 'dev', root / 'dev/net')):
            raise ValueError('unexpected_jail_device')
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISCHR(info.st_mode) or info.st_rdev != os.makedev(major, minor):
            raise ValueError('unexpected_jail_device')
        present.append(path)
    for path in present:
        path.unlink()


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        while chunk := f.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def sparse_copy(source, target):
    """Copy skipping all-zero blocks, fsync, and return the source hash. The target must not exist."""
    digest = hashlib.sha256()
    with open(source, 'rb') as src, open(target, 'xb') as dst:
        while chunk := src.read(1 << 20):
            digest.update(chunk)
            if chunk == _ZERO[:len(chunk)]:
                dst.seek(len(chunk), os.SEEK_CUR)
            else:
                dst.write(chunk)
        dst.truncate(src.tell())
        dst.flush()
        os.fsync(dst.fileno())
    return digest.hexdigest()


def make_disk(path):
    with path.open('xb') as f:
        f.truncate(DISK_BYTES)
    subprocess.run(['mkfs.ext4', '-q', '-F', str(path)], check=True, capture_output=True)


class Worker:
    def __init__(self):
        BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.vm_guard = threading.Lock()
        self.vm_locks = {}
        self.inflight = set()
        self.db = sqlite3.connect(BASE / 'machines.sqlite', isolation_level=None, check_same_thread=False)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS machines (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
                generation TEXT NOT NULL, token TEXT NOT NULL, desired TEXT NOT NULL,
                observed TEXT NOT NULL, pid INTEGER, process_start TEXT
            );
            CREATE TABLE IF NOT EXISTS restarts (
                agent TEXT, request TEXT, generation TEXT, result TEXT, PRIMARY KEY(agent,request)
            );
            CREATE TABLE IF NOT EXISTS retired_machines (
                id TEXT PRIMARY KEY, retired_at TEXT NOT NULL,
                archive_path TEXT NOT NULL, manifest_sha256 TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS run_lease (
                id INTEGER PRIMARY KEY CHECK(id=1), call_id TEXT, agent TEXT, vm_generation TEXT, since REAL
            );
            INSERT OR IGNORE INTO run_lease (id) VALUES (1);
            CREATE TABLE IF NOT EXISTS run_requests (
                call_id TEXT PRIMARY KEY, agent TEXT NOT NULL, event_id TEXT, fingerprint TEXT,
                state TEXT NOT NULL CHECK(state IN ('queued','dispatched','concluded','not_started','cancelled',
                    'uncertain','releasing','released')),
                result TEXT, release_result TEXT, deadline REAL, vm_generation TEXT,
                service_acked INTEGER NOT NULL DEFAULT 0, guest_acked INTEGER NOT NULL DEFAULT 0, created REAL
            );
            CREATE TABLE IF NOT EXISTS quarantine (agent TEXT PRIMARY KEY, call_id TEXT, since REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS maintenance (
                agent TEXT PRIMARY KEY, phase TEXT NOT NULL, started_at REAL NOT NULL, pre_v2_sha256 TEXT, probe TEXT
            );
            -- The first and only pre-v2 copy of each workspace, taken from a v1 rootfs; kept after the maintenance.
            CREATE TABLE IF NOT EXISTS pre_v2_snapshots (agent TEXT PRIMARY KEY, sha256 TEXT NOT NULL, created REAL NOT NULL);
            -- Inode of each disk the worker created in a jail; a boot refuses a disk that is not that file.
            CREATE TABLE IF NOT EXISTS disks (agent TEXT NOT NULL, name TEXT NOT NULL, inode INTEGER NOT NULL,
                PRIMARY KEY(agent, name));
        ''')
        if not self.db.execute("SELECT 1 FROM pragma_table_info('disks') WHERE name='epoch'").fetchone():
            # Identity of a workspace's content: renewed whenever the worker creates or restores the disk.
            self.db.execute('ALTER TABLE disks ADD COLUMN epoch TEXT')
        if not self.db.execute("SELECT 1 FROM pragma_table_info('machines') WHERE name='protocol_generation'").fetchone():
            # The generation whose guest confirmed protocol 2 by an authenticated status; `run` needs it.
            self.db.execute('ALTER TABLE machines ADD COLUMN protocol_generation TEXT')
        self.db.row_factory = sqlite3.Row
        self.recover_runs()

    # Database helpers: the lock is innermost and short.
    def one(self, sql, args=()):
        with self.lock:
            return self.db.execute(sql, args).fetchone()

    def rows(self, sql, args=()):
        with self.lock:
            return self.db.execute(sql, args).fetchall()

    def write(self, sql, args=()):
        with self.lock:
            return self.db.execute(sql, args).rowcount

    @contextmanager
    def tx(self):
        with self.lock:
            self.db.execute('BEGIN IMMEDIATE')
            try:
                yield
            except BaseException:
                self.db.execute('ROLLBACK')
                raise
            self.db.execute('COMMIT')

    def vm_lock(self, agent):
        with self.vm_guard:
            return self.vm_locks.setdefault(agent, threading.RLock())

    def get(self, agent):
        return self.one('SELECT * FROM machines WHERE id=?', (identity(agent),))

    def root(self, agent):
        return BASE / 'jails' / 'firecracker' / agent / 'root'

    def pre_v2(self, agent):
        # Outside the jail: the VMM's UID owns the jail directory and could replace a file there.
        return BASE / 'pre-v2' / agent / 'workspace.ext4.pre-v2'

    def lease(self):
        return self.one('SELECT * FROM run_lease WHERE id=1')

    def request_row(self, key):
        return self.one('SELECT * FROM run_requests WHERE call_id=?', (key,))

    def alive(self, row):
        if not row or not row['pid']:
            return False
        try:
            fields = Path(f"/proc/{row['pid']}/stat").read_text().split()
            return fields[21] == row['process_start'] and fields[2] != 'Z'
        except OSError:
            return False

    def recover(self, row):
        if row and not self.alive(row):
            try:
                pid = int((self.root(row['id']) / 'firecracker.pid').read_text())
                if os.readlink(f'/proc/{pid}/root') != str(self.root(row['id'])):
                    return row
                if Path(f'/proc/{pid}').stat().st_uid != 300000 + row['sequence']:
                    return row
                started = Path(f'/proc/{pid}/stat').read_text().split()[21]
                self.write('UPDATE machines SET pid=?,process_start=? WHERE id=?', (pid, started, row['id']))
                return self.get(row['id'])
            except (OSError, ValueError):
                pass
        return row

    def guest(self, row, op, key, timeout=10, **args):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(max(0.5, timeout))
            sock.connect(str(self.root(row['id']) / 'vsock'))
            sock.sendall(b'CONNECT 5000\n')
            stream = sock.makefile('rb')
            if not stream.readline(80).startswith(b'OK '):
                raise ValueError('guest_not_ready')
            payload = {'op': op, 'requestId': key, 'generation': row['generation'], 'token': row['token'], **args}
            sock.sendall(json.dumps(payload).encode() + b'\n')
            line = stream.readline(512000)
            if not line.endswith(b'\n'):
                raise ValueError('invalid_guest_response')
            result = json.loads(line)
            if not result.get('ok') or result.get('generation') != row['generation']:
                raise ValueError('guest_operation_failed')
            return result

    # Every path that boots a VM goes through here, under the VM lock, before any generation change.
    def check_bootable(self, agent, maintenance=False):
        if not maintenance and self.one('SELECT 1 FROM maintenance WHERE agent=?', (agent,)):
            raise ValueError('vm_maintenance')
        if self.one('SELECT 1 FROM quarantine WHERE agent=?', (agent,)):
            raise ValueError('vm_quarantined')

    def check_generation_free(self, agent):
        """While a run lease of this agent exists, its generation must not change."""
        if self.lease()['agent'] == agent:
            raise ValueError('vm_busy')

    def confirm(self, row, result):
        protocol = result.get('protocol') == 2 and not result.get('cleanupPending')
        self.write("UPDATE machines SET observed='ready',protocol_generation=? WHERE id=? AND generation=?",
                   (row['generation'] if protocol else None, row['id'], row['generation']))

    def ensure(self, agent, maintenance=False):
        with self.vm_lock(agent):
            return self._ensure(agent, maintenance)

    def _ensure(self, agent, maintenance=False):
        if self.one('SELECT 1 FROM retired_machines WHERE id=?', (identity(agent),)):
            raise ValueError('machine_retired')
        self.check_bootable(agent, maintenance)
        row = self.get(agent)
        if not row:
            if self.one('SELECT COUNT(*) FROM machines')[0] >= MAX_MACHINES:
                raise ValueError('machine_capacity_exceeded')
            self.write('INSERT INTO machines (id,generation,token,desired,observed) VALUES (?,?,?,?,?)',
                       (agent, str(uuid.uuid4()), secrets.token_hex(32), 'running', 'preparing'))
            row = self.get(agent)
        # A lease of this agent freezes its VM: neither a status nor a new generation until it is given back.
        self.check_generation_free(agent)
        row = self.recover(row)
        if self.alive(row):
            result = self.guest(row, 'status', 'status-' + str(uuid.uuid4()))
            self.confirm(row, result)
            return self.status(self.get(agent), result)
        if row['observed'] in ('ready', 'stopped'):
            self.write("UPDATE machines SET generation=?,token=?,desired='running',observed='preparing',"
                       "protocol_generation=NULL WHERE id=?", (str(uuid.uuid4()), secrets.token_hex(32), agent))
            row = self.get(agent)
        self.boot(row, maintenance=maintenance)
        row = self.get(agent)
        result = self.guest(row, 'status', 'status-' + str(uuid.uuid4()))
        self.confirm(row, result)
        return self.status(self.get(agent), result)

    def status(self, row, result):
        return {'agentId': row['id'], 'generation': row['generation'], 'bootId': result['bootId'],
                'state': 'ready', 'vcpu': 1, 'memoryMiB': 256, 'workspaceMiB': 256,
                'protocol': 2 if row['protocol_generation'] == row['generation'] else 1}

    def record_disk(self, agent, path):
        """Inode of a disk the worker just created or restored, with a new epoch: the guest takes ownership of a
        workspace again whenever its epoch changes (a rollback restores a disk the agent UID does not own)."""
        self.write('INSERT OR REPLACE INTO disks (agent,name,inode,epoch) VALUES (?,?,?,?)',
                   (agent, path.name, path.lstat().st_ino, str(uuid.uuid4())))

    def workspace_epoch(self, agent):
        row = self.one("SELECT epoch FROM disks WHERE agent=? AND name='workspace.ext4'", (agent,))
        if row and row[0]:
            return row[0]
        if row:
            # A record from before epochs: one epoch from now on.
            self.write("UPDATE disks SET epoch=? WHERE agent=? AND name='workspace.ext4'", (str(uuid.uuid4()), agent))
        else:
            self.record_disk(agent, self.root(agent) / 'workspace.ext4')
        return self.one("SELECT epoch FROM disks WHERE agent=? AND name='workspace.ext4'", (agent,))[0]

    def boot_args(self, row):
        return ('console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda ro init=/init '
                f"clawdia_token={row['token']} clawdia_generation={row['generation']} "
                f"clawdia_workspace={self.workspace_epoch(row['id'])}")

    def verified_disk(self, agent, path):
        """The file the worker created: a regular file, never a link, with the recorded inode."""
        try:
            info = path.lstat()
        except FileNotFoundError:
            return False
        recorded = self.one('SELECT inode FROM disks WHERE agent=? AND name=?', (agent, path.name))
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not recorded or recorded[0] != info.st_ino:
            raise ValueError('disk_unverified')
        return True

    def prepare_disks(self, root, uid, agent=None):
        """Disks of one boot: rootfs, workspace and, when present, the journal; both writable ones in Writeback."""
        agent = agent or root.parent.name
        disk = root / 'workspace.ext4'
        journal = root / 'journal.ext4'
        if not disk.exists():
            # A new jail never had a v1 workspace: it starts with its journal.
            if not journal.exists():
                make_disk(journal)
                self.record_disk(agent, journal)
            make_disk(disk)
        if not self.one('SELECT 1 FROM disks WHERE agent=? AND name=?', (agent, disk.name)):
            # A workspace from before the inode record: taken as it is now, once.
            self.record_disk(agent, disk)
        self.verified_disk(agent, disk)
        has_journal = self.verified_disk(agent, journal)
        if has_journal and journal.lstat().st_ino == disk.lstat().st_ino:
            raise ValueError('disk_unverified')
        drives = [
            {'drive_id': 'rootfs', 'path_on_host': '/rootfs.ext4', 'is_root_device': True, 'is_read_only': True},
            # Writeback passes the guest's flushes on to the host file.
            {'drive_id': 'workspace', 'path_on_host': '/workspace.ext4', 'is_root_device': False,
             'is_read_only': False, 'cache_type': 'Writeback'},
        ]
        for path in (disk, journal):
            if path.exists():
                os.chown(path, uid, uid)
                os.chmod(path, 0o600)
        if has_journal:
            drives.append({'drive_id': 'journal', 'path_on_host': '/journal.ext4', 'is_root_device': False,
                           'is_read_only': False, 'cache_type': 'Writeback'})
        return drives

    def boot(self, row, maintenance=False):
        agent = row['id']
        self.check_bootable(agent, maintenance)
        root = self.root(agent)
        root.mkdir(parents=True, exist_ok=True)
        reset_jail_devices(root, CGROUP / agent)
        uid = 300000 + row['sequence']
        os.chown(root, uid, uid)
        for name in ('vmlinux', 'rootfs.ext4'):
            dest = root / name
            if not dest.exists():
                os.link(ASSETS / name, dest)
        drives = self.prepare_disks(root, uid, agent)
        for name in ('api.sock', 'vsock', 'firecracker.pid'):
            (root / name).unlink(missing_ok=True)
        config = {
            'boot-source': {'kernel_image_path': '/vmlinux', 'boot_args': self.boot_args(row)},
            'drives': drives,
            'machine-config': {'vcpu_count': 1, 'mem_size_mib': 256, 'smt': False},
            'vsock': {'guest_cid': row['sequence'] + 3, 'uds_path': '/vsock'}
        }
        conf = root / 'config.json'
        conf.write_text(json.dumps(config))
        os.chown(conf, uid, uid)
        os.chmod(conf, 0o600)
        self.write("UPDATE machines SET observed='booting',pid=NULL,process_start=NULL WHERE id=?", (agent,))
        args = [str(ASSETS / 'jailer'), '--id', agent, '--exec-file', str(ASSETS / 'firecracker'),
                '--uid', str(uid), '--gid', str(uid), '--chroot-base-dir', str(BASE / 'jails'),
                '--new-pid-ns', '--cgroup-version', '2', '--parent-cgroup', str(CGROUP.relative_to('/sys/fs/cgroup')),
                '--cgroup', 'cpu.max=100000 100000', '--cgroup', 'memory.max=402653184',
                '--cgroup', 'pids.max=64', '--resource-limit', 'no-file=256', '--resource-limit', 'fsize=268435456',
                '--', '--config-file', '/config.json', '--api-sock', '/api.sock']
        log = (BASE / f'{agent}.log').open('ab')
        proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, close_fds=True)
        log.close()
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            pid_file = root / 'firecracker.pid'
            if pid_file.exists():
                try:
                    pid = int(pid_file.read_text())
                    started = Path(f'/proc/{pid}/stat').read_text().split()[21]
                    self.write('UPDATE machines SET pid=?,process_start=? WHERE id=?', (pid, started, agent))
                    row = self.get(agent)
                    self.guest(row, 'status', 'boot-' + str(uuid.uuid4()))
                    self.write("UPDATE machines SET observed='ready' WHERE id=?", (agent,))
                    return
                except (OSError, ValueError):
                    pass
            if proc.poll() is not None and proc.returncode != 0:
                break
            time.sleep(0.15)
        self.stop(agent)
        raise ValueError('machine_boot_failed')

    def cgroup_procs(self, agent):
        try:
            text = (CGROUP / agent / 'cgroup.procs').read_text()
        except FileNotFoundError:
            return []
        return [int(pid) for pid in text.split()]

    def empty_cgroup(self, agent):
        """The jailer's cgroup must be empty before a VM counts as stopped, PID recovered or not."""
        pids = self.cgroup_procs(agent)
        if not pids:
            return
        deadline = time.monotonic() + CGROUP_SECONDS
        while pids:
            for pid in pids:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if time.monotonic() >= deadline:
                if self.cgroup_procs(agent):
                    raise ValueError('machine_stop_uncertain')
                return
            time.sleep(0.05)
            pids = self.cgroup_procs(agent)

    def stop(self, agent):
        row = self.recover(self.get(agent))
        if row and self.alive(row):
            try:
                self.guest(row, 'sync', 'stop-' + str(uuid.uuid4()))
            except (OSError, ValueError):
                pass
            os.kill(row['pid'], signal.SIGTERM)
            deadline = time.monotonic() + 10
            while self.alive(row) and time.monotonic() < deadline:
                time.sleep(0.1)
            if self.alive(row):
                os.kill(row['pid'], signal.SIGKILL)
                deadline = time.monotonic() + 2
                while self.alive(row) and time.monotonic() < deadline:
                    time.sleep(0.05)
                if self.alive(row):
                    raise ValueError('machine_stop_uncertain')
        self.empty_cgroup(agent)
        self.write("UPDATE machines SET desired='stopped',observed='stopped',pid=NULL,process_start=NULL WHERE id=?",
                   (agent,))

    def restart(self, agent, key):
        with self.vm_lock(agent):
            row = self.get(agent)
            if not row:
                raise ValueError('machine_not_found')
            old = self.one('SELECT generation,result FROM restarts WHERE agent=? AND request=?', (agent, key))
            if old and old[1]:
                return json.loads(old[1])
            # Refused before the stop and before any generation change.
            self.check_bootable(agent)
            self.check_generation_free(agent)
            target = old[0] if old else str(uuid.uuid4())
            if not old:
                self.write('INSERT INTO restarts (agent,request,generation) VALUES (?,?,?)', (agent, key, target))
            if row['generation'] != target:
                self.stop(agent)
                self.write("UPDATE machines SET generation=?,token=?,desired='running',observed='preparing',"
                           "protocol_generation=NULL WHERE id=?", (target, secrets.token_hex(32), agent))
            result = self._ensure(agent)
            self.write('UPDATE restarts SET result=? WHERE agent=? AND request=?', (json.dumps(result), agent, key))
            return result

    # Runs.
    def recover_runs(self):
        """At startup: a lease whose request has no conclusive result means the VM is quarantined."""
        now = time.time()
        with self.tx():
            lease = self.db.execute('SELECT * FROM run_lease WHERE id=1').fetchone()
            if lease['call_id']:
                request = self.db.execute('SELECT * FROM run_requests WHERE call_id=?', (lease['call_id'],)).fetchone()
                if request and request['state'] == 'dispatched':
                    self.db.execute("UPDATE run_requests SET state='uncertain' WHERE call_id=?", (lease['call_id'],))
                # A lease never belongs to a queued or concluded request: corrupt state also stays held.
                self.db.execute('INSERT OR IGNORE INTO quarantine VALUES (?,?,?)',
                                (lease['agent'], lease['call_id'], now))
            for request in self.db.execute("SELECT * FROM run_requests WHERE state='dispatched'").fetchall():
                self.db.execute("UPDATE run_requests SET state='uncertain' WHERE call_id=?", (request['call_id'],))
                self.db.execute('INSERT OR IGNORE INTO quarantine VALUES (?,?,?)',
                                (request['agent'], request['call_id'], now))

    def describe(self, key, agent=None):
        row = self.request_row(key)
        if not row or (agent and row['agent'] != agent):
            return {'state': 'absent', 'callId': key}
        result = json.loads(row['result']) if row['result'] else None
        state = row['state']
        if state == 'concluded':
            shown = 'recorded'
        elif state in ('not_started', 'cancelled'):
            shown = 'not_started'
        elif state in ('queued', 'dispatched') and key in self.inflight:
            shown = 'in_progress'
        elif state == 'queued':
            shown = 'queued'
        else:
            shown = 'uncertain'
        response = {'state': shown, 'callId': key, 'result': result}
        if row['release_result']:
            response['release'] = json.loads(row['release_result'])
        return response

    def refuse(self, key, reason):
        """`not_started` before dispatch: the request is still queued, so it never had the lease."""
        self.write("UPDATE run_requests SET state='not_started',result=? WHERE call_id=? AND state='queued'",
                   (json.dumps({'outcome': 'not_started', 'reason': reason}), key))

    def conclude(self, key, result):
        """Conclusive result and lease given back in one transaction; loses to a release that started first."""
        state = 'not_started' if result['outcome'] == 'not_started' else 'concluded'
        with self.tx():
            changed = self.db.execute("UPDATE run_requests SET state=?,result=? WHERE call_id=? AND state='dispatched'",
                                      (state, json.dumps(result), key)).rowcount
            if changed:
                self.db.execute('UPDATE run_lease SET call_id=NULL,agent=NULL,vm_generation=NULL,since=NULL '
                                'WHERE id=1 AND call_id=?', (key,))
        return changed == 1

    def recover_from_journal(self, agent, key, timeout=10):
        """A `done` the guest recorded but whose answer was lost: read it from the journal of the generation the
        command was dispatched to, and conclude through the same transition a release takes. True if concluded."""
        request = self.request_row(key)
        if not request or request['agent'] != agent or request['state'] not in ('dispatched', 'uncertain'):
            return None
        machine = self.recover(self.get(agent))
        if not machine or machine['generation'] != request['vm_generation'] or not self.alive(machine):
            return None
        try:
            journal = self.guest(machine, 'run_status', key, timeout=timeout)
        except (OSError, ValueError):
            return None
        if journal.get('state') != 'done' or journal.get('outcome') not in ('completed', 'timed_out'):
            return None
        meta = {k: journal[k] for k in ('outcome', 'exit_code', 'run_ms', 'stdout_meta', 'stderr_meta',
                                        'output_pruned') if k in journal}
        with self.tx():
            lease = self.db.execute('SELECT * FROM run_lease WHERE id=1').fetchone()
            if lease['call_id'] != key or lease['vm_generation'] != request['vm_generation']:
                return None
            changed = self.db.execute("UPDATE run_requests SET state='concluded',result=? WHERE call_id=? "
                                      "AND state IN ('dispatched','uncertain')", (json.dumps(meta), key)).rowcount
            if not changed:
                return None
            self.db.execute('UPDATE run_lease SET call_id=NULL,agent=NULL,vm_generation=NULL,since=NULL '
                            'WHERE id=1 AND call_id=?', (key,))
            self.db.execute('DELETE FROM quarantine WHERE agent=? AND call_id=?', (agent, key))
        return journal

    def mark_uncertain(self, agent, key):
        with self.tx():
            changed = self.db.execute("UPDATE run_requests SET state='uncertain' WHERE call_id=? AND state='dispatched'",
                                      (key,)).rowcount
            if changed:
                self.db.execute('INSERT OR IGNORE INTO quarantine VALUES (?,?,?)', (agent, key, time.time()))

    def forward_acks(self, agent, row, timeout=5):
        ids = [r[0] for r in self.rows("SELECT call_id FROM run_requests WHERE agent=? AND state='concluded' AND "
                                       "service_acked=1 AND guest_acked=0 LIMIT 256", (agent,))]
        if not ids or not self.alive(row):
            return
        try:
            self.guest(row, 'ack', 'ack-' + str(uuid.uuid4()), timeout=timeout, callIds=ids)
        except (OSError, ValueError):
            return
        with self.lock:
            for call_id in ids:
                self.db.execute('UPDATE run_requests SET guest_acked=1 WHERE call_id=?', (call_id,))

    def run(self, agent, key, request, maintenance=False):
        command = request.get('command')
        timeout_s = request.get('timeoutS')
        workdir = request.get('workdir', '.')
        event = request.get('eventId')
        deadline = request.get('deadlineMs')
        if (not isinstance(command, str) or not command or len(command.encode('utf-8')) > COMMAND_LIMIT
                or not isinstance(timeout_s, int) or isinstance(timeout_s, bool) or not 1 <= timeout_s <= TIMEOUT_MAX
                or not isinstance(workdir, str) or len(workdir) > 240
                or not isinstance(event, str) or not 1 <= len(event) <= 256
                or not isinstance(deadline, (int, float)) or isinstance(deadline, bool)):
            raise ValueError('invalid_request')
        deadline = deadline / 1000
        fingerprint = hashlib.sha256(json.dumps([agent, event, command, timeout_s, workdir]).encode()).hexdigest()
        arrived = time.monotonic()
        with self.tx():
            old = self.db.execute('SELECT agent,fingerprint FROM run_requests WHERE call_id=?', (key,)).fetchone()
            if not old:
                self.db.execute("INSERT INTO run_requests (call_id,agent,event_id,fingerprint,state,deadline,created) "
                                "VALUES (?,?,?,?,'queued',?,?)", (key, agent, event, fingerprint, deadline, time.time()))
        if old:
            # A known call ID returns its state and is never dispatched again.
            if old['agent'] != agent or (old['fingerprint'] and old['fingerprint'] != fingerprint):
                raise ValueError('request_conflict')
            return self.describe(key)
        self.inflight.add(key)
        try:
            return self._run(agent, key, command, timeout_s, workdir, deadline, arrived, maintenance)
        finally:
            self.inflight.discard(key)

    def _run(self, agent, key, command, timeout_s, workdir, deadline, arrived, maintenance):
        boot_ms = 0
        while True:
            with self.vm_lock(agent):
                try:
                    before = time.monotonic()
                    alive = self.alive(self.recover(self.get(agent)))
                    self._ensure(agent, maintenance)
                    if not alive:
                        boot_ms += int((time.monotonic() - before) * 1000)
                except ValueError as error:
                    code = str(error)
                    self.refuse(key, code if code in CODES else 'machine_unavailable')
                    return self.describe(key)
                except (OSError, sqlite3.Error, subprocess.SubprocessError):
                    self.refuse(key, 'machine_unavailable')
                    return self.describe(key)
                row = self.get(agent)
                if row['protocol_generation'] != row['generation']:
                    self.refuse(key, 'guest_outdated')
                    return self.describe(key)
                # Before the lease: acknowledged receipts become prunable in the guest.
                self.forward_acks(agent, row, timeout=2)
                with self.tx():
                    state = self.db.execute('SELECT state FROM run_requests WHERE call_id=?', (key,)).fetchone()[0]
                    if state != 'queued':
                        taken = None
                    elif time.time() + timeout_s + DISPATCH_MARGIN > deadline - RECONCILE_SECONDS:
                        self.db.execute("UPDATE run_requests SET state='not_started',result=? WHERE call_id=?",
                                        (json.dumps({'outcome': 'not_started', 'reason': 'deadline'}), key))
                        taken = None
                    else:
                        taken = self.db.execute('UPDATE run_lease SET call_id=?,agent=?,vm_generation=?,since=? '
                                                'WHERE id=1 AND call_id IS NULL',
                                                (key, agent, row['generation'], time.time())).rowcount
                        if taken:
                            self.db.execute("UPDATE run_requests SET state='dispatched',vm_generation=? "
                                            "WHERE call_id=? AND state='queued'", (row['generation'], key))
                if taken is None:
                    return self.describe(key)
                if taken:
                    break
            # The lease belongs to another command: wait while the deadline still allows a dispatch.
            if time.time() + timeout_s + DISPATCH_MARGIN + 0.25 > deadline - RECONCILE_SECONDS:
                self.refuse(key, 'busy')
                return self.describe(key)
            time.sleep(0.25)
        wait_ms = int((time.monotonic() - arrived) * 1000) - boot_ms
        response = None
        try:
            remaining = deadline - RECONCILE_SECONDS - time.time()
            response = self.guest(row, 'run', key, timeout=remaining, command=command, timeoutS=timeout_s,
                                  workdir=workdir)
        except (OSError, ValueError):
            response = None
        outcome = response.get('outcome') if isinstance(response, dict) else None
        timings = {'boot_ms': boot_ms, 'wait_ms': max(0, wait_ms)}
        if outcome in ('completed', 'timed_out', 'not_started'):
            meta = {k: response[k] for k in ('outcome', 'exit_code', 'reason', 'run_ms', 'stdout_meta',
                                             'stderr_meta', 'replayed', 'output_pruned') if k in response}
            if self.conclude(key, {**meta, **timings}):
                described = self.describe(key)
                if outcome != 'not_started':
                    described.update(stdout=response.get('stdout', ''), stderr=response.get('stderr', ''))
                return described
            return self.describe(key)
        # The answer was lost, not necessarily the result: the journal of the bound generation decides first.
        journal = self.recover_from_journal(agent, key, timeout=min(10, max(1, deadline - time.time())))
        if journal:
            described = self.describe(key)
            described.update(stdout=journal.get('stdout', ''), stderr=journal.get('stderr', ''))
            return described
        self.mark_uncertain(agent, key)
        return self.describe(key)

    def cancel(self, agent, key):
        with self.tx():
            row = self.db.execute('SELECT agent,state FROM run_requests WHERE call_id=?', (key,)).fetchone()
            if not row:
                # A later run with this call ID finds the mark and never dispatches.
                self.db.execute("INSERT INTO run_requests (call_id,agent,state,result,created) VALUES (?,?,'cancelled',?,?)",
                                (key, agent, json.dumps({'outcome': 'not_started', 'reason': 'cancelled'}), time.time()))
            elif row['agent'] == agent and row['state'] == 'queued':
                self.db.execute("UPDATE run_requests SET state='cancelled',result=? WHERE call_id=?",
                                (json.dumps({'outcome': 'not_started', 'reason': 'cancelled'}), key))
        return self.describe(key, agent)

    def run_status(self, agent, key):
        described = self.describe(key, agent)
        row = self.request_row(key)
        if described['state'] == 'uncertain' and row['state'] == 'uncertain':
            journal = self.recover_from_journal(agent, key)
            if journal:
                described = self.describe(key, agent)
                described.update(stdout=journal.get('stdout', ''), stderr=journal.get('stderr', ''))
                return described
        if described['state'] != 'recorded':
            return described
        row = self.recover(self.get(agent))
        try:
            if not self.alive(row):
                raise ValueError('machine_stopped')
            journal = self.guest(row, 'run_status', key, timeout=10)
            if journal.get('state') != 'done':
                raise ValueError('journal_without_done')
            described.update(stdout=journal.get('stdout', ''), stderr=journal.get('stderr', ''))
            if journal.get('output_pruned'):
                described['output_pruned'] = True
        except (OSError, ValueError):
            described['output_unavailable'] = True
        return described

    def ack(self, agent, keys):
        if not isinstance(keys, list) or len(keys) > 256 or not all(isinstance(k, str) and 1 <= len(k) <= 256
                                                                     for k in keys):
            raise ValueError('invalid_request')
        with self.lock:
            for key in keys:
                self.db.execute('UPDATE run_requests SET service_acked=1 WHERE call_id=? AND agent=?', (key, agent))
        self.forward_acks(agent, self.recover(self.get(agent)))
        return {'acked': len(keys)}

    def release(self, agent, key):
        """Stop the VM of an uncertain command and give the lease back, at most once and only for this command."""
        with self.vm_lock(agent):
            now = time.time()
            with self.tx():
                row = self.db.execute('SELECT * FROM run_requests WHERE call_id=?', (key,)).fetchone()
                if row and row['release_result']:
                    return json.loads(row['release_result'])
                if row and row['agent'] != agent:
                    return {'release': 'release_conflict'}
                if not row or row['state'] in ('queued', 'cancelled', 'not_started', 'concluded'):
                    # Nothing of this command holds the lease or the VM: a conclusion already gave it back.
                    done = {'release': 'released', 'effect': 'none'}
                    cancelled = json.dumps({'outcome': 'not_started', 'reason': 'cancelled'})
                    if not row:
                        self.db.execute("INSERT INTO run_requests (call_id,agent,state,result,created) "
                                        "VALUES (?,?,'cancelled',?,?)", (key, agent, cancelled, now))
                    elif row['state'] == 'queued':
                        self.db.execute("UPDATE run_requests SET state='cancelled',result=? WHERE call_id=?",
                                        (cancelled, key))
                    self.db.execute('UPDATE run_requests SET release_result=? WHERE call_id=?', (json.dumps(done), key))
                    return done
                lease = self.db.execute('SELECT * FROM run_lease WHERE id=1').fetchone()
                machine = self.db.execute('SELECT * FROM machines WHERE id=?', (agent,)).fetchone()
                if (lease['call_id'] != key or lease['agent'] != agent or not machine
                        or lease['vm_generation'] != machine['generation']):
                    # Corrupt state only: the VM is left alone, quarantine and lease stay for an operator.
                    self.db.execute('INSERT OR IGNORE INTO quarantine VALUES (?,?,?)', (agent, key, now))
                    return {'release': 'release_conflict'}
            # Before any stop: a `done` in the journal of the bound generation concludes instead.
            if row['state'] != 'releasing' and self.recover_from_journal(agent, key, timeout=5):
                done = {'release': 'released', 'effect': 'none'}
                self.write('UPDATE run_requests SET release_result=? WHERE call_id=?', (json.dumps(done), key))
                return done
            with self.tx():
                # The transition a late conclusion loses, before any stop.
                changed = self.db.execute("UPDATE run_requests SET state='releasing' WHERE call_id=? "
                                          "AND state IN ('dispatched','uncertain','releasing')", (key,)).rowcount
                if not changed:
                    done = {'release': 'released', 'effect': 'none'}
                    self.db.execute('UPDATE run_requests SET release_result=? WHERE call_id=?', (json.dumps(done), key))
                    return done
                self.db.execute('INSERT OR IGNORE INTO quarantine VALUES (?,?,?)', (agent, key, now))
            row = self.recover(self.get(agent))
            if self.alive(row):
                try:
                    self.guest(row, 'reap', 'reap-' + str(uuid.uuid4()), timeout=2)
                except (OSError, ValueError):
                    pass
            try:
                self.stop(agent)
                self.empty_cgroup(agent)
            except (OSError, ValueError):
                return {'release': 'release_failed'}
            released = {'release': 'released', 'effect': 'stopped'}
            with self.tx():
                self.db.execute("UPDATE run_requests SET state='released',release_result=? WHERE call_id=? "
                                "AND state='releasing'", (json.dumps(released), key))
                self.db.execute("UPDATE machines SET desired='stopped',observed='stopped',pid=NULL,process_start=NULL "
                                "WHERE id=?", (agent,))
                self.db.execute('UPDATE run_lease SET call_id=NULL,agent=NULL,vm_generation=NULL,since=NULL '
                                'WHERE id=1 AND call_id=?', (key,))
                self.db.execute('DELETE FROM quarantine WHERE agent=? AND call_id=?', (agent, key))
            return released

    # Root file system upgrade: operator only, one persisted phase after another.
    def asset(self, version):
        if version == 'v2':
            return ASSETS / 'rootfs-v2.ext4'
        named = ASSETS / 'rootfs-v1.ext4'
        return named if named.exists() else ASSETS / 'rootfs.ext4'

    def verify_assets(self):
        try:
            listed = dict(reversed(line.split(None, 1)) for line in (ASSETS / 'assets.sha256').read_text().splitlines()
                          if line.strip())
        except (OSError, ValueError):
            raise ValueError('assets_unverified')
        listed = {name.strip().lstrip('*'): digest for name, digest in listed.items()}
        for version in ('v1', 'v2'):
            path = self.asset(version)
            if listed.get(path.name) != sha256_file(path):
                raise ValueError('assets_unverified')

    def rootfs_version(self, agent):
        try:
            inode = (self.root(agent) / 'rootfs.ext4').stat().st_ino
        except FileNotFoundError:
            return 'absent'
        for version in ('v1', 'v2'):
            try:
                if self.asset(version).stat().st_ino == inode:
                    return version
            except FileNotFoundError:
                continue
        return 'unknown'

    def set_phase(self, agent, phase, **fields):
        assignments = ''.join(f',{name}=?' for name in fields)
        self.write(f'UPDATE maintenance SET phase=?{assignments} WHERE agent=?', (phase, *fields.values(), agent))

    def link_rootfs(self, agent, version):
        root = self.root(agent)
        staged = root / 'rootfs.ext4.new'
        staged.unlink(missing_ok=True)
        os.link(self.asset(version), staged)
        os.replace(staged, root / 'rootfs.ext4')
        fsync_directory(root)

    def stopped_for_maintenance(self, agent):
        self.stop(agent)
        row = self.get(agent)
        if self.alive(row) or self.cgroup_procs(agent):
            raise ValueError('machine_stop_uncertain')

    def write_sentinel(self, agent):
        """Before the first snapshot, through the ordinary v1 path: the sentinel lands on the disk that is copied."""
        self._ensure(agent)
        machine = self.get(agent)
        try:
            found = self.guest(machine, 'read', 'sentinel-read-' + str(uuid.uuid4()), path=PROBE_SENTINEL)
        except (OSError, ValueError):
            found = None
        if found is not None and found.get('content') != PROBE_SENTINEL_CONTENT:
            # A file of the agent's with that name is never overwritten.
            raise ValueError('probe_sentinel_conflict')
        if found is None:
            self.guest(machine, 'write', 'sentinel-write-' + str(uuid.uuid4()), path=PROBE_SENTINEL,
                       content=PROBE_SENTINEL_CONTENT)

    def maintenance(self, agent, op, request):
        with self.vm_lock(agent):
            current = self.one('SELECT * FROM maintenance WHERE agent=?', (agent,))
            phase = current['phase'] if current else None
            if op == 'maintenance_status':
                return {'phase': phase, 'version': self.rootfs_version(agent)}
            if op == 'maintenance_begin':
                if phase not in (None, 'stopped'):
                    raise ValueError('maintenance_phase')
                self.check_generation_free(agent)
                if self.one('SELECT 1 FROM quarantine WHERE agent=?', (agent,)):
                    raise ValueError('vm_quarantined')
                if not self.get(agent):
                    raise ValueError('machine_not_found')
                self.verify_assets()
                if not current:
                    if (not self.one('SELECT 1 FROM pre_v2_snapshots WHERE agent=?', (agent,))
                            and self.rootfs_version(agent) == 'v1'):
                        self.write_sentinel(agent)
                    self.write("INSERT INTO maintenance (agent,phase,started_at) VALUES (?,'stopped',?)",
                               (agent, time.time()))
                self.stopped_for_maintenance(agent)
                return {'phase': 'stopped'}
            if not current:
                raise ValueError('maintenance_phase')
            row = self.get(agent)
            uid = 300000 + row['sequence']
            root = self.root(agent)
            if op == 'maintenance_snapshot':
                if phase not in ('stopped', 'snapshot'):
                    raise ValueError('maintenance_phase')
                target = self.pre_v2(agent)
                partial = target.with_name(target.name + '.partial')
                first = self.one('SELECT sha256 FROM pre_v2_snapshots WHERE agent=?', (agent,))
                if first:
                    # Never overwritten: the first copy, taken under v1, stays the rollback's only source.
                    if not target.exists() and partial.exists() and sha256_file(partial) == first[0]:
                        os.replace(partial, target)
                        fsync_directory(target.parent)
                    if not target.exists() or sha256_file(target) != first[0]:
                        raise ValueError('snapshot_mismatch')
                    self.set_phase(agent, 'snapshot', pre_v2_sha256=first[0])
                    return {'phase': 'snapshot', 'sha256': first[0], 'reused': True}
                # The first copy only from a workspace that never ran under v2.
                if self.rootfs_version(agent) != 'v1':
                    raise ValueError('snapshot_requires_v1')
                self.stopped_for_maintenance(agent)
                target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                partial.unlink(missing_ok=True)
                source_hash = sparse_copy(root / 'workspace.ext4', partial)
                if sha256_file(partial) != source_hash:
                    partial.unlink()
                    raise ValueError('snapshot_mismatch')
                os.chmod(partial, 0o600)
                self.write('INSERT INTO pre_v2_snapshots VALUES (?,?,?)', (agent, source_hash, time.time()))
                os.replace(partial, target)
                fsync_directory(target.parent)
                self.set_phase(agent, 'snapshot', pre_v2_sha256=source_hash)
                return {'phase': 'snapshot', 'sha256': source_hash}
            if op == 'maintenance_journal':
                if phase == 'journal':
                    return {'phase': phase}
                if phase not in ('snapshot', 'journal_creating'):
                    raise ValueError('maintenance_phase')
                journal = root / 'journal.ext4'
                if phase == 'snapshot' and journal.exists():
                    # A journal a v2 boot already used keeps its receipts.
                    self.verified_disk(agent, journal)
                else:
                    # Recorded first: only a journal this phase was creating is ever recreated.
                    self.set_phase(agent, 'journal_creating')
                    journal.unlink(missing_ok=True)
                    make_disk(journal)
                    self.record_disk(agent, journal)
                    os.chown(journal, uid, uid)
                    os.chmod(journal, 0o600)
                    fsync_directory(root)
                self.set_phase(agent, 'journal')
                return {'phase': 'journal'}
            if op == 'maintenance_swap':
                if phase not in ('journal', 'swapped'):
                    raise ValueError('maintenance_phase')
                self.stopped_for_maintenance(agent)
                self.link_rootfs(agent, 'v2')
                self.write('UPDATE machines SET protocol_generation=NULL WHERE id=?', (agent,))
                self.set_phase(agent, 'swapped')
                return {'phase': 'swapped', 'version': self.rootfs_version(agent)}
            if op == 'maintenance_rollback':
                first = self.one('SELECT sha256 FROM pre_v2_snapshots WHERE agent=?', (agent,))
                if not first or phase in ('stopped',):
                    raise ValueError('maintenance_phase')
                self.stopped_for_maintenance(agent)
                # Recorded first: an interruption anywhere below leaves a phase no probe or boot accepts.
                self.set_phase(agent, 'rollback_restore')
                self.link_rootfs(agent, 'v1')
                restoring = root / 'workspace.ext4.restore'
                restoring.unlink(missing_ok=True)
                sparse_copy(self.pre_v2(agent), restoring)
                if sha256_file(restoring) != first[0]:
                    restoring.unlink()
                    raise ValueError('restore_mismatch')
                os.chown(restoring, uid, uid)
                os.chmod(restoring, 0o600)
                os.replace(restoring, root / 'workspace.ext4')
                fsync_directory(root)
                self.record_disk(agent, root / 'workspace.ext4')
                self.write('UPDATE machines SET protocol_generation=NULL WHERE id=?', (agent,))
                self.set_phase(agent, 'rollback_restored', pre_v2_sha256=first[0])
                return {'phase': 'rollback_restored', 'version': self.rootfs_version(agent)}
            if op == 'maintenance_probe':
                return self.probe(agent, current, request)
            if op == 'maintenance_end':
                if phase not in ('probed', 'rollback_probed'):
                    raise ValueError('maintenance_phase')
                self.write('DELETE FROM maintenance WHERE agent=?', (agent,))
                return {'phase': None, 'version': self.rootfs_version(agent)}
            raise ValueError('operation_not_supported')

    def probe(self, agent, current, request):
        phase = current['phase']
        upgrade = phase in ('swapped', 'probed')
        if not upgrade and phase not in ('rollback_restored', 'rollback_probed'):
            raise ValueError('maintenance_phase')
        path = request.get('path')
        if not isinstance(path, str):
            # A known file read back is part of every probe, upgrade or rollback.
            raise ValueError('probe_path_required')
        first = self.one('SELECT sha256 FROM pre_v2_snapshots WHERE agent=?', (agent,))
        if phase == 'rollback_restored' and (not first or sha256_file(self.root(agent) / 'workspace.ext4') != first[0]):
            # The v1 guest only boots on the disk the agent UID never controlled.
            raise ValueError('restore_unverified')
        status = self._ensure(agent, maintenance=True)
        report = {'status': status}
        if upgrade:
            if status.get('protocol') != 2:
                raise ValueError('probe_failed')
            key = 'probe-' + str(uuid.uuid4())
            ran = self.run(agent, key, {'command': 'true', 'timeoutS': 5, 'workdir': '.', 'eventId': key,
                                        'deadlineMs': (time.time() + 90) * 1000}, maintenance=True)
            if ran['state'] != 'recorded' or ran['result'].get('exit_code') != 0:
                raise ValueError('probe_failed')
            report['run'] = ran['result']
        machine = self.get(agent)
        known = self.guest(machine, 'read', 'probe-read-' + str(uuid.uuid4()), path=path)
        report['read'] = {k: v for k, v in known.items() if k in ('path', 'sha256')}
        if upgrade:
            # A write as the agent UID, as write_file does, in a test file the probe then removes.
            name = f'probe-write-{uuid.uuid4().hex}.txt'
            written = self.guest(machine, 'write', 'probe-write-' + str(uuid.uuid4()), path=name, content='sonda')
            key = 'probe-' + str(uuid.uuid4())
            removed = self.run(agent, key, {'command': f'rm -- {name}', 'timeoutS': 5, 'workdir': '.',
                                            'eventId': key, 'deadlineMs': (time.time() + 90) * 1000},
                               maintenance=True)
            if (written.get('path') != name or removed['state'] != 'recorded'
                    or removed['result'].get('exit_code') != 0):
                raise ValueError('probe_failed')
            report['write'] = {'path': name, 'removed': True}
        else:
            # v1 writes by temporary file and rename: only the disposable sentinel is written, never the agent's
            # files, whose inode, mode and owner would change.
            rewritten = self.guest(machine, 'write', 'probe-write-' + str(uuid.uuid4()), path=PROBE_SENTINEL,
                                   content=PROBE_SENTINEL_CONTENT)
            if rewritten.get('content') != PROBE_SENTINEL_CONTENT:
                raise ValueError('probe_failed')
            report['write'] = {'path': PROBE_SENTINEL}
        self.set_phase(agent, 'probed' if upgrade else 'rollback_probed', probe=json.dumps(report))
        return {'phase': 'probed' if upgrade else 'rollback_probed', **report}

    def handle(self, request, peer_uid=OPERATOR_UID):
        if not isinstance(request, dict):
            raise ValueError('invalid_request')
        agent = identity(request.get('agentId'))
        op = request.get('op')
        key = request.get('requestId')
        if not isinstance(key, str) or not 1 <= len(key) <= 256:
            raise ValueError('invalid_request')
        if op in MAINTENANCE_OPS:
            if peer_uid != OPERATOR_UID:
                raise ValueError('unauthorized_operator')
            return self.maintenance(agent, op, request)
        if op == 'ensure':
            return self.ensure(agent)
        if op == 'restart':
            return self.restart(agent, key)
        if op == 'stop':
            with self.vm_lock(agent):
                self.stop(agent)
            return {'state': 'stopped'}
        if op == 'run':
            return self.run(agent, key, request)
        if op == 'cancel':
            return self.cancel(agent, key)
        if op == 'run_status':
            return self.run_status(agent, key)
        if op == 'release':
            return self.release(agent, key)
        if op == 'ack':
            return self.ack(agent, request.get('callIds'))
        if op not in ('read', 'write'):
            raise ValueError('operation_not_supported')
        with self.vm_lock(agent):
            self._ensure(agent)
            if self.lease()['agent'] == agent:
                raise ValueError('vm_busy')
            args = {'path': request.get('path')}
            if op == 'write':
                args['content'] = request.get('content')
            return self.guest(self.get(agent), op, key, **args)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(60)
        peer = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        try:
            if peer[1] not in (0, ALLOWED_UID):
                raise ValueError('unauthorized_peer')
            line = self.rfile.readline(512000)
            if not line.endswith(b'\n'):
                raise ValueError('invalid_request')
            result = self.server.worker.handle(json.loads(line), peer_uid=peer[1])
            response = {'ok': True, 'result': result}
        except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError) as error:
            code = str(error) if isinstance(error, ValueError) else ''
            response = {'ok': False, 'error': 'machine_operation_failed', **({'code': code} if code in CODES else {})}
        try:
            self.wfile.write(json.dumps(response).encode() + b'\n')
        except OSError:
            pass


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def main():
    os.umask(0o077)
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = (BASE / 'worker.lock').open('w')
    # Before the startup reconciliation writes anything.
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    worker = Worker()
    CGROUP.mkdir(exist_ok=True)
    (CGROUP / 'cgroup.subtree_control').write_text('+cpu +memory +pids')
    SOCKET.parent.mkdir(mode=0o750, parents=True, exist_ok=True)
    os.chown(SOCKET.parent, 0, ALLOWED_UID)
    os.chmod(SOCKET.parent, 0o750)
    SOCKET.unlink(missing_ok=True)
    with Server(str(SOCKET), Handler) as server:
        os.chown(SOCKET, 0, ALLOWED_UID)
        os.chmod(SOCKET, 0o660)
        server.worker = worker
        server.serve_forever()


if __name__ == '__main__':
    main()
