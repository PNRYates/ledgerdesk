# Ledgerdesk

A double-entry finance app built with React, TypeScript, FastAPI and SQLite. If the connection drops just after a payment is recorded, you can [retry without duplicating the entry](tests/test_create_retries.py).

![Ledgerdesk overview showing a fictional photographer’s accounts, net worth, spending and recent transactions](docs/overview.png)

**Try a real accounting problem.** A photographer spends $143 on studio supplies. The client will reimburse $86. How much did the photographer actually spend?

Open **Studio supplies** on the overview. The editor shows one bank payment split between a $57 expense and an $86 receivable. Reclassifying the reimbursement changes spending without changing the bank balance.

<details>
<summary>See the split in the editor</summary>

![A $143 payment split between supplies and a client receivable](docs/split.png)

</details>

## Run locally

Use Python 3.12 and Node.js 24 on macOS or Linux.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm --prefix web ci
npm --prefix web run build
.venv/bin/python -m server.demo
```

Open [127.0.0.1:8070](http://127.0.0.1:8070). Each launch creates 511 fictional AUD transactions in a temporary directory. Stop with Ctrl+C to discard the session. No sign-in or external service is required.

This public demo uses a [subset of the GnuCash SQLite schema](server/schema.sql). It has no real-book import or authentication. Keep it on localhost and use the generated data.

## What happens when a save goes wrong?

| Failure | How Ledgerdesk handles it | Evidence |
| --- | --- | --- |
| The server commits a purchase but the browser loses the reply | Each draft carries a stable key. A retry checks the stored splits inside a write transaction and returns the original posting if they match. | [Retry tests](tests/test_create_retries.py) |
| Two tabs edit the same transaction | The server compares the submitted revision with the current transaction, splits and metadata under a SQLite write lock. A stale edit returns HTTP 412 and the editor keeps the draft. | [Concurrent writers](tests/test_edit_conflicts.py) |
| An amount is reimbursable, then changes back | Each affected split remembers its original account and memo. The editor can restore them independently, even when two lines have the same amount. | [Reimbursement tests](tests/test_payer.py) |
| A future payment appears in the book | The dashboard, account balances and final chart point all use the same reporting date. | [Overview tests](tests/test_overview.py) |

The [writer](server/writer.py) uses exact fractions for the balance check before commit. It backs up the book before the first edit each day and appends an audit entry after commit. The audit log is a separate file, so a crash after commit can leave a gap. The [read model](server/ledger.py) loads a small book in memory. Both the full-book validation and in-memory reports favour simplicity over large-ledger throughput.

## Verify

```sh
.venv/bin/python -m unittest discover -s tests
web/node_modules/.bin/playwright-core install --only-shell chromium
node tests/editor-retries.cjs
node tests/editor-retries.cjs --conflicts
node tests/editor-retries.cjs --payer
node tests/editor-retries.cjs --overview
```

The browser tests route Chromium requests over standard input and output to a real FastAPI app backed by disposable SQLite files. This lets the test harness drop a reply after a successful write, then inspect the underlying rows. To reproduce the images with a fixed reporting date, run `node tests/editor-retries.cjs --screenshot`.
