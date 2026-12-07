/**
 * Scan to count, and the barcode reading it depends on. Run with:
 *   npx tsx scripts/scan-count.test.ts
 *
 * The failure modes are a shelf set to the wrong number, a resumed count that
 * comes back different from the one left behind, and a shipping label read as
 * a product barcode.
 */

import assert from 'node:assert/strict'
import {
  bumpLine,
  parseStoredSession,
  planSave,
  removeLine,
  saveNote,
  sessionStorageKey,
  setLineQty,
  tallyTotals,
  wholeQty,
  type TallyLine,
} from '../src/lib/scan-count'
import {
  barcodeVariants,
  baseProductName,
  findCounterpartWithBarcode,
  matchProductByBarcode,
  matchProductsByBarcode,
  normalizeBarcode,
  notProductBarcodeMessage,
  pickShelfMatch,
  readBarcode,
  resolveScan,
  splitHolders,
  type ScannableProduct,
} from '../src/types/barcode'

let passed = 0
let failed = 0

function test(name: string, fn: () => void) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${(err as Error).message.split('\n')[0]}`)
  }
}

console.log('\nnormalizeBarcode')

test('digits pass through', () => {
  assert.equal(normalizeBarcode('012345678905'), '012345678905')
})
test('spaces, tabs and a trailing return are taken out', () => {
  assert.equal(normalizeBarcode(' 0 12345 67890 5\t\r'), '012345678905')
})
test('hyphens are taken out', () => {
  assert.equal(normalizeBarcode('0-12345-67890-5'), '012345678905')
})
test('letters make it not a barcode, not the digits left over', () => {
  assert.equal(normalizeBarcode('X004NUSCIL'), null)
  assert.equal(normalizeBarcode('12345678A'), null)
})
test('empty and nullish are null', () => {
  assert.equal(normalizeBarcode(''), null)
  assert.equal(normalizeBarcode('  - '), null)
  assert.equal(normalizeBarcode(null), null)
  assert.equal(normalizeBarcode(undefined), null)
})
test('readBarcode keeps the reason', () => {
  assert.deepEqual(readBarcode('X004NUSCIL'), { kind: 'not_product', text: 'X004NUSCIL' })
  assert.deepEqual(readBarcode(' 0123-4567 '), { kind: 'code', code: '01234567' })
  assert.deepEqual(readBarcode('   '), { kind: 'empty' })
})
test('the message names what was read and has no em dash', () => {
  const m = notProductBarcodeMessage('X004NUSCIL')
  assert.ok(m.startsWith('Read X004NUSCIL.'))
  assert.ok(!m.includes('—'))
})
test('a lettered code has no variants and matches nothing', () => {
  assert.deepEqual(barcodeVariants('X004NUSCIL'), [])
  assert.equal(matchProductByBarcode('X004NUSCIL', [{ barcode: '00000004' }]), null)
})

console.log('\ntally')

const toner = { id: 1, name: 'Toner 120 ml' }
const serum = { id: 2, name: 'Serum 30 ml' }

test('each scan adds one and moves the product to the top', () => {
  let lines: TallyLine[] = []
  lines = bumpLine(lines, toner, 1)
  lines = bumpLine(lines, serum, 2)
  lines = bumpLine(lines, toner, 3)
  assert.deepEqual(
    lines.map((l) => [l.productId, l.qty]),
    [
      [1, 2],
      [2, 1],
    ]
  )
})
test('adding by hand takes a whole quantity', () => {
  const lines = bumpLine([], toner, 1, 3.7)
  assert.equal(lines[0].qty, 3)
  assert.equal(bumpLine([], toner, 1, -4)[0].qty, 0)
})
test('fixing a miscount stays whole and non-negative', () => {
  const lines = bumpLine([], toner, 1)
  assert.equal(setLineQty(lines, 1, 5)[0].qty, 5)
  assert.equal(setLineQty(lines, 1, -2)[0].qty, 0)
  assert.equal(wholeQty(Number.NaN), 0)
})
test('removing a line and totals', () => {
  let lines = bumpLine(bumpLine(bumpLine([], toner, 1), serum, 2), serum, 3)
  assert.deepEqual(tallyTotals(lines), { lines: 2, units: 3 })
  lines = removeLine(lines, 2)
  assert.deepEqual(tallyTotals(lines), { lines: 1, units: 1 })
})

console.log('\nplanSave')

const lines: TallyLine[] = [
  { productId: 1, name: 'Toner 120 ml', qty: 2, at: 2 },
  { productId: 2, name: 'Serum 30 ml', qty: 5, at: 1 },
]
const current = new Map([
  [1, 3],
  [2, 5],
  [3, 4],
  [4, 0],
  [5, 2.5],
])

test('a count sets the shelf: shelf 3, scanned 2, change -1', () => {
  const plan = planSave('count', lines, current, null)
  assert.deepEqual(
    plan.changes.map((c) => [c.productId, c.current, c.scanned, c.change]),
    [[1, 3, 2, -1]]
  )
  assert.deepEqual(plan.unchanged.map((c) => c.productId), [2])
  // The matching line still goes, as zero, so the summary can count it.
  assert.deepEqual(plan.rpcLines, [
    { product_id: 1, change: -1 },
    { product_id: 2, change: 0 },
  ])
})
test('a delivery adds what was scanned and drops zero lines', () => {
  const plan = planSave('delivery', [...lines, { productId: 3, name: 'Mask', qty: 0, at: 0 }], current, null)
  assert.deepEqual(plan.rpcLines, [
    { product_id: 1, change: 2 },
    { product_id: 2, change: 5 },
  ])
})
test('set to zero only touches the chosen scope, never a scanned product, never one already at zero', () => {
  const scope = [
    { id: 1, name: 'Toner 120 ml' },
    { id: 3, name: 'Mask 50 ml' },
    { id: 4, name: 'Cleanser' },
  ]
  const plan = planSave('count', lines, current, scope)
  assert.deepEqual(
    plan.changes.filter((c) => c.zeroed).map((c) => [c.productId, c.change]),
    [[3, -4]]
  )
})
test('zero scope is ignored for a delivery', () => {
  const plan = planSave('delivery', lines, current, [{ id: 3, name: 'Mask 50 ml' }])
  assert.equal(plan.changes.some((c) => c.zeroed), false)
})
test('a fractional shelf is set to exactly what was scanned', () => {
  const plan = planSave('count', [{ productId: 5, name: 'Odd', qty: 2, at: 0 }], current, null)
  assert.equal(plan.changes[0].change, -0.5)
  assert.equal(plan.changes[0].current + plan.changes[0].change, 2)
})
test('the note says which kind of save it was', () => {
  assert.equal(saveNote('count', '2026-12-06'), 'Scan count 2026-12-06')
  assert.equal(saveNote('delivery', '2026-12-06'), 'Delivery scan 2026-12-06')
})

console.log('\nresume')

test('a stored session comes back the same', () => {
  const raw = JSON.stringify({ v: 1, purpose: 'count', startedAt: 10, lines })
  assert.deepEqual(parseStoredSession(raw, 'count')?.lines, lines)
})
test('the wrong purpose, junk, or an empty tally is no session', () => {
  const raw = JSON.stringify({ v: 1, purpose: 'count', startedAt: 10, lines })
  assert.equal(parseStoredSession(raw, 'delivery'), null)
  assert.equal(parseStoredSession('{not json', 'count'), null)
  assert.equal(parseStoredSession(null, 'count'), null)
  assert.equal(parseStoredSession(JSON.stringify({ v: 1, purpose: 'count', lines: [] }), 'count'), null)
})
test('a tampered line is cleaned, a duplicate product dropped', () => {
  const raw = JSON.stringify({
    v: 1,
    purpose: 'count',
    startedAt: 0,
    lines: [
      { productId: 1, name: 'Toner', qty: 2.9, at: 1 },
      { productId: 1, name: 'Toner again', qty: 7, at: 2 },
      { productId: -3, name: 'Bad', qty: 1, at: 3 },
    ],
  })
  assert.deepEqual(
    parseStoredSession(raw, 'count')?.lines.map((l) => [l.productId, l.qty]),
    [[1, 2]]
  )
})
test('the key is per user and per purpose', () => {
  assert.notEqual(sessionStorageKey('a', 'count'), sessionStorageKey('b', 'count'))
  assert.notEqual(sessionStorageKey('a', 'count'), sessionStorageKey('a', 'delivery'))
})

console.log('\none code, two shelves (097)')

const retailToner = { id: 10, name: 'Toner', barcode: '0712345678901', is_retail: true }
const backBarToner = { id: 11, name: 'Toner (back bar)', barcode: '712345678901', is_retail: false }
const twinSerum = { id: 12, name: 'Serum', barcode: '0098765432109', is_retail: true }
const shelf = [twinSerum, backBarToner, retailToner]

test('a code on both sides matches both rows, in any padding', () => {
  assert.deepEqual(
    matchProductsByBarcode('0712345678901', shelf).map((p) => p.id),
    [11, 10]
  )
})
test('two matches and no preference asks, naming each side', () => {
  const m = pickShelfMatch(matchProductsByBarcode('712345678901', shelf))
  assert.equal(m.kind, 'choose')
  if (m.kind === 'choose') {
    assert.equal(m.retail.id, 10)
    assert.equal(m.backbar.id, 11)
  }
})
test('a remembered side or the filter picks without asking', () => {
  const matches = matchProductsByBarcode('712345678901', shelf)
  assert.deepEqual(pickShelfMatch(matches, 'backbar'), { kind: 'one', product: backBarToner })
  assert.deepEqual(pickShelfMatch(matches, 'retail'), { kind: 'one', product: retailToner })
})
test('one match counts straight away, whatever the preference', () => {
  assert.deepEqual(pickShelfMatch(matchProductsByBarcode('0098765432109', shelf), 'backbar'), {
    kind: 'one',
    product: twinSerum,
  })
  assert.deepEqual(pickShelfMatch([]), { kind: 'none' })
})
test('only the retail row on screen (Retail filter) is one match, no question', () => {
  assert.equal(pickShelfMatch(matchProductsByBarcode('712345678901', [retailToner, twinSerum])).kind, 'one')
})

test('the till resolves a shared code to the retail row, even listed second', () => {
  const base: Omit<ScannableProduct, 'id' | 'name' | 'is_retail'> = {
    barcode: '0712345678901',
    sku: null,
    price_cents: 4200,
    stock_qty: 3,
    unit: 'each',
    is_active: true,
    external_url: null,
  }
  const r = resolveScan('712345678901', [
    { ...base, id: 11, name: 'Toner (back bar)', is_retail: false },
    { ...base, id: 10, name: 'Toner', is_retail: true },
  ])
  assert.equal(r.kind, 'match')
  if (r.kind === 'match') assert.equal(r.product.id, 10)
})

test('assigning: a holder on the other side shares, one on the same side blocks', () => {
  const holders = [{ id: 11, name: 'Toner (back bar)', is_retail: false }]
  assert.deepEqual(splitHolders(holders, { id: 10, is_retail: true }), {
    blocking: null,
    sharing: holders[0],
  })
  assert.deepEqual(splitHolders(holders, { id: 20, is_retail: false }), {
    blocking: holders[0],
    sharing: null,
  })
  assert.deepEqual(splitHolders(holders, { id: 11, is_retail: false }), { blocking: null, sharing: null })
})

test('the base name drops a trailing (back bar), any case and spacing', () => {
  assert.equal(baseProductName('Toner (back bar)'), 'toner')
  assert.equal(baseProductName('Toner  (Back Bar) '), 'toner')
  assert.equal(baseProductName('Toner (back-bar)'), 'toner')
  assert.equal(baseProductName('Back Bar Cleanser'), 'back bar cleanser')
})
test('the twin with a barcode is offered only to a product without one', () => {
  const newBackBar = { id: 30, name: 'Serum (back bar)', is_retail: false, barcode: null }
  assert.equal(findCounterpartWithBarcode(newBackBar, shelf)?.id, 12)
  assert.equal(findCounterpartWithBarcode({ ...newBackBar, barcode: '0098765432109' }, shelf), null)
  // Same side is not a twin.
  assert.equal(findCounterpartWithBarcode({ id: 31, name: 'Serum', is_retail: true, barcode: null }, shelf), null)
  // The other direction: a retail row finds its back-bar twin.
  assert.equal(
    findCounterpartWithBarcode({ id: 32, name: 'TONER', is_retail: true, barcode: null }, [backBarToner])?.id,
    11
  )
})

console.log(`\n${passed} passed, ${failed} failed\n`)
if (failed > 0) process.exit(1)
