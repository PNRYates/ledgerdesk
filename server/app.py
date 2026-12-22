"""Finance web app: JSON API over the GnuCash book plus the built frontend."""
from __future__ import annotations

import os
import re
from datetime import date, timedelta
from decimal import Decimal
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import payer, writer
from .ledger import ASSET_TYPES, LIABILITY_TYPES, REGISTER_LABELS, Ledger, month_end, \
    month_starts, money

DIST = Path(__file__).resolve().parent.parent / "web" / "dist"
app = FastAPI(title="Ledgerdesk", docs_url=None, redoc_url=None, openapi_url=None)
ledger: Ledger  # initialised with a temporary SQLite book in server.demo


# ------------------------------------------------------------------------ helpers
def L() -> Ledger:
    return ledger.ensure_fresh()


def _signed(l: Ledger, g: str, raw: Decimal) -> float:
    return money(raw * l.accounts[g].sign)


def _parse_date(s: str | None, default: date | None = None) -> date | None:
    if not s:
        return default
    try:
        return date.fromisoformat(s)
    except ValueError:
        raise HTTPException(400, f"Bad date: {s}")


def _other_side(l: Ledger, tx, split) -> dict:
    others = [s for s in tx.splits if s.guid != split.guid]
    if len(others) == 1:
        a = l.accounts.get(others[0].account)
        return {"guid": others[0].account, "path": a.path if a else "?"}
    return {"guid": None, "path": f"Split ({len(tx.splits)} lines)"}


def _tx_amount(tx) -> Decimal:
    return sum((s.value for s in tx.splits if s.value > 0), Decimal(0))


def _tx_json(l: Ledger, tx) -> dict:
    return {
        "guid": tx.guid, "num": tx.num, "date": tx.date.isoformat(),
        "description": tx.description, "notes": tx.notes,
        "entered": tx.entered.isoformat() if tx.entered else None,
        "amount": money(_tx_amount(tx)),
        "splits": [{
            "guid": s.guid, "account": s.account,
            "path": l.accounts[s.account].path if s.account in l.accounts else "?",
            "type": l.accounts[s.account].type if s.account in l.accounts else "?",
            "memo": s.memo, "reconcile": s.reconcile, "amount": money(s.value),
            "payer": s.payer_origin, "quantity": float(s.quantity),
            "units": not l.is_currency_account(s.account) if s.account in l.accounts else False,
        } for s in tx.splits],
    }


def _group_total(l: Ledger, path: str, upto: date | None = None) -> float:
    g = l.find(path)
    return money(l.total_aud(g, upto) * l.accounts[g].sign) if g else 0.0


# Accounts that are trading stock (Marketplace flips) or one-off sales of equipment,
# kept out of everyday "money in / money out" so they don't swamp it.
NOT_EVERYDAY = ("Expenses:Marketplace Trading", "Income:Sales", "Expenses:Personal Equipment",
                "Income:Personal Equipment")


def _everyday(path: str) -> bool:
    return not any(path == p or path.startswith(p + ":") for p in NOT_EVERYDAY)


def _flows(l: Ledger, start: date, end: date, everyday_only: bool) -> dict:
    """Income and spending per month between start and end (inclusive)."""
    months = {m.isoformat()[:7]: {"income": Decimal(0), "spending": Decimal(0)}
              for m in month_starts(start, end)}
    for tx in l.txns.values():
        if not (start <= tx.date <= end):
            continue
        key = tx.date.isoformat()[:7]
        for s in tx.splits:
            a = l.accounts.get(s.account)
            if not a or (everyday_only and not _everyday(a.path)):
                continue
            if a.type == "INCOME":
                months[key]["income"] -= s.value
            elif a.type == "EXPENSE":
                months[key]["spending"] += s.value
    return {k: {"income": money(v["income"]), "spending": money(v["spending"])}
            for k, v in months.items()}


def _category_tree(l: Ledger, root_path: str, start: date, end: date, *,
                   everyday_only: bool = False) -> dict:
    root = l.find(root_path)
    sign = l.accounts[root].sign

    def node(g: str) -> dict | None:
        a = l.accounts[g]
        # Prune before summing: each total includes only own postings and visible children.
        if everyday_only and not _everyday(a.path):
            return None
        own = sum((s.value for s in l.by_account.get(g, [])
                   if start <= l.txns[s.tx].date <= end), Decimal(0)) * sign
        kids = [n for n in (node(c) for c in a.children) if n]
        total = own + sum((Decimal(str(k["total"])) for k in kids), Decimal(0))
        if total == 0 and not kids:
            return None
        kids.sort(key=lambda k: -abs(k["total"]))
        return {"guid": g, "name": a.name, "path": a.path, "total": money(total),
                "own": money(own), "children": kids}
    return node(root) or {"guid": root, "name": l.accounts[root].name, "path": root_path,
                          "total": 0.0, "own": 0.0, "children": []}


