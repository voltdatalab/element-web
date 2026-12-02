# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
"""Bounded workspace operations over the VM's private vsock channel (protocol 2).

PID 1 runs as root and only opens files in the rootfs and in /srv/journal. Everything that touches /workspace,
including the shell command of `run`, runs as the unprivileged agent UID.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import selectors
import signal
import socket
import sqlite3
import stat
import subprocess
import time
import uuid

PROTOCOL = 2
LIMIT = 65536
ROOT = Path('/workspace')
JOURNAL = Path('/srv/journal')
AGENT_UID = 1000
COMMAND_LIMIT = 4096
STREAM_LIMIT = 16384
TIMEOUT_MAX = 120
# Journal budget: logical bytes of all receipts, the largest single receipt, and free space on the journal disk.
BUDGET = 128 * 1024 * 1024
MAX_RECEIPT = 40 * 1024
RESERVE = 32 * 1024 * 1024
CLEANUP_SECONDS = 2.0
NPROC = 64
# Worst case of one file in JSON (every byte escaped as \u00XX) still fits the 512000-byte lines of the worker and the
# service; a write whose answer would not fit changes nothing.
RESPONSE_LIMIT = 450_000
# The journal directory: its own disk, owned by root, 0700.
JOURNAL_OWNER = 0
SEPARATE_DISK = True
ENV = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/workspace', 'LANG': 'C.UTF-8', 'TMPDIR': '/tmp'}

# Left-over agent processes after a command: run, read and write refuse until the VM is stopped.
cleanup_pending = False


def workspace_path(value):
    if not isinstance(value, str) or len(value) > 240:
        raise ValueError('invalid_path')
    parts = value.split('/')
    if not parts or any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}', p) or p in ('.', '..') for p in parts):
        raise ValueError('invalid_path')
    target = ROOT.joinpath(*parts)
    for parent in [target, *target.parents]:
        if parent == ROOT:
            break
        if parent.is_symlink():
            raise ValueError('invalid_path')
    return target


def artifact(target, relative):
    if target.stat().st_size > LIMIT:
        raise ValueError('file_too_large')
    content = target.read_bytes()
    if len(content) > LIMIT:
        raise ValueError('file_too_large')
    return {'path': relative, 'content': content.decode('utf-8'), 'sha256': hashlib.sha256(content).hexdigest()}


def demote():
    """Child side: drop to the agent UID. Without a configured UID (tests), stay as is."""
    if AGENT_UID is None:
        return
    os.setgroups([])
    os.setgid(AGENT_UID)
    os.setuid(AGENT_UID)


def file_operation(request):
    """The read or write itself, already as the agent UID."""
    target = workspace_path(request.get('path'))
    if request.get('op') == 'write':
        text = request.get('content')
        if not isinstance(text, str) or len(text.encode('utf-8')) > LIMIT:
            raise ValueError('file_too_large')
        encoded = text.encode('utf-8')
        answer = {'path': request['path'], 'content': text, 'sha256': hashlib.sha256(encoded).hexdigest()}
        if len(json.dumps(answer)) > RESPONSE_LIMIT:
            raise ValueError('file_too_large')
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.parent / ('.write-' + uuid.uuid4().hex)
        try:
            with temp.open('xb') as f:
                f.write(encoded)
                f.flush()
                os.fsync(f.fileno())
            os.replace(temp, target)
            fd = os.open(target.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temp.unlink(missing_ok=True)
    if not target.is_file():
        raise ValueError('file_not_found')
    result = artifact(target, request['path'])
    if len(json.dumps(result)) > RESPONSE_LIMIT:
        raise ValueError('file_too_large')
    return result


def as_agent(request):
    """Run a file operation in a child process with the agent UID; PID 1 never follows a workspace path itself."""
    reader, writer = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(reader)
        code = 1
        try:
            demote()
            payload = {'ok': True, 'result': file_operation(request)}
        except (ValueError, OSError, UnicodeDecodeError) as error:
            payload = {'ok': False, 'error': str(error) if isinstance(error, ValueError) else 'file_operation_failed'}
        try:
            os.write(writer, json.dumps(payload).encode())
            code = 0
        finally:
            os._exit(code)
    os.close(writer)
    chunks = []
    try:
        while True:
            chunk = os.read(reader, 65536)
            if not chunk:
                break
            chunks.append(chunk)
            if sum(map(len, chunks)) > RESPONSE_LIMIT + 4096:
                break
    finally:
        os.close(reader)
        os.waitpid(pid, 0)
    payload = json.loads(b''.join(chunks) or b'{}')
    if not payload.get('ok'):
        raise ValueError(payload.get('error') or 'file_operation_failed')
    return payload['result']


def check_journal(directory):
    """Before opening: the journal directory is root's own disk, 0700, and its files are plain files on it."""
    info = os.lstat(directory)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != JOURNAL_OWNER or stat.S_IMODE(info.st_mode) != 0o700
            or (SEPARATE_DISK and info.st_dev == os.lstat(ROOT).st_dev)):
        raise ValueError('journal_unverified')
    for name in ('journal.sqlite', 'journal.sqlite-wal', 'journal.sqlite-shm'):
        try:
            entry = os.lstat(directory / name)
        except FileNotFoundError:
            continue
        if (not stat.S_ISREG(entry.st_mode) or entry.st_uid != JOURNAL_OWNER or entry.st_nlink != 1
                or entry.st_dev != info.st_dev):
            raise ValueError('journal_unverified')


