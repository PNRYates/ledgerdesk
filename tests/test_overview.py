"""Overview regression checks over real ASGI requests and disposable SQLite."""
from decimal import Decimal
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import httpx

from overview_fixture import OverviewDate, post, seed_overview
from test_create_retries import SCHEMA
from server import app, writer
from server.ledger import Ledger


class Overview(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        book = Path(tmp.name) / 'fixture.sqlite'
        self.db = sqlite3.connect(book)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        seed_overview(self.db)
        self.enterContext(patch.multiple(app, create=True, date=OverviewDate, ledger=Ledger(book)))

    async def get(self, path, **params):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.app),
                                     base_url='http://127.0.0.1', trust_env=False) as client:
            return (await client.get('/api/' + path, params=params)).raise_for_status().json()

    def check_tree(self, node):
        children = sum((Decimal(str(c['total'])) for c in node['children']), Decimal(0))
        self.assertEqual(Decimal(str(node['total'])), Decimal(str(node['own'])) + children)
        for child in node['children']:
            self.check_tree(child)

    async def test_everyday_and_unfiltered_reports(self):
        before = tuple(self.db.iterdump())
        overview = await self.get('overview')
        self.assertEqual(overview['monthly'][-1], dict(month='2026-05', spending=20, income=300))
        for key, root, own, everyday, full, visible, excluded in [
            ('spending', 'Expenses', 0, 20, 200, 'food', {'gear', 'flips'}),
            ('income', 'Income', 10, 300, 470, 'wages', {'sales', 'used'}),
        ]:
            with self.subTest(key=key):
                tree = overview[key]
                self.assertEqual([c['guid'] for c in tree['children']], [visible])
                self.assertEqual((tree['own'], tree['total']), (own, everyday))
                self.check_tree(tree)
                unfiltered = await self.get('report/categories', root=root, **overview['period'])
                self.assertEqual({c['guid'] for c in unfiltered['children']}, excluded | {visible})
                self.assertEqual(unfiltered['total'], full)
                self.check_tree(unfiltered)
        self.assertEqual(overview['spending']['children'][0]['children'][0]['guid'], 'lunch')
        self.assertEqual((await self.get('report/categories', root='Expenses:Personal Equipment',
                                         **overview['period']))['total'], 80)
        self.assertEqual(await self.get('report/flows', everyday=False, **overview['period']),
                         [dict(month='2026-05', spending=200, income=470)])
        self.assertEqual(await self.get('report/flows', **overview['period']), [overview['monthly'][-1]])
        self.assertEqual(before, tuple(self.db.iterdump()))
        writer._validate(self.db)

    async def test_excluded_only_and_period_boundaries(self):
        ov = await self.get('overview', start='2026-05-01', end='2026-05-02')
        s = ov['spending']
        self.assertEqual((s['total'], s['own'], s['children']), (0, 0, []))
        self.assertEqual((await self.get('report/categories', **ov['period']))['total'], 180)
        ov = await self.get('overview', start='2026-04-30', end='2026-04-30')
        s = ov['spending']
        self.assertEqual((s['total'], s['own'], s['children']), (5.25, 5.25, []))

    async def test_offsetting_categories_and_excluded_only_income(self):
        with self.db:
            post(self.db, 'Offset', '2026-02-01', ('expense', -725), ('lunch', 725),
                 ('sales', -3500), ('lens', -700), ('camera', 300))
        ov = await self.get('overview', start='2026-02-01', end='2026-02-28')
        s = ov['spending']
        self.assertEqual((s['total'], s['own'], s['children'][0]['total']), (0, -7.25, 7.25))
        self.assertEqual((ov['income']['total'], ov['income']['children']), (0, []))
        self.assertEqual(await self.get('report/flows', everyday=False, **ov['period']),
                         [dict(month='2026-02', spending=3, income=42)])
        writer._validate(self.db)

    async def test_signed_refunds_and_similar_names_are_not_excluded(self):
        with self.db:
            self.db.execute("INSERT INTO accounts(guid,name,account_type,commodity_guid,parent_guid) "
                            "VALUES ('fees','Marketplace Trading Fees','EXPENSE','aud','expense')")
            post(self.db, 'Additional', '2026-03-01', ('fees', 101), ('food', 320), ('lunch', -320),
                 ('gear', -1200), ('stock', -3500), ('wages', 1400), ('sales', 800), ('income', 15))
        ov = await self.get('overview', start='2026-03-01', end='2026-03-01')
        self.assertEqual({c['guid']: c['total'] for c in ov['spending']['children']},
                         {'health': -12.34, 'food': 0, 'fees': 1.01})
        self.assertEqual((ov['spending']['total'], ov['income']['total']), (-11.33, -14.15))
        for tree in ('spending', 'income'):
            self.check_tree(ov[tree])
        self.assertEqual(await self.get('report/flows', **ov['period']),
                         [dict(month='2026-03', spending=-11.33, income=-14.15)])
        writer._validate(self.db)

    async def test_future_entries_do_not_change_todays_snapshot(self):
        ov = await self.get('overview', start='2026-03-01', end='2026-03-31')
        tiles = ov['tiles']
        last = ov['netWorthSeries'][-1]
        self.assertEqual(last['date'], ov['today'])
        self.assertEqual(last['netWorth'], 1261.09)
        self.assertEqual(tiles['netWorth'], last['netWorth'])
        self.assertEqual(tiles['netWorthChange30d'], 270)
        self.assertEqual(tiles['netWorth'], (await self.get('report/balance-sheet'))['netWorth'])
        self.assertEqual((await self.get('report/balance-sheet', on='2026-05-31'))['netWorth'], 2260.09)
        self.assertEqual((tiles['cash'], tiles['offset'], tiles['offsetInterest'], tiles['loan'],
                          tiles['equipment']), (1183.09, 50, 0, 30, 15))
        self.assertEqual({a['guid']: a['balance'] for a in ov['accountsQuick']},
                         dict(bank=1183.09, offset=50, loan=30, owed=7))

    async def test_owed_matches_link_not_unrelated_receivables(self):
        ov = await self.get('overview')
        self.assertEqual(ov['receivableAccount'], 'owed')
        reg = await self.get('register/owed')
        self.assertEqual(reg['account']['balance'], 7)
        self.assertEqual(ov['tiles']['owedToYou'], reg['account']['balance'])
        with self.db:
            self.db.execute("UPDATE accounts SET name='Not reimbursements' WHERE guid='owed'")
        app.ledger.ensure_fresh(force=True)
        ov = await self.get('overview')
        self.assertIsNone(ov['receivableAccount'])
        self.assertEqual(ov['tiles']['owedToYou'], 0)

    async def test_future_only_book_has_today_as_final_point(self):
        with self.db:
            self.db.execute("UPDATE transactions SET post_date='2026-06-01 10:59:00'")
        ov = await self.get('overview')
        self.assertEqual(ov['netWorthSeries'], [dict(date=ov['today'], assets=0, liabilities=0, netWorth=0)])
        self.assertEqual(ov['tiles']['netWorth'], 0)
