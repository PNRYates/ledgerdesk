from contextlib import closing
from datetime import date
from pathlib import Path
import sqlite3
import tempfile
import unittest

from server import writer
from server.demo import seed
from server.ledger import Ledger


class DemoBook(unittest.TestCase):
    def test_register_and_new_account(self):
        with tempfile.TemporaryDirectory() as tmp:
            book = Path(tmp) / 'demo.sqlite'
            with closing(sqlite3.connect(book)) as db:
                seed(db, date(2026, 5, 30))
            ledger = Ledger(book).ensure_fresh()
            self.assertEqual(len(ledger.txns), 511)
            self.assertEqual(ledger.total_aud('owed'), 321)
            guid = writer.create_account(ledger, {'name': 'Travel insurance', 'parent': 'expense'})
            ledger.ensure_fresh(force=True)
            self.assertEqual(ledger.accounts[guid].path, 'Expenses:Travel insurance')
