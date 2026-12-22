"""Imported splits, entered directly so the web writer cannot normalise the input."""


def seed_payer(db):
    with db:
        db.executemany('INSERT INTO accounts (guid,name,account_type,commodity_guid,parent_guid) '
                       "VALUES (?,?,?,'aud',?)", [
            ('assets', 'Assets', 'ASSET', 'root'),
            ('recv', 'Receivables', 'ASSET', 'assets'),
            ('home', 'Home', 'EXPENSE', 'root'), ('away', 'Away', 'EXPENSE', 'root'),
            ('a', 'Supplies', 'EXPENSE', 'home'), ('b', 'Supplies', 'EXPENSE', 'away')])
        db.execute("UPDATE accounts SET name='Reimbursements',parent_guid='recv' WHERE guid='owed'")

        def purchase(tx, desc, rows):
            assert sum(row[1] for row in rows) == 0
            db.execute("INSERT INTO transactions VALUES (?,'aud',?,'2025-04-01 10:59:00',NULL,?)",
                       (tx, 'IMPORT-' + tx, desc))
            for i, (account, cents, memo, rec) in enumerate(rows):
                guid = tx + str(i)
                db.execute('INSERT INTO splits VALUES (?,?,?,?,?,?,?, ?,100,?,100,NULL)',
                           (guid, tx, account, memo, 'import', rec,
                            '2025-04-30 00:00:00' if rec != 'n' else None, cents, cents))

        purchase('mixed', 'Synthetic basket', [
            ('bank', -1100, '  statement reference  ', 'y'),
            ('a', 400, 'Synthetic basket', 'c'),
            ('b', 400, 'part not reimbursable by client; keep this', 'y'),
            ('a', 400, '  same account again  ', 'n'),
            ('owed', 200, 'already allocated; reimbursable by client', 'c'),
            ('b', -200, 'partial refund', 'c'), ('owed', -100, 'partial repayment', 'y')])
        db.execute("INSERT INTO slots(obj_guid,name,slot_type,string_val) VALUES "
                   "('mixed2','online_id',4,'import-ref')")
        purchase('simple', 'Synthetic single', [('bank', -400, '', 'y'), ('b', 400, '', 'n')])
        purchase('unknown', 'Synthetic import', [
            ('bank', -800, '', 'y'), ('owed', 400, 'invoice; reimbursable by client', 'n'),
            ('owed', 400, 'reimbursable by client; paid in part', 'n')])
        purchase('repay', 'Repayment', [('bank', 400, '', 'c'), ('owed', -400, '', 'n')])
        purchase('refund', 'Refund', [('bank', 200, '', 'y'), ('b', -200, '', 'c')])
        # Tempting, incorrect history for both the whole merchant and a first-word match.
        purchase('prior', 'Synthetic basket', [('bank', -400, '', 'n'), ('expense', 400, '', 'n')])
