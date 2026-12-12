/**
 * Telling whether a new material is really one the catalogue already has under a slightly different name.
 *
 * Two names are the same item when they only differ in spacing, capitals, punctuation, word order, plurals or how
 * a unit is written: "Cement 50kg", "cement 50 kg", "50 KG Cement" and "Cement (50kgs)" are one item, and so are
 * the units "bag", "Bags" and "sack". Names that are merely close ("Binding wire" and "Binding wire 1mm") are not
 * the same item, but they are shown as suggestions so the person can pick the existing one. A short name that is
 * part of a longer one ("nail" in "3\" General Purpose Nails") is always suggested, like a search.
 */

/** Ways of writing the same unit, inside a name ("50 kgs") or as the unit of measure ("Bags"). */
const unitWords: Readonly<Record<string, string>> = Object.freeze({
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg', kilogramme: 'kg', kilogrammes: 'kg',
  g: 'g', gm: 'g', gms: 'g', gram: 'g', grams: 'g', gramme: 'g',
  t: 't', ton: 't', tons: 't', tonne: 't', tonnes: 't', tonnage: 't',
  mm: 'mm', millimetre: 'mm', millimeter: 'mm', millimetres: 'mm', millimeters: 'mm',
  cm: 'cm', centimetre: 'cm', centimeter: 'cm', centimetres: 'cm', centimeters: 'cm',
  m: 'm', mtr: 'm', mtrs: 'm', metre: 'm', meter: 'm', metres: 'm', meters: 'm',
  ft: 'ft', foot: 'ft', feet: 'ft',
  in: 'in', inch: 'in', inches: 'in',
  l: 'l', lt: 'l', ltr: 'l', ltrs: 'l', litre: 'l', liter: 'l', litres: 'l', liters: 'l',
  pc: 'pc', pcs: 'pc', piece: 'pc', pieces: 'pc', no: 'pc', nos: 'pc', number: 'pc', unit: 'pc', units: 'pc', item: 'pc', items: 'pc',
  bag: 'bag', bags: 'bag', sack: 'bag', sacks: 'bag',
  roll: 'roll', rolls: 'roll', coil: 'roll', coils: 'roll',
  sheet: 'sheet', sheets: 'sheet',
  length: 'length', lengths: 'length',
  bundle: 'bundle', bundles: 'bundle',
  box: 'box', boxes: 'box', carton: 'box', cartons: 'box',
  packet: 'packet', packets: 'packet', pkt: 'packet', pkts: 'packet', pack: 'packet', packs: 'packet',
  tin: 'tin', tins: 'tin', can: 'tin', cans: 'tin',
  trip: 'trip', trips: 'trip', lorry: 'trip', lorries: 'trip', load: 'trip', loads: 'trip', tipper: 'trip',
  sqm: 'sqm', m2: 'sqm', cbm: 'cbm', m3: 'cbm',
})

/** Words that do not change which item it is. */
const fillerWords = new Set(['of', 'the', 'a', 'an', 'for', 'and', 'with', 'per'])

function singular(word: string): string {
  if (word.length > 3 && word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.length > 3 && word.endsWith('es') && /(ch|sh|x|ss)es$/.test(word)) return word.slice(0, -2)
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1)
  return word
}

