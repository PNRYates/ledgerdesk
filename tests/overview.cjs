// After building web: node tests/editor-retries.cjs --overview [--baseline]
// The existing editor harness routes even the built assets through in-process ASGI.
const assert = require('node:assert/strict')

module.exports = async ({ page, origin, snapshot, dialog, button, writes, baseline }) => {
  await page.clock.setFixedTime(new Date('2026-05-30T02:00:00Z'))
  await page.setViewportSize({width: 1500, height: 1000})
  const spending = page.locator('section').filter({hasText: 'Spending by category'})
  const title = spending.locator('p').first()
  const empty = spending.getByText('No spending in this period.', {exact: true})
  const tile = label => page.getByText(label, {exact: true}).locator('..')
  const totals = (period, amount) => spending.getByText(
    `${period} · $${amount} total (excluding resale and equipment)`, {exact: true}).waitFor()
  const open = async () => {
    await page.goto(origin + '/')
    await spending.waitFor()
  }
  const get = path => page.evaluate(async path => (await fetch('/api/' + path)).json(), path)
  const balanced = async () => {
    const book = await snapshot()
    for (const [tx] of book.transactions) {
      const splits = book.splits.filter(row => row[1] === tx)
      assert.ok(splits.length >= 2 && splits.every(s => s[8] === 100))
      assert.equal(splits.reduce((sum, s) => sum + s[7], 0), 0, tx)
    }
    return book
  }
  const toggle = async who => {
    await page.getByText('Lunch purchase', {exact: true}).click()
    await button(who).click()
    await button('Save').click()
    await dialog.waitFor({state: 'detached'})
    assert.equal(writes.at(-1).method, 'PUT')
    assert.equal(writes.at(-1).status, 200)
    return balanced()
  }
  const before = await balanced()
  await open()
  const ov = await get('overview')
  const last = ov.netWorthSeries.at(-1)
  const reg = await get('register/' + ov.receivableAccount)
  assert.equal(last.date, ov.today)
  assert.equal(last.netWorth, 1261.09)
  assert.equal(reg.account.balance, 7)
  assert.equal(await tile('Outstanding').getAttribute('href'), '/accounts/owed')
  assert.equal(await spending.locator('li').count(), 1)
  assert.match(await spending.locator('li').innerText(), /Food\s*\$20\.00\s*100%/)
  console.log('Rendered:', await title.innerText(), '| Food $20.00;',
    'net worth', ov.tiles.netWorth, 'vs chart', last.netWorth,
    '| reimbursable', ov.tiles.owedToYou, 'vs linked balance', reg.account.balance,
    '| cash', ov.tiles.cash, 'offset', ov.tiles.offset, 'interest', ov.tiles.offsetInterest,
    'loan', ov.tiles.loan, 'gear', ov.tiles.equipment)
  await totals('Last 30 days', baseline ? '200.00' : '20.00')
  assert.equal(ov.tiles.netWorth, baseline ? 2260.09 : 1261.09)
  assert.equal(ov.tiles.owedToYou, baseline ? 43 : 7)
  const worth = page.locator('a[href="/reports?tab=balance"]')
  assert.match(await worth.innerText(), baseline ? /\$2,260/ : /\$1,261/)
  const plot = page.getByRole('img', {name: 'Net worth over time'}).locator('rect')
  await plot.hover({position: {x: (await plot.boundingBox()).width - 2, y: 10}})
  await page.locator('section').filter({has: plot}).getByText('$1,261.09', {exact: true}).waitFor()
  if (!baseline) {
    assert.match(await worth.innerText(), /\$270 in 30 days/)
    assert.match(await tile('Available cash').innerText(), /\$1,183\.09/)
    assert.match(await tile('Outstanding').innerText(), /\$7\.00/)
    await worth.click()
    await page.getByRole('row').filter({hasText: 'Net worth'}).getByText('$1,261.09', {exact: true}).waitFor()
    await open()
    await tile('Outstanding').click()
    await page.getByRole('heading', {name: 'Reimbursements'}).waitFor()
    await page.getByText('Balance', {exact: true}).locator('..').getByText('$7.00', {exact: true}).waitFor()
    await open()
    await spending.getByRole('button', {name: /Food/}).click()
    await page.waitForURL('**/reports?tab=spending&period=30d&focus=food')
    await spending.getByText(/\$200\.00 total/).waitFor()
    for (const name of ['Lunch', 'Marketplace Trading', 'Personal Equipment']) await button(name).waitFor()
    console.log('PASS: today’s snapshot, linked register and complete category report')
    await open()
  }
  assert.deepEqual(await snapshot(), before)
  const moved = await toggle('Reimbursable')
  await empty.waitFor()
  await totals('Last 30 days', baseline ? '180.00' : '0.00')
  assert.match(await tile('Outstanding').innerText(), baseline ? /\$63\.00/ : /\$27\.00/)
  assert.equal(moved.splits.find(s => s[0] === 'Lunch purchase-1')[2], 'owed')
  console.log('After payer switch:', await title.innerText(), '|', await empty.innerText())
  await open()
  await empty.waitFor()
  const restored = await toggle('Me')
  await totals('Last 30 days', baseline ? '200.00' : '20.00')
  assert.deepEqual(restored.splits.sort(), before.splits.sort())
  assert.deepEqual(restored.transactions, before.transactions)
  assert.deepEqual(restored.slots, before.slots)
  assert.equal(writes.length, 2)
  console.log('PASS: all transactions balanced, exact payer round trip after page reload')
  const period = spending.getByRole('combobox')
  await period.selectOption('last')
  await totals('Last month', '5.25')
  if (baseline) {
    await empty.waitFor()
    console.log('Baseline direct root:', await title.innerText(), '|', await empty.innerText())
    await period.selectOption('all')
    await spending.getByText(/\$208\.91 total/).waitFor()
    assert.match(await spending.innerText(), /Food\s*\$20\.00\s*63%/)
    console.log('Baseline top eight: Food shown as 63% vs 48% of all positive categories')
    return
  }
  await spending.getByRole('button', {name: /Expenses \(direct\)/}).click()
  await page.waitForURL('**/accounts/expense?period=last')
  await page.getByRole('row').filter({hasText: 'Direct expense'}).waitFor()
  assert.equal(await page.getByRole('row').filter({hasText: 'Lunch purchase'}).count(), 0)
  await open()
  await period.selectOption('3m')
  await totals('3 months', '12.91')
  assert.match(await spending.innerText(), /Health\s*refunded\s*−\$12\.34/)
  assert.match(await spending.innerText(), /Expenses \(direct\)\s*\$5\.25\s*21%/)
  assert.match(await spending.innerText(), /Food\s*\$20\.00\s*79%/)
  await period.selectOption('all')
  await spending.getByText(/\$28\.91 total.*Top 8/).waitFor()
  assert.equal(await spending.locator('li').count(), 8)
  assert.match(await spending.innerText(), /Food\s*\$20\.00\s*48%/)
  assert.equal(writes.length, 2)
  console.log('PASS: direct root drill-down, signed refund, period changes and top-eight shares')

  // A chart's previous SVG width must not push the amounts offscreen on rotation.
  for (const width of [844, 390]) {
    await page.setViewportSize({width, height: 900})
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth)
    const card = await spending.boundingBox()
    assert.ok(card.x + card.width <= width)
  }
  console.log('PASS: phone rotation keeps the spending card inside the viewport')
}
