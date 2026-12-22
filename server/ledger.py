"""In-memory read model over a small GnuCash-style SQLite ledger."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

from . import payer

CENT = Decimal("0.01")

# Account types whose natural balance is a credit: shown with the sign flipped,
# exactly as GnuCash does with "reverse balanced accounts: credit accounts".
CREDIT_TYPES = {"LIABILITY", "CREDIT", "PAYABLE", "INCOME", "EQUITY"}
ASSET_TYPES = {"ASSET", "BANK", "CASH", "MUTUAL", "STOCK", "RECEIVABLE"}
LIABILITY_TYPES = {"LIABILITY", "CREDIT", "PAYABLE"}

# Column labels GnuCash uses in each register, (debit, credit).
REGISTER_LABELS = {
    "BANK": ("Deposit", "Withdrawal"),
    "CASH": ("Receive", "Spend"),
    "ASSET": ("Increase", "Decrease"),
    "RECEIVABLE": ("Invoice", "Payment"),
    "MUTUAL": ("Buy", "Sell"),
    "STOCK": ("Buy", "Sell"),
    "LIABILITY": ("Decrease", "Increase"),
    "CREDIT": ("Payment", "Charge"),
    "PAYABLE": ("Payment", "Bill"),
    "INCOME": ("Charge", "Income"),
    "EXPENSE": ("Expense", "Rebate"),
    "EQUITY": ("Decrease", "Increase"),
}


def parse_gnc_date(raw: str | None) -> date | None:
    """GnuCash stores dates either as 'YYYY-MM-DD HH:MM:SS' or 'YYYYMMDDHHMMSS'."""
    if not raw:
        return None
    if raw[4] == "-":
        return date.fromisoformat(raw[:10])
    return date(int(raw[:4]), int(raw[4:6]), int(raw[6:8]))


def parse_gnc_datetime(raw: str | None) -> datetime | None:
    if not raw:
        return None
    if raw[4] == "-":
        return datetime.fromisoformat(raw[:19])
    return datetime.strptime(raw[:14], "%Y%m%d%H%M%S")


def frac(num: int, denom: int) -> Decimal:
    return Decimal(num) / Decimal(denom)


@dataclass
class Account:
    guid: str
    name: str
    type: str
    parent: str | None
    commodity: str
    placeholder: bool
    hidden: bool
    description: str
    code: str
    path: str = ""
    children: list[str] = field(default_factory=list)
    depth: int = 0

    @property
    def sign(self) -> int:
        return -1 if self.type in CREDIT_TYPES else 1


@dataclass
class Split:
    guid: str
    tx: str
    account: str
    memo: str
    action: str
    reconcile: str
    value: Decimal  # in transaction currency (AUD)
    quantity: Decimal  # in account commodity
    payer_origin: dict | None = None


@dataclass
class Txn:
    guid: str
    num: str
    date: date
    entered: datetime | None
    description: str
    notes: str
    splits: list[Split] = field(default_factory=list)


def transaction_revision(db: sqlite3.Connection, guid: str) -> str | None:
    """Fingerprint the raw rows an edit can replace. Caller holds a SQLite snapshot."""
    row = db.execute('SELECT * FROM transactions WHERE guid=?', (guid,)).fetchone()
    if row is None:
        return None
    # Include identities, exact fractions, reconcile dates, lots, hidden payer undo
    # data and import slots. The rounded, normalised editor JSON loses these.
    splits = db.execute('SELECT * FROM splits WHERE tx_guid=? ORDER BY rowid', (guid,)).fetchall()
    slots = db.execute('SELECT * FROM slots WHERE obj_guid=? OR obj_guid IN '
                       '(SELECT guid FROM splits WHERE tx_guid=?) ORDER BY rowid',
                       (guid, guid)).fetchall()
    raw = json.dumps((row, splits, slots), separators=(',', ':'),
                     default=lambda blob: {'bytes': blob.hex()})
    return hashlib.sha256(raw.encode()).hexdigest()


class Ledger:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self._stamp: tuple[float, int] | None = None
        self.accounts: dict[str, Account] = {}
        self.txns: dict[str, Txn] = {}
        self.root = ""
        self.currency_guid = ""
        self.commodities: dict[str, dict] = {}
        self.prices: dict[str, list[tuple[date, Decimal]]] = {}
        self.by_account: dict[str, list[Split]] = {}

    # ---------------------------------------------------------------- loading
    def stamp(self) -> tuple[float, int]:
        st = os.stat(self.path)
        return (st.st_mtime, st.st_size)

    def ensure_fresh(self, *, force: bool = False) -> "Ledger":
        with self._lock:
            s = self.stamp()
            if force or s != self._stamp:
                self._load()
                self._stamp = s
        return self

    def connect(self, readonly: bool = True) -> sqlite3.Connection:
        uri = f"file:{self.path}?mode={'ro' if readonly else 'rw'}"
        db = sqlite3.connect(uri, uri=True, timeout=10)
        return db

    def read_for_edit(self, guid: str) -> tuple[Txn | None, str | None]:
        # Always refresh, even if the file size/mtime didn't change. Take the
        # transaction object and its revision together before another reload.
        with self._lock:
            stamp = self.stamp()
            revision = self._load(edit_guid=guid)
            self._stamp = stamp
            return self.txns.get(guid), revision

    def _load(self, edit_guid: str | None = None) -> str | None:
        db = self.connect()
        try:
            # sqlite3 doesn't implicitly start a transaction for SELECTs.
            db.execute('BEGIN')
            book = db.execute("SELECT root_account_guid FROM books").fetchone()
            self.root = book[0]
            self.commodities = {
                g: {"namespace": ns, "mnemonic": m, "fullname": fn, "fraction": f}
                for g, ns, m, fn, f in db.execute(
                    "SELECT guid,namespace,mnemonic,fullname,fraction FROM commodities")
            }
            self.currency_guid = next(
                g for g, c in self.commodities.items() if c["mnemonic"] == "AUD")
            accounts: dict[str, Account] = {}
            for g, name, typ, cg, parent, code, desc, hidden, ph in db.execute(
                    "SELECT guid,name,account_type,commodity_guid,parent_guid,code,description,"
                    "hidden,placeholder FROM accounts"):
                accounts[g] = Account(g, name, typ, parent, cg or "", bool(ph), bool(hidden),
                                      desc or "", code or "")
            # GnuCash sometimes keeps the placeholder flag in a slot instead of the column.
            for (g,) in db.execute(
                    "SELECT obj_guid FROM slots WHERE name='placeholder' AND string_val='true'"):
                if g in accounts:
                    accounts[g].placeholder = True
            for a in accounts.values():
                if a.parent in accounts:
                    accounts[a.parent].children.append(a.guid)
            for a in accounts.values():
                a.children.sort(key=lambda c: accounts[c].name.lower())

            def walk(g: str, prefix: str, depth: int):
                for c in accounts[g].children:
                    acc = accounts[c]
                    acc.path = f"{prefix}:{acc.name}" if prefix else acc.name
                    acc.depth = depth
                    walk(c, acc.path, depth + 1)
            walk(self.root, "", 0)
            # Drop the template root and anything not under the real root.
            self.accounts = {g: a for g, a in accounts.items() if a.path or g == self.root}

            notes = dict(db.execute(
                "SELECT obj_guid,string_val FROM slots WHERE name='notes'").fetchall())
            txns: dict[str, Txn] = {}
            for g, num, pd, ed, desc in db.execute(
                    "SELECT guid,num,post_date,enter_date,description FROM transactions"):
                txns[g] = Txn(g, num or "", parse_gnc_date(pd) or date(1970, 1, 1),
                              parse_gnc_datetime(ed), desc or "", notes.get(g) or "")
            by_account: dict[str, list[Split]] = {g: [] for g in self.accounts}
            origins = {g: payer.decode(raw).get('origin') for g, raw in db.execute(
                "SELECT obj_guid,string_val FROM slots WHERE name=?", (payer.SLOT,))}
            owed = self.find(payer.OWED_PATH)
            for row in db.execute(
                    "SELECT guid,tx_guid,account_guid,memo,action,reconcile_state,value_num,"
                    "value_denom,quantity_num,quantity_denom FROM splits"):
                sg, tg, ag, memo, action, rec, vn, vd, qn, qd = row
                sp = Split(sg, tg, ag, memo or "", action or "", rec or "n",
                           frac(vn, vd), frac(qn, qd),
                           origins.get(sg) if ag == owed and vn > 0 else None)
                if tg in txns:
                    txns[tg].splits.append(sp)
                by_account.setdefault(ag, []).append(sp)
            self.txns = txns
            for lst in by_account.values():
                lst.sort(key=lambda s: self.tx_sort_key(txns[s.tx]))
            self.by_account = by_account

            prices: dict[str, list[tuple[date, Decimal]]] = {}
            for cg, d, vn, vd in db.execute(
                    "SELECT commodity_guid,date,value_num,value_denom FROM prices ORDER BY date"):
                prices.setdefault(cg, []).append((parse_gnc_date(d), frac(vn, vd)))
            self.prices = prices
            if edit_guid is not None:
                return transaction_revision(db, edit_guid)
            return None
        finally:
            db.close()

    @staticmethod
    def tx_sort_key(t: Txn):
        return (t.date, t.num, t.entered or datetime.min, t.guid)

    # ------------------------------------------------------------- helpers
    def is_currency_account(self, g: str) -> bool:
        return self.accounts[g].commodity in ("", self.currency_guid)

    def price_on(self, commodity: str, on: date) -> Decimal | None:
        best = None
        for d, p in self.prices.get(commodity, []):
            if d <= on:
                best = p
            else:
                break
        return best

    def descendants(self, g: str) -> list[str]:
        out = [g]
        for c in self.accounts[g].children:
            out.extend(self.descendants(c))
        return out

    def quantity(self, g: str, upto: date | None = None, since: date | None = None) -> Decimal:
        total = Decimal(0)
        for s in self.by_account.get(g, []):
            d = self.txns[s.tx].date
            if upto and d > upto:
                continue
            if since and d < since:
                continue
            total += s.quantity
        return total

    def value_aud(self, g: str, upto: date | None = None, since: date | None = None) -> Decimal:
        """Raw (debit-positive) balance in AUD for a single account, no children."""
        q = self.quantity(g, upto, since)
        if self.is_currency_account(g) or q == 0:
            return q
        if since:  # period change for a security: use the AUD value of the splits
            return sum((s.value for s in self.by_account.get(g, [])
                        if since <= self.txns[s.tx].date <= (upto or date.max)), Decimal(0))
        p = self.price_on(self.accounts[g].commodity, upto or date.today())
        return q * p if p is not None else Decimal(0)

    def total_aud(self, g: str, upto: date | None = None, since: date | None = None) -> Decimal:
        return sum((self.value_aud(x, upto, since) for x in self.descendants(g)), Decimal(0))

    def top_level(self, kind: str) -> list[str]:
        """Top-level accounts of a class: 'asset', 'liability', 'income', 'expense', 'equity'."""
        want = {
            "asset": ASSET_TYPES, "liability": LIABILITY_TYPES, "income": {"INCOME"},
            "expense": {"EXPENSE"}, "equity": {"EQUITY"},
        }[kind]
        return [c for c in self.accounts[self.root].children if self.accounts[c].type in want]

    def net_worth(self, upto: date | None = None) -> Decimal:
        total = Decimal(0)
        for kind in ("asset", "liability"):
            for g in self.top_level(kind):
                total += self.total_aud(g, upto)
        return total

    def find(self, path: str) -> str | None:
        for g, a in self.accounts.items():
            if a.path == path:
                return g
        return None


def month_end(d: date) -> date:
    nxt = date(d.year + (d.month == 12), d.month % 12 + 1, 1)
    return nxt - timedelta(days=1)


def month_starts(start: date, end: date) -> list[date]:
    out = []
    cur = date(start.year, start.month, 1)
    while cur <= end:
        out.append(cur)
        cur = date(cur.year + (cur.month == 12), cur.month % 12 + 1, 1)
    return out


def money(x: Decimal) -> float:
    return float(x.quantize(CENT)) + 0.0
