# Copyright 2026 Volt Data Lab
# SPDX-License-Identifier: AGPL-3.0-only
import hashlib
import json
from pathlib import Path
import tempfile
import threading
import time
import os
import stat
import signal
from types import SimpleNamespace
from unittest.mock import call, patch
import unittest
import uuid
import sqlite3
import guest
import worker


class FakeWorker(worker.Worker):
    def __init__(self):
        super().__init__()
        self.running = set()
        self.boots = 0
        self.stops = 0
        self.protocol = 2
        self.ops = []
        self.journal = {}
        self.run_result = lambda key, args: {'outcome': 'completed', 'exit_code': 0, 'run_ms': 3,
                                             'stdout': 'saida', 'stderr': ''}

    def alive(self, row):
        return bool(row and row['id'] in self.running)

    def recover(self, row):
        return row

    def boot(self, row, maintenance=False):
        self.check_bootable(row['id'], maintenance)
        self.boots += 1
        self.running.add(row['id'])
        self.db.execute("UPDATE machines SET observed='ready' WHERE id=?", (row['id'],))

    def stop(self, agent):
        self.stops += 1
        self.running.discard(agent)

    def guest(self, row, op, key, timeout=10, **args):
        self.ops.append(op)
        if op == 'status':
            return {'bootId': row['generation'], **({'protocol': self.protocol} if self.protocol else {})}
        if op == 'run':
            result = self.run_result(key, args)
            if result.get('outcome') in ('completed', 'timed_out'):
                self.journal[key] = result
            return result
        if op == 'run_status':
            return {'state': 'done', **self.journal[key]} if key in self.journal else {'state': 'absent'}
        return {'bootId': row['generation']}


