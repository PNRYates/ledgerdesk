// Run from the project root after npm --prefix web run build. Uses the existing
// FastAPI environment (FINANCE_PYTHON) and Playwright from web/.
// All navigation, assets and API requests go to the ASGI app over stdio, never a server.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { chromium } = require('../web/node_modules/playwright-core')
const origin = 'http://127.0.0.1'
const baseline = process.argv.includes('--baseline')

async function exercise(browser) {
  const screenshot = process.argv.includes('--screenshot')
  const overview = process.argv.includes('--overview')
  const fixture = spawn(process.env.FINANCE_PYTHON || '.venv/bin/python',
    ['-I', '-B', join(__dirname, 'editor_fixture.py'), ...(overview ? ['--overview'] : screenshot ? ['--screenshot'] : [])],
    { stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(fixture, 'exit')
  const replies = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]()
  async function send(message) {
    fixture.stdin.write(JSON.stringify(message) + '\n')
    const result = await replies.next()
    assert.equal(result.done, false, 'Fixture stopped before replying')
    return JSON.parse(result.value)
  }
  const snapshot = () => send({ snapshot: true })
  const context = await browser.newContext({ serviceWorkers: 'block', locale: 'en-AU', timezoneId: 'Australia/Sydney' })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  const writes = [], errors = []
  let dropNext = false, pending, loading
  context.on('weberror', e => errors.push(e.error().message))
  await context.route('**/*', async route => {
    try {
      const req = route.request()
      const url = new URL(req.url())
      assert.equal(url.origin, origin)
      const method = req.method(), path = url.pathname + url.search
      const write = method !== 'GET'
      const lose = write && dropNext
      if (lose) dropNext = false
      const wait = write ? pending : path.startsWith('/api/transactions/') ? loading : null
      const match = req.headers()['if-match']
      const response = await send({ method, path, body: req.postData(), match })
      response.body = Buffer.from(response.body, 'base64')
      if (write) writes.push({ method, path, match, body: req.postData() ? req.postDataJSON() : null,
                               status: response.status, result: JSON.parse(response.body) })
      if (wait) {
        wait.resolve()
        await wait.release.promise
      }
      if (lose) {
        assert.equal(response.status, 200, 'Only lose a committed successful response')
        return await route.abort('connectionreset')
      }
      const removed = process.argv.includes('--conflicts') && path === '/api/transactions/simple'
        && method === 'GET' && response.status === 404
      assert.ok(response.status < 400 || (write && [400, 412].includes(response.status)) || removed,
        `${method} ${path}: ${response.status}`)
      await route.fulfill(response)
    } catch (error) {
      errors.push(error.message)
      await route.abort().catch(() => {})
    }
  })
  const rows = page.locator('tbody tr')
  const dialog = page.getByRole('dialog')
  const button = name => page.getByRole('button', { name, exact: true })
  const shortcut = () => page.keyboard.press('Control+Enter')
  const closed = async count => {
    await dialog.waitFor({ state: 'detached' })
    await rows.nth(count - 1).waitFor()
    assert.equal(await rows.count(), count)
  }
  const gate = () => {
    const { promise, resolve, reject } = Promise.withResolvers()
    const timer = setTimeout(() => reject(new Error('Expected request did not arrive')), 30000)
    return { promise, resolve: () => { clearTimeout(timer); resolve() }, release: Promise.withResolvers() }
  }
  const duplicate = async () => {
    await rows.last().click()
    await button('Duplicate').click()
    await button('Duplicate').waitFor({ state: 'detached' })
    assert.equal(await dialog.getByPlaceholder('Memo').count(), 4)
  }
  try {
    if (screenshot) {
      await page.clock.setFixedTime(new Date('2026-05-30T02:00:00Z'))
      await page.setViewportSize({width: 1480, height: 1300})
      await page.goto(origin)
      await page.getByText('Studio supplies', {exact: true}).first().waitFor()
      await page.getByRole('img', {name: 'Net worth over time'}).waitFor()
      await page.screenshot({path: 'docs/overview.png', animations: 'disabled'})
      await page.getByText('Studio supplies', {exact: true}).first().click()
      await dialog.getByRole('button', {name: 'Save', exact: true}).waitFor()
      await dialog.screenshot({path: 'docs/split.png', animations: 'disabled'})
      return
    }
    if (process.argv.includes('--conflicts')) {
      await require('./editor-conflicts.cjs')({ page, origin, send, snapshot, writes, baseline,
        loseReply: () => { dropNext = true } })
      return
    }
    if (overview) {
      await require('./overview.cjs')({ page, origin, snapshot, dialog, button, writes, baseline })
      return
    }
    if (process.argv.includes('--payer')) {
      await require('./editor-payer.cjs')({ page, origin, send, snapshot, dialog, button, writes, baseline })
      return
    }
    const seed = await snapshot() // Wait for the SQLite/ASGI fixture before the navigation timeout starts.
    await page.goto(origin + '/accounts/bank')
    await closed(1)
    await button('+ New').click()
    await dialog.getByPlaceholder('e.g. Woolworths').fill('Synthetic')
    await dialog.getByText('Synthetic purchase', { exact: true }).click()
    await dialog.getByRole('textbox', { name: 'Notes' }).fill('Fixture note')
    dropNext = true
    await shortcut()
    await dialog.getByText('Failed to fetch', { exact: true }).waitFor()
    assert.equal(writes.length, 1)
    const first = writes[0]
    assert.equal(first.path, '/api/transactions')
    assert.equal(first.method, 'POST')
    assert.deepEqual(first.body.splits.map(s => [s.account, s.amount, s.memo]), [
      ['bank', '-10.01', ''], ['expense', '3.34', 'one'], ['expense', '3.34', 'one'],
      ['owed', '3.33', 'explicit allocation'],
    ])
    assert.equal((await snapshot()).transactions.length, 2)
    assert.equal(first.result.notes, 'Fixture note')
    assert.deepEqual(first.result.splits.map(s => [s.account, s.amount.toFixed(2), s.memo]),
                     first.body.splits.map(s => [s.account, s.amount, s.memo]))
    await send({ reconcile: first.result.guid })
    const committed = await snapshot()
    if (!baseline) {
      assert.match(first.body.createKey, /^[0-9a-f]{32}$/)
      // The busy guard has already cleared. A held shortcut still isn't a deliberate retry.
      await dialog.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, repeat: true })
      await page.evaluate(() => fetch('/api/status').then(r => r.json()))
      assert.equal(writes.length, 1)
      await dialog.getByRole('textbox', { name: 'Notes' }).fill('Changed after commit')
      await shortcut()
      await dialog.getByText(/already saved with different details/).waitFor()
      assert.equal(writes.at(-1).status, 400)
      assert.deepEqual(await snapshot(), committed)
      await dialog.getByRole('textbox', { name: 'Notes' }).fill('Fixture note')
    }
    await button('Save').click()
    await closed(baseline ? 3 : 2)
    const retry = writes.at(-1)
    assert.deepEqual(retry.body, first.body)
    if (baseline) {
      assert.notEqual(first.result.guid, retry.result.guid)
      assert.equal((await snapshot()).transactions.length, 3)
      console.log('Baseline reproduced: one lost response and retry posted twice')
    } else {
      assert.equal(first.result.guid, retry.result.guid)
      assert.equal(retry.result.splits.find(s => s.account === 'bank').reconcile, 'y')
      assert.deepEqual(await snapshot(), committed)
      console.log('PASS: quickfill, lost POST response, changed retry rejected, original retry returned saved GUID; all SQLite rows unchanged after reconciliation')
    }

    await duplicate()
    const start = writes.length
    pending = gate()
    await dialog.evaluate(el => {
      for (const repeat of [false, false, true]) el.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Enter', ctrlKey: true, repeat, bubbles: true, cancelable: true }))
    })
    await pending.promise
    await shortcut()
    // Drain the browser request queue while all write responses are held.
    await page.evaluate(() => fetch('/api/status').then(r => r.json()))
    const issued = writes.length - start
    pending.release.resolve()
    pending = null
    if (baseline) {
      assert.equal(issued, 4)
      assert.equal((await snapshot()).transactions.length, 3 + issued)
      console.log(`Baseline reproduced: ${issued} posts and commits from repeated Ctrl+Enter`)
      return
    }
    assert.equal(issued, 1)
    await closed(3)
    const copy1 = writes.at(-1)
    await duplicate()
    await page.keyboard.press('Meta+Enter')
    await closed(4)
    const copy2 = writes.at(-1)
    assert.notEqual(copy1.result.guid, copy2.result.guid)
    assert.notEqual(copy1.result.num, copy2.result.num)
    assert.notEqual(copy1.body.createKey, copy2.body.createKey)
    assert.deepEqual({ ...copy1.body, createKey: copy2.body.createKey }, copy2.body)
    for (const copy of [copy1, copy2]) {
      assert.equal(copy.method, 'POST')
      assert.deepEqual(copy.body.splits, first.body.splits)
      assert.ok(copy.result.splits.every(s => s.reconcile === 'n'))
      assert.notEqual(copy.body.createKey, first.body.createKey)
    }
    const after = await snapshot()
    assert.equal(after.splits.length, 16)
    assert.equal(new Set(after.splits.map(s => s[0])).size, 16)
    assert.deepEqual(after.splits.slice(0, 8), committed.splits)
    assert.deepEqual(after.splits.slice(0, 4), seed.splits)
    console.log('PASS: four Ctrl+Enter events, one POST; two intentional Duplicate saves, separate IDs and numbers, 16 distinct splits')

    loading = gate()
    await rows.last().click()
    await loading.promise
    const beforeLoad = writes.length
    await shortcut()
    await page.evaluate(() => fetch('/api/status').then(r => r.json()))
    loading.release.resolve()
    loading = null
    assert.equal(writes.length, beforeLoad, 'Ctrl+Enter during an edit load must not POST a new draft')
    await button('Delete').click()
    await shortcut()
    await button('Keep it').click()
    assert.equal(writes.length, beforeLoad)
    await dialog.getByRole('textbox', { name: 'Notes' }).fill('Updated notes')
    await shortcut()
    await closed(4)
    assert.equal(writes.length, beforeLoad + 1)
    assert.equal(writes.at(-1).method, 'PUT')
    assert.ok(!('createKey' in writes.at(-1).body))
    assert.deepEqual((await snapshot()).splits.sort(), after.splits.sort())
    console.log('PASS: no save during edit load or delete confirmation; normal PUT preserved split IDs, flags and reconciliation dates')

    await duplicate()
    const picker = dialog.getByRole('combobox').nth(1)
    await picker.fill('Savings')
    await dialog.getByRole('option').first().waitFor()
    const beforePick = writes.length
    await picker.press('Control+Enter')
    await page.evaluate(() => fetch('/api/status').then(r => r.json()))
    assert.equal(writes.length, beforePick, 'An Enter consumed by the account picker must not post the old allocation')
    await shortcut()
    await closed(5)
    assert.equal(writes.at(-1).body.splits[1].account, 'saving')
    console.log('PASS: picker consumed the first shortcut; the next saved the chosen account')

    // Closing a slow save and opening another editor must not let its late success
    // dismiss the new draft. The original write should still refresh the register.
    await duplicate()
    pending = gate()
    await shortcut()
    await pending.promise
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await button('+ New').click()
    const description = dialog.getByPlaceholder('e.g. Woolworths')
    await description.fill('Different unsaved draft')
    pending.release.resolve()
    pending = null
    await rows.nth(5).waitFor()
    assert.equal(await dialog.count(), 1, 'A late response closed the next draft')
    assert.equal(await description.inputValue(), 'Different unsaved draft')
    await button('Cancel').click()
    console.log('PASS: late success refreshed the register without dismissing a subsequent draft')

    const remote = { ...first.body, createKey: 'e'.repeat(32) }
    const remoteId = await send({ otherWriter: remote })
    const beforeReplay = await snapshot()
    const replay = await send({ method: 'POST', path: first.path, body: JSON.stringify(remote) })
    assert.equal(replay.status, 200)
    const saved = JSON.parse(Buffer.from(replay.body, 'base64'))
    assert.equal(saved.guid, remoteId)
    assert.equal(saved.splits.find(s => s.account === 'bank').reconcile, 'y')
    assert.deepEqual(await snapshot(), beforeReplay)
    console.log('PASS: FastAPI replay after an independent commit with unchanged book size and mtime')
  } finally {
    pending?.release.resolve()
    loading?.release.resolve()
    await context.close()
    fixture.stdin.end()
    assert.equal((await exit)[0], 0)
    assert.deepEqual(errors, [])
  }
}

;(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH})
  try { await exercise(browser) } finally { await browser.close() }
})().catch(error => { console.error(error); process.exitCode = 1 })