# --------------------------------------------------------------------------- API
@app.get("/api/status")
def status():
    l = L()
    st = writer.lock_status(l)
    mtime = os.stat(l.path).st_mtime
    last = max((t.entered for t in l.txns.values() if t.entered), default=None)
    return {"locked": st["locked"], "lockedBy": st["by"], "bookModified": mtime,
            "transactions": len(l.txns), "lastEntered": last.isoformat() if last else None,
            "latestDate": max(t.date for t in l.txns.values()).isoformat()}


@app.get("/api/accounts")
def accounts(on: str | None = None):
    l = L()
    upto = _parse_date(on)
    today = date.today()
    m0 = date(today.year, today.month, 1)

    def node(g: str) -> dict:
        a = l.accounts[g]
        kids = [node(c) for c in a.children]
        own = l.value_aud(g, upto)
        total = own + sum((Decimal(str(k["_raw"])) for k in kids), Decimal(0))
        month = l.total_aud(g, today, m0)
        return {
            "guid": g, "name": a.name, "path": a.path, "type": a.type,
            "placeholder": a.placeholder, "hidden": a.hidden, "description": a.description,
            "code": a.code, "balance": money(total * a.sign), "own": money(own * a.sign),
            "thisMonth": money(month * a.sign), "count": len(l.by_account.get(g, [])),
            "units": not l.is_currency_account(g),
            "quantity": float(l.quantity(g, upto)) if not l.is_currency_account(g) else None,
            "children": kids, "_raw": str(total),
        }

    def strip(n: dict) -> dict:
        n.pop("_raw", None)
        for c in n["children"]:
            strip(c)
        return n
    return [strip(node(c)) for c in l.accounts[l.root].children]


@app.get("/api/account-list")
def account_list():
    l = L()
    out = []
    for g, a in l.accounts.items():
        if g == l.root:
            continue
        out.append({"guid": g, "path": a.path, "name": a.name, "type": a.type,
                    "placeholder": a.placeholder, "hidden": a.hidden,
                    "units": not l.is_currency_account(g),
                    "uses": len(l.by_account.get(g, []))})
    out.sort(key=lambda x: x["path"].lower())
    return out


@app.get("/api/register/{guid}")
def register(guid: str, sub: bool = False):
    l = L()
    if guid not in l.accounts:
        raise HTTPException(404, "No such account")
    a = l.accounts[guid]
    accs = set(l.descendants(guid) if sub else [guid])
    splits = [s for g in accs for s in l.by_account.get(g, [])]
    splits.sort(key=lambda s: Ledger.tx_sort_key(l.txns[s.tx]))
    rows, running = [], Decimal(0)
    for s in splits:
        tx = l.txns[s.tx]
        raw = s.value
        running += raw
        rows.append({
            "tx": tx.guid, "split": s.guid, "date": tx.date.isoformat(), "num": tx.num,
            "description": tx.description, "memo": s.memo, "notes": tx.notes,
            "reconcile": s.reconcile, "amount": money(raw * a.sign),
            "debit": money(raw) if raw > 0 else None,
            "credit": money(-raw) if raw < 0 else None,
            "balance": money(running * a.sign), "transfer": _other_side(l, tx, s),
            "account": l.accounts[s.account].path if sub else None,
            "lines": len(tx.splits),
        })
    labels = REGISTER_LABELS.get(a.type, ("Debit", "Credit"))
    parents = []
    p = a.parent
    while p and p != l.root:
        parents.insert(0, {"guid": p, "name": l.accounts[p].name})
        p = l.accounts[p].parent
    return {"account": {"guid": guid, "path": a.path, "name": a.name, "type": a.type,
                        "placeholder": a.placeholder, "description": a.description,
                        "hidden": a.hidden, "units": not l.is_currency_account(guid),
                        "children": len(a.children), "parents": parents,
                        "balance": money(l.total_aud(guid) * a.sign)},
            "labels": {"debit": labels[0], "credit": labels[1]}, "rows": rows}


@app.get("/api/transactions/{guid}")
def transaction(guid: str, response: Response):
    tx, revision = ledger.read_for_edit(guid)
    if tx is None:
        raise HTTPException(404, "This transaction no longer exists.")
    response.headers["Cache-Control"] = "no-store"
    response.headers["ETag"] = f'"{revision}"'
    return {**_tx_json(ledger, tx), "revision": revision}


