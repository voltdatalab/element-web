# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import guest

# Every path PID 1 opens while a test is recording (audit hooks cannot be removed, only switched off).
OPENED = []
RECORDING = [False]


def _audit(event, args):
    if RECORDING[0] and event in ('open', 'sqlite3.connect', 'os.chdir'):
        OPENED.append(str(args[0]))


sys.addaudithook(_audit)


def done(code=0, out=b'', err=b'', timed_out=False):
    return lambda command, workdir, timeout_s: (timed_out, None if timed_out else code,
                                                 {'stdout': bytearray(out), 'stderr': bytearray(err)},
                                                 {'stdout': len(out), 'stderr': len(err)})


class GuestBase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        guest.ROOT = base / 'workspace'
        guest.JOURNAL = base / 'journal'
        guest.ROOT.mkdir()
        guest.JOURNAL.mkdir()
        guest.AGENT_UID = None
        guest.NPROC = None
        guest.cleanup_pending = False
        # As mounted by init.sh, except for the separate disk.
        guest.JOURNAL_OWNER = os.getuid()
        guest.SEPARATE_DISK = False
        guest.JOURNAL.chmod(0o700)
        self.db = guest.open_journal()
        self.addCleanup(lambda: self.db.close())
        self.executions = []

    def counting(self, runner):
        def execute(command, workdir, timeout_s):
            self.executions.append(command)
            return runner(command, workdir, timeout_s)
        return execute

    def run_op(self, call_id='call-1', command='echo oi', runner=None, **extra):
        request = {'op': 'run', 'requestId': call_id, 'command': command, 'timeoutS': 30, 'workdir': '.', **extra}
        return guest.run(request, self.db, execute=self.counting(runner or done(0, b'oi\n')),
                         cleanup_agent=lambda: True)


