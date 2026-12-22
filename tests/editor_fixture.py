"""Private stdio bridge for editor-retries.cjs. No listening socket or user config."""
import asyncio
import base64
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile

import httpx


async def main(tmp):
    book = tmp / 'synthetic.sqlite'
    sys.path[:0] = [str(Path.cwd()), str(Path(__file__).resolve().parent)]
    from test_create_retries import SCHEMA, draft
    from server import app, writer
    app.ledger = app.Ledger(book)
    assert (app.DIST / 'index.html').is_file(), 'Build the web app first'
    db = sqlite3.connect(book)
    try:
        if '--screenshot' in sys.argv:
            from server.demo import seed as seed_demo
            from overview_fixture import OverviewDate
            app.date = OverviewDate
            seed_demo(db, OverviewDate.today())
        elif '--overview' in sys.argv:
            db.executescript(SCHEMA)
            from overview_fixture import OverviewDate, seed_overview
            app.date = OverviewDate
            seed_overview(db)
        else:
            db.executescript(SCHEMA)
            # One prior split transaction for the real register, quickfill and Duplicate.
            seed = draft()
            del seed['createKey']
            original = writer.create_transaction(app.L(), seed)
            reconcile(db, original)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app.app),
                                     base_url='http://127.0.0.1', trust_env=False) as client:
            for line in sys.stdin:
                msg = json.loads(line)
                if 'payer' in msg:
                    from payer_fixture import seed_payer
                    seed_payer(db)
                    app.ledger.ensure_fresh(force=True)
                    result = True
                elif 'settle' in msg:
                    # Separate SQLite connection: no web write, no cache invalidation.
                    with db:
                        assert db.execute("UPDATE splits SET reconcile_state='y', "
                                          "reconcile_date='2025-05-01' WHERE guid='mixed3' "
                                          "AND reconcile_state='n'").rowcount == 1
                    result = True
                elif 'reconcile' in msg:
                    reconcile(db, msg['reconcile'])
                    result = True
                elif 'otherWriter' in msg:
                    # A retry reaches a different worker whose size/mtime cache predates the commit.
                    app.L()
                    stamp = book.stat()
                    result = writer.create_transaction(app.Ledger(book).ensure_fresh(), msg['otherWriter'])
                    reconcile(db, result)
                    os.utime(book, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
                    assert book.stat().st_size == stamp.st_size
                elif 'snapshot' in msg:
                    assert db.execute('PRAGMA quick_check').fetchone() == ('ok',)
                    result = {table: db.execute(f'SELECT * FROM {table} ORDER BY rowid').fetchall()
                              for table in ('transactions', 'splits', 'slots')}
                else:
                    response = await client.request(msg['method'], msg['path'], content=msg.get('body'),
                                                    headers={'content-type': 'application/json',
                                                             **({'if-match': msg['match']} if msg.get('match') else {})})
                    result = {'status': response.status_code, 'contentType': response.headers['content-type'],
                              'body': base64.b64encode(response.content).decode('ascii')}
                print(json.dumps(result), flush=True)
    finally:
        db.close()


def reconcile(db, guid):
    with db:
        count = db.execute("UPDATE splits SET reconcile_state='y', reconcile_date='2024-03-01' "
                           "WHERE tx_guid=? AND account_guid='bank'", (guid,)).rowcount
        assert count == 1


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as directory:
        asyncio.run(main(Path(directory)))