@app.get("/api/search")
def search(q: str = "", start: str | None = None, end: str | None = None,
           account: str | None = None, limit: int = 300):
    l = L()
    s0, s1 = _parse_date(start), _parse_date(end)
    terms = [t for t in q.lower().split() if t]
    accs = set(l.descendants(account)) if account and account in l.accounts else None
    out = []
    for tx in sorted(l.txns.values(), key=Ledger.tx_sort_key, reverse=True):
        if s0 and tx.date < s0 or s1 and tx.date > s1:
            continue
        if accs and not any(s.account in accs for s in tx.splits):
            continue
        if terms:
            hay = " ".join([tx.description, tx.notes, tx.num] + [s.memo for s in tx.splits] +
                           [l.accounts[s.account].path for s in tx.splits
                            if s.account in l.accounts] +
                           [f"{abs(s.value):.2f}" for s in tx.splits]).lower()
            if not all(t in hay for t in terms):
                continue
        out.append(_tx_json(l, tx))
        if len(out) >= limit:
            break
    return out


@app.get("/api/quickfill")
def quickfill():
    """Most recent transaction for each description, for GnuCash-style autofill."""
    l = L()
    best: dict[str, object] = {}
    for tx in sorted(l.txns.values(), key=Ledger.tx_sort_key):
        best[tx.description.strip().lower()] = tx
    out = []
    for tx in best.values():
        if any(not l.is_currency_account(s.account) for s in tx.splits if s.account in l.accounts):
            continue
        out.append({"description": tx.description, "date": tx.date.isoformat(),
                    "splits": [{"account": s.account, "memo": s.memo, "amount": money(s.value),
                                "payer": s.payer_origin}
                               for s in tx.splits if s.account in l.accounts]})
    out.sort(key=lambda x: x["date"], reverse=True)
    return out


@app.get("/api/category-guess")
def category_guess(description: str = ""):
    """The spending category last used for this description (exact match first, then same first word)."""
    l = L()
    q = " ".join(description.strip().lower().split())
    first = q.split()[0] if q else ""
    exact = loose = None
    for tx in sorted(l.txns.values(), key=Ledger.tx_sort_key):
        d = " ".join(tx.description.strip().lower().split())
        spent = [s.account for s in tx.splits
                 if s.account in l.accounts and l.accounts[s.account].type == "EXPENSE" and s.value > 0]
        if not spent or not q:
            continue
        if d == q:
            exact = spent[0]
        elif len(first) >= 3 and d.split()[:1] == [first]:
            loose = spent[0]
    g = exact or loose
    return {"account": g, "path": l.accounts[g].path if g else None}


@app.get("/api/overview")
def overview(start: str | None = None, end: str | None = None):
    l = L()
    today = date.today()
    s1 = _parse_date(end, today)
    s0 = _parse_date(start, date(today.year, today.month, 1))
    first = min((t.date for t in l.txns.values() if t.date <= today), default=today)

    # Net worth at each month end, plus today.
    series = []
    for m in month_starts(first, today):
        d = min(month_end(m), today)
        assets = sum((l.total_aud(g, d) for g in l.top_level("asset")), Decimal(0))
        liabs = sum((l.total_aud(g, d) for g in l.top_level("liability")), Decimal(0))
        series.append({"date": d.isoformat(), "netWorth": money(assets + liabs),
                       "assets": money(assets), "liabilities": money(-liabs)})

    y0 = date(today.year - 1, today.month, 1) + timedelta(days=0)
    y0 = date(y0.year + (y0.month == 12), y0.month % 12 + 1, 1)
    flows = _flows(l, y0, today, everyday_only=True)

    recent = sorted(l.txns.values(), key=Ledger.tx_sort_key, reverse=True)[:12]
    # Tiles are a snapshot as of today, independent of the category period or future entries.
    nw_now = l.net_worth(today)
    month_ago = l.net_worth(today - timedelta(days=30))
    return {
        "today": today.isoformat(),
        "period": {"start": s0.isoformat(), "end": s1.isoformat()},
        "tiles": {
            "netWorth": money(nw_now), "netWorthChange30d": money(nw_now - month_ago),
            "cash": money(sum((l.total_aud(g, today) for g in [l.find("Assets:Bank Accounts"),
                                                               l.find("Assets:Cash")] if g),
                              Decimal(0))),
            "offset": _group_total(l, "Assets:Reserve", today),
            "offsetInterest": _group_total(l, "Income:Investments:Reserve Interest", today),
            "owedToYou": _group_total(l, payer.OWED_PATH, today),
            "loan": _group_total(l, "Liabilities:Loans:Equipment loan", today),
            "equipment": _group_total(l, "Assets:Personal Equipment", today),
        },
        "accountsQuick": [
            {"guid": g, "path": l.accounts[g].path, "name": l.accounts[g].name,
             "balance": money(l.total_aud(g, today) * l.accounts[g].sign)}
            for g in [l.find(p) for p in ("Assets:Bank Accounts:Everyday",
                                          "Assets:Reserve",
                                          payer.OWED_PATH,
                                          "Liabilities:Loans:Equipment loan")] if g
        ],
        "receivableAccount": l.find(payer.OWED_PATH),
        "netWorthSeries": series,
        "monthly": [{"month": k, **v} for k, v in flows.items()],
        "spending": _category_tree(l, "Expenses", s0, s1, everyday_only=True),
        "income": _category_tree(l, "Income", s0, s1, everyday_only=True),
        "recent": [_tx_json(l, t) for t in recent],
    }


