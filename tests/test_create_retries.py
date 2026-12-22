"""Exercise the actual ledger and writer against disposable, synthetic SQLite books."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from pathlib import Path
import sqlite3
import tempfile
import unittest

from server import writer
from server.ledger import Ledger


SCHEMA = (Path(__file__).resolve().parents[1] / "server/schema.sql").read_text()


def draft():
    # Explicit split allocation, not inferred from an amount or merchant.
    return {'createKey': 'a' * 32, 'date': '2024-02-29', 'num': '',
            'description': 'Synthetic purchase', 'notes': 'test only', 'splits': [
                {'account': 'bank', 'amount': '-10.01'},
                {'account': 'expense', 'amount': '3.34', 'memo': 'one'},
                {'account': 'expense', 'amount': '3.34', 'memo': 'one'},
                {'account': 'owed', 'amount': '3.33', 'memo': 'explicit allocation'},
            ]}


class CreateRetries(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'synthetic.sqlite'
        db = sqlite3.connect(self.path)
        try:
            db.executescript(SCHEMA)
        finally:
            db.close()
        self.ledger = Ledger(self.path).ensure_fresh()

    def create(self, payload):
        return writer.create_transaction(self.ledger, payload)

    def read(self):
        return Ledger(self.path).ensure_fresh()

    def test_lost_response_retry_preserves_one_posting_and_all_splits(self):
        tx = self.create(draft())
        before = self.read().txns[tx]
        retry = draft()
        retry['splits'].reverse()
        retry['splits'][-1]['amount'] = '-$10.010'
        again = self.create(retry)
        book = self.read()
        self.assertEqual(book.quantity('bank'), Decimal('-10.01'))
        self.assertEqual(book.quantity('expense'), Decimal('6.68'))
        self.assertEqual(book.quantity('owed'), Decimal('3.33'))
        self.assertEqual(again, tx)
        self.assertEqual(book.txns, {tx: before})
        self.assertEqual(before.date, date(2024, 2, 29))

    def test_simultaneous_retries(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            ids = list(pool.map(self.create, [draft() for _ in range(4)]))
        self.assertEqual(len(set(ids)), 1)
        self.assertEqual(len(self.read().txns), 1)

    def test_conflicting_retry_never_adds_or_overwrites(self):
        self.create(draft())
        before = self.read().txns
        variants = [dict(date='2024-03-01'), dict(description='Other'),
                    dict(notes='Changed'), dict(num='MANUAL')]
        for field, value in [('memo', 'different'), ('account', 'owed')]:
            lines = draft()['splits']
            lines[1][field] = value
            variants.append(dict(splits=lines))
        lines = draft()['splits']
        lines[1]['amount'], lines[2]['amount'] = '3.33', '3.35'
        variants.append(dict(splits=lines))
        for change in variants:
            with self.subTest(change=change):
                with self.assertRaisesRegex(writer.WriteError, 'already saved'):
                    self.create({**draft(), **change})
                self.assertEqual(self.read().txns, before)

    def test_different_drafts_and_legacy_creates_can_match_exactly(self):
        legacy = draft()
        del legacy['createKey']
        ids = [self.create(p) for p in (draft(), dict(draft(), createKey='b' * 32), legacy, legacy)]
        self.assertEqual(len(set(ids)), 4)
        self.assertEqual(self.read().quantity('bank'), Decimal('-40.04'))

    def test_invalid_key_cannot_silently_disable_retry_protection(self):
        for key in ('', None, 123, 'x' * 32, '0' * 31, '1' * 33):
            with self.subTest(key=key), self.assertRaises(writer.WriteError):
                self.create(dict(draft(), createKey=key))
        self.assertFalse(self.read().txns)

    def test_failed_validation_does_not_consume_key_or_round_half_cents(self):
        for value in ('3.335', '3.35'):
            p = draft()
            p['splits'][1]['amount'] = value
            with self.assertRaises(writer.WriteError):
                self.create(p)
        with self.assertRaises(writer.WriteError):
            self.create(dict(draft(), date='2023-02-29'))
        self.assertFalse(self.read().txns)
        self.create(draft())
        self.assertEqual(len(self.read().txns), 1)

    def test_same_number_different_key_rolls_back_then_can_retry(self):
        first = dict(draft(), num='MANUAL')
        tx = self.create(first)
        self.assertEqual(self.create(first), tx)
        second = dict(first, createKey='b' * 32)
        with self.assertRaisesRegex(writer.WriteError, 'already used'):
            self.create(second)
        self.assertEqual(list(self.read().txns), [tx])
        self.assertNotEqual(self.create(dict(second, num='NEW')), tx)

    def test_transfer_and_explicit_refund_are_separate_even_at_same_amount(self):
        self.create(draft())
        for i, account in enumerate(('saving', 'expense', 'owed')):
            p = dict(draft(), createKey=str(i) * 32, date='2024-03-01', splits=[
                {'account': 'bank', 'amount': '3.33'}, {'account': account, 'amount': '-3.33'}])
            self.create(p)
            self.create(p)
        book = self.read()
        self.assertEqual(len(book.txns), 4)
        self.assertEqual(book.quantity('bank', upto=date(2024, 2, 29)), Decimal('-10.01'))
        self.assertEqual(book.quantity('bank'), Decimal('-0.02'))
        self.assertEqual(book.quantity('saving'), Decimal('-3.33'))
        self.assertEqual(book.quantity('expense'), Decimal('3.35'))
        self.assertEqual(book.quantity('owed'), Decimal('0'))

    def test_retry_after_reconciliation_never_rewrites_split(self):
        tx = self.create(draft())
        db = sqlite3.connect(self.path)
        try:
            db.execute("UPDATE splits SET reconcile_state='y', reconcile_date='2024-03-01' "
                       "WHERE account_guid='bank'")
            db.commit()
            before = db.execute('SELECT * FROM splits ORDER BY guid').fetchall()
            self.assertEqual(self.create(draft()), tx)
            self.assertEqual(db.execute('SELECT * FROM splits ORDER BY guid').fetchall(), before)
        finally:
            db.close()