def open_journal(directory=None):
    """The run and file journal on its own disk. Never anything under /workspace."""
    check_journal(directory or JOURNAL)
    database = sqlite3.connect((directory or JOURNAL) / 'journal.sqlite', isolation_level=None)
    # Before the first table: a new journal can return freed pages to the file system.
    database.execute('PRAGMA auto_vacuum=INCREMENTAL')
    database.execute('PRAGMA journal_mode=WAL')
    database.execute('PRAGMA synchronous=FULL')
    database.executescript('''
        CREATE TABLE IF NOT EXISTS runs (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('started','done')), result TEXT, stdout BLOB, stderr BLOB,
            size INTEGER NOT NULL DEFAULT 0, acked INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS files (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
            result TEXT NOT NULL, size INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    ''')
    return database


def logical_size(database):
    runs = database.execute('SELECT coalesce(sum(size),0) FROM runs').fetchone()[0]
    files = database.execute('SELECT coalesce(sum(size),0) FROM files').fetchone()[0]
    return runs + files


def free_bytes(directory=None):
    info = os.statvfs(directory or JOURNAL)
    return info.f_bavail * info.f_frsize


def fits(database, extra=MAX_RECEIPT):
    return logical_size(database) + extra <= BUDGET and free_bytes() >= RESERVE


def prune(database):
    """Free space only from receipts the service confirmed: first raw output, then whole receipts, oldest first.

    `started` without `done` and any `done` the service has not acknowledged are never pruned.
    """
    while not fits(database):
        database.execute('BEGIN IMMEDIATE')
        try:
            row = database.execute("SELECT seq FROM runs WHERE state='done' AND acked=1 AND (stdout IS NOT NULL OR "
                                   "stderr IS NOT NULL) ORDER BY seq LIMIT 1").fetchone()
            if row:
                database.execute("UPDATE runs SET stdout=NULL,stderr=NULL,size=length(result) WHERE seq=?", row)
            else:
                old_run = database.execute("SELECT seq FROM runs WHERE state='done' AND acked=1 ORDER BY seq LIMIT 1").fetchone()
                old_file = database.execute('SELECT seq FROM files ORDER BY seq LIMIT 1').fetchone()
                if old_run:
                    database.execute('DELETE FROM runs WHERE seq=?', old_run)
                elif old_file:
                    database.execute('DELETE FROM files WHERE seq=?', old_file)
                else:
                    database.execute('ROLLBACK')
                    break
            database.execute('COMMIT')
        except sqlite3.Error:
            database.execute('ROLLBACK')
            raise
        database.execute('PRAGMA incremental_vacuum')
    return fits(database)


def ensure_space(database, extra=MAX_RECEIPT):
    if fits(database, extra):
        return True
    return prune(database) and fits(database, extra)


def agent_processes():
    """PIDs of live processes whose real UID is the agent's, read from /proc."""
    found = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            status = (entry / 'status').read_text()
        except OSError:
            continue
        uid = re.search(r'^Uid:\s+(\d+)', status, re.M)
        state = re.search(r'^State:\s+(\S)', status, re.M)
        if uid and int(uid.group(1)) == AGENT_UID and not (state and state.group(1) in 'ZX'):
            found.append(int(entry.name))
    return found


