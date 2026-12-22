"""Start a fresh, local-only book for a fictional freelance photographer."""
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path
from random import Random
import sqlite3
from tempfile import TemporaryDirectory

import uvicorn

from . import app, writer
from .ledger import Ledger


def seed(db: sqlite3.Connection, today: date) -> None:
    db.executescript(Path(__file__).with_name("schema.sql").read_text())
    db.execute("UPDATE accounts SET name='Everyday', parent_guid='banks' WHERE guid='bank'")
    db.execute("UPDATE accounts SET name='Reserve', parent_guid='assets' WHERE guid='saving'")
    db.execute("UPDATE accounts SET name='Expenses' WHERE guid='expense'")
    db.execute("UPDATE accounts SET name='Reimbursements', parent_guid='recv' WHERE guid='owed'")
    db.executemany(
        "INSERT INTO accounts(guid,name,account_type,commodity_guid,parent_guid) "
        "VALUES (?,?,?,'aud',?)", [
            ('assets', 'Assets', 'ASSET', 'root'),
            ('banks', 'Bank Accounts', 'ASSET', 'assets'),
            ('recv', 'Receivables', 'ASSET', 'assets'),
            ('gear', 'Personal Equipment', 'ASSET', 'assets'),
            ('liability', 'Liabilities', 'LIABILITY', 'root'),
            ('loans', 'Loans', 'LIABILITY', 'liability'),
            ('loan', 'Equipment loan', 'LIABILITY', 'loans'),
            ('equity', 'Equity', 'EQUITY', 'root'),
            ('income', 'Income', 'INCOME', 'root'),
            ('fees', 'Client fees', 'INCOME', 'income'),
            ('invest', 'Investments', 'INCOME', 'income'),
            ('interest', 'Reserve Interest', 'INCOME', 'invest'),
            *[(key, name, 'EXPENSE', 'expense') for key, name in [
                ('space', 'Studio rent'), ('food', 'Groceries'), ('travel', 'Transport'),
                ('supplies', 'Supplies'), ('dining', 'Dining'), ('tools', 'Software'),
                ('bills', 'Utilities'), ('insurance', 'Insurance')]],
        ])
    sequence = 0

    def post(day, description, *lines):
        nonlocal sequence
        sequence += 1
        key = f'demo-{sequence:04d}'
        stamp = f'{day} 10:59:00'
        db.execute("INSERT INTO transactions VALUES (?, 'aud', ?, ?, ?, ?)",
                   (key, key, stamp, stamp, description))
        rows = [('bank', -sum(cents for _, cents in lines)), *lines]
        db.executemany("INSERT INTO splits VALUES (?,?,?,'','','n',NULL,?,100,?,100,NULL)",
                       [(f'{key}-{i}', key, account, cents, cents)
                        for i, (account, cents) in enumerate(rows) if cents])

    # Every amount is in cents. Anchor activity to today so the 30-day view works year-round.
    rng = Random(17)
    start = today - timedelta(days=719)
    post(start, 'Opening balances', ('equity', -820000), ('saving', 250000),
         ('gear', 420000), ('loan', -360000))
    for i in range(24):
        day = start + timedelta(days=30 * i)
        post(day, 'Editorial commissions', ('fees', -rng.randint(210000, 370000)))
        post(day, 'Studio collective', ('space', 98500))
        post(day, 'Transfer to reserve', ('saving', 30000))
        post(day, 'Equipment finance', ('loan', 10000))
        post(day, 'Interest earned', ('interest', -rng.randint(850, 1650)))
        for week in range(4):
            d = day + timedelta(days=7 * week)
            post(d, 'Market groceries', ('food', rng.randint(7200, 15800)))
            post(d + timedelta(days=1), 'Rail and bus', ('travel', rng.randint(1900, 6200)))
            post(d + timedelta(days=3), 'Corner café', ('dining', rng.randint(1200, 4600)))
        post(day + timedelta(days=7), 'Studio power and water', ('bills', rng.randint(8500, 15700)))
        post(day + timedelta(days=13), 'Liability cover', ('insurance', 7200))
        post(day + timedelta(days=19), 'Print lab', ('supplies', rng.randint(10500, 42000)))
        post(day + timedelta(days=26), 'Editing suite', ('tools', 5499))
        if i in (3, 8, 13, 19):
            post(day + timedelta(days=27), 'Field production', ('travel', 179500))
    post(today - timedelta(days=1), 'Location permit', ('owed', 23500))
    post(today, 'Studio supplies', ('supplies', 5700), ('owed', 8600))
    writer._validate(db)
    db.commit()


def main():
    if not (app.DIST / "index.html").exists():
        raise SystemExit("Build the frontend with npm --prefix web run build first.")
    with TemporaryDirectory(prefix="ledgerdesk-") as folder:
        path = Path(folder) / "demo.sqlite"
        with closing(sqlite3.connect(path)) as db:
            seed(db, date.today())
        app.ledger = Ledger(path)
        uvicorn.run(app.app, host="127.0.0.1", port=8070)


if __name__ == "__main__":
    main()