class LabConfigurationTests(unittest.TestCase):
    def test_fresh_install_uses_firecracker_lab_paths_and_keeps_resource_limits(self):
        config = worker.lab_configuration({}, lambda path: False)
        self.assertEqual(config['STATE'], Path('/var/lib/firecracker-lab'))
        self.assertEqual(config['ASSETS'], Path('/opt/firecracker-lab'))
        self.assertEqual(config['SOCKET'], Path('/run/firecracker-lab/worker.sock'))
        self.assertEqual(config['CGROUP'], Path('/sys/fs/cgroup/firecracker-lab'))
        self.assertEqual(config['CLIENT_UID'], 1000)
        self.assertEqual(config['MAX_MACHINES'], 4)

    def test_existing_legacy_state_keeps_its_assets_socket_and_cgroup_together(self):
        config = worker.lab_configuration({}, lambda path: path == Path('/var/lib/clawdia-fc-lab'))
        self.assertEqual(config['STATE'], Path('/var/lib/clawdia-fc-lab'))
        self.assertEqual(config['ASSETS'], Path('/opt/clawdia-firecracker-lab'))
        self.assertEqual(config['SOCKET'], Path('/run/clawdia-firecracker-lab/worker.sock'))
        self.assertEqual(config['CGROUP'], Path('/sys/fs/cgroup/clawdia-fc-lab'))

    def test_ambiguous_default_states_require_an_explicit_choice(self):
        with self.assertRaisesRegex(ValueError, 'ambiguous_lab_state'):
            worker.lab_configuration({}, lambda path: True)

    def test_explicit_canonical_settings_win_over_legacy_settings(self):
        config = worker.lab_configuration({
            'FIRECRACKER_LAB_STATE': '/selected/state', 'CLAWDIA_FC_STATE': '/old/state',
            'FIRECRACKER_LAB_SOCKET': '/selected/worker.sock', 'CLAWDIA_FC_SOCKET': '/old/worker.sock',
            'FIRECRACKER_LAB_MAX_MACHINES': '4', 'CLAWDIA_FC_MAX_MACHINES': '2',
        }, lambda path: True)
        self.assertEqual(config['STATE'], Path('/selected/state'))
        self.assertEqual(config['SOCKET'], Path('/selected/worker.sock'))
        self.assertEqual(config['MAX_MACHINES'], 4)

    def test_legacy_custom_state_keeps_the_legacy_defaults(self):
        config = worker.lab_configuration({'CLAWDIA_FC_STATE': '/existing/custom-state'}, lambda path: False)
        self.assertEqual(config['STATE'], Path('/existing/custom-state'))
        self.assertEqual(config['ASSETS'], Path('/opt/clawdia-firecracker-lab'))
        self.assertEqual(config['CGROUP'], Path('/sys/fs/cgroup/clawdia-fc-lab'))


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        worker.BASE = Path(self.temp.name)
        self.w = FakeWorker()
        self.addCleanup(self.w.db.close)
        self.agent = str(uuid.uuid4())

    def test_one_machine_per_agent_and_different_identity_for_another(self):
        one = self.w.ensure(self.agent)
        self.assertEqual(one, self.w.ensure(self.agent))
        two = self.w.ensure(str(uuid.uuid4()))
        self.assertNotEqual(one['generation'], two['generation'])
        self.assertEqual(self.w.boots, 2)
        self.assertEqual(self.w.db.execute('SELECT COUNT(*) FROM machines').fetchone()[0], 2)

    def test_restart_replay_never_restarts_again_even_after_a_later_restart(self):
        initial = self.w.ensure(self.agent)
        first = self.w.restart(self.agent, 'restart-1')
        self.assertNotEqual(initial['bootId'], first['bootId'])
        second = self.w.restart(self.agent, 'restart-2')
        self.assertEqual(self.w.restart(self.agent, 'restart-1'), first)
        self.assertEqual(self.w.ensure(self.agent), second)
        self.assertEqual(self.w.stops, 2)

    def test_unexpected_exit_gets_a_new_generation(self):
        initial = self.w.ensure(self.agent)
        self.w.running.clear()
        recovered = self.w.ensure(self.agent)
        self.assertNotEqual(initial['generation'], recovered['generation'])

    def test_pending_restart_recovers_its_generation(self):
        self.w.ensure(self.agent)
        target = str(uuid.uuid4())
        self.w.db.execute('INSERT INTO restarts (agent,request,generation) VALUES (?,?,?)', (self.agent, 'interrupted', target))
        self.w.db.commit()
        result = self.w.restart(self.agent, 'interrupted')
        self.assertEqual(result['generation'], target)
        self.assertEqual(self.w.restart(self.agent, 'interrupted'), result)

    def test_stop_confirms_exit_after_sigkill_before_recording_stopped(self):
        self.w.ensure(self.agent)
        self.w.db.execute('UPDATE machines SET pid=123 WHERE id=?', (self.agent,))
        self.w.db.commit()
        def kill(pid, sig):
            self.assertEqual(pid, 123)
            if sig == signal.SIGKILL:
                self.w.running.discard(self.agent)
        with patch('worker.os.kill', side_effect=kill) as send, patch('worker.time.monotonic', side_effect=[0, 11, 11]):
            worker.Worker.stop(self.w, self.agent)
        self.assertEqual([call.args[1] for call in send.call_args_list], [signal.SIGTERM, signal.SIGKILL])
        self.assertEqual(self.w.get(self.agent)['observed'], 'stopped')
        self.assertIsNone(self.w.get(self.agent)['pid'])

    def test_stop_keeps_uncertainty_when_sigkill_has_not_quiesced(self):
        self.w.ensure(self.agent)
        self.w.db.execute('UPDATE machines SET pid=123 WHERE id=?', (self.agent,))
        self.w.db.commit()
        with patch('worker.os.kill'), patch('worker.time.monotonic', side_effect=[0, 11, 11, 14]):
            with self.assertRaisesRegex(ValueError, 'machine_stop_uncertain'):
                worker.Worker.stop(self.w, self.agent)
        self.assertEqual(self.w.get(self.agent)['pid'], 123)
        self.assertEqual(self.w.get(self.agent)['observed'], 'ready')

    def test_retired_identity_stays_retired_and_frees_capacity_after_reopen(self):
        identities = [self.agent] + [str(uuid.uuid4()) for _ in range(worker.MAX_MACHINES - 1)]
        for identity in identities:
            self.w.ensure(identity)
        self.w.stop(self.agent)
        with self.w.db:
            self.w.db.execute('INSERT INTO retired_machines VALUES (?,?,?,?)',
                              (self.agent, '2026-11-11T00:00:00Z', '/private/archive', 'verified-manifest'))
            self.w.db.execute('DELETE FROM machines WHERE id=?', (self.agent,))
        boots = self.w.boots
        for op in ['ensure', 'read', 'write', 'restart']:
            with self.subTest(op=op), self.assertRaises(ValueError):
                self.w.handle({'agentId': self.agent, 'op': op, 'requestId': 'old-request', 'path': 'old.txt'})
        self.assertEqual(self.w.boots, boots)
        new_identity = str(uuid.uuid4())
        self.assertEqual(self.w.ensure(new_identity)['agentId'], new_identity)
        self.assertEqual(self.w.db.execute('SELECT COUNT(*) FROM machines').fetchone()[0], worker.MAX_MACHINES)
        reopened = FakeWorker()
        self.addCleanup(reopened.db.close)
        with self.assertRaisesRegex(ValueError, 'machine_retired'):
            reopened.ensure(self.agent)
        self.assertEqual(reopened.boots, 0)

    def test_invalid_id_and_operation_cannot_provision_and_capacity_is_bounded(self):
        for request in [
            {'agentId': '../host', 'op': 'ensure', 'requestId': 'x'},
            {'agentId': self.agent, 'op': 'exec', 'requestId': 'x'},
            {'agentId': self.agent, 'op': 'ensure'},
        ]:
            with self.assertRaises(ValueError):
                self.w.handle(request)
        self.assertEqual(self.w.boots, 0)
        for _ in range(worker.MAX_MACHINES):
            self.w.ensure(str(uuid.uuid4()))
        with self.assertRaises(ValueError):
            self.w.ensure(self.agent)


def run_request(command='echo oi', timeout_s=5, deadline_in=90, event='$event'):
    return {'command': command, 'timeoutS': timeout_s, 'workdir': '.', 'eventId': event,
            'deadlineMs': (time.time() + deadline_in) * 1000}


class RunTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        worker.BASE = Path(self.temp.name)
        worker.CGROUP = Path(self.temp.name) / 'cgroup'
        self.w = FakeWorker()
        self.addCleanup(self.w.db.close)
        self.agent = str(uuid.uuid4())
        self.other = str(uuid.uuid4())

    def state(self, key):
        return self.w.request_row(key)['state']

    def hold_lease(self, key, agent, state='dispatched'):
        self.w.ensure(agent)
        generation = self.w.get(agent)['generation']
        self.w.db.execute("INSERT INTO run_requests (call_id,agent,event_id,state,vm_generation) VALUES (?,?,?,?,?)",
                          (key, agent, '$e', state, generation))
        self.w.db.execute('UPDATE run_lease SET call_id=?,agent=?,vm_generation=? WHERE id=1', (key, agent, generation))

    def test_completed_run_records_metadata_only_and_gives_the_lease_back(self):
        result = self.w.run(self.agent, 'call-1', run_request())
        self.assertEqual(result['state'], 'recorded')
        self.assertEqual((result['result']['exit_code'], result['stdout']), (0, 'saida'))
        self.assertIsNone(self.w.lease()['call_id'])
        stored = json.dumps([dict(r) for r in self.w.db.execute('SELECT * FROM run_requests')])
        self.assertNotIn('saida', stored)

    def test_known_call_id_returns_its_state_and_never_dispatches_again(self):
        self.w.run(self.agent, 'call-1', run_request())
        again = self.w.run(self.agent, 'call-1', run_request())
        self.assertEqual(again['state'], 'recorded')
        self.assertEqual(self.w.ops.count('run'), 1)
        with self.assertRaisesRegex(ValueError, 'request_conflict'):
            self.w.run(self.agent, 'call-1', run_request('rm -rf .'))
        self.assertEqual(self.w.ops.count('run'), 1)

    def test_v1_guest_without_protocol_keeps_files_and_refuses_run_with_proof(self):
        self.w.protocol = None
        self.assertEqual(self.w.ensure(self.agent)['protocol'], 1)
        result = self.w.run(self.agent, 'call-1', run_request())
        self.assertEqual((result['state'], result['result']['reason']), ('not_started', 'guest_outdated'))
        self.assertNotIn('run', self.w.ops)
        self.w.handle({'agentId': self.agent, 'op': 'read', 'requestId': 'r', 'path': 'a.txt'})

    def test_deadline_without_room_for_timeout_and_cleanup_is_not_started(self):
        result = self.w.run(self.agent, 'call-1', run_request(timeout_s=60, deadline_in=84))
        self.assertEqual((result['state'], result['result']['reason']), ('not_started', 'deadline'))
        self.assertNotIn('run', self.w.ops)
        self.assertIsNone(self.w.lease()['call_id'])

    def test_one_command_in_the_installation(self):
        self.hold_lease('other-call', self.other)
        result = self.w.run(self.agent, 'call-1', run_request(timeout_s=60, deadline_in=85.3))
        self.assertEqual((result['state'], result['result']['reason']), ('not_started', 'busy'))
        self.assertEqual(self.w.lease()['call_id'], 'other-call')

    def test_uncertain_run_quarantines_and_keeps_the_lease(self):
        self.w.run_result = lambda key, args: {'outcome': 'execution_uncertain', 'reason': 'cleanup_pending'}
        result = self.w.run(self.agent, 'call-1', run_request())
        self.assertEqual(result['state'], 'uncertain')
        self.assertEqual(self.w.lease()['call_id'], 'call-1')
        generation = self.w.get(self.agent)['generation']
        boots = self.w.boots
        self.w.running.clear()
        for op in ('ensure', 'restart', 'read', 'write'):
            with self.subTest(op=op), self.assertRaisesRegex(ValueError, 'vm_quarantined'):
                self.w.handle({'agentId': self.agent, 'op': op, 'requestId': 'x-' + op, 'path': 'a', 'content': 'b'})
        self.assertEqual((self.w.boots, self.w.get(self.agent)['generation']), (boots, generation))

    def test_transport_failure_after_dispatch_is_uncertain_never_not_started(self):
        def broken(key, args):
            raise OSError('vsock closed')
        self.w.run_result = broken
        self.assertEqual(self.w.run(self.agent, 'call-1', run_request())['state'], 'uncertain')

    def test_cancel_proves_not_started_and_blocks_a_later_dispatch(self):
        self.assertEqual(self.w.cancel(self.agent, 'call-1')['state'], 'not_started')
        self.assertEqual(self.w.run(self.agent, 'call-1', run_request())['state'], 'not_started')
        self.assertNotIn('run', self.w.ops)
        self.w.run(self.agent, 'call-2', run_request())
        self.assertEqual(self.w.cancel(self.agent, 'call-2')['state'], 'recorded')

    def test_restart_refuses_while_the_agent_holds_the_lease(self):
        self.hold_lease('call-1', self.agent)
        generation = self.w.get(self.agent)['generation']
        with self.assertRaisesRegex(ValueError, 'vm_busy'):
            self.w.restart(self.agent, 'restart-1')
        self.w.running.clear()
        with self.assertRaisesRegex(ValueError, 'vm_busy'):
            self.w.ensure(self.agent)
        self.assertEqual(self.w.get(self.agent)['generation'], generation)
        self.assertEqual(self.w.stops, 0)

    def test_release_stops_once_and_repeats_without_touching_a_newer_generation(self):
        self.hold_lease('call-1', self.agent, 'uncertain')
        self.w.db.execute('INSERT INTO quarantine VALUES (?,?,0)', (self.agent, 'call-1'))
        first = self.w.release(self.agent, 'call-1')
        self.assertEqual(first, {'release': 'released', 'effect': 'stopped'})
        self.assertEqual(self.w.stops, 1)
        self.assertIsNone(self.w.lease()['call_id'])
        self.assertIsNone(self.w.one('SELECT 1 FROM quarantine'))
        booted = self.w.ensure(self.agent)
        self.assertEqual(self.w.release(self.agent, 'call-1'), first)
        self.assertEqual(self.w.stops, 1)
        self.assertEqual(self.w.ensure(self.agent)['generation'], booted['generation'])

    def test_conclusion_first_makes_release_a_no_op_and_never_clears_the_next_lease(self):
        self.w.run(self.agent, 'call-1', run_request())
        self.hold_lease('call-2', self.other)
        self.assertEqual(self.w.release(self.agent, 'call-1'), {'release': 'released', 'effect': 'none'})
        self.assertEqual(self.w.lease()['call_id'], 'call-2')
        self.assertEqual(self.w.stops, 0)
        self.assertEqual(self.state('call-1'), 'concluded')

    def test_release_first_makes_a_late_conclusion_a_no_op(self):
        self.hold_lease('call-1', self.agent)
        self.assertEqual(self.w.release(self.agent, 'call-1')['release'], 'released')
        self.hold_lease('call-2', self.other)
        self.assertFalse(self.w.conclude('call-1', {'outcome': 'completed', 'exit_code': 0}))
        self.w.mark_uncertain(self.agent, 'call-1')
        self.assertEqual(self.state('call-1'), 'released')
        self.assertEqual(self.w.lease()['call_id'], 'call-2')
        self.assertIsNone(self.w.one('SELECT 1 FROM quarantine WHERE agent=?', (self.agent,)))

    def test_release_and_conclusion_race_on_one_transition(self):
        gate, entered = threading.Event(), threading.Event()
        def slow(key, args):
            entered.set()
            gate.wait(5)
            return {'outcome': 'completed', 'exit_code': 0}
        self.w.run_result = slow
        results = {}
        runner = threading.Thread(target=lambda: results.setdefault('run', self.w.run(self.agent, 'call-1', run_request())))
        runner.start()
        entered.wait(5)
        self.assertEqual(self.w.run_status(self.agent, 'call-1')['state'], 'in_progress')
        stopped = self.w.stop
        def stop(agent):
            stopped(agent)
            gate.set()
        self.w.stop = stop
        released = self.w.release(self.agent, 'call-1')
        runner.join(5)
        self.assertEqual(released['release'], 'released')
        self.assertEqual(self.state('call-1'), 'released')
        self.assertEqual(results['run']['state'], 'uncertain')
        self.assertIsNone(self.w.lease()['call_id'])

    def test_release_conflict_only_on_corrupt_state_and_never_touches_the_vm(self):
        self.hold_lease('call-2', self.other)
        self.w.db.execute("INSERT INTO run_requests (call_id,agent,state) VALUES ('call-1',?,'uncertain')", (self.agent,))
        self.assertEqual(self.w.release(self.agent, 'call-1'), {'release': 'release_conflict'})
        self.assertEqual((self.w.stops, self.w.lease()['call_id']), (0, 'call-2'))
        self.assertIsNone(self.w.request_row('call-1')['release_result'])

    def test_release_of_a_command_never_dispatched_is_a_no_op(self):
        self.assertEqual(self.w.release(self.agent, 'never'), {'release': 'released', 'effect': 'none'})
        self.assertEqual(self.w.run(self.agent, 'never', run_request())['state'], 'not_started')
        self.assertEqual(self.w.stops, 0)

    def test_release_holds_the_lease_while_the_cgroup_is_busy(self):
        self.hold_lease('call-1', self.agent, 'uncertain')
        cgroup = worker.CGROUP / self.agent
        cgroup.mkdir(parents=True)
        (cgroup / 'cgroup.procs').write_text('4242\n')
        with patch('worker.os.kill') as kill, patch('worker.time.sleep'), \
                patch('worker.time.monotonic', side_effect=[0, 1, 6, 6]):
            self.assertEqual(self.w.release(self.agent, 'call-1'), {'release': 'release_failed'})
        self.assertIn(call(4242, signal.SIGKILL), kill.call_args_list)
        self.assertEqual(self.w.lease()['call_id'], 'call-1')
        self.assertEqual(self.state('call-1'), 'releasing')
        (cgroup / 'cgroup.procs').write_text('')
        self.assertEqual(self.w.release(self.agent, 'call-1')['release'], 'released')
        self.assertIsNone(self.w.lease()['call_id'])

    def test_startup_quarantines_a_dispatched_lease_and_keeps_queued_requests(self):
        self.hold_lease('call-1', self.agent)
        self.w.db.execute("INSERT INTO run_requests (call_id,agent,state) VALUES ('queued-1',?,'queued')", (self.other,))
        reopened = FakeWorker()
        self.addCleanup(reopened.db.close)
        self.assertEqual(reopened.request_row('call-1')['state'], 'uncertain')
        self.assertEqual(reopened.lease()['call_id'], 'call-1')
        self.assertTrue(reopened.one('SELECT 1 FROM quarantine WHERE agent=?', (self.agent,)))
        self.assertEqual(reopened.request_row('queued-1')['state'], 'queued')
        self.assertEqual(reopened.cancel(self.other, 'queued-1')['state'], 'not_started')

    def test_run_status_tells_recorded_from_uncertain_and_reads_output_from_the_journal(self):
        self.w.run(self.agent, 'call-1', run_request())
        status = self.w.run_status(self.agent, 'call-1')
        self.assertEqual((status['state'], status['stdout']), ('recorded', 'saida'))
        self.w.running.clear()
        self.assertTrue(self.w.run_status(self.agent, 'call-1')['output_unavailable'])
        self.hold_lease('call-2', self.other, 'uncertain')
        self.assertEqual(self.w.run_status(self.other, 'call-2')['state'], 'uncertain')
        self.assertEqual(self.w.run_status(self.agent, 'missing')['state'], 'absent')

    def test_lost_answer_with_done_in_the_journal_concludes_without_uncertainty(self):
        def lost(key, args):
            self.w.journal[key] = {'outcome': 'completed', 'exit_code': 0, 'stdout': 'feito', 'stderr': ''}
            raise OSError('connection reset')
        self.w.run_result = lost
        result = self.w.run(self.agent, 'call-1', run_request())
        self.assertEqual((result['state'], result['stdout']), ('recorded', 'feito'))
        self.assertIsNone(self.w.lease()['call_id'])
        self.assertIsNone(self.w.one('SELECT 1 FROM quarantine'))

    def test_run_status_recovers_a_done_left_uncertain_and_release_finds_it_concluded(self):
        self.hold_lease('call-1', self.agent, 'uncertain')
        self.w.db.execute('INSERT INTO quarantine VALUES (?,?,0)', (self.agent, 'call-1'))
        self.w.journal['call-1'] = {'outcome': 'completed', 'exit_code': 0, 'stdout': 'feito', 'stderr': ''}
        status = self.w.run_status(self.agent, 'call-1')
        self.assertEqual((status['state'], status['stdout']), ('recorded', 'feito'))
        self.assertEqual(self.w.release(self.agent, 'call-1'), {'release': 'released', 'effect': 'none'})
        self.assertEqual(self.w.stops, 0)
        # Release first: the journal is read before any stop.
        self.hold_lease('call-2', self.other, 'uncertain')
        self.w.journal['call-2'] = {'outcome': 'timed_out', 'stdout': '', 'stderr': ''}
        self.assertEqual(self.w.release(self.other, 'call-2'), {'release': 'released', 'effect': 'none'})
        self.assertEqual((self.state('call-2'), self.w.stops), ('concluded', 0))
        self.assertIsNone(self.w.lease()['call_id'])

    def test_journal_of_another_generation_never_concludes(self):
        self.hold_lease('call-1', self.agent, 'uncertain')
        self.w.db.execute("UPDATE run_requests SET vm_generation='older' WHERE call_id='call-1'")
        self.w.journal['call-1'] = {'outcome': 'completed', 'exit_code': 0}
        self.assertEqual(self.w.run_status(self.agent, 'call-1')['state'], 'uncertain')

    def test_ensure_refuses_a_live_vm_with_an_active_lease_before_asking_the_guest(self):
        self.hold_lease('call-1', self.agent)
        self.w.ops.clear()
        with self.assertRaisesRegex(ValueError, 'vm_busy'):
            self.w.ensure(self.agent)
        self.assertEqual(self.w.ops, [])

    def test_ack_is_forwarded_to_the_guest_once(self):
        self.w.run(self.agent, 'call-1', run_request())
        self.w.ack(self.agent, ['call-1'])
        self.assertEqual(self.w.ops.count('ack'), 1)
        row = self.w.request_row('call-1')
        self.assertEqual((row['service_acked'], row['guest_acked']), (1, 1))
        self.w.run(self.agent, 'call-2', run_request())
        self.assertEqual(self.w.ops.count('ack'), 1)


class StopCgroupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        worker.BASE = Path(self.temp.name)
        worker.CGROUP = Path(self.temp.name) / 'cgroup'
        self.w = FakeWorker()
        self.addCleanup(self.w.db.close)
        self.agent = str(uuid.uuid4())
        self.w.ensure(self.agent)
        self.w.running.clear()
        self.procs = worker.CGROUP / self.agent / 'cgroup.procs'
        self.procs.parent.mkdir(parents=True)

    def test_stop_without_recovered_pid_kills_the_cgroup_before_recording_stopped(self):
        self.procs.write_text('77\n78\n')
        def kill(pid, sig):
            self.procs.write_text('')
        with patch('worker.os.kill', side_effect=kill) as sent, patch('worker.time.sleep'):
            worker.Worker.stop(self.w, self.agent)
        self.assertEqual(sent.call_args_list[0], call(77, signal.SIGKILL))
        self.assertEqual(self.w.get(self.agent)['observed'], 'stopped')

    def test_stop_with_a_cgroup_that_stays_busy_is_uncertain(self):
        self.procs.write_text('77\n')
        with patch('worker.os.kill'), patch('worker.time.sleep'), patch('worker.time.monotonic', side_effect=[0, 6]):
            with self.assertRaisesRegex(ValueError, 'machine_stop_uncertain'):
                worker.Worker.stop(self.w, self.agent)
        self.assertEqual(self.w.get(self.agent)['observed'], 'ready')


class DiskTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        worker.BASE = Path(self.temp.name)
        self.w = FakeWorker()
        self.addCleanup(self.w.db.close)
        self.root = Path(self.temp.name) / 'root'
        self.root.mkdir()

    def disks(self):
        with patch('worker.make_disk', side_effect=lambda path: path.write_bytes(b'')), patch('worker.os.chown'):
            return self.w.prepare_disks(self.root, 300001)

    def test_new_jail_boots_with_three_disks_in_writeback(self):
        drives = self.disks()
        self.assertEqual([d['drive_id'] for d in drives], ['rootfs', 'workspace', 'journal'])
        self.assertEqual([d.get('cache_type') for d in drives], [None, 'Writeback', 'Writeback'])
        self.assertEqual(stat.S_IMODE((self.root / 'journal.ext4').stat().st_mode), 0o600)

    def test_v1_jail_without_journal_keeps_two_disks(self):
        (self.root / 'workspace.ext4').write_bytes(b'old')
        drives = self.disks()
        self.assertEqual([d['drive_id'] for d in drives], ['rootfs', 'workspace'])
        self.assertFalse((self.root / 'journal.ext4').exists())


    def test_a_journal_from_an_earlier_round_of_this_branch_is_refused_with_its_own_code(self):
        (self.root / 'workspace.ext4').write_bytes(b'old')
        (self.root / 'journal.ext4').write_bytes(b'unrecorded')
        with self.assertRaisesRegex(ValueError, 'disk_unverified'):
            self.disks()
        self.assertIn('disk_unverified', worker.CODES)

    def test_a_disk_replaced_after_creation_is_refused(self):
        self.disks()
        journal = self.root / 'journal.ext4'
        journal.unlink()
        os.link(self.root / 'workspace.ext4', journal)
        with self.assertRaisesRegex(ValueError, 'disk_unverified'):
            self.disks()
        journal.unlink()
        journal.symlink_to(self.root / 'workspace.ext4')
        with self.assertRaisesRegex(ValueError, 'disk_unverified'):
            self.disks()