class FileTests(GuestBase):
    def test_file_receipt_and_content_survive_reopen(self):
        request = {'op': 'write', 'requestId': 'call-1', 'path': 'docs/relatorio.txt', 'content': 'Olá, microVM!'}
        result = guest.execute(request, self.db)
        self.assertEqual(result['sha256'], hashlib.sha256('Olá, microVM!'.encode()).hexdigest())
        self.assertEqual(result, guest.execute(request, self.db))
        self.db.close()
        self.db = guest.open_journal()
        read = guest.execute({'op': 'read', 'requestId': 'call-2', 'path': request['path']}, self.db)
        self.assertEqual(read, result)
        self.assertEqual(guest.execute(request, self.db), result)
        with self.assertRaises(ValueError):
            guest.execute({**request, 'content': 'changed'}, self.db)

    def test_escape_hidden_files_and_symlinks_are_rejected(self):
        for p in ['../secret', '/etc/passwd', 'a/../../secret', '.clawdia-receipts.sqlite', 'a//b', 'a/./b']:
            with self.subTest(path=p), self.assertRaises(ValueError):
                guest.workspace_path(p)
        (guest.ROOT / 'link').symlink_to('/tmp')
        with self.assertRaises(ValueError):
            guest.workspace_path('link/host-file')

    def test_limits_and_unsupported_operations(self):
        for request in [
            {'op': 'write', 'path': 'huge.txt', 'content': 'á' * 65536},
            {'op': 'read', 'path': 'missing.txt'},
            {'op': 'bash', 'command': 'id'},
        ]:
            with self.assertRaises(ValueError):
                guest.execute({'requestId': 'invalid', **request}, self.db)
        self.assertEqual(list(guest.ROOT.glob('huge*')), [])

    def test_file_operations_run_in_a_child_with_the_agent_uid(self):
        marker = Path(self.temp.name) / 'demoted'
        with patch('guest.demote', side_effect=lambda: marker.write_text(str(os.getpid()))):
            guest.execute({'op': 'write', 'requestId': 'w', 'path': 'a.txt', 'content': 'x'}, self.db)
        # The demotion ran, and not in PID 1 (this process).
        self.assertNotEqual(int(marker.read_text()), os.getpid())
        self.assertEqual((guest.ROOT / 'a.txt').read_text(), 'x')

    def test_64_kib_of_escaped_utf8_crosses_the_transport_both_ways(self):
        text = '\x01' * 65536
        written = guest.execute({'op': 'write', 'requestId': 'w', 'path': 'escapes.txt', 'content': text}, self.db)
        read = guest.execute({'op': 'read', 'requestId': 'r', 'path': 'escapes.txt'}, self.db)
        self.assertEqual((written['content'], read['content']), (text, text))
        # The worker's answer wraps the guest's line; both readers stop at 512000 bytes.
        line = json.dumps({'ok': True, 'generation': '00000000-0000-0000-0000-000000000000', **read})
        self.assertLess(len(json.dumps({'ok': True, 'result': json.loads(line)})) + 1, 512000)

    def test_a_write_whose_answer_would_not_fit_changes_nothing(self):
        (guest.ROOT / 'kept.txt').write_text('antes')
        with patch('guest.RESPONSE_LIMIT', 1000), self.assertRaises(ValueError):
            guest.execute({'op': 'write', 'requestId': 'w', 'path': 'kept.txt', 'content': '\x01' * 1000}, self.db)
        self.assertEqual((guest.ROOT / 'kept.txt').read_text(), 'antes')
        self.assertIsNone(self.db.execute("SELECT 1 FROM files WHERE id='w'").fetchone())

    def test_journal_is_opened_only_on_its_own_root_0700_disk(self):
        self.db.close()
        guest.JOURNAL.chmod(0o755)
        with self.assertRaisesRegex(ValueError, 'journal_unverified'):
            guest.open_journal()
        guest.JOURNAL.chmod(0o700)
        (guest.JOURNAL / 'journal.sqlite-wal').unlink(missing_ok=True)
        os.link(guest.JOURNAL / 'journal.sqlite', guest.ROOT / 'planted')
        with self.assertRaisesRegex(ValueError, 'journal_unverified'):
            guest.open_journal()
        (guest.ROOT / 'planted').unlink()
        (guest.JOURNAL / 'journal.sqlite').unlink()
        (guest.JOURNAL / 'journal.sqlite').symlink_to(guest.ROOT / 'other.sqlite')
        with self.assertRaisesRegex(ValueError, 'journal_unverified'):
            guest.open_journal()
        (guest.JOURNAL / 'journal.sqlite').unlink()
        with patch('guest.SEPARATE_DISK', True), self.assertRaisesRegex(ValueError, 'journal_unverified'):
            guest.open_journal()
        self.db = guest.open_journal()

    def test_status_reports_protocol_2(self):
        with patch.object(Path, 'read_text', return_value='boot-1\n'):
            status = guest.execute({'op': 'status', 'requestId': 's'}, self.db)
        self.assertEqual(status['protocol'], 2)
        self.assertEqual(status['bootId'], 'boot-1')


