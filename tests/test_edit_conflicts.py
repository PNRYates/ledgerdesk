"""Actual FastAPI requests, two SQLite connections, synthetic GnuCash data only."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

import httpx

from payer_fixture import seed_payer
from test_create_retries import SCHEMA
from server import app, ledger, payer, writer


class EditConflicts(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.book = Path(tmp.name) / 'test.sqlite'
        self.log = self.book.parent / 'webapp-changes.jsonl'
        self.db = sqlite3.connect(self.book)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        seed_payer(self.db)
        self.enterContext(patch.multiple(app, create=True, ledger=ledger.Ledger(self.book)))
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app.app), base_url='http://127.0.0.1/api/', trust_env=False))

    def state(self):
        self.assertEqual(self.db.execute('PRAGMA quick_check').fetchone(), ('ok',))
        return tuple(self.db.iterdump()), self.log.read_bytes() if self.log.exists() else b''

    async def read(self, guid='mixed'):
        r = (await self.client.get('transactions/' + guid)).raise_for_status()
        self.assertEqual(r.headers['cache-control'], 'no-store')
        self.assertEqual(r.headers['etag'], '"' + r.json()['revision'] + '"')
        return r.json()

    async def send(self, snapshot, status, method='PUT', headers=None, **changes):
        if headers is None:
            headers = {'If-Match': '"' + snapshot['revision'] + '"'}
        body = dict(snapshot, **changes) if method == 'PUT' else None
        r = await self.client.request(method, 'transactions/' + snapshot['guid'], json=body, headers=headers)
        self.assertEqual(r.status_code, status, r.text)
        return r.json()

    async def stale(self, snapshot):
        before = self.state()
        await self.send(snapshot, 412, description='Stale replacement')
        await self.send(snapshot, 412, 'DELETE')
        self.assertEqual(self.state(), before)

    async def test_missing_weak_wildcard_ambiguous_and_wrong_transaction(self):
        old = await self.read()
        other = await self.read('simple')
        tag = '"' + old['revision'] + '"'
        before = self.state()
        for method in ('PUT', 'DELETE'):
            await self.send(old, 428, method, {})
            for value in ('*', '', old['revision'], 'W/' + tag, tag + ', ' + tag,
                          '"' + other['revision'] + '"'):
                await self.send(old, 412, method, {'If-Match': value})
            await self.send(old, 412, method, [('If-Match', tag)] * 2)
        self.assertEqual(self.state(), before)

    async def test_each_raw_change_blocks_both_writes(self):
        for sql in [
            "UPDATE transactions SET num='NEW' WHERE guid='mixed'",
            "UPDATE transactions SET post_date='20250401105900' WHERE guid='mixed'",
            "INSERT INTO slots(obj_guid,name,string_val) VALUES ('mixed','notes','imported')",
            "UPDATE slots SET string_val='changed' WHERE name='notes' AND obj_guid='mixed'",
            "UPDATE slots SET string_val='new-id' WHERE obj_guid='mixed2' AND name='online_id'",
            "UPDATE splits SET memo='changed' WHERE guid='mixed3'",
            "UPDATE splits SET reconcile_date='2025-06-02' WHERE guid='mixed2'",
            "UPDATE splits SET reconcile_state='y' WHERE guid='mixed1'",
            "UPDATE splits SET quantity_num=4,quantity_denom=1 WHERE guid='mixed1'",
            "UPDATE splits SET value_num=4,value_denom=1 WHERE guid='mixed1'",
            "UPDATE splits SET lot_guid='lot' WHERE guid='mixed1'",
            "UPDATE splits SET guid='new-id' WHERE guid='mixed3'",
            "INSERT INTO splits SELECT 'extra',tx_guid,account_guid,'','','n',NULL,0,100,0,100,NULL "
            "FROM splits WHERE guid='mixed1'",
            "DELETE FROM splits WHERE guid='extra'",
        ]:
            with self.subTest(sql=sql):
                old = await self.read()
                with self.db:
                    self.assertEqual(self.db.execute(sql).rowcount, 1)
                await self.stale(old)
                self.assertNotEqual((await self.read())['revision'], old['revision'])

    async def test_hidden_payer_undo_only(self):
        old = await self.read('simple')
        old['editKey'] = 'f' * 32
        old['splits'][1].update(account='owed', payer={'account': 'b', 'memo': '', 'marked': '', 'step': 1})
        saved = await self.send(old, 200)
        data = payer.read(self.db, 'simple1')
        data['reconcile'] = {'state': 'c', 'date': '2025-05-01', 'posted': '2025-04-01', 'cents': 400}
        with self.db:
            payer.write(self.db, 'simple1', data)
        latest = await self.read('simple')
        self.assertEqual(latest, dict(saved, revision=latest['revision']))
        self.assertNotEqual(saved['revision'], latest['revision'])
        await self.stale(saved)
        await self.send(old, 412)  # even an exact lost reply retry is no longer safe

    async def test_editor_and_revision_share_one_read_transaction(self):
        # A real second connection commits *between* loading the editor data and
        # reading its revision. WAL allows this while the reader holds its snapshot.
        self.assertEqual(self.db.execute('PRAGMA journal_mode=WAL').fetchone(), ('wal',))
        before = await self.read()
        revision = ledger.transaction_revision

        def interleave(reader, guid):
            self.assertTrue(reader.in_transaction)
            with closing(sqlite3.connect(self.book)) as other, other:
                other.execute("UPDATE transactions SET description='Concurrent import' WHERE guid='mixed'")
            return revision(reader, guid)

        with patch.object(ledger, 'transaction_revision', interleave):
            delivered = await self.read()
        self.assertEqual(delivered, before)
        await self.stale(delivered)
        self.assertEqual((await self.read())['description'], 'Concurrent import')

    async def test_cache_collision_and_commit_just_before_begin_immediate(self):
        old = await self.read()
        stamp = self.book.stat()
        with self.db:
            self.db.execute("UPDATE transactions SET description='Synthetic market' WHERE guid='mixed'")
        os.utime(self.book, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(self.book.stat().st_size, stamp.st_size)
        self.assertEqual(app.L().txns['mixed'].description, old['description'])
        current = await self.read()
        self.assertEqual(current['description'], 'Synthetic market')
        await self.stale(old)
        backup = writer._daily_backup

        def just_before_lock(book):
            result = backup(book)
            with self.db:
                self.db.execute("UPDATE splits SET reconcile_state='y' WHERE guid='mixed3'")
            return result

        with patch.object(writer, '_daily_backup', just_before_lock):
            await self.send(current, 412, notes='Do not apply')
        latest = await self.read()
        self.assertEqual(latest['notes'], current['notes'])
        self.assertEqual(latest['splits'][3]['reconcile'], 'y')
        self.assertFalse(self.log.exists())

    async def test_real_competing_writers_only_one_commit(self):
        old = await self.read()
        ready = threading.Barrier(2, timeout=5)

        def update(note):
            view = ledger.Ledger(self.book).ensure_fresh()
            ready.wait()
            try:
                writer.update_transaction(view, 'mixed', dict(old, notes=note), old['revision'])
            except writer.EditConflict:
                return None
            return note

        with ThreadPoolExecutor(max_workers=2) as pool:
            winners = [n for n in pool.map(update, ['desktop', 'phone']) if n]
        self.assertEqual(len(winners), 1)
        self.assertEqual((await self.read())['notes'], winners[0])
        self.assertEqual(len(self.log.read_text().splitlines()), 1)

    async def test_legitimate_edit_retry_and_changed_reply(self):
        old = await self.read('simple')
        unrelated = await self.read('refund')
        await self.send(unrelated, 200, description='Other transaction')
        before = self.state()
        for invalid in ('mixed1', 'simple0', ['bad']):
            splits = [old['splits'][0], dict(old['splits'][1], guid=invalid)]
            await self.send(old, 400, splits=splits)
        await self.send(old, 400, num='IMPORT-mixed')
        self.assertEqual(self.state(), before)
        old['editKey'] = 'a' * 32
        old['splits'][1]['amount'] = 3
        old['splits'].append({'account': 'a', 'amount': 1, 'memo': 'new split'})
        saved = await self.send(old, 200)
        self.assertEqual(len(saved['splits']), 3)
        self.assertEqual(saved['amount'], 4)
        rows = self.state()[0]
        self.assertEqual(await self.send(old, 200), saved)
        self.assertEqual(self.state()[0], rows)
        self.assertEqual(json.loads(self.log.read_text().splitlines()[-1])['action'], 'update-replay')
        await self.send(old, 412, notes='Changed retry')
        await self.send(old, 412, editKey='b' * 32)  # same input, different editor
        with patch.object(writer, '_receipts', {}):  # simulate a different worker
            await self.send(old, 412)
        with self.db:
            self.db.execute("UPDATE splits SET guid='new' WHERE guid=?", (saved['splits'][2]['guid'],))
        after_import = self.state()
        await self.send(old, 412)
        self.assertEqual(self.state(), after_import)
        latest = await self.read('simple')
        await self.send(latest, 200, 'DELETE')
        await self.stale(latest)
        self.assertEqual((await self.client.get('transactions/simple')).status_code, 404)

    async def test_lock_backup_audit_and_no_clobber(self):
        old = await self.read()
        lock = Path(str(self.book) + '.LCK')
        lock.touch()
        await self.send(old, 423, notes='Not saved')
        lock.unlink()  # only the disposable lock we just created
        with self.db:
            self.db.execute("INSERT INTO gnclock VALUES ('test', 42)")
        await self.send(old, 423, 'DELETE')
        with self.db:
            self.db.execute('DELETE FROM gnclock')
        self.assertFalse(self.log.exists())
        self.assertFalse((self.book.parent / 'backups').exists())
        before = self.state()[0]
        saved = await self.send(old, 200, notes='Saved')
        await self.stale(old)
        await self.send(saved, 200, 'DELETE')
        backup, = (self.book.parent / 'backups').glob('pre-webapp-*.gnucash')
        with closing(sqlite3.connect(backup)) as db:
            self.assertEqual(tuple(db.iterdump()), before)
        actions = [json.loads(line)['action'] for line in self.log.read_text().splitlines()]
        self.assertEqual(actions, ['update', 'delete'])