def reap_children():
    """PID 1 also inherits orphans: collect every exited child without blocking."""
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            return


def cleanup(processes=agent_processes, kill=os.kill, clock=time.monotonic, pause=time.sleep):
    """SIGKILL every agent process and reap until none is left or the cleanup time runs out."""
    deadline = clock() + CLEANUP_SECONDS
    while True:
        remaining = processes()
        for pid in remaining:
            try:
                kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        reap_children()
        if not remaining:
            return True
        if clock() >= deadline:
            return not processes()
        pause(0.05)


def limits(timeout_s, workdir):
    def apply():
        os.setsid()
        demote()
        os.chdir(workdir)
        os.umask(0o077)
        for limit, value in ((resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 256), (resource.RLIMIT_NPROC, NPROC),
                             (resource.RLIMIT_CPU, timeout_s + 1), (resource.RLIMIT_FSIZE, 64 * 1024 * 1024)):
            if value is None:
                continue
            try:
                resource.setrlimit(limit, (value, value))
            except (ValueError, OSError):
                pass
    return apply


def spawn(command, workdir, timeout_s):
    return subprocess.Popen(['/bin/sh', '-c', command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env=ENV, close_fds=True, preexec_fn=limits(timeout_s, workdir))


def capture(process, timeout_s, clock=time.monotonic):
    """Drain both pipes continuously, keep at most STREAM_LIMIT bytes of each, then wait for the leader itself until
    the deadline, which kills the group. A stream not read to its end is reported incomplete."""
    kept = {'stdout': bytearray(), 'stderr': bytearray()}
    total = {'stdout': 0, 'stderr': 0}
    open_streams = {'stdout', 'stderr'}
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ, 'stdout')
    selector.register(process.stderr, selectors.EVENT_READ, 'stderr')
    deadline = clock() + timeout_s
    exited_at = None
    while selector.get_map():
        now = clock()
        if now >= deadline:
            break
        if process.poll() is not None:
            # A background child may hold the pipes open: give it a moment, then the cleanup kills it.
            exited_at = exited_at or now
            if now - exited_at > 0.2:
                break
        for key, _ in selector.select(timeout=min(0.1, max(0.0, deadline - now))):
            chunk = os.read(key.fileobj.fileno(), 65536)
            name = key.data
            if not chunk:
                selector.unregister(key.fileobj)
                open_streams.discard(name)
                continue
            total[name] += len(chunk)
            room = STREAM_LIMIT + 1 - len(kept[name])
            if room > 0:
                kept[name] += chunk[:room]
    selector.close()
    # Closed pipes do not end the command: the leader keeps its time until the deadline.
    timed_out = False
    try:
        code = process.wait(timeout=max(0.0, deadline - clock()))
    except subprocess.TimeoutExpired:
        timed_out = True
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            code = process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            code = None
    for stream in (process.stdout, process.stderr):
        stream.close()
    return timed_out, code, kept, total, open_streams


def stream_view(kept, total, incomplete=False):
    data = bytes(kept[:STREAM_LIMIT])
    meta = {'bytes': total, 'truncated': total > STREAM_LIMIT}
    if incomplete:
        # Not read to its end: the service suppresses it.
        meta['incomplete'] = True
    return data, meta


def receipt_size(result, stdout, stderr):
    return len(result) + len(stdout or b'') + len(stderr or b'')


def done_response(row):
    result = json.loads(row[2])
    stdout, stderr = row[3], row[4]
    response = {**result, 'receipt': row[0]}
    if stdout is None and stderr is None and result.get('outcome') in ('completed', 'timed_out'):
        response['output_pruned'] = True
    response['stdout'] = (stdout or b'').decode('utf-8', 'replace')
    response['stderr'] = (stderr or b'').decode('utf-8', 'replace')
    return response