class OwnershipWorker(FakeWorker):
    """Emulates the guest's workspace ownership: each workspace disk (by inode) starts owned by root; a v2 boot runs
    the real take_workspace with the journal it keeps across boots and the epoch the worker puts on the command line;
    a v2 write, like write_file as UID 1000, fails on a disk the agent does not own."""

    def __init__(self):
        super().__init__()
        self.journal_db = sqlite3.connect(':memory:')
        self.journal_db.execute('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        self.owner = {}
        self.files = {}
        self.writes = []
        self.empty = worker.BASE / 'empty-workspace'
        self.empty.mkdir(exist_ok=True)

    def files_of(self, agent):
        content = (self.root(agent) / 'workspace.ext4').read_bytes()
        return self.files.setdefault(hashlib.sha256(content).hexdigest(), {'a.txt': 'conhecido'})

    def disk(self, agent):
        return (self.root(agent) / 'workspace.ext4').stat().st_ino

    def boot(self, row, maintenance=False):
        super().boot(row, maintenance)
        agent = row['id']
        if self.rootfs_version(agent) != 'v2':
            return
        inode = self.disk(agent)
        epoch = self.workspace_epoch(agent)
        with patch('guest.os.chown', side_effect=lambda path, uid, gid, follow_symlinks=True:
                   self.owner.__setitem__(inode, uid)):
            guest.take_workspace(self.journal_db, root=self.empty, uid=1000, epoch=epoch)

    def guest(self, row, op, key, timeout=10, **args):
        agent = row['id']
        if op not in ('read', 'write', 'run'):
            return super().guest(row, op, key, timeout, **args)
        # Files follow the disk's bytes: a restored copy has the files of the disk it was copied from.
        files = self.files_of(agent)
        if op == 'write':
            self.writes.append((self.rootfs_version(agent), args['path']))
            if self.rootfs_version(agent) == 'v2' and self.owner.get(self.disk(agent)) != 1000:
                raise ValueError('guest_operation_failed')
            files[args['path']] = args['content']
        if op == 'read' and args['path'] not in files:
            raise ValueError('guest_operation_failed')
        if op in ('read', 'write'):
            content = files[args['path']]
            return {'path': args['path'], 'content': content, 'sha256': hashlib.sha256(content.encode()).hexdigest()}
        if op == 'run' and args['command'].startswith('rm -- '):
            files.pop(args['command'][len('rm -- '):])
        return super().guest(row, op, key, timeout, **args)


class MaintenanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        worker.BASE = base / 'state'
        worker.ASSETS = base / 'assets'
        worker.CGROUP = base / 'cgroup'
        worker.ASSETS.mkdir()
        for name, content in (('rootfs.ext4', b'v1'), ('rootfs-v2.ext4', b'v2')):
            (worker.ASSETS / name).write_bytes(content)
        (worker.ASSETS / 'assets.sha256').write_text(''.join(
            f'{hashlib.sha256(c).hexdigest()}  {n}\n' for n, c in (('rootfs.ext4', b'v1'), ('rootfs-v2.ext4', b'v2'))))
        self.w = OwnershipWorker()
        self.addCleanup(self.w.db.close)
        self.agent = str(uuid.uuid4())
        self.w.protocol = None
        self.w.ensure(self.agent)
        self.root = self.w.root(self.agent)
        self.root.mkdir(parents=True)
        os.link(worker.ASSETS / 'rootfs.ext4', self.root / 'rootfs.ext4')
        self.before = b'workspace v1' + bytes(3 << 20) + b'fim'
        (self.root / 'workspace.ext4').write_bytes(self.before)
        patcher = patch('worker.os.chown')
        patcher.start()
        self.addCleanup(patcher.stop)
        disk = patch('worker.make_disk', side_effect=lambda path: path.write_bytes(b''))
        disk.start()
        self.addCleanup(disk.stop)

    def op(self, op, peer=0, **args):
        return self.w.handle({'agentId': self.agent, 'op': op, 'requestId': 'm-' + str(uuid.uuid4()), **args},
                             peer_uid=peer)

    def ordinary_calls_refused(self, code='vm_maintenance'):
        boots = self.w.boots
        for op in ('ensure', 'restart', 'read'):
            with self.subTest(op=op), self.assertRaisesRegex(ValueError, code):
                self.op(op, peer=1000, path='a.txt')
        run = self.w.run(self.agent, 'run-' + str(uuid.uuid4()), run_request())
        self.assertEqual(run['result']['reason'], code)
        self.assertEqual(self.w.boots, boots)

    def test_only_the_operator_reaches_maintenance(self):
        with self.assertRaisesRegex(ValueError, 'unauthorized_operator'):
            self.op('maintenance_begin', peer=1000)
        self.assertIsNone(self.w.one('SELECT 1 FROM maintenance'))

    def test_upgrade_phases_in_order_with_persisted_refusal_and_exclusive_probe(self):
        self.op('maintenance_begin')
        self.assertNotIn(self.agent, self.w.running)
        with self.assertRaisesRegex(ValueError, 'maintenance_phase'):
            self.op('maintenance_swap')
        with self.assertRaisesRegex(ValueError, 'maintenance_phase'):
            self.op('maintenance_probe', path='a.txt')
        snapshot = self.op('maintenance_snapshot')
        self.assertEqual(self.w.pre_v2(self.agent).read_bytes(), self.before)
        self.assertEqual(snapshot['sha256'], hashlib.sha256(self.before).hexdigest())
        self.op('maintenance_journal')
        self.assertEqual(self.op('maintenance_swap')['version'], 'v2')
        # The worker restarts between the rename and the probe: the maintenance is still there.
        reopened = OwnershipWorker()
        self.addCleanup(reopened.db.close)
        self.w = reopened
        self.ordinary_calls_refused()
        self.w.protocol = 2
        probe = self.op('maintenance_probe', path='a.txt')
        self.assertEqual(probe['run']['exit_code'], 0)
        self.ordinary_calls_refused()
        self.op('maintenance_end')
        self.assertEqual(self.op('ensure', peer=1000)['protocol'], 2)

    def test_v2_probe_needs_protocol_2(self):
        for op in ('maintenance_begin', 'maintenance_snapshot', 'maintenance_journal', 'maintenance_swap'):
            self.op(op)
        with self.assertRaisesRegex(ValueError, 'probe_path_required'):
            self.op('maintenance_probe')
        with self.assertRaisesRegex(ValueError, 'probe_failed'):
            self.op('maintenance_probe', path='a.txt')
        with self.assertRaisesRegex(ValueError, 'maintenance_phase'):
            self.op('maintenance_end')

    def test_rollback_interrupted_mid_restore_never_boots_v1_on_the_v2_disk(self):
        for op in ('maintenance_begin', 'maintenance_snapshot', 'maintenance_journal', 'maintenance_swap'):
            self.op(op)
        self.w.protocol = 2
        self.op('maintenance_probe', path='a.txt')
        (self.root / 'workspace.ext4').write_bytes(b'disk touched by the agent UID under v2')
        def interrupted(source, target):
            Path(target).write_bytes(b'partial')
            raise OSError('worker killed')
        with patch('worker.sparse_copy', side_effect=interrupted), self.assertRaises(OSError):
            self.op('maintenance_rollback')
        self.assertEqual(self.w.one('SELECT phase FROM maintenance')[0], 'rollback_restore')
        self.assertEqual(self.w.rootfs_version(self.agent), 'v1')
        boots = self.w.boots
        with self.assertRaisesRegex(ValueError, 'maintenance_phase'):
            self.op('maintenance_probe', path='a.txt')
        self.ordinary_calls_refused()
        self.assertEqual(self.w.boots, boots)
        # Repeated after the interruption: the restored copy is checked before any boot.
        self.assertEqual(self.op('maintenance_rollback')['phase'], 'rollback_restored')
        self.assertEqual((self.root / 'workspace.ext4').read_bytes(), self.before)
        self.w.protocol = None
        self.op('maintenance_probe', path='a.txt')
        self.op('maintenance_end')
        self.assertEqual(self.op('ensure', peer=1000)['protocol'], 1)

    def test_probe_refuses_a_restored_disk_that_does_not_match_the_snapshot(self):
        for op in ('maintenance_begin', 'maintenance_snapshot', 'maintenance_journal', 'maintenance_swap'):
            self.op(op)
        self.op('maintenance_rollback')
        (self.root / 'workspace.ext4').write_bytes(b'changed after restore')
        boots = self.w.boots
        with self.assertRaisesRegex(ValueError, 'restore_unverified'):
            self.op('maintenance_probe', path='a.txt')
        self.assertEqual(self.w.boots, boots)

    def upgrade(self):
        for op in ('maintenance_begin', 'maintenance_snapshot', 'maintenance_journal', 'maintenance_swap'):
            self.op(op)
        self.w.protocol = 2
        self.op('maintenance_probe', path='a.txt')
        self.op('maintenance_end')

    def test_second_maintenance_never_replaces_the_first_snapshot_and_rollback_restores_it(self):
        self.upgrade()
        first = self.w.pre_v2(self.agent).read_bytes()
        # Under v2 the agent UID controls the workspace.
        (self.root / 'workspace.ext4').write_bytes(b'workspace the agent UID controlled under v2')
        self.op('maintenance_begin')
        self.assertTrue(self.op('maintenance_snapshot')['reused'])
        self.assertEqual(self.w.pre_v2(self.agent).read_bytes(), first)
        self.op('maintenance_rollback')
        self.assertEqual((self.root / 'workspace.ext4').read_bytes(), self.before)
        self.w.protocol = None
        self.op('maintenance_probe', path='a.txt')
        self.op('maintenance_end')
        self.assertEqual(self.w.pre_v2(self.agent).read_bytes(), first)

    def test_the_first_snapshot_needs_the_v1_rootfs(self):
        os.unlink(self.root / 'rootfs.ext4')
        os.link(worker.ASSETS / 'rootfs-v2.ext4', self.root / 'rootfs.ext4')
        self.op('maintenance_begin')
        with self.assertRaisesRegex(ValueError, 'snapshot_requires_v1'):
            self.op('maintenance_snapshot')
        self.assertFalse(self.w.pre_v2(self.agent).exists())

    def test_a_journal_already_used_by_v2_keeps_its_receipts(self):
        self.upgrade()
        (self.root / 'journal.ext4').write_bytes(b'receipts')
        self.op('maintenance_begin')
        self.op('maintenance_snapshot')
        self.op('maintenance_journal')
        self.assertEqual((self.root / 'journal.ext4').read_bytes(), b'receipts')

    def test_upgrade_after_a_rollback_takes_the_restored_workspace_again_and_writes(self):
        self.upgrade()
        self.assertEqual(self.w.owner[self.w.disk(self.agent)], 1000)
        self.w.handle({'agentId': self.agent, 'op': 'write', 'requestId': 'w1', 'path': 'b.txt', 'content': 'x'},
                      peer_uid=1000)
        # Rollback to v1: the restored disk is not the agent's, and the journal keeps its old mark.
        self.op('maintenance_begin')
        self.op('maintenance_snapshot')
        self.op('maintenance_rollback')
        self.w.protocol = None
        rollback = self.op('maintenance_probe', path='a.txt')
        self.assertEqual(rollback['write'], {'path': worker.PROBE_SENTINEL})
        self.op('maintenance_end')
        # v2 again: the probe writes as the agent, and so does write_file afterwards.
        for op in ('maintenance_begin', 'maintenance_snapshot', 'maintenance_journal', 'maintenance_swap'):
            self.op(op)
        self.w.protocol = 2
        probe = self.op('maintenance_probe', path='a.txt')
        self.assertTrue(probe['write']['removed'])
        self.assertNotIn(probe['write']['path'], self.w.files_of(self.agent))
        self.op('maintenance_end')
        self.assertEqual(self.w.owner[self.w.disk(self.agent)], 1000)
        self.w.handle({'agentId': self.agent, 'op': 'write', 'requestId': 'w2', 'path': 'c.txt', 'content': 'y'},
                      peer_uid=1000)

    def test_the_workspace_epoch_is_on_the_command_line_and_renewed_by_a_rollback(self):
        def epoch():
            args = dict(x.split('=', 1) for x in self.w.boot_args(self.w.get(self.agent)).split() if '=' in x)
            return args['clawdia_workspace']
        before = epoch()
        self.assertEqual(before, self.w.workspace_epoch(self.agent))
        self.upgrade()
        self.assertEqual(epoch(), before)
        self.op('maintenance_begin')
        self.op('maintenance_snapshot')
        self.op('maintenance_rollback')
        self.assertNotEqual(epoch(), before)

    def test_rollback_probe_writes_only_the_sentinel_that_the_restored_disk_already_has(self):
        self.op('maintenance_begin')
        # Written through v1 before the first copy, so it is part of the pre-v2 snapshot.
        self.assertEqual(self.w.writes, [('v1', worker.PROBE_SENTINEL)])
        for op in ('maintenance_snapshot', 'maintenance_journal', 'maintenance_swap'):
            self.op(op)
        self.w.protocol = 2
        self.op('maintenance_probe', path='a.txt')
        self.op('maintenance_end')
        self.op('maintenance_begin')
        self.op('maintenance_snapshot')
        self.op('maintenance_rollback')
        self.assertEqual(self.w.files_of(self.agent)[worker.PROBE_SENTINEL], worker.PROBE_SENTINEL_CONTENT)
        self.w.writes.clear()
        self.w.protocol = None
        probe = self.op('maintenance_probe', path='a.txt')
        # The agent's own file is only read.
        self.assertEqual(self.w.writes, [('v1', worker.PROBE_SENTINEL)])
        self.assertEqual(probe['write'], {'path': worker.PROBE_SENTINEL})
        self.assertEqual(probe['read']['path'], 'a.txt')

    def test_an_agent_file_named_like_the_sentinel_is_never_overwritten(self):
        self.w.files_of(self.agent)[worker.PROBE_SENTINEL] = 'do agente'
        with self.assertRaisesRegex(ValueError, 'probe_sentinel_conflict'):
            self.op('maintenance_begin')
        self.assertEqual(self.w.files_of(self.agent)[worker.PROBE_SENTINEL], 'do agente')
        self.assertIsNone(self.w.one('SELECT 1 FROM maintenance'))

    def test_begin_checks_the_asset_hashes(self):
        (worker.ASSETS / 'rootfs-v2.ext4').write_bytes(b'tampered')
        with self.assertRaisesRegex(ValueError, 'assets_unverified'):
            self.op('maintenance_begin')
        self.assertIsNone(self.w.one('SELECT 1 FROM maintenance'))


class JailDeviceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'root'
        self.cgroup = Path(self.temp.name) / 'cgroup'
        (self.root / 'dev/net').mkdir(parents=True)
        self.cgroup.mkdir()
        (self.cgroup / 'cgroup.procs').write_text('')

    def test_live_cgroup_blocks_all_device_removal(self):
        (self.cgroup / 'cgroup.procs').write_text('123\n')
        with patch.object(Path, 'unlink') as unlink, self.assertRaisesRegex(ValueError, 'machine_still_running'):
            worker.reset_jail_devices(self.root, self.cgroup)
        unlink.assert_not_called()

    def test_unexpected_regular_file_and_symlink_are_preserved(self):
        tun = self.root / 'dev/net/tun'
        tun.write_text('foreign')
        with self.assertRaisesRegex(ValueError, 'unexpected_jail_device'):
            worker.reset_jail_devices(self.root, self.cgroup)
        self.assertEqual(tun.read_text(), 'foreign')
        tun.unlink()
        tun.symlink_to(self.root / 'workspace.ext4')
        with self.assertRaisesRegex(ValueError, 'unexpected_jail_device'):
            worker.reset_jail_devices(self.root, self.cgroup)
        self.assertTrue(tun.is_symlink())

    def test_only_expected_character_devices_are_removed(self):
        original = Path.lstat
        nodes = {self.root / name: (major, minor) for name, major, minor in
                 [('dev/net/tun', 10, 200), ('dev/kvm', 10, 232), ('dev/urandom', 1, 9)]}
        def lstat(path):
            if path in nodes:
                return SimpleNamespace(st_mode=stat.S_IFCHR | 0o600, st_rdev=os.makedev(*nodes[path]))
            return original(path)
        with patch.object(Path, 'lstat', lstat), patch.object(Path, 'unlink', autospec=True) as unlink:
            worker.reset_jail_devices(self.root, self.cgroup)
        self.assertEqual({call.args[0] for call in unlink.call_args_list}, set(nodes))


if __name__ == '__main__':
    unittest.main()
