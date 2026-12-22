// From the project root after building web: node tests/editor-retries.cjs --payer
// Add --baseline against an unmodified build to reproduce the destructive round trip.
const assert = require('node:assert/strict')

module.exports = async ({ page, origin, send, snapshot, dialog, button, writes, baseline }) => {
  await send({ payer: true })
  const guesses = []
  page.on('request', r => { if (r.url().includes('category-guess')) guesses.push(r.url()) })
  const open = async tx => {
    await page.goto(origin + '/accounts/bank') // no React state survives a save/reopen
    await page.locator(`td[title="IMPORT-${tx}"]`).click()
    await button('Duplicate').waitFor()
  }
  const switchTo = who => button(who).click()
  const save = async () => {
    await button('Save').click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(writes.at(-1).status, 200)
    return snapshot()
  }
  const original = await snapshot()
  const mixed = book => book.splits.filter(s => s[1] === 'mixed').sort()
  const summarise = book => mixed(book).map(s => [s[0], s[2], s[3], s[5], s[6]])
  const reimbursable = 'Reimbursable'
  await open('mixed')
  await switchTo(reimbursable)
  await switchTo('Me')
  const local = await dialog.getByPlaceholder('Memo').evaluateAll(nodes => nodes.map(n => n.value))
  if (baseline) {
    assert.equal(local[2], 'part not')
    console.log('Reproduced unsaved toggle truncating memo:', JSON.stringify(local))
  } else {
    assert.deepEqual(local, mixed(original).map(s => s[3]))
    assert.equal(guesses.length, 0)
  }
  await button('Cancel').click()
  await open('mixed')
  await switchTo(reimbursable)
  const during = await save()
  assert.deepEqual(mixed(during).map(s => s[2]), ['bank','owed','owed','owed','owed','b','owed'])
  await open('mixed')
  await switchTo('Me')
  const after = await save()
  if (baseline) {
    console.log('Before:', JSON.stringify(summarise(original)))
    console.log('After:', JSON.stringify(summarise(after)))
    assert.deepEqual(mixed(after).slice(1,5).map(s => s[2]), Array(4).fill('expense'))
    assert.equal(mixed(after)[2][5], 'n')
    assert.equal(mixed(after)[2][6], null)
    assert.ok(guesses.length)
    console.log('Reproduced loss: four debit splits collapsed to unrelated history, cleared/reconciled metadata lost')
    return
  }
  for (const i of [0,4,5,6]) assert.deepEqual(mixed(during)[i], mixed(original)[i])
  for (const i of [1,2,3]) assert.equal(mixed(during)[i][5], 'n')
  assert.deepEqual(after.splits.sort(), original.splits.sort())
  assert.deepEqual(after.slots.sort(), original.slots.sort())
  assert.deepEqual(after.transactions, original.transactions)
  console.log('PASS: exact split/slot round trip after reload: same names, amounts, repeated account, memos, bank, partial refund, repayment and existing receivable, reconciliation dates')

  await open('simple')
  await switchTo(reimbursable)
  await save()
  await open('simple')
  await switchTo('Me')
  assert.deepEqual((await save()).splits.sort(), original.splits)
  console.log('PASS: two-line purchase, empty memo, save/reopen/restore')

  for (const tx of ['refund', 'repay']) {
    await open(tx)
    assert.equal(await button(reimbursable).count(), 0)
    await button('Cancel').click()
  }
  await open('unknown')
  await switchTo('Me')
  await dialog.getByText(/Pick what/).waitFor()
  await switchTo(reimbursable)
  assert.deepEqual((await save()).splits.sort(), original.splits)
  await open('unknown')
  await switchTo('Me')
  const pickers = dialog.getByRole('combobox')
  const pick = async (index, q) => {
    await pickers.nth(index).fill(q)
    await dialog.getByRole('option').first().click()
  }
  assert.equal(await pickers.nth(1).inputValue(), '')
  assert.equal(await pickers.nth(2).inputValue(), '')
  assert.equal(await button('Save').isDisabled(), true)
  await pick(1, 'Home Supplies')
  assert.equal(await button('Save').isDisabled(), true)
  await pick(2, 'Away Supplies')
  const imported = (await save()).splits.filter(s => s[1] === 'unknown').sort()
  assert.deepEqual(imported.map(s => [s[2], s[3]]), [['bank', ''], ['a', 'invoice'], ['b', 'reimbursable by client; paid in part']])
  console.log('PASS: refunds and repayments excluded, imported allocations require explicit picks')

  await open('mixed')
  await button('Duplicate').click()
  await button('Duplicate').waitFor({ state: 'detached' })
  await dialog.getByPlaceholder('e.g. Woolworths').fill('Copy for payer test')
  await switchTo(reimbursable)
  await save()
  const created = writes.at(-1)
  assert.equal(created.method, 'POST')
  assert.ok(created.result.splits.every(s => s.reconcile === 'n'))
  await page.goto(origin + '/accounts/bank')
  await button('+ New').click()
  await dialog.getByPlaceholder('e.g. Woolworths').fill('Copy for')
  await dialog.getByText('Copy for payer test', { exact: true }).click()
  await switchTo('Me')
  assert.deepEqual(await dialog.getByPlaceholder('Memo').evaluateAll(nodes => nodes.map(n => n.value)),
                   mixed(original).map(s => s[3]))
  await button('Cancel').click()
  await page.getByRole('table').getByText('Copy for payer test', { exact: true }).click()
  await dialog.getByPlaceholder('Memo').nth(1).fill('new details; reimbursable by client')
  await save()
  await page.goto(origin + '/accounts/bank')
  await page.getByRole('table').getByText('Copy for payer test', { exact: true }).click()
  await switchTo('Me')
  const final = await save()
  const copy = final.splits.filter(s => s[1] === created.result.guid)
  assert.deepEqual(copy.map(s => s[2]), mixed(original).map(s => s[2]))
  assert.equal(copy[1][3], 'new details')
  assert.ok(copy.every(s => s[5] === 'n' && s[6] === null))
  assert.deepEqual(mixed(final), mixed(original))
  assert.equal(guesses.length, 0)
  console.log('PASS: Duplicate and quickfill keep allocations, no copied reconciliation, manual memo edit survives reload, no category guesses')
}
