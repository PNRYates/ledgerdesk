"""The payer switch's undo data belongs to the split, not a merchant or amount."""
import json

OWED_PATH = 'Assets:Receivables:Reimbursements'
SLOT = 'ledgerdesk-payer-v1'  # GnuCash string KVP; no schema changes


def valid_origin(origin):
    return (isinstance(origin, dict) and set(origin) == {'account', 'memo', 'marked', 'step'}
            and (origin['account'] is None or isinstance(origin['account'], str))
            and isinstance(origin['memo'], str) and isinstance(origin['marked'], str)
            and type(origin['step']) is int and 0 < origin['step'] < 2**31)


def decode(raw):
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    return data if isinstance(data, dict) and valid_origin(data.get('origin')) else {}


def read(db, guid):
    row = db.execute('SELECT string_val FROM slots WHERE obj_guid=? AND name=?',
                     (guid, SLOT)).fetchone()
    return decode(row[0]) if row else {}


def write(db, guid, data):
    db.execute('DELETE FROM slots WHERE obj_guid=? AND name=?', (guid, SLOT))
    if data:
        db.execute('INSERT INTO slots (obj_guid,name,slot_type,string_val) VALUES (?,?,4,?)',
                   (guid, SLOT, json.dumps(data, ensure_ascii=False)))