@app.get("/api/report/flows")
def report_flows(start: str, end: str, everyday: bool = True):
    l = L()
    s0, s1 = _parse_date(start), _parse_date(end)
    return [{"month": k, **v} for k, v in _flows(l, s0, s1, everyday).items()]


@app.get("/api/report/categories")
def report_categories(root: str = "Expenses", start: str | None = None, end: str | None = None):
    l = L()
    today = date.today()
    if not l.find(root):
        raise HTTPException(404, "No such account")
    return _category_tree(l, root, _parse_date(start, date(today.year, 1, 1)),
                          _parse_date(end, today))


@app.get("/api/report/balance-sheet")
def balance_sheet(on: str | None = None):
    l = L()
    d = _parse_date(on, date.today())

    def node(g: str) -> dict | None:
        a = l.accounts[g]
        kids = [n for n in (node(c) for c in a.children) if n]
        total = money(l.total_aud(g, d) * a.sign)
        if total == 0 and not kids:
            return None
        return {"guid": g, "name": a.name, "path": a.path, "total": total, "children": kids}
    return {"date": d.isoformat(),
            "assets": [n for n in (node(g) for g in l.top_level("asset")) if n],
            "liabilities": [n for n in (node(g) for g in l.top_level("liability")) if n],
            "netWorth": money(l.net_worth(d))}


@app.get("/api/report/account-monthly/{guid}")
def account_monthly(guid: str, months: int = 24):
    l = L()
    if guid not in l.accounts:
        raise HTTPException(404, "No such account")
    a = l.accounts[guid]
    today = date.today()
    start = date(today.year - (months // 12), today.month, 1)
    out = []
    for m in month_starts(start, today):
        e = month_end(m)
        out.append({"month": m.isoformat()[:7],
                    "change": money(l.total_aud(guid, e, m) * a.sign),
                    "balance": money(l.total_aud(guid, min(e, today)) * a.sign)})
    return out[-months:]


# ------------------------------------------------------------------------ writes
def _write(fn, *args):
    try:
        out = fn(L(), *args)
    except writer.EditConflict as e:
        # A different writer may not have changed the file stamp.
        ledger.ensure_fresh(force=True)
        raise HTTPException(412, str(e))
    except writer.BookLocked as e:
        raise HTTPException(423, str(e))
    except writer.WriteError as e:
        raise HTTPException(400, str(e))
    return out


def _expected(request: Request) -> str:
    # A wildcard, weak tag or list must never amount to permission to overwrite.
    tags = request.headers.getlist("if-match")
    if not tags:
        raise HTTPException(428, "Copy your changes, then reload the app and reopen this transaction.")
    if len(tags) != 1 or not re.fullmatch(r'"[0-9a-f]{64}"', tags[0]):
        raise HTTPException(412, "Reopen this transaction to check its latest details.")
    return tags[0][1:-1]


@app.post("/api/transactions")
async def create_tx(request: Request, response: Response):
    tx = _write(writer.create_transaction, await request.json())
    # A commit can reuse SQLite pages within one filesystem timestamp tick.
    # Even a successful replay may be absent from this worker's cached register.
    return transaction(tx, response)


@app.put("/api/transactions/{guid}")
async def update_tx(guid: str, request: Request, response: Response):
    expected = _expected(request)
    tx = _write(writer.update_transaction, guid, await request.json(), expected)
    return transaction(tx, response)


@app.delete("/api/transactions/{guid}")
def delete_tx(guid: str, request: Request):
    _write(writer.delete_transaction, guid, _expected(request))
    ledger.ensure_fresh(force=True)
    return {"ok": True}


@app.post("/api/accounts")
async def create_acc(request: Request):
    g = _write(writer.create_account, await request.json())
    return {"guid": g}


@app.put("/api/accounts/{guid}")
async def update_acc(guid: str, request: Request):
    _write(writer.update_account, guid, await request.json())
    return {"ok": True}


# ------------------------------------------------------------------------ frontend
if (DIST / "assets").exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.get("/{path:path}")
def spa(path: str):
    target = DIST / path
    if path and target.is_file() and DIST in target.resolve().parents:
        return FileResponse(target)
    index = DIST / "index.html"
    if not index.exists():
        return JSONResponse({"detail": "Frontend not built yet"}, status_code=503)
    return FileResponse(index, headers={"Cache-Control": "no-cache"})