def run(request, database, execute=None, cleanup_agent=None, clock=time.monotonic):
    """One shell command, at most once per call ID.

    `not_started` is returned only with proof: before the `started` row is committed. Anything after it that is not a
    recorded `done` is `execution_uncertain`.
    """
    global cleanup_pending
    key = request['requestId']
    command = request.get('command')
    timeout_s = request.get('timeoutS')
    workdir = request.get('workdir', '.')
    if (not isinstance(command, str) or not command or len(command.encode('utf-8')) > COMMAND_LIMIT
            or not isinstance(timeout_s, int) or isinstance(timeout_s, bool) or not 1 <= timeout_s <= TIMEOUT_MAX
            or not isinstance(workdir, str)):
        return {'outcome': 'not_started', 'reason': 'invalid_request'}
    fingerprint = hashlib.sha256(json.dumps([command, timeout_s, workdir]).encode()).hexdigest()
    try:
        row = database.execute('SELECT call_id,fingerprint,result,stdout,stderr,state FROM runs WHERE call_id=?',
                               (key,)).fetchone()
    except sqlite3.Error:
        # The row may exist: never claim it did not run.
        return {'outcome': 'execution_uncertain', 'reason': 'journal_unreadable'}
    if row:
        if row[1] != fingerprint or row[5] != 'done':
            return {'outcome': 'execution_uncertain', 'reason': 'request_conflict' if row[1] != fingerprint else 'started'}
        return {**done_response(row), 'replayed': True}
    if cleanup_pending:
        return {'outcome': 'not_started', 'reason': 'cleanup_pending'}
    try:
        target = ROOT if workdir == '.' else workspace_path(workdir)
        if not target.is_dir():
            raise ValueError('invalid_workdir')
    except ValueError:
        return {'outcome': 'not_started', 'reason': 'invalid_workdir'}
    try:
        if not ensure_space(database):
            return {'outcome': 'not_started', 'reason': 'journal_full'}
    except (OSError, sqlite3.Error):
        return {'outcome': 'not_started', 'reason': 'journal_unavailable'}
    try:
        database.execute('BEGIN IMMEDIATE')
        try:
            if database.execute('SELECT 1 FROM runs WHERE call_id=?', (key,)).fetchone():
                database.execute('ROLLBACK')
                return {'outcome': 'execution_uncertain', 'reason': 'started'}
            database.execute("INSERT INTO runs (call_id,fingerprint,state) VALUES (?,?,'started')", (key, fingerprint))
            database.execute('COMMIT')
        except sqlite3.Error:
            if database.in_transaction:
                database.execute('ROLLBACK')
            raise
    except sqlite3.Error:
        return {'outcome': 'not_started', 'reason': 'journal_unavailable'}
    # From here on, a failure is never `not_started`.
    started = clock()
    incomplete = set()
    try:
        captured = (execute or execute_command)(command, str(target), timeout_s)
        timed_out, code, kept, total = captured[:4]
        if len(captured) > 4:
            incomplete = captured[4]
    except (OSError, ValueError, subprocess.SubprocessError):
        timed_out, code, kept, total = None, None, None, None
    clean = (cleanup_agent or cleanup)()
    if not clean:
        cleanup_pending = True
        return {'outcome': 'execution_uncertain', 'reason': 'cleanup_pending'}
    if kept is None:
        return {'outcome': 'execution_uncertain', 'reason': 'execution_failed'}
    stdout, out_meta = stream_view(kept['stdout'], total['stdout'], 'stdout' in incomplete)
    stderr, err_meta = stream_view(kept['stderr'], total['stderr'], 'stderr' in incomplete)
    result = {'outcome': 'timed_out' if timed_out else 'completed', 'run_ms': int((clock() - started) * 1000),
              'stdout_meta': out_meta, 'stderr_meta': err_meta}
    if not timed_out:
        result['exit_code'] = code
    encoded = json.dumps(result)
    try:
        database.execute("UPDATE runs SET state='done',result=?,stdout=?,stderr=?,size=? WHERE call_id=? AND state='started'",
                         (encoded, stdout, stderr, receipt_size(encoded, stdout, stderr), key))
        database.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    except sqlite3.Error:
        return {'outcome': 'execution_uncertain', 'reason': 'journal_write_failed'}
    return {**result, 'receipt': key, 'stdout': stdout.decode('utf-8', 'replace'),
            'stderr': stderr.decode('utf-8', 'replace')}


def execute_command(command, workdir, timeout_s):
    process = spawn(command, workdir, timeout_s)
    return capture(process, timeout_s)


def run_status(request, database):
    try:
        row = database.execute('SELECT call_id,fingerprint,result,stdout,stderr,state FROM runs WHERE call_id=?',
                               (request['requestId'],)).fetchone()
    except sqlite3.Error:
        return {'state': 'unreadable'}
    if not row:
        return {'state': 'absent'}
    if row[5] != 'done':
        return {'state': 'started'}
    return {'state': 'done', **done_response(row)}


