/**
 * Forgiving text search for short catalogue lists.
 *
 * A plain `includes` fails on exactly the things a person types at a shelf:
 * "3n1" for "3-N-1", "eye zyme" for "EyeZyme", "hylamega" for "Hyla-Mega",
 * "c stem" for "C-Stem Cell", "pumkin" for "Pumpkin", "salycilic" for
 * "Salicylic". This reads both sides as letters and digits only, and lets each
 * typed word be a little wrong.
 *
 * Rules, per typed word (every word must be found somewhere in the fields):
 *   1. it appears in the text with punctuation and spaces removed, or
 *   2. it is within a small edit distance of a word in the text, or of the
 *      start of one, so a typo still matches while the word is half typed.
 * How wrong a word may be grows with its length: none under 4 letters, one
 * slip from 4, two from 8. Swapped neighbours ("teh") count as one slip.
 * Digits are never fuzzy: "30" must not find "50".
 *
 * `searchScore` returns 0 for no match, 2 for an exact (rule 1 for every
 * word) match and 1 for a match that needed forgiveness, so a list can show
 * the exact ones first.
 */

/** Lowercase, accents and HTML entities folded, "&" read as "and". */
export function foldText(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#39;|&apos;/gi, ' ')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
}

const words = (folded: string): string[] => folded.split(/[^a-z0-9]+/).filter(Boolean)
const compact = (folded: string): string => folded.replace(/[^a-z0-9]+/g, '')

/** Edit distance with neighbour swaps, stopping early past `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev2: number[] = []
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1)
      }
      cur[j] = v
      if (v < rowMin) rowMin = v
    }
    if (rowMin > max) return max + 1
    prev2 = prev
    prev = cur
  }
  return prev[b.length]
}

function slack(word: string): number {
  if (/\d/.test(word)) return 0
  if (word.length >= 8) return 2
  if (word.length >= 4) return 1
  return 0
}

function fuzzyWord(typed: string, textWords: string[]): boolean {
  const allow = slack(typed)
  if (allow === 0) return false
  for (const w of textWords) {
    if (/\d/.test(w)) continue
    if (editDistance(typed, w, allow) <= allow) return true
    // Half-typed: compare with the start of a longer word.
    if (w.length > typed.length) {
      for (const len of [typed.length, typed.length + 1]) {
        if (len <= w.length && editDistance(typed, w.slice(0, len), allow) <= allow) return true
      }
    }
  }
  return false
}

/** 0 = no match, 1 = matched with forgiveness, 2 = exact. */
export function searchScore(query: string, fields: (string | null | undefined)[]): 0 | 1 | 2 {
  const q = foldText(query)
  const typed = words(q)
  if (typed.length === 0) return 2
  const text = foldText(fields.filter(Boolean).join(' '))
  const textCompact = compact(text)
  const textWords = words(text)

  // The whole query run together: "eye zyme" finds "EyeZyme", "3 n 1" finds "3-N-1".
  if (textCompact.includes(compact(q))) return 2

  let exact = true
  for (const t of typed) {
    if (textCompact.includes(t)) continue
    exact = false
    if (!fuzzyWord(t, textWords)) return 0
  }
  return exact ? 2 : 1
}
