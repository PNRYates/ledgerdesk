"""All writes to the GnuCash book go through here.

Write invariants:
- refuse to write while GnuCash has the book open (gnclock row or .LCK file);
- take one backup per day before the first web edit, never overwriting an existing one;
- every change runs in one SQLite transaction and is validated before commit
  (integrity check, every transaction balances, no duplicate num);
- every change is appended to an audit log with the before and after state.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import threading
import uuid
from collections import OrderedDict
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path
from zoneinfo import ZoneInfo

from . import payer
from .ledger import Ledger, parse_gnc_date, transaction_revision

SYDNEY = ZoneInfo("Australia/Sydney")
_write_lock = threading.Lock()


# Last successful PUT per posting, bounded and protected by _write_lock. A lost
# reply can be acknowledged only while the *exact* committed result still exists.
# After a restart/eviction or on another worker, fall back to explicit review.
_receipts: OrderedDict[tuple[Path, str], tuple[str, str, str]] = OrderedDict()


class WriteError(Exception):
    pass


class EditConflict(WriteError):
    pass


class BookLocked(WriteError):
    pass


def lock_status(ledger: Ledger) -> dict:
    lck = Path(str(ledger.path) + ".LCK")
    db = ledger.connect()
    try:
        rows = db.execute("SELECT hostname, pid FROM gnclock").fetchall()
    finally:
        db.close()
    if rows:
        return {"locked": True, "by": f"GnuCash on {rows[0][0]}"}
    if lck.exists():
        return {"locked": True, "by": "a GnuCash lock file"}
    return {"locked": False, "by": None}


def _backup_dir(ledger: Ledger) -> Path:
    return ledger.path.parent / "backups"


def _daily_backup(ledger: Ledger) -> Path | None:
    today = datetime.now(SYDNEY).strftime("%Y-%m-%d")
    target = _backup_dir(ledger) / f"pre-webapp-{today}.gnucash"
    if target.exists():
        return None
    target.parent.mkdir(parents=True, exist_ok=True)
    src = ledger.connect()
    dst = sqlite3.connect(f"file:{target}?mode=rwc", uri=True)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return target


def _audit(ledger: Ledger, entry: dict) -> None:
    log = ledger.path.parent / "webapp-changes.jsonl"
    entry = {"at": datetime.now(SYDNEY).isoformat(timespec="seconds"), **entry}
    with log.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry, default=str) + "\n")


def _validate(db: sqlite3.Connection) -> None:
    if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise WriteError("The database failed its integrity check; nothing was saved.")
    totals: dict[str, Fraction] = {}
    for tx, n, d in db.execute("SELECT tx_guid,value_num,value_denom FROM splits"):
        totals[tx] = totals.get(tx, Fraction()) + Fraction(n, d)
    bad = [t for t, v in totals.items() if v != 0]
    if bad:
        raise WriteError("A transaction would not balance; nothing was saved.")
    dup = db.execute(
        "SELECT num FROM transactions WHERE num!='' GROUP BY num HAVING COUNT(*)>1").fetchall()
    if dup:
        raise WriteError(f"Number {dup[0][0]} is already used by another transaction.")


class Session:
    """Context manager: lock check, backup, BEGIN IMMEDIATE, validate, commit, audit."""

    def __init__(self, ledger: Ledger, action: str):
        self.ledger, self.action = ledger, action
        self.db: sqlite3.Connection | None = None
        self.log: dict = {"action": action}
        self.receipt: tuple[str, str, str] | None = None

    def __enter__(self):
        _write_lock.acquire()
        try:
            st = lock_status(self.ledger)
            if st["locked"]:
                raise BookLocked(f"The book is open in {st['by']}. Close GnuCash, then try again.")
            made = _daily_backup(self.ledger)
            if made:
                self.log["backup"] = made.name
            self.db = self.ledger.connect(readonly=False)
            self.db.isolation_level = None
            self.db.execute("BEGIN IMMEDIATE")
            return self
        except BaseException:
            _write_lock.release()
            raise

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                try:
                    _validate(self.db)
                    self.db.execute("COMMIT")
                except BaseException:
                    self.db.execute("ROLLBACK")
                    raise
                if self.receipt:
                    key = (self.ledger.path, self.log["tx"])
                    _receipts[key] = self.receipt
                    _receipts.move_to_end(key)
                    if len(_receipts) > 128:
                        _receipts.popitem(last=False)
                elif self.log["action"] in ("delete", "update"):
                    _receipts.pop((self.ledger.path, self.log["tx"]), None)
                _audit(self.ledger, self.log)
            else:
                self.db.execute("ROLLBACK")
        finally:
            if self.db:
                self.db.close()
            _write_lock.release()
        return False


# --------------------------------------------------------------------- helpers
def _now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _post_date(d: date) -> str:
    # GnuCash's "neutral time" for a date-only posting.
    return f"{d.isoformat()} 10:59:00"


def _amount(raw) -> Decimal:
    try:
        v = Decimal(str(raw).replace(",", "").replace("$", "").strip() or "0")
    except InvalidOperation:
        raise WriteError(f"'{raw}' isn't a valid amount.")
    if v != v.quantize(Decimal("0.01")):
        raise WriteError("Amounts can only have cents (two decimal places).")
    return v.quantize(Decimal("0.01"))


def _tx_snapshot(db: sqlite3.Connection, tx: str) -> dict | None:
    row = db.execute("SELECT num,post_date,description FROM transactions WHERE guid=?",
                     (tx,)).fetchone()
    if not row:
        return None
    note = db.execute("SELECT string_val FROM slots WHERE obj_guid=? AND name='notes'",
                      (tx,)).fetchone()
    splits = db.execute(
        "SELECT guid,account_guid,memo,reconcile_state,value_num,value_denom FROM splits "
        "WHERE tx_guid=?", (tx,)).fetchall()
    return {"num": row[0], "date": row[1], "description": row[2],
            "notes": note[0] if note else "", "splits": splits}


def _clean_payload(ledger: Ledger, p: dict) -> dict:
    try:
        d = date.fromisoformat(str(p.get("date", "")))
    except ValueError:
        raise WriteError("Please pick a date.")
    desc = (p.get("description") or "").strip()
    if not desc:
        raise WriteError("Please add a description.")
    splits = []
    for s in p.get("splits") or []:
        acc = s.get("account")
        amt = _amount(s.get("amount", "0"))
        if not acc and amt == 0:
            continue  # empty editor row
        if acc not in ledger.accounts or acc == ledger.root:
            raise WriteError("Every line needs an account.")
        a = ledger.accounts[acc]
        if a.placeholder:
            raise WriteError(f"{a.path} is a placeholder (a heading). Pick an account under it.")
        if not ledger.is_currency_account(acc):
            raise WriteError(f"{a.path} holds units, not dollars. Edit it in GnuCash for now.")
        origin = s.get("payer")
        if origin is not None:
            if not payer.valid_origin(origin) or a.path != payer.OWED_PATH or amt <= 0:
                raise WriteError("Invalid reimbursement allocation.")
            source = ledger.accounts.get(origin["account"])
            if origin["account"] is not None and (not source or source.type != "EXPENSE"
                    or source.placeholder or not ledger.is_currency_account(source.guid)):
                raise WriteError("The original expense account is unavailable. Pick an account.")
        splits.append({"guid": s.get("guid"), "account": acc, "amount": amt,
                       "memo": s.get("memo") or "", "payer": origin})
    if len(splits) < 2:
        raise WriteError("A transaction needs at least two lines (where the money came from and went).")
    total = sum((s["amount"] for s in splits), Decimal(0))
    if total != 0:
        raise WriteError(f"The lines are out of balance by ${abs(total):,.2f}.")
    return {"date": d, "num": (p.get("num") or "").strip(), "description": desc,
            "notes": (p.get("notes") or "").strip(), "splits": splits}


def _unique_num(db: sqlite3.Connection, d: date, exclude: str | None = None) -> str:
    stamp = datetime.now(SYDNEY).strftime("%H%M%S")
    base = f"WEB-{d.strftime('%Y%m%d')}-{stamp}"
    num, i = base, 1
    while db.execute("SELECT 1 FROM transactions WHERE num=? AND guid!=?",
                     (num, exclude or "")).fetchone():
        i += 1
        num = f"{base}-{i}"
    return num


def _payer_change(db, sg, s, prev, owed, cents, same_amount, same_date, posted):
    # Never take reconciliation from a request or copy it into the receivable.
    # Only undo the exact move of this same split on the same posting date.
    saved = payer.read(db, sg) if prev and prev["account_guid"] == owed else {}
    origin = s["payer"]
    if not saved and not origin:
        return None
    rec = saved.get("reconcile")
    if not (same_amount and same_date and isinstance(rec, dict)
            and rec.get("cents") == cents and rec.get("posted") == posted
            and rec.get("state") in ("y", "c") and isinstance(rec.get("date"), (str, type(None)))
            and prev["reconcile_state"] == "n" and prev["reconcile_date"] is None):
        rec = None
    if s["account"] == owed and cents > 0:
        # Legacy clients can edit an unrelated field without knowing about this slot.
        origin = origin or saved["origin"]
        if saved and saved["origin"]["account"] != origin["account"]:
            rec = None  # a different explicit category is not the original allocation
        if (prev and prev["account_guid"] == origin["account"] and same_amount and same_date
                and prev["reconcile_state"] in ("y", "c")):
            rec = {"state": prev["reconcile_state"], "date": prev["reconcile_date"],
                   "cents": cents, "posted": posted}
        payer.write(db, sg, {"origin": origin, "reconcile": rec})
    else:
        payer.write(db, sg, None)
        if rec and s["account"] == saved["origin"]["account"]:
            return rec["state"], rec.get("date")
    return None


def _write_splits(db, tx, p, old, owed, before=None):
    same_date = before is not None and parse_gnc_date(before["date"]) == p["date"]
    for s in p["splits"]:
        cents = int(s["amount"] * 100)
        prev = old.get(s.get("guid") or "")
        sg = prev["guid"] if prev else uuid.uuid4().hex
        prior_value = Fraction(prev["value_num"], prev["value_denom"]) if prev else None
        same_amount = prior_value == Fraction(cents, 100)
        same = same_amount and prev["account_guid"] == s["account"]
        if prev and not same:
            if prev["lot_guid"] or prev["reconcile_state"] not in ("n", "c", "y"):
                raise WriteError("A locked or lot-linked split must be edited in GnuCash.")
            if prev["account_guid"] == owed and prev["reconcile_state"] in ("c", "y"):
                raise WriteError("This reimbursement has been cleared or reconciled. "
                                 "Review it in GnuCash before changing it.")
        restored = _payer_change(db, sg, s, prev, owed, cents, same_amount, same_date,
                                 p["date"].isoformat())
        rec, rdate = (prev["reconcile_state"], prev["reconcile_date"]) if same else restored or ("n", None)
        # Preserve imported denominators, quantities, lots and nullable memos verbatim.
        value = (prev["value_num"], prev["value_denom"]) if same_amount else (cents, 100)
        quantity = (prev["quantity_num"], prev["quantity_denom"]) if same_amount else (cents, 100)
        memo = prev["memo"] if prev and (prev["memo"] or "") == s["memo"] else s["memo"]
        db.execute(
            "INSERT INTO splits (guid,tx_guid,account_guid,memo,action,reconcile_state,"
            "reconcile_date,value_num,value_denom,quantity_num,quantity_denom,lot_guid) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (sg, tx, s["account"], memo, prev["action"] if prev else "", rec, rdate,
             *value, *quantity, prev["lot_guid"] if prev else None))


def _set_notes(db, tx: str, notes: str) -> None:
    db.execute("DELETE FROM slots WHERE obj_guid=? AND name='notes'", (tx,))
    if notes:
        db.execute("INSERT INTO slots (obj_guid,name,slot_type,string_val) VALUES (?,'notes',4,?)",
                   (tx, notes))


def _set_date_slot(db, tx: str, d: date) -> None:
    db.execute("DELETE FROM slots WHERE obj_guid=? AND name='date-posted'", (tx,))
    db.execute(
        "INSERT INTO slots (obj_guid,name,slot_type,int64_val,double_val,numeric_val_num,"
        "numeric_val_denom,gdate_val) VALUES (?,'date-posted',10,0,0.0,0,1,?)",
        (tx, d.strftime("%Y%m%d")))


# Stable namespace for web drafts. The transaction itself records the key's
# mapping atomically, with no extra GnuCash tables or client-chosen book GUIDs.
_CREATE_NAMESPACE = uuid.UUID("1b0b70b9-a84d-4ac6-93ba-d5b70dc08c27")


def _same_create(db, existing: dict, p: dict) -> bool:
    # Posting order, generated numbers and later reconciliation aren't draft fields.
    # Keep repeated lines and compare amounts exactly, including non-cent denominators.
    stored = sorted((account, memo or "", Fraction(n, d),
                     json.dumps(payer.read(db, sg).get("origin"), sort_keys=True))
                    for sg, account, memo, _, n, d in existing["splits"])
    requested = sorted((s["account"], s["memo"], Fraction(s["amount"]),
                        json.dumps(s["payer"], sort_keys=True)) for s in p["splits"])
    return (existing["date"] == _post_date(p["date"])
            and (not p["num"] or existing["num"] == p["num"])
            and existing["description"] == p["description"]
            and existing["notes"] == p["notes"] and stored == requested)


# ------------------------------------------------------------------ public API
def create_transaction(ledger: Ledger, payload: dict) -> str:
    p = _clean_payload(ledger, payload)
    if "createKey" in payload:
        key = payload["createKey"]
        if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key):
            raise WriteError("Invalid transaction draft key.")
        tx = uuid.uuid5(_CREATE_NAMESPACE, key).hex
    else:
        tx = uuid.uuid4().hex  # legacy clients: each request is a separate posting
    with Session(ledger, "create") as s:
        db = s.db
        # Check after BEGIN IMMEDIATE, not against the cached ledger.
        existing = _tx_snapshot(db, tx)
        if existing:
            if not _same_create(db, existing, p):
                raise WriteError("This draft was already saved with different details. "
                                 "Check the register before editing it.")
            s.log.update(action="create-replay", tx=tx)
            return tx
        num = p["num"] or _unique_num(db, p["date"])
        db.execute("INSERT INTO transactions (guid,currency_guid,num,post_date,enter_date,"
                   "description) VALUES (?,?,?,?,?,?)",
                   (tx, ledger.currency_guid, num, _post_date(p["date"]), _now_utc(),
                    p["description"]))
        _set_notes(db, tx, p["notes"])
        _set_date_slot(db, tx, p["date"])
        for sp in p["splits"]:
            sp["guid"] = None
        _write_splits(db, tx, p, {}, ledger.find(payer.OWED_PATH))
        s.log.update(tx=tx, after=_tx_snapshot(db, tx))
    return tx


def _check_revision(db, tx, expected, receipt=None, request_hash=None) -> bool:
    """Called after BEGIN IMMEDIATE. True means an exact retry, never a rewrite."""
    current = transaction_revision(db, tx)
    if current is None:
        raise EditConflict("This transaction no longer exists.")
    if receipt == (expected, request_hash, current):
        return True
    if current != expected:
        raise EditConflict("This transaction changed since you opened it.")
    return False


def update_transaction(ledger: Ledger, tx: str, payload: dict, expected: str) -> str:
    # Equal changes from two editors are not necessarily the same operation.
    # Clients without an edit key still need a matching revision on every PUT.
    request_hash = None
    if "editKey" in payload:
        key = payload["editKey"]
        if not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key):
            raise WriteError("Invalid transaction edit key.")
        request_hash = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    with Session(ledger, "update") as s:
        db = s.db
        if _check_revision(db, tx, expected, _receipts.get((ledger.path, tx)), request_hash):
            s.log.update(action="update-replay", tx=tx)
            return tx
        p = _clean_payload(ledger, payload)
        before = _tx_snapshot(db, tx)
        foreign = db.execute(
            "SELECT 1 FROM splits sp JOIN accounts a ON a.guid=sp.account_guid "
            "WHERE sp.tx_guid=? AND a.commodity_guid!=?", (tx, ledger.currency_guid)).fetchone()
        if foreign:
            raise WriteError("This transaction involves fund units. Edit it in GnuCash for now.")
        cursor = db.cursor()
        cursor.row_factory = sqlite3.Row
        old = {r["guid"]: r for r in cursor.execute("SELECT * FROM splits WHERE tx_guid=?", (tx,))}
        if any((Fraction(r["value_num"], r["value_denom"]) * 100).denominator != 1
               for r in old.values()):
            raise WriteError("This transaction has fractions of a cent. Edit it in GnuCash.")
        retained = [sp["guid"] for sp in p["splits"] if sp["guid"] is not None]
        if (any(not isinstance(g, str) or g not in old for g in retained)
                or len(set(retained)) != len(retained)):
            raise WriteError("An existing line is missing or duplicated. Reopen the transaction.")
        # A payer-only edit must not renumber an import or normalise its original fields.
        date_changed = parse_gnc_date(before["date"]) != p["date"]
        num = before["num"] if payload.get("num") == before["num"] else p["num"] or before["num"]
        desc = before["description"] if payload.get("description") == before["description"] else p["description"]
        db.execute("UPDATE transactions SET num=?, post_date=?, description=? WHERE guid=?",
                   (num, _post_date(p["date"]) if date_changed else before["date"], desc, tx))
        if payload.get("notes") != before["notes"]:
            _set_notes(db, tx, p["notes"])
        if date_changed:
            _set_date_slot(db, tx, p["date"])
        gone = old.keys() - set(retained)
        db.execute(f"DELETE FROM splits WHERE tx_guid=?", (tx,))
        if gone:
            db.executemany("DELETE FROM slots WHERE obj_guid=?", [(g,) for g in gone])
        _write_splits(db, tx, p, old, ledger.find(payer.OWED_PATH), before)
        s.log.update(tx=tx, before=before, after=_tx_snapshot(db, tx))
        if request_hash:
            s.receipt = (expected, request_hash, transaction_revision(db, tx))
    return tx


def delete_transaction(ledger: Ledger, tx: str, expected: str) -> None:
    with Session(ledger, "delete") as s:
        db = s.db
        _check_revision(db, tx, expected)
        before = _tx_snapshot(db, tx)
        split_guids = [r[0] for r in db.execute("SELECT guid FROM splits WHERE tx_guid=?", (tx,))]
        db.executemany("DELETE FROM slots WHERE obj_guid=?", [(g,) for g in split_guids + [tx]])
        db.execute("DELETE FROM splits WHERE tx_guid=?", (tx,))
        db.execute("DELETE FROM transactions WHERE guid=?", (tx,))
        s.log.update(tx=tx, before=before)


ALLOWED_CHILD_TYPES = {
    "ASSET": {"ASSET", "BANK", "CASH", "MUTUAL", "STOCK", "RECEIVABLE"},
    "BANK": {"ASSET", "BANK", "CASH"},
    "CASH": {"ASSET", "BANK", "CASH"},
    "RECEIVABLE": {"ASSET", "RECEIVABLE"},
    "MUTUAL": {"ASSET", "MUTUAL", "STOCK"},
    "LIABILITY": {"LIABILITY", "CREDIT", "PAYABLE"},
    "CREDIT": {"LIABILITY", "CREDIT"},
    "INCOME": {"INCOME"},
    "EXPENSE": {"EXPENSE"},
    "EQUITY": {"EQUITY"},
}


def create_account(ledger: Ledger, payload: dict) -> str:
    name = (payload.get("name") or "").strip()
    parent = payload.get("parent")
    if not name or ":" in name:
        raise WriteError("Account names can't be blank or contain a colon.")
    if parent not in ledger.accounts or parent == ledger.root:
        raise WriteError("Pick a parent account.")
    ptype = ledger.accounts[parent].type
    typ = payload.get("type") or ptype
    if typ not in ALLOWED_CHILD_TYPES.get(ptype, {ptype}):
        raise WriteError(f"A {typ.lower()} account can't sit under a {ptype.lower()} account.")
    if any(ledger.accounts[c].name == name for c in ledger.accounts[parent].children):
        raise WriteError("There's already an account with that name there.")
    with Session(ledger, "create-account") as s:
        g = uuid.uuid4().hex
        ph = 1 if payload.get("placeholder") else 0
        s.db.execute(
            "INSERT INTO accounts (guid,name,account_type,commodity_guid,commodity_scu,"
            "non_std_scu,parent_guid,code,description,hidden,placeholder) "
            "VALUES (?,?,?,?,100,0,?,'',?,0,?)",
            (g, name, typ, ledger.currency_guid, parent,
             (payload.get("description") or "").strip(), ph))
        if ph:
            s.db.execute("INSERT INTO slots (obj_guid,name,slot_type,string_val) "
                         "VALUES (?,'placeholder',4,'true')", (g,))
        s.log.update(account=g, path=f"{ledger.accounts[parent].path}:{name}", type=typ)
    return g


def update_account(ledger: Ledger, g: str, payload: dict) -> None:
    if g not in ledger.accounts or g == ledger.root:
        raise WriteError("That account no longer exists.")
    a = ledger.accounts[g]
    name = (payload.get("name") or a.name).strip()
    if ":" in name or not name:
        raise WriteError("Account names can't be blank or contain a colon.")
    if name != a.name and any(ledger.accounts[c].name == name
                              for c in ledger.accounts[a.parent].children):
        raise WriteError("There's already an account with that name there.")
    ph = int(bool(payload.get("placeholder", a.placeholder)))
    hidden = int(bool(payload.get("hidden", a.hidden)))
    if ph and ledger.by_account.get(g):
        raise WriteError("This account has transactions, so it can't become a heading.")
    with Session(ledger, "update-account") as s:
        s.db.execute("UPDATE accounts SET name=?, description=?, hidden=?, placeholder=? "
                     "WHERE guid=?",
                     (name, (payload.get("description", a.description) or "").strip(),
                      hidden, ph, g))
        s.db.execute("DELETE FROM slots WHERE obj_guid=? AND name='placeholder'", (g,))
        if ph:
            s.db.execute("INSERT INTO slots (obj_guid,name,slot_type,string_val) "
                         "VALUES (?,'placeholder',4,'true')", (g,))
        s.log.update(account=g, before={"name": a.name, "placeholder": a.placeholder,
                                        "hidden": a.hidden}, after={"name": name,
                                                                    "placeholder": ph,
                                                                    "hidden": hidden})