class RunTests(GuestBase):
    def test_completed_command_records_done_and_returns_output(self):
        result = self.run_op(runner=done(3, b'oi\n', b'erro\n'))
        self.assertEqual((result['outcome'], result['exit_code'], result['stdout'], result['stderr']),
                         ('completed', 3, 'oi\n', 'erro\n'))
        self.assertEqual(result['receipt'], 'call-1')
        self.assertFalse(result['stdout_meta']['truncated'])
        self.assertEqual(self.db.execute("SELECT state FROM runs WHERE call_id='call-1'").fetchone()[0], 'done')

    def test_duplicate_in_each_state_never_executes_again(self):
        first = self.run_op()
        replay = self.run_op()
        self.assertEqual(self.executions, ['echo oi'])
        self.assertTrue(replay['replayed'])
        self.assertEqual((replay['outcome'], replay['stdout']), (first['outcome'], first['stdout']))
        # A started run without done: never executed again, never `not_started`.
        self.db.execute("INSERT INTO runs (call_id,fingerprint,state) VALUES ('call-2',?,'started')",
                        (hashlib.sha256(json.dumps(['echo oi', 30, '.']).encode()).hexdigest(),))
        self.assertEqual(self.run_op('call-2')['outcome'], 'execution_uncertain')
        # Same call ID with other arguments.
        self.assertEqual(self.run_op('call-1', command='rm -rf .')['outcome'], 'execution_uncertain')
        self.assertEqual(self.executions, ['echo oi'])

    def test_unreadable_journal_on_lookup_is_uncertain_never_not_started(self):
        class Broken:
            def execute(self, *args):
                raise sqlite3.OperationalError('disk I/O error')
        result = guest.run({'op': 'run', 'requestId': 'x', 'command': 'true', 'timeoutS': 1}, Broken(),
                           execute=self.counting(done()), cleanup_agent=lambda: True)
        self.assertEqual(result, {'outcome': 'execution_uncertain', 'reason': 'journal_unreadable'})
        self.assertEqual(self.executions, [])

    def test_started_row_that_cannot_be_committed_is_proof_of_not_started(self):
        class FailingInsert:
            def __init__(self, inner):
                self.inner = inner
                self.in_transaction = False
            def execute(self, sql, *args):
                if sql.startswith('INSERT INTO runs'):
                    raise sqlite3.OperationalError('database or disk is full')
                cursor = self.inner.execute(sql, *args)
                self.in_transaction = self.inner.in_transaction
                return cursor
        result = guest.run({'op': 'run', 'requestId': 'x', 'command': 'true', 'timeoutS': 1},
                           FailingInsert(self.db), execute=self.counting(done()), cleanup_agent=lambda: True)
        self.assertEqual(result, {'outcome': 'not_started', 'reason': 'journal_unavailable'})
        self.assertEqual(self.executions, [])

    def test_done_that_cannot_be_written_is_uncertain(self):
        class FailingDone:
            def __init__(self, inner):
                self.inner = inner
                self.in_transaction = False
            def execute(self, sql, *args):
                if sql.startswith("UPDATE runs SET state='done'"):
                    raise sqlite3.OperationalError('disk I/O error')
                return self.inner.execute(sql, *args)
        result = guest.run({'op': 'run', 'requestId': 'x', 'command': 'true', 'timeoutS': 1},
                           FailingDone(self.db), execute=self.counting(done()), cleanup_agent=lambda: True)
        self.assertEqual(result['outcome'], 'execution_uncertain')
        self.assertEqual(self.executions, ['true'])

    def test_leftover_processes_block_run_read_and_write_until_restart(self):
        result = guest.run({'op': 'run', 'requestId': 'x', 'command': 'sleep 1000 &', 'timeoutS': 1}, self.db,
                           execute=self.counting(done()), cleanup_agent=lambda: False)
        self.assertEqual(result, {'outcome': 'execution_uncertain', 'reason': 'cleanup_pending'})
        self.assertEqual(self.db.execute("SELECT state FROM runs WHERE call_id='x'").fetchone()[0], 'started')
        self.assertEqual(self.run_op('y'), {'outcome': 'not_started', 'reason': 'cleanup_pending'})
        for op in ('read', 'write'):
            with self.subTest(op=op), self.assertRaises(ValueError):
                guest.execute({'op': op, 'requestId': op, 'path': 'a.txt', 'content': 'x'}, self.db)

    def test_invalid_requests_and_workdir_are_not_started(self):
        (guest.ROOT / 'dir').mkdir()
        (guest.ROOT / 'link').symlink_to(guest.JOURNAL)
        for extra in [{'command': 'x' * 4097}, {'command': ''}, {'timeoutS': 0}, {'timeoutS': 121},
                      {'timeoutS': True}, {'workdir': '../'}, {'workdir': 'link'}, {'workdir': 'missing'}]:
            with self.subTest(extra=extra):
                self.assertEqual(self.run_op('bad', **extra)['outcome'], 'not_started')
        self.assertEqual(self.run_op('ok', workdir='dir')['outcome'], 'completed')
        self.assertEqual(self.executions, ['echo oi'])

    def test_run_status_distinguishes_done_started_and_absent(self):
        self.run_op('a', runner=done(0, b'saida'))
        self.db.execute("INSERT INTO runs (call_id,fingerprint,state) VALUES ('b','f','started')")
        self.assertEqual(guest.run_status({'requestId': 'a'}, self.db)['stdout'], 'saida')
        self.assertEqual(guest.run_status({'requestId': 'b'}, self.db), {'state': 'started'})
        self.assertEqual(guest.run_status({'requestId': 'c'}, self.db), {'state': 'absent'})


