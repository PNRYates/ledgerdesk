# Ledgerdesk

**Ledgerdesk is a personal finance web app for keeping a set of accounts and seeing how each transaction affects your finances.** You can record purchases, split a payment across categories, track money people owe you and see how your income, spending and net worth change over time.

I built it around the way GnuCash records money moving between accounts. A transfer from everyday banking to savings moves cash between two accounts. Paying for studio rent moves cash into an expense category. Both lower the everyday account balance, but only the rent should count as spending.

The public version runs locally in your browser with **511 fictional transactions** from a photographer’s finances. You can edit the books, see the reports change and start over by restarting the demo. It doesn't connect to your bank or open your own GnuCash file.

![Ledgerdesk overview showing a fictional photographer’s accounts, net worth, spending and recent transactions](docs/overview.png)

## A tour of the app

- **Overview** shows available cash, outstanding reimbursements, debt and recent transactions alongside spending and net worth charts.
- **Accounts** lets you open an account and follow the running balance through individual payments, transfers and refunds.
- **Transactions** lets you search by amount, description, note or account, then open a payment to correct it or split it across several accounts.
- In **Reports**, you can break down spending and income by category, compare money in and out by month and see the assets and liabilities behind your net worth.

## Follow one payment through the books

Open **Studio supplies** on the overview. The photographer paid $143 by card, but the client agreed to cover $86. The editor shows three entries for that one purchase.

| Account | What changed |
| --- | --- |
| Everyday | $143 left the bank account |
| Supplies | $57 counts as the photographer’s expense |
| Reimbursements | $86 is still owed by the client |

The two amounts on the receiving side add up to the bank payment. That’s the double-entry rule the editor enforces. When the client pays, recording a transfer from reimbursements to the bank clears the $86 balance without counting it as new income.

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

The React and TypeScript interface talks to a FastAPI service that reads and writes a [subset of the GnuCash SQLite schema](server/schema.sql). The demo has no authentication and binds to localhost.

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
