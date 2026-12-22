"""Safety checks not visible in the transaction editor. No config or live book."""
from pathlib import Path
import sqlite3
import tempfile
import unittest

from payer_fixture import seed_payer
from test_create_retries import SCHEMA
from server import payer, writer
from server.ledger import Ledger


class Payer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'test.sqlite'
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        seed_payer(self.db)

    def read(self):
        return Ledger(self.path).ensure_fresh()

    def draft(self, tx='mixed'):
        t, revision = Ledger(self.path).read_for_edit(tx)
        return dict(revision=revision, date=str(t.date), num=t.num, description=t.description, notes=t.notes,
                    splits=[dict(guid=s.guid, account=s.account, memo=s.memo, amount=str(s.value),
                                 payer=s.payer_origin) for s in t.splits])

    def move(self):
        p = self.draft()
        for s in p['splits']:
            if s['guid'] not in ('mixed1', 'mixed2', 'mixed3'):
                continue
            marked = s['memo'] + '; reimbursable by client'
            s.update(payer=dict(account=s['account'], memo=s['memo'], marked=marked, step=1),
                     account='owed', memo=marked)
        return p

    def update(self, p):
        writer.update_transaction(self.read(), 'mixed', dict(p, editKey='e'*32), p['revision'])

    def restore(self, original):
        # Explicitly reopen the latest posting and choose the old allocations.
        self.update(dict(original, revision=self.draft()['revision']))

    def rows(self):
        return [self.db.execute(f'SELECT * FROM {table} ORDER BY 1,2').fetchall()
                for table in ('transactions', 'splits', 'slots')]

    def test_reload_reorder_repeat_and_preserve_import(self):
        with self.db:
            self.db.execute("UPDATE transactions SET num='',post_date='20250401110000',"
                            "description='  Synthetic basket ' WHERE guid='mixed'")
            self.db.execute("INSERT INTO slots(obj_guid,name,slot_type,string_val) VALUES "
                            "('mixed','notes',4,'  manual note  ')")
            self.db.execute("UPDATE splits SET lot_guid='existing-lot', memo=NULL WHERE guid='mixed4'")
            self.db.execute("UPDATE splits SET value_num=4,value_denom=1,quantity_num=4000,"
                            "quantity_denom=1000 WHERE guid='mixed2'")
        before = self.rows()
        p = self.draft()
        moved = self.move()
        moved['splits'].reverse()
        self.update(moved)
        self.update(moved)  # lost PUT response
        persisted = {s['guid']: s['payer'] for s in self.draft()['splits'] if s['payer']}
        self.assertEqual({k: v['account'] for k,v in persisted.items()},
                         {'mixed1': 'a', 'mixed2': 'b', 'mixed3': 'a'})
        self.assertTrue(all('reconcile' not in v for v in persisted.values()))
        # Older clients that don't echo payer data cannot erase the undo on an unrelated save.
        legacy = self.draft()
        for s in legacy['splits']:
            s.pop('payer')
        self.update(legacy)
        self.restore(p)
        self.assertEqual(self.rows(), before)

    def test_no_stale_reconciliation_when_amount_or_date_changes(self):
        p = self.draft()
        self.update(self.move())
        changed = self.draft()
        changed['splits'][1]['amount'] = '4.01'
        changed['splits'][2]['amount'] = '3.99'
        self.update(changed)
        self.restore(p)
        self.assertEqual([s.reconcile for s in self.read().txns['mixed'].splits],
                         ['y', 'n', 'n', 'n', 'c', 'c', 'y'])
        with self.db:
            self.db.execute("UPDATE splits SET reconcile_state='y' WHERE guid='mixed2'")
        self.update(self.move())
        self.update(dict(self.draft(), date='2025-04-02'))
        self.restore(p)
        self.assertEqual(self.read().txns['mixed'].splits[2].reconcile, 'n')

    def test_reconciled_again_while_owed_blocks_undo_atomically(self):
        p = self.draft()
        self.update(self.move())
        with self.db:
            self.db.execute("UPDATE splits SET reconcile_state='y',reconcile_date='2025-05-01' "
                            "WHERE guid='mixed2'")
        before = self.rows()
        with self.assertRaisesRegex(writer.WriteError, 'cleared or reconciled'):
            self.restore(p)
        self.assertEqual(self.rows(), before)

    def test_unsupported_splits_fail_without_changes(self):
        p = self.move()
        with self.db:
            self.db.execute("UPDATE splits SET lot_guid='lot' WHERE guid='mixed2'")
        before = self.rows()
        with self.assertRaisesRegex(writer.WriteError, 'lot-linked'):
            self.restore(p)
        self.assertEqual(self.rows(), before)
        with self.db:
            self.db.execute("UPDATE splits SET lot_guid=NULL,value_denom=1000,"
                            "value_num=CASE guid WHEN 'mixed1' THEN 4001 ELSE 3999 END "
                            "WHERE guid IN ('mixed1','mixed2')")
        before = self.rows()
        with self.assertRaisesRegex(writer.WriteError, 'fractions of a cent'):
            self.restore(p)
        self.assertEqual(self.rows(), before)

    def test_copy_and_changed_create_retry(self):
        p = dict(self.move(), createKey='d'*32, num='')
        tx = writer.create_transaction(self.read(), p)
        self.assertEqual(writer.create_transaction(self.read(), p), tx)
        copy = self.read().txns[tx]
        self.assertTrue(all(s.reconcile == 'n' for s in copy.splits))
        self.assertEqual(copy.splits[2].payer_origin['account'], 'b')
        before = self.rows()
        p['splits'][2]['payer']['account'] = 'a'
        with self.assertRaisesRegex(writer.WriteError, 'already saved'):
            writer.create_transaction(self.read(), p)
        self.assertEqual(self.rows(), before)
        writer.delete_transaction(self.read(), tx, self.draft(tx)['revision'])
        self.assertEqual(self.db.execute('SELECT count(*) FROM slots WHERE name=?',
                                         (payer.SLOT,)).fetchone()[0], 0)

    def test_no_forged_reconciliation_or_non_expense_origins(self):
        before = self.rows()
        for overrides in [dict(account='bank'), dict(account='missing'), dict(reconcile='y'),
                          dict(step=-1), dict(memo=[]), dict(account='owed')]:
            with self.subTest(overrides=overrides):
                p = self.move()
                p['splits'][2]['payer'].update(overrides)
                with self.assertRaises(writer.WriteError):
                    self.update(p)
                self.assertEqual(self.rows(), before)