class JournalBudgetTests(GuestBase):
    def fill(self, call_id, size, state='done', acked=1):
        self.db.execute('INSERT INTO runs (call_id,fingerprint,state,result,stdout,size,acked) VALUES (?,?,?,?,?,?,?)',
                        (call_id, 'f', state, json.dumps({'outcome': 'completed', 'exit_code': 0}), b'x' * 10, size,
                         acked))

    def test_pruning_opens_space_from_acknowledged_receipts_only(self):
        guest.BUDGET = 1000 + guest.MAX_RECEIPT
        self.addCleanup(setattr, guest, 'BUDGET', 128 * 1024 * 1024)
        self.fill('old-acked', 600)
        self.fill('unacked', 300, acked=0)
        self.fill('started', 300, state='started', acked=0)
        self.assertEqual(self.run_op('new')['outcome'], 'completed')
        # First the raw output of the oldest acknowledged receipt; the protected ones are untouched.
        rows = {row[0]: row[1] for row in self.db.execute('SELECT call_id,stdout FROM runs')}
        self.assertEqual(set(rows), {'old-acked', 'unacked', 'started', 'new'})
        self.assertIsNone(rows['old-acked'])
        self.assertIsNotNone(rows['unacked'])
        self.assertTrue(guest.run_status({'requestId': 'old-acked'}, self.db)['output_pruned'])
        # Then whole acknowledged receipts.
        guest.BUDGET = 900 + guest.MAX_RECEIPT
        self.db.execute("UPDATE runs SET size=100 WHERE call_id='old-acked'")
        self.db.execute("UPDATE runs SET size=300,acked=0 WHERE call_id='new'")
        self.assertEqual(self.run_op('newer')['outcome'], 'completed')
        left = {row[0] for row in self.db.execute('SELECT call_id FROM runs')}
        self.assertEqual(left, {'unacked', 'started', 'new', 'newer'})

    def test_journal_full_when_only_protected_receipts_remain(self):
        guest.BUDGET = 500 + guest.MAX_RECEIPT
        self.addCleanup(setattr, guest, 'BUDGET', 128 * 1024 * 1024)
        self.fill('unacked', 300, acked=0)
        self.fill('started', 300, state='started', acked=0)
        self.assertEqual(self.run_op('new'), {'outcome': 'not_started', 'reason': 'journal_full'})
        self.assertEqual(self.executions, [])
        self.assertEqual(self.db.execute('SELECT count(*) FROM runs').fetchone()[0], 2)

    def test_physical_reserve_is_checked_before_started(self):
        with patch('guest.free_bytes', return_value=guest.RESERVE - 1):
            self.assertEqual(self.run_op('new'), {'outcome': 'not_started', 'reason': 'journal_full'})
        self.assertIsNone(self.db.execute("SELECT 1 FROM runs WHERE call_id='new'").fetchone())

    def test_duplicate_on_a_full_journal_returns_its_receipt_not_journal_full(self):
        self.run_op('a')
        with patch('guest.free_bytes', return_value=0):
            self.assertEqual(self.run_op('a')['outcome'], 'completed')

    def test_ack_marks_done_receipts_prunable(self):
        self.run_op('a')
        guest.acknowledge({'callIds': ['a', 'missing']}, self.db)
        self.assertEqual(self.db.execute("SELECT acked FROM runs WHERE call_id='a'").fetchone()[0], 1)


