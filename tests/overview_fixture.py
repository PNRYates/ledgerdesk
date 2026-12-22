"""Balanced AUD postings for both API and Chromium; no wall-clock boundaries."""
from datetime import date


class OverviewDate(date):
    @classmethod
    def today(cls):
        return cls(2026, 5, 30)


def post(db, tx, day, *entries):
    rows = [('bank', -sum(cents for _, cents in entries)), *entries]
    db.execute("INSERT INTO transactions VALUES (?,'aud',?,?,NULL,?)",
               (tx, tx, day + ' 10:59:00', tx))
    db.executemany("INSERT INTO splits VALUES (?,?,?,'','','n',NULL,?,100,?,100,NULL)", [
        (f'{tx}-{i}', tx, account, cents, cents) for i, (account, cents) in enumerate(rows) if cents])


def seed_overview(db):
    with db:
        db.execute("UPDATE accounts SET name='Expenses' WHERE guid='expense'")
        db.execute("UPDATE accounts SET name='Everyday',parent_guid='banks' WHERE guid='bank'")
        db.execute("UPDATE accounts SET name='Reimbursements',parent_guid='recv' WHERE guid='owed'")
        db.executemany('INSERT INTO accounts (guid,name,account_type,commodity_guid,parent_guid) '
                       "VALUES (?,?,?,'aud',?)", [
            ('assets', 'Assets', 'ASSET', 'root'), ('banks', 'Bank Accounts', 'ASSET', 'assets'),
            ('recv', 'Receivables', 'ASSET', 'assets'), ('other', 'Other debtor', 'ASSET', 'recv'),
            ('offset', 'Reserve', 'ASSET', 'assets'),
            ('equipment', 'Personal Equipment', 'ASSET', 'assets'),
            ('liability', 'Liabilities', 'LIABILITY', 'root'), ('loans', 'Loans', 'LIABILITY', 'liability'),
            ('loan', 'Equipment loan', 'LIABILITY', 'loans'), ('equity', 'Equity', 'EQUITY', 'root'),
            ('food', 'Food', 'EXPENSE', 'expense'), ('lunch', 'Lunch', 'EXPENSE', 'food'),
            ('gear', 'Personal Equipment', 'EXPENSE', 'expense'), ('camera', 'Camera', 'EXPENSE', 'gear'),
            ('flips', 'Marketplace Trading', 'EXPENSE', 'expense'), ('stock', 'Stock', 'EXPENSE', 'flips'),
            ('health', 'Health', 'EXPENSE', 'expense'),
            ('income', 'Income', 'INCOME', 'root'), ('wages', 'Wages', 'INCOME', 'income'),
            ('sales', 'Sales', 'INCOME', 'income'), ('sold', 'Resale', 'INCOME', 'sales'),
            ('used', 'Personal Equipment', 'INCOME', 'income'), ('lens', 'Lens', 'INCOME', 'used'),
            ('invest', 'Investments', 'INCOME', 'income'),
            ('interest', 'Reserve Interest', 'INCOME', 'invest'),
            *[(f'cat{i}', f'Category {i}', 'EXPENSE', 'expense') for i in range(8)]])
        post(db, 'Opening', '2026-01-01', ('equity', -100000))
        post(db, 'Small categories', '2026-01-02', *((f'cat{i}', 200) for i in range(8)))
        post(db, 'Health refund', '2026-03-01', ('health', -1234))
        post(db, 'Direct expense', '2026-04-30', ('expense', 525))
        post(db, 'Gear', '2026-05-01', ('gear', 3000), ('camera', 5000))
        post(db, 'Trading', '2026-05-02', ('flips', 4000), ('stock', 6000))
        post(db, 'Income split', '2026-05-03', ('income', -1000), ('wages', -29000),
             ('sales', -2000), ('sold', -10000), ('used', -1000), ('lens', -4000))
        post(db, 'Transfers', '2026-05-04', ('owed', 700), ('other', 3600), ('offset', 5000),
             ('loan', -3000), ('equipment', 1500))
        post(db, 'Lunch purchase', '2026-05-30', ('lunch', 2000))
        post(db, 'Future', '2026-05-31', ('wages', -99800), ('interest', -100),
             ('offset', 1500), ('loan', -4000), ('equipment', 3200))