function tokens(value: string): string[] {
  const text = value.toLowerCase()
    .replace(/(\d)\s*(?:"|''|”|″)/g, '$1 in ') // 3" nails → 3 in nails
    .replace(/(\d)\s*(?:'|’|′)/g, '$1 ft ') // 8' → 8 ft
    .replace(/&/g, ' and ')
    .replace(/(\d)[.,](\d)/g, '$1p$2') // keep 1.5 together while punctuation goes
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/(\d)p(\d)/g, '$1.$2')
  const words: string[] = []
  for (const raw of text.split(/\s+/).filter(Boolean)) {
    // "50kgs" and "12mm" split into number and unit, so they match "50 kg" and "12 mm".
    const parts = raw.match(/^(\d+(?:\.\d+)?)([a-z]+)$/)
    if (parts) words.push(parts[1]!, parts[2]!)
    else words.push(raw)
  }
  const out: string[] = []
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!
    if (fillerWords.has(word)) continue
    const unit = unitWords[word]
    // A number followed by a unit becomes one token: "50 kg" → "50kg".
    if (unit && out.length > 0 && /^\d+(?:\.\d+)?$/.test(out[out.length - 1]!)) {
      out[out.length - 1] = `${out[out.length - 1]}${unit}`
      continue
    }
    out.push(unit ?? singular(word))
  }
  return out
}

/** The name with everything that does not change the item taken away; equal keys mean the same item. */
export function materialNameKey(name: string): string {
  return [...new Set(tokens(name))].sort().join(' ')
}

/** The unit of measure, written one way: "Bags", "bag" and "sack" all become "bag". */
export function materialUnitKey(unit: string): string {
  const words = tokens(unit)
  return words.length === 1 ? words[0]! : words.join(' ')
}

/** Same item: the same name key and the same unit key. */
export function isSameMaterial(a: { name: string; unit: string }, b: { name: string; unit: string }): boolean {
  return materialNameKey(a.name) === materialNameKey(b.name) && materialUnitKey(a.unit) === materialUnitKey(b.unit)
}

function bigrams(value: string): Map<string, number> {
  const compact = value.replace(/\s+/g, ' ')
  const counts = new Map<string, number>()
  for (let index = 0; index < compact.length - 1; index += 1) {
    const pair = compact.slice(index, index + 2)
    counts.set(pair, (counts.get(pair) ?? 0) + 1)
  }
  return counts
}

/** How alike two names are, from 0 (nothing in common) to 1 (the same item name). */
export function nameSimilarity(a: string, b: string): number {
  const keyA = materialNameKey(a)
  const keyB = materialNameKey(b)
  if (!keyA || !keyB) return 0
  if (keyA === keyB) return 1
  // Shared words, and shared letter pairs (for spelling slips like "Cemment").
  const wordsA = new Set(keyA.split(' '))
  const wordsB = new Set(keyB.split(' '))
  const sharedWords = [...wordsA].filter(word => wordsB.has(word)).length
  const words = sharedWords / Math.max(wordsA.size, wordsB.size)
  const containsAll = sharedWords === Math.min(wordsA.size, wordsB.size) ? 0.15 : 0
  const pairsA = bigrams(keyA)
  const pairsB = bigrams(keyB)
  let shared = 0
  for (const [pair, count] of pairsA) shared += Math.min(count, pairsB.get(pair) ?? 0)
  const totalA = [...pairsA.values()].reduce((sum, count) => sum + count, 0)
  const totalB = [...pairsB.values()].reduce((sum, count) => sum + count, 0)
  const letters = totalA + totalB === 0 ? 0 : (2 * shared) / (totalA + totalB)
  return Math.min(0.99, Math.max(words + containsAll, letters))
}

/** Edits (insert, delete, change, swap two neighbours) between two short words; stops counting past 2. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2
  const rows: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2]![j - 2]! + 1)
      rows[i]![j] = best
    }
  }
  return rows[a.length]![b.length]!
}

/** A typed word found in a word of the name: the same word, its start, the same number, or one slip away. */
function wordFound(typed: string, word: string): boolean {
  if (typed === word) return true
  if (/^\d+(?:\.\d+)?$/.test(typed)) return word.startsWith(typed) && !/\d/.test(word.charAt(typed.length))
  if (typed.length >= 3 && word.startsWith(typed)) return true
  return typed.length >= 4 && word.length >= 4 && editDistance(typed, word) <= 1
}

/**
 * How well a name answers what was typed, as a search: when every typed word is found in the name ("nail" in
 * "3\" General Purpose Nails") it is always a match, however long the name is; names that cover more of what was
 * typed rank higher. Below 1, so a search never counts as the same item.
 */
export function searchScore(typed: string, name: string): number {
  const typedWords = [...new Set(materialNameKey(typed).split(' ').filter(Boolean))]
  const nameWords = [...new Set(materialNameKey(name).split(' ').filter(Boolean))]
  if (typedWords.length === 0 || nameWords.length === 0) return 0
  if (!typedWords.every(typedWord => nameWords.some(word => wordFound(typedWord, word)))) return 0
  return Math.min(0.95, 0.6 + 0.35 * (typedWords.length / Math.max(typedWords.length, nameWords.length)))
}

export interface MaterialMatch<T> {
  material: T
  /** 1 for the same item, lower for merely similar names. */
  score: number
  /** The same item (same name and unit once written the same way); adding it again would be a duplicate. */
  sameItem: boolean
  /** The same name in a different unit. */
  otherUnit: boolean
}

/** Catalogue materials that look like the one being added, closest first. */
export function similarMaterials<T extends { name: string; unit: string }>(
  name: string,
  unit: string,
  catalogue: readonly T[],
  { limit = 5, threshold = 0.5 }: { limit?: number; threshold?: number } = {},
): MaterialMatch<T>[] {
  if (materialNameKey(name).length < 2) return []
  const unitKey = unit.trim() ? materialUnitKey(unit) : null
  return catalogue
    .map(material => {
      const similarity = nameSimilarity(name, material.name)
      const sameName = similarity === 1
      const score = sameName ? 1 : Math.max(similarity, searchScore(name, material.name))
      const sameUnit = unitKey === null || materialUnitKey(material.unit) === unitKey
      return { material, score, sameItem: sameName && sameUnit && unitKey !== null, otherUnit: sameName && !sameUnit }
    })
    .filter(match => match.score >= threshold)
    .sort((a, b) => Number(b.sameItem) - Number(a.sameItem) || b.score - a.score || a.material.name.localeCompare(b.material.name))
    .slice(0, limit)
}