class RealCommandTests(GuestBase):
    """The command really runs in /bin/sh with the drained pipes and the deadline (no demotion in tests)."""

    def real(self, call_id, command, timeout_s=5):
        return guest.run({'op': 'run', 'requestId': call_id, 'command': command, 'timeoutS': timeout_s}, self.db,
                         cleanup_agent=lambda: True)

    def test_exit_code_streams_and_truncation(self):
        result = self.real('a', 'echo saida; echo erro >&2; exit 4')
        self.assertEqual((result['exit_code'], result['stdout'], result['stderr']), (4, 'saida\n', 'erro\n'))
        big = self.real('b', 'head -c 16385 /dev/zero | tr "\\0" a')
        self.assertTrue(big['stdout_meta']['truncated'])
        self.assertEqual(big['stdout_meta']['bytes'], 16385)
        self.assertEqual(len(big['stdout']), 16384)

    def test_deadline_kills_the_group(self):
        result = self.real('a', 'sleep 30', timeout_s=1)
        self.assertEqual(result['outcome'], 'timed_out')
        self.assertLess(result['run_ms'], 5000)

    def test_closing_both_pipes_does_not_end_the_command_before_its_deadline(self):
        result = self.real('a', 'exec >/dev/null 2>&1; sleep 2; echo feito > marca', timeout_s=10)
        self.assertEqual((result['outcome'], result['exit_code']), ('completed', 0))
        self.assertGreaterEqual(result['run_ms'], 1900)
        self.assertEqual((guest.ROOT / 'marca').read_text(), 'feito\n')

    def test_a_stream_held_open_after_the_leader_exits_is_reported_incomplete(self):
        result = self.real('a', '(sleep 3; echo tarde) & echo cedo')
        self.assertEqual(result['outcome'], 'completed')
        self.assertTrue(result['stdout_meta']['incomplete'])

    def test_command_runs_in_the_workspace(self):
        self.assertEqual(self.real('a', 'pwd')['stdout'].strip(), str(guest.ROOT.resolve()))



@unittest.skipUnless(sys.platform.startswith('linux') and os.geteuid() == 0, 'needs root on Linux (run in a container)')
class AgentUidTests(GuestBase):
    """As in the VM: PID 1 is root, the command and file operations run as UID 1000, cleanup kills what is left."""

    def setUp(self):
        super().setUp()
        guest.AGENT_UID = 1000
        guest.NPROC = 64
        # As mounted by init.sh: the workspace belongs to the agent, the journal stays root 0700.
        os.chmod(self.temp.name, 0o755)
        os.chown(guest.ROOT, 1000, 1000)
        os.chmod(guest.JOURNAL, 0o700)

    def test_command_and_files_run_as_the_agent_and_cleanup_kills_leftovers(self):
        result = guest.run({'op': 'run', 'requestId': 'a', 'command': 'id -u; sleep 100 >/dev/null 2>&1 &',
                            'timeoutS': 5}, self.db)
        self.assertEqual((result['outcome'], result['stdout'].strip()), ('completed', '1000'))
        self.assertEqual(guest.agent_processes(), [])
        guest.execute({'op': 'write', 'requestId': 'w', 'path': 'f.txt', 'content': 'x'}, self.db)
        self.assertEqual((guest.ROOT / 'f.txt').stat().st_uid, 1000)
        denied = guest.run({'op': 'run', 'requestId': 'b', 'command': 'cat ' + str(guest.JOURNAL / 'journal.sqlite'),
                            'timeoutS': 5}, self.db)
        self.assertNotEqual(denied['exit_code'], 0)

    def test_root_owned_path_outside_the_workspace_is_not_writable(self):
        result = guest.run({'op': 'run', 'requestId': 'c', 'command': 'touch /etc/agent-was-here', 'timeoutS': 5},
                           self.db)
        self.assertNotEqual(result['exit_code'], 0)
        self.assertFalse(Path('/etc/agent-was-here').exists())


class Peer:
    def __init__(self, line):
        self.stream = io.BytesIO(line)
        self.timeout = None

    def settimeout(self, value):
        self.timeout = value

    def makefile(self, mode):
        return self.stream

    def sendall(self, data):
        raise BrokenPipeError('peer went away')