def acknowledge(request, database):
    """The service recorded these results: their receipts may now be pruned."""
    ids = request.get('callIds')
    if not isinstance(ids, list) or len(ids) > 256 or not all(isinstance(i, str) and 1 <= len(i) <= 256 for i in ids):
        raise ValueError('invalid_request')
    for call_id in ids:
        database.execute("UPDATE runs SET acked=1 WHERE call_id=? AND state='done'", (call_id,))
    return {'acked': len(ids)}


def file_request(request, database):
    key = request['requestId']
    fingerprint = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
    old = database.execute('SELECT fingerprint,result FROM files WHERE id=?', (key,)).fetchone()
    if old:
        if old[0] != fingerprint:
            raise ValueError('request_conflict')
        return json.loads(old[1])
    if cleanup_pending:
        raise ValueError('cleanup_pending')
    if not ensure_space(database, 3 * LIMIT):
        raise ValueError('journal_full')
    result = as_agent(request)
    encoded = json.dumps(result)
    database.execute('INSERT INTO files (id,fingerprint,result,size) VALUES (?,?,?,?)',
                     (key, fingerprint, encoded, len(encoded)))
    return result


def execute(request, database):
    op = request.get('op')
    key = request.get('requestId')
    if not isinstance(key, str) or not 1 <= len(key) <= 256:
        raise ValueError('invalid_request')
    if op == 'status':
        return {'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(), 'protocol': PROTOCOL,
                'cleanupPending': cleanup_pending}
    if op in ('read', 'write'):
        return file_request(request, database)
    if op == 'run':
        return run(request, database)
    if op == 'run_status':
        return run_status(request, database)
    if op == 'ack':
        return acknowledge(request, database)
    if op == 'reap':
        return {'clean': cleanup()}
    if op == 'sync':
        os.sync()
        return {'synced': True}
    raise ValueError('operation_not_supported')


def take_workspace(database, root=None, uid=None, epoch=''):
    """The workspace passes to the agent UID, without following any link, on the first v2 boot of each workspace
    epoch. The worker renews the epoch when it creates or restores the disk: after a rollback and a new upgrade, the
    restored disk is taken again even though this journal already took an earlier one."""
    root = root or ROOT
    uid = AGENT_UID if uid is None else uid
    owner = json.dumps({'uid': uid, 'epoch': epoch})
    if database.execute("SELECT 1 FROM meta WHERE key='workspace_owner' AND value=?", (owner,)).fetchone():
        return False
    os.chown(root, uid, uid, follow_symlinks=False)
    for directory, folders, files in os.walk(root, followlinks=False):
        for name in folders + files:
            os.chown(os.path.join(directory, name), uid, uid, follow_symlinks=False)
    database.execute("INSERT OR REPLACE INTO meta VALUES ('workspace_owner', ?)", (owner,))
    return True


def respond(conn, response):
    """A peer that went away must never take PID 1 down: the result is in the journal for run_status."""
    try:
        conn.sendall(json.dumps(response).encode() + b'\n')
        return True
    except OSError:
        return False


def serve(conn, peer, token, generation, database):
    conn.settimeout(10)
    try:
        if peer[0] != 2:
            raise ValueError('unauthorized_peer')
        stream = conn.makefile('rb')
        line = stream.readline(512000)
        if not line.endswith(b'\n'):
            raise ValueError('invalid_request')
        request = json.loads(line)
        if not isinstance(request, dict):
            raise ValueError('invalid_request')
        if request.pop('token', None) != token or request.pop('generation', None) != generation:
            raise ValueError('unauthorized_generation')
        result = execute(request, database)
        response = {'ok': True, 'generation': generation, **result}
    except (ValueError, OSError, sqlite3.Error):
        response = {'ok': False, 'error': 'guest_operation_failed'}
    return respond(conn, response)


def main():
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
    database = open_journal()
    cmdline = dict(x.split('=', 1) for x in Path('/proc/cmdline').read_text().split() if '=' in x)
    take_workspace(database, epoch=cmdline.get('clawdia_workspace', ''))
    token = cmdline['clawdia_token']
    generation = cmdline['clawdia_generation']
    server = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    server.bind((socket.VMADDR_CID_ANY, 5000))
    server.listen(8)
    while True:
        try:
            conn, peer = server.accept()
        except OSError:
            continue
        with conn:
            serve(conn, peer, token, generation, database)
        reap_children()


if __name__ == '__main__':
    main()
