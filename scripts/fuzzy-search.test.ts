import assert from 'node:assert/strict'
import { searchScore, editDistance } from '../src/lib/fuzzy-search'

let passed = 0
let failed = 0
function test(name: string, fn: () => void) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`  FAIL  ${name}\n        ${(e as Error).message}`)
  }
}
const hit = (q: string, ...fields: string[]) => searchScore(q, fields)

console.log('\nForgiving search')
test('plain substring is exact', () => assert.equal(hit('pumpkin', 'Pumpkin E Serum 10 ml'), 2))
test('hyphens and symbols are ignored', () => {
  assert.equal(hit('3n1', 'Peptide 3-N-1 Eye Cream'), 2)
  assert.equal(hit('3 n 1', 'Peptide 3-N-1 Eye Cream'), 2)
  assert.equal(hit('c stem', 'C-Stem Cell'), 2)
  assert.equal(hit('a renew', '"A" Renew + 10 ml'), 2)
  assert.equal(hit('eye zyme', 'Moisture Eye-Zyme'), 2)
  assert.equal(hit('eyezyme', 'Moisture Eye-Zyme'), 2)
  assert.equal(hit('hyla mega', 'HylaMega Silk 15 ml'), 2)
})
test('& and its HTML entity read as and', () => {
  assert.equal(hit('eye and lip', 'Eye &amp; Lip Renew Serum'), 2)
  assert.equal(hit('eye & lip', 'Eye &amp; Lip Renew Serum'), 2)
  assert.equal(hit('eye lip', 'Eye &amp; Lip Renew Serum'), 2)
})
test('misspellings match with forgiveness', () => {
  assert.equal(hit('pumkin', 'Pumpkin E Serum'), 1)
  assert.equal(hit('salycilic', 'Salicylic "A" Serum'), 1)
  assert.equal(hit('mandleic', 'Mandelic Clear Complex'), 1)
  assert.equal(hit('resveritrol', 'Resveratrol B3 Gel'), 1)
  assert.equal(hit('brightning', 'Brightening Scrub'), 1)
})
test('a typo still matches while half typed', () => {
  assert.equal(hit('salyc', 'Salicylic "A" Serum'), 1)
  assert.equal(hit('pumk', 'Pumpkin Tonic'), 1)
})
test('word order does not matter and every word must be found', () => {
  assert.equal(hit('serum pumpkin', 'Pumpkin E Serum'), 2)
  assert.equal(hit('pumpkin cleanse', 'Pumpkin E Serum'), 0)
})
test('other fields count: brand, line, SKU', () => {
  assert.equal(hit('acne remedies', 'Blemish Serum', 'Rhonda Allison', 'Acne Remedies'), 2)
  assert.equal(hit('ra-blemish', 'Blemish Serum', 'RA-BLEMISHSERUM'), 2)
})
test('digits are never fuzzy', () => {
  assert.equal(hit('30 ml', 'Pumpkin Tonic 50 ml'), 0)
  assert.equal(hit('120', 'Green Tea Tonic 120 ml'), 2)
})
test('short words are not fuzzy, unrelated words do not match', () => {
  assert.equal(hit('gel', 'Vita E Milk'), 0)
  assert.equal(hit('tonic', 'Pumpkin E Serum'), 0)
  assert.equal(hit('serum', 'Spiced Pumpkin Cream'), 0)
})
test('edit distance counts a swap as one', () => {
  assert.equal(editDistance('teh', 'the', 1), 1)
  assert.equal(editDistance('abc', 'xyz', 1), 2)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