class ProtocolTests(GuestBase):
    def test_disconnected_peer_never_takes_pid_1_down(self):
        line = json.dumps({'op': 'run', 'requestId': 'a', 'command': 'true', 'timeoutS': 1, 'token': 't',
                           'generation': 'g'}).encode() + b'\n'
        with patch('guest.execute_command', done()), patch('guest.cleanup', return_value=True):
            self.assertFalse(guest.serve(Peer(line), (2, 1), 't', 'g', self.db))
        # The result stayed in the journal for run_status.
        self.assertEqual(guest.run_status({'requestId': 'a'}, self.db)['outcome'], 'completed')

    def test_wrong_generation_and_peer_are_refused(self):
        sent = []
        class Ok(Peer):
            def sendall(self, data):
                sent.append(json.loads(data))
        line = json.dumps({'op': 'status', 'requestId': 's', 'token': 't', 'generation': 'old'}).encode() + b'\n'
        guest.serve(Ok(line), (2, 1), 't', 'g', self.db)
        guest.serve(Ok(line.replace(b'old', b'g')), (3, 1), 't', 'g', self.db)
        self.assertEqual([r['ok'] for r in sent], [False, False])

    def test_v2_never_opens_the_v1_receipts_in_the_workspace(self):
        v1 = guest.ROOT / '.clawdia-receipts.sqlite'
        sqlite3.connect(v1).close()
        OPENED.clear()
        RECORDING[0] = True
        try:
            database = guest.open_journal()
            with patch.object(Path, 'read_text', return_value='boot\n'):
                guest.execute({'op': 'status', 'requestId': 's'}, database)
            guest.run({'op': 'run', 'requestId': 'a', 'command': 'true', 'timeoutS': 1}, database,
                      execute=done(), cleanup_agent=lambda: True)
            guest.run_status({'requestId': 'a'}, database)
            guest.acknowledge({'callIds': ['a']}, database)
            guest.take_workspace(database, uid=os.getuid())
            database.close()
        finally:
            RECORDING[0] = False
        self.assertTrue(OPENED)
        self.assertFalse([p for p in OPENED if 'clawdia-receipts' in p], OPENED)
        self.assertFalse([p for p in OPENED if p.startswith(str(guest.ROOT)) and 'sqlite' in p], OPENED)

    def test_workspace_ownership_is_taken_again_for_a_new_epoch(self):
        calls = []
        with patch('guest.os.chown', side_effect=lambda path, uid, gid, follow_symlinks=True: calls.append(path)):
            self.assertTrue(guest.take_workspace(self.db, uid=1000, epoch='disco-1'))
            self.assertFalse(guest.take_workspace(self.db, uid=1000, epoch='disco-1'))
            # The worker restored the disk (rollback) and renewed its epoch: taken again.
            self.assertTrue(guest.take_workspace(self.db, uid=1000, epoch='disco-2'))
            self.assertFalse(guest.take_workspace(self.db, uid=1000, epoch='disco-2'))
        self.assertEqual(calls.count(str(guest.ROOT)) + calls.count(guest.ROOT), 2)

    def test_workspace_ownership_is_taken_once_without_following_links(self):
        (guest.ROOT / 'dir').mkdir()
        (guest.ROOT / 'dir/file').write_text('x')
        (guest.ROOT / 'escape').symlink_to('/etc/passwd')
        calls = []
        with patch('guest.os.chown', side_effect=lambda path, uid, gid, follow_symlinks=True:
                   calls.append((str(path), follow_symlinks))):
            self.assertTrue(guest.take_workspace(self.db, uid=1000))
            self.assertFalse(guest.take_workspace(self.db, uid=1000))
        self.assertEqual({path for path, _ in calls},
                         {str(guest.ROOT), str(guest.ROOT / 'dir'), str(guest.ROOT / 'dir/file'),
                          str(guest.ROOT / 'escape')})
        self.assertTrue(all(follow is False for _, follow in calls))


class CleanupTests(unittest.TestCase):
    def test_cleanup_kills_until_no_agent_process_is_left(self):
        rounds = [[11, 12], [12], []]
        killed = []
        with patch('guest.reap_children'):
            self.assertTrue(guest.cleanup(processes=lambda: rounds.pop(0) if rounds else [],
                                          kill=lambda pid, sig: killed.append(pid), pause=lambda s: None))
        self.assertEqual(killed, [11, 12, 12])

    def test_cleanup_reports_leftovers_after_its_time(self):
        clock = iter([0, 0.5, 1.0, 2.5, 3.0])
        with patch('guest.reap_children'):
            self.assertFalse(guest.cleanup(processes=lambda: [7], kill=lambda pid, sig: None,
                                           clock=lambda: next(clock), pause=lambda s: None))


if __name__ == '__main__':
    unittest.main()
