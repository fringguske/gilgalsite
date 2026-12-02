import {
  historyImportRowSchema, historyIssue, historyQuantityKeys, todayInKenya, withoutTranscriberPhrase, type HistoryImportRow, type ReceiptType,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'
import { readXlsx, type Sheet, type SheetCell } from './xlsxReader'

/**
 * Turns a paper-register spreadsheet into history records. It understands the
 * Gilgal register headings (Building, Record date, Movement type, Quantity, Net
 * weight, LENGTH, DELIVERY NO…) and the app's own CSV template.
 */

type Field =
  | 'building' | 'date' | 'material' | 'vehicle' | 'netWeight' | 'litres' | 'length' | 'category' | 'unit'
  | 'ordered' | 'received' | 'used' | 'transferredIn' | 'transferredOut' | 'paid' | 'supplier' | 'reference'
  | 'deliveryNo' | 'receiptType' | 'receiptFile' | 'notes' | 'quantity' | 'movement' | 'fromTo'
  | 'sourceImage' | 'sourceEntry' | 'person' | 'reviewStatus' | 'reviewNotes' | 'ignore'

const headerAliases: Record<string, Field> = {
  building: 'building', site: 'building', project: 'building', destination: 'building', location: 'building',
  'record date': 'date', date: 'date', material: 'material', item: 'material',
  'vehicle number': 'vehicle', vehicle: 'vehicle', 'vehicle no': 'vehicle',
  'net weight': 'netWeight', litres: 'litres', liters: 'litres', length: 'length', size: 'length', category: 'category',
  unit: 'unit', units: 'unit', ordered: 'ordered', received: 'received', used: 'used',
  'transferred in': 'transferredIn', transferred_in: 'transferredIn', 'transferred out': 'transferredOut', transferred_out: 'transferredOut',
  'paid kes': 'paid', paid: 'paid', 'amount paid': 'paid', supplier: 'supplier',
  'order receipt ref': 'reference', reference: 'reference', 'order or receipt no': 'reference', 'receipt no': 'reference',
  'delivery no': 'deliveryNo', 'delivery note': 'deliveryNo', 'receipt type': 'receiptType', 'receipt filename': 'receiptFile',
  'notes work area': 'notes', notes: 'notes', note: 'notes', quantity: 'quantity', qty: 'quantity',
  'movement type': 'movement', movement: 'movement', 'from to': 'fromTo', from_to: 'fromTo',
  'source image': 'sourceImage', 'entry in image': 'sourceEntry', 'person reference': 'person', person: 'person',
  'review status': 'reviewStatus', 'needs review': 'reviewStatus', needs_review: 'reviewStatus',
  'review notes': 'reviewNotes', 'review note': 'reviewNotes', review_note: 'reviewNotes',
  'empty weight': 'ignore', 'gross weight': 'ignore',
}

export type Movement = 'Received' | 'Used' | 'Transfer' | 'TransferOut' | 'TransferIn' | 'Ordered' | 'Payment' | 'Other' | 'Unknown'

/** One spreadsheet row, read but not yet assigned to a building. */
export interface ParsedRow {
  sheetRow: number
  place: string
  movement: Movement
  date: string | null
  material: string | null
  quantity: string | null
  unit: string | null
  direct: Partial<Record<(typeof historyQuantityKeys)[number], string>>
  paid: string | null
  fromTo: string | null
  supplier: string | null
  reference: string | null
  receiptType: ReceiptType | null
  vehicle: string | null
  person: string | null
  notes: string[]
  review: string[]
  sourceRef: string
}

export interface SkippedRow { sheetRow: number; reason: string; summary: string }
export interface PlaceSummary { key: string; label: string; rows: number }
export type PlaceTarget = number | 'outside'

export interface ParsedSheet {
  sheetName: string
  rows: ParsedRow[]
  skipped: SkippedRow[]
  places: PlaceSummary[]
  hasBuildingColumn: boolean
  ignoredColumns: string[]
}

export interface ImportPlan {
  rows: (HistoryImportRow & { sheetRow: number })[]
  skipped: SkippedRow[]
}

const unitPattern = String.raw`(bags?|pcs|pieces?|pce|tonnes?|tons?|t|ft|feet|foot|rolls?|litres?|liters?|ltrs?|l|trips?|kgs?|packets?|packages?|dozens?|box(?:es)?|sheets?|lengths?|m)`
const amountWithUnit = new RegExp(String.raw`(\d+(?:[.,]\d+)?)\s*${unitPattern}(?![a-z])`, 'gi')
const months: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
}

function text(cell: SheetCell | undefined): string {
  if (cell === null || cell === undefined || typeof cell === 'boolean') return ''
  return String(cell).replace(/\s+/g, ' ').trim()
}

export function normalizePlace(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function compact(value: string) { return value.toLowerCase().replace(/[^a-z0-9]/g, '') }

function decimalText(value: number, scale: number) {
  return Number(value.toFixed(scale)).toString()
}

function plainNumber(cell: SheetCell | undefined, scale = 3): string | null {
  if (typeof cell === 'number') return cell >= 0 ? decimalText(cell, scale) : null
  const value = text(cell).replace(/,/g, '')
  return /^\d+(?:\.\d+)?$/.test(value) ? decimalText(Number(value), scale) : null
}

/** Reads "230 bags" as 230 bags, "9 X 9 – 700 feet" as 700 ft, "16.36 tonnes" as 16.36 tonnes and 15.78 as 15.78. */
function amount(cell: SheetCell | undefined): { quantity: string; unit: string | null } | null {
  const number = plainNumber(cell)
  if (number !== null) return { quantity: number, unit: null }
  const matches = [...text(cell).matchAll(amountWithUnit)]
  const last = matches.at(-1)
  if (!last) return null
  return { quantity: decimalText(Number(last[1]!.replace(',', '.')), 3), unit: unitName(last[2]!) }
}

function unitName(raw: string): string {
  const unit = raw.toLowerCase()
  if (/^bags?$/.test(unit)) return 'bags'
  if (/^(pcs|pieces?|pce)$/.test(unit)) return 'pcs'
  if (/^(tonnes?|tons?|t)$/.test(unit)) return 'tonnes'
  if (/^(ft|feet|foot)$/.test(unit)) return 'ft'
  if (/^rolls?$/.test(unit)) return 'rolls'
  if (/^(litres?|liters?|ltrs?|l)$/.test(unit)) return 'litres'
  if (/^trips?$/.test(unit)) return 'trips'
  if (/^kgs?$/.test(unit)) return 'kg'
  if (/^packets?$/.test(unit)) return 'packets'
  if (/^packages?$/.test(unit)) return 'packages'
  if (/^dozens?$/.test(unit)) return 'dozens'
  if (/^box(es)?$/.test(unit)) return 'boxes'
  if (/^sheets?$/.test(unit)) return 'sheets'
  if (/^lengths?$/.test(unit)) return 'lengths'
  return unit
}

/** "delivery note", "Invoice", "Cash sale receipt" and similar words from the register's receipt columns. */
function receiptKind(...values: string[]): ReceiptType | null {
  for (const value of values.map(item => item.toLowerCase())) {
    if (/invoice/.test(value)) return 'Invoice receipt'
    if (/sales?\b|cash sale/.test(value)) return 'Sales receipt'
    if (/delivery/.test(value)) return 'Delivery note'
  }
  return null
}

function movementOf(value: string): Movement | null {
  const word = value.toLowerCase().replace(/[^a-z ]/g, '').trim()
  if (!word) return null
  if (/^(received|receive|receipt|delivery|delivered|in)$/.test(word)) return 'Received'
  if (/^(used|use|consumed|consumption|usage)$/.test(word)) return 'Used'
  if (/^(transfer|transferred|taken|moved)$/.test(word)) return 'Transfer'
  if (/^(transfer out|transferred out|taken out|sent)$/.test(word)) return 'TransferOut'
  if (/^(transfer in|transferred in|brought in)$/.test(word)) return 'TransferIn'
  if (/^(ordered|order)$/.test(word)) return 'Ordered'
  if (/^(payment|paid|pay)$/.test(word)) return 'Payment'
  if (/^(other|note|activity)$/.test(word)) return 'Other'
  return null
}

function pad(value: number) { return String(value).padStart(2, '0') }

function validDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Reads dates written many ways. A year that is not four digits is reported and filled from the rest of the sheet. */
function readDate(cell: SheetCell | undefined, usualYear: number | null): { date: string | null; note?: string; year?: number } {
  const value = text(cell)
  if (!value) return { date: null }
  let match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (match) return { date: `${match[1]}-${match[2]}-${match[3]}`, year: Number(match[1]) }
  match = /^(\d{1,2})(?:st|nd|rd|th)?[\s./-]+(\d{1,2}|[a-z]+)[\s./,-]+(\d{2,4})$/i.exec(value)
  if (!match) return { date: null, note: `Date written as "${value}" could not be read` }
  const day = Number(match[1])
  const month = /^\d+$/.test(match[2]!) ? Number(match[2]) : months[match[2]!.toLowerCase()]
  let year = Number(match[3])
  let note: string | undefined
  if (match[3]!.length !== 4) {
    if (match[3]!.length === 2) year = 2000 + year
    else if (usualYear) { note = `Year written as "${match[3]}"; read as ${usualYear}`; year = usualYear }
    else return { date: null, note: `Year written as "${match[3]}" could not be read` }
  }
  if (!month || !validDate(year, month, day)) return { date: null, note: `Date written as "${value}" could not be read` }
  const date = `${year}-${pad(month)}-${pad(day)}`
  if (date > todayInKenya()) return { date: null, note: `Date written as "${value}" is in the future` }
  return { date, note, year }
}

/** Writes "TIMBER 3 X 2" as "Timber 3 x 2" and "SIKA BAR(WATER BAR)" as "Sika bar (water bar)"; D-bars stay "D12". */
export function tidyMaterial(raw: string, category = ''): string {
  let name = raw.replace(/\s+/g, ' ').trim()
  if (name === name.toUpperCase() && /[A-Z]{3}/.test(name)) name = name.toLowerCase()
  name = name.replace(/\s*\(\s*/g, ' (').replace(/\s*\)/g, ')').replace(/(\d)\s*[x×]\s*(\d)/gi, '$1 x $2')
  name = name.charAt(0).toUpperCase() + name.slice(1)
  name = name.replace(/\bd(\d{1,2})\b/gi, 'D$1')
  const extra = category.trim().toLowerCase()
  if (extra && !name.toLowerCase().includes(extra)) name = `${name} (${extra})`
  return name.slice(0, 150)
}

function tidyPlace(raw: string) {
  const value = raw.replace(/\s+/g, ' ').trim()
  return value === value.toLowerCase() || value === value.toUpperCase()
    ? value.replace(/\b[a-z]/gi, letter => letter.toUpperCase()).replace(/\b(Hq|Snep)\b/gi, word => word.toUpperCase())
    : value
}

function findHeader(rows: SheetCell[][]) {
  for (let index = 0; index < Math.min(rows.length, 12); index++) {
    const fields = (rows[index] ?? []).map(cell => headerAliases[text(cell).toLowerCase().replace(/[^a-z0-9_]+/g, ' ').trim()])
    if (fields.filter(field => field && field !== 'ignore').length >= 3 && fields.includes('material')) return { index, fields }
  }
  return null
}

/** Picks the sheet that holds the register rather than instructions or notes. */
export function pickSheet(sheets: Sheet[]): Sheet {
  const named = sheets.find(sheet => /^records?$/i.test(sheet.name.trim()) && findHeader(sheet.rows))
  const sheet = named ?? sheets.find(item => findHeader(item.rows))
  if (!sheet) throw new Error('No sheet has a header row with Material and Date columns. Use the register layout or the blank template.')
  return sheet
}

export async function readSpreadsheetFile(file: File): Promise<Sheet> {
  if (file.size > 8 * 1024 * 1024) throw new Error('Choose a file smaller than 8 MB.')
  if (/\.xlsx$/i.test(file.name) || file.type.includes('spreadsheetml')) return pickSheet(await readXlsx(await file.arrayBuffer()))
  if (/\.xls$/i.test(file.name)) throw new Error('Save the workbook as .xlsx (Excel Workbook) or CSV and choose it again.')
  return { name: file.name, rows: readDelimited(await file.text()) }
}

/** Accepts quoted CSV files and tab-separated selections copied out of a spreadsheet. */
export function readDelimited(source: string): SheetCell[][] {
  const textValue = source.replace(/^﻿/, '').trimEnd()
  if (!textValue.trim()) throw new Error('Choose a file or paste spreadsheet rows including the headings.')
  const delimiter = textValue.split(/\r?\n/, 1)[0]!.includes('\t') ? '\t' : ','
  const records: SheetCell[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let closed = false
  const finishCell = () => { row.push(cell.trim()); cell = ''; closed = false }
  const finishRow = () => { finishCell(); records.push(row.map(value => value || null)); row = [] }
  for (let i = 0; i < textValue.length; i++) {
    const char = textValue[i]!
    if (quoted) {
      if (char !== '"') cell += char
      else if (textValue[i + 1] === '"') { cell += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (char === delimiter) finishCell()
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && textValue[i + 1] === '\n') i++
      finishRow()
    } else if (char === '"' && !cell && !closed) quoted = true
    else if (char === '"' || (closed && char.trim())) throw new Error(`Check the quotation marks in row ${records.length + 1}.`)
    else cell += char
  }
  if (quoted) throw new Error('A quoted cell is missing its closing quotation mark.')
  finishRow()
  return records
}

/** Reads every row and reports the places it names, without deciding buildings yet. */
export function parseRegister(sheet: Sheet): ParsedSheet {
  const header = findHeader(sheet.rows)
  if (!header) throw new Error('Include a header row with at least Material, a date and a quantity column.')
  const column = new Map<Field, number>()
  const ignoredColumns: string[] = []
  header.fields.forEach((field, index) => {
    if (!field) {
      const label = text(sheet.rows[header.index]![index])
      if (label) ignoredColumns.push(label)
    } else if (field !== 'ignore' && !column.has(field)) column.set(field, index)
  })
  const get = (cells: SheetCell[], field: Field) => {
    const index = column.get(field)
    return index === undefined ? null : cells[index] ?? null
  }

  const years = new Map<number, number>()
  for (const cells of sheet.rows.slice(header.index + 1)) {
    const read = readDate(get(cells, 'date'), null)
    if (read.year) years.set(read.year, (years.get(read.year) ?? 0) + 1)
  }
  const usualYear = [...years.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

  const rows: ParsedRow[] = []
  const skipped: SkippedRow[] = []
  sheet.rows.forEach((cells, index) => {
    if (index <= header.index || !cells.some(cell => text(cell))) return
    const sheetRow = index + 1
    const notes: string[] = []
    const review: string[] = []
    const place = text(get(cells, 'building'))
    const materialText = text(get(cells, 'material'))
    const category = text(get(cells, 'category'))
    const unitText = text(get(cells, 'unit'))
    const lengthText = text(get(cells, 'length'))
    const quantityColumns = {
      ordered: get(cells, 'ordered'), received: get(cells, 'received'), used: get(cells, 'used'),
      transferredIn: get(cells, 'transferredIn'), transferredOut: get(cells, 'transferredOut'),
    }

    let movement = movementOf(text(get(cells, 'movement')))
    const direct: ParsedRow['direct'] = {}
    if (!movement) {
      const marked = historyQuantityKeys.filter(key => text(quantityColumns[key]))
      const numeric = marked.filter(key => amount(quantityColumns[key]))
      if (numeric.length > 1) numeric.forEach(key => { direct[key] = amount(quantityColumns[key])!.quantity })
      const key = marked[0]
      movement = key === 'used' ? 'Used' : key === 'received' ? 'Received' : key === 'ordered' ? 'Ordered'
        : key === 'transferredIn' ? 'TransferIn' : key === 'transferredOut' ? 'TransferOut' : null
    }
    const paid = plainNumber(get(cells, 'paid'), 2)
    if (!movement) movement = paid && !materialText ? 'Payment' : 'Unknown'

    // Quantity: the Quantity column first, then the movement column, the Unit column, weight, length and litres.
    const movementColumn = movement === 'Used' ? quantityColumns.used : movement === 'Ordered' ? quantityColumns.ordered
      : movement === 'TransferIn' ? quantityColumns.transferredIn : movement === 'TransferOut' ? quantityColumns.transferredOut
        : quantityColumns.received
    const plainUnit = unitText && !/\d/.test(unitText) ? unitName(unitText) : null
    let quantity: string | null = null
    let unit: string | null = null
    let usedLength = false
    const quantityCell = get(cells, 'quantity')
    const fromQuantity = amount(quantityCell)
    const fromMovement = amount(movementColumn)
    const fromUnit = /\d/.test(unitText) ? amount(unitText) : null
    const fromWeight = amount(get(cells, 'netWeight'))
    const fromLength = amount(lengthText)
    const fromLitres = amount(get(cells, 'litres'))
    if (fromQuantity) {
      quantity = fromQuantity.quantity
      unit = fromQuantity.unit
    } else if (fromMovement) ({ quantity, unit } = fromMovement)
    else if (fromUnit && !/^\d+(\.\d+)?\s*(kg|litres?|l)\s+\w+/i.test(unitText)) ({ quantity, unit } = fromUnit)
    else if (fromWeight) { quantity = fromWeight.quantity; unit = 'tonnes' }
    else if (fromLength) { ({ quantity, unit } = fromLength); usedLength = true }
    else if (fromLitres) { quantity = fromLitres.quantity; unit = 'litres' }

    // Container units such as "50 kg packages" become kilograms so transfers in kg can be compared.
    const container = /^(\d+(?:\.\d+)?)\s*(kg|litres?|l)\s+(packages?|packets?|bags?|pcs|pieces?|tins?|drums?|jerricans?)$/i.exec(unitText)
    if (quantity && !unit && container) {
      notes.push(`Recorded as ${quantity} × ${container[1]} ${container[2]} ${container[3]}`)
      quantity = decimalText(Number(quantity) * Number(container[1]), 3)
      unit = unitName(container[2]!)
    }
    unit ??= plainUnit ?? (fromWeight ? 'tonnes' : fromLength?.unit ?? (fromLitres ? 'litres' : null))
    if (quantity && unit === 'dozens') {
      notes.push(`Recorded as ${quantity} dozen`)
      quantity = decimalText(Number(quantity) * 12, 3)
      unit = 'pcs'
    }
    if (lengthText && (!usedLength || /x/i.test(lengthText))) notes.push(`Size: ${lengthText}`)
    if (quantity && !unit) review.push('Unit not written')
    if (quantity === '0') quantity = null

    const dateRead = readDate(get(cells, 'date'), usualYear)
    if (dateRead.note) review.push(dateRead.note)
    if (!dateRead.date && !dateRead.note) review.push('Date not written')

    const written = text(get(cells, 'notes'))
    if (written) notes.unshift(written)
    const documents = [text(get(cells, 'receiptType')), text(get(cells, 'receiptFile'))].filter(Boolean)
    if (documents.length) notes.push(`Document: ${[...new Set(documents.map(item => item.toLowerCase()))].join(', ')}`)
    const status = text(get(cells, 'reviewStatus'))
    const reviewNotes = withoutTranscriberPhrase(text(get(cells, 'reviewNotes'))) ?? ''
    // With a review status column, only rows marked Review are flagged; other transcriber notes stay as information.
    if (/^(review|yes|y|true|1)$/i.test(status)) review.push(reviewNotes || 'Marked for review in the register')
    else if (reviewNotes && (column.has('reviewStatus') || !/assumed|verify|unclear|confirm|check/i.test(reviewNotes))) notes.push(`Transcriber: ${reviewNotes}`)
    else if (reviewNotes) review.push(reviewNotes)
    const image = text(get(cells, 'sourceImage'))
    const entry = text(get(cells, 'sourceEntry'))

    const row: ParsedRow = {
      sheetRow,
      place,
      movement,
      date: dateRead.date,
      material: materialText ? tidyMaterial(materialText, category) : null,
      quantity,
      unit,
      direct,
      paid,
      fromTo: text(get(cells, 'fromTo')) || null,
      supplier: text(get(cells, 'supplier')) || null,
      reference: text(get(cells, 'reference')) || text(get(cells, 'deliveryNo')) || null,
      receiptType: receiptKind(text(get(cells, 'receiptType')), text(get(cells, 'receiptFile'))),
      vehicle: text(get(cells, 'vehicle')) || null,
      person: text(get(cells, 'person')) || null,
      notes,
      review,
      sourceRef: [`Workbook row ${sheetRow}`, image && `photo ${image}${entry ? ` entry ${entry}` : ''}`].filter(Boolean).join(', '),
    }
    if (movement === 'Other') {
      skipped.push({ sheetRow, reason: 'Not a material movement', summary: describe(row) })
      return
    }
    rows.push(row)
  })

  const places = new Map<string, { labels: Map<string, number>; rows: number }>()
  const notePlace = (raw: string) => {
    const key = normalizePlace(raw)
    if (!key) return
    const entry = places.get(key) ?? { labels: new Map(), rows: 0 }
    entry.labels.set(raw.trim(), (entry.labels.get(raw.trim()) ?? 0) + 1)
    entry.rows++
    places.set(key, entry)
  }
  for (const row of rows) {
    notePlace(row.place)
    if ((row.movement === 'TransferOut' || row.movement === 'TransferIn') && row.fromTo) notePlace(row.fromTo)
  }
  return {
    sheetName: sheet.name,
    rows,
    skipped,
    places: [...places.entries()].map(([key, entry]) => ({
      key,
      label: tidyPlace([...entry.labels.entries()].sort((a, b) => b[1] - a[1])[0]![0]),
      rows: entry.rows,
    })).sort((a, b) => b.rows - a.rows),
    hasBuildingColumn: column.has('building'),
    ignoredColumns,
  }
}

function describe(row: ParsedRow) {
  return [row.date ?? 'no date', row.place, row.material, row.quantity && `${row.quantity} ${row.unit ?? ''}`.trim(), row.notes[0]]
    .filter(Boolean).join(', ')
}

const aliasRules: { place: RegExp; project: RegExp }[] = [
  // From corrections in the Gilgal register: Headquarters and SNEP are SNEP HQ; Vota and Vota farm are the Church site.
  { place: /^(headquarters|head office|hq|snep|snep hq|snep headquarters)$/, project: /snep/ },
  { place: /^(vota|vota farm|vota church|church)$/, project: /church/ },
]

function editDistance(a: string, b: string) {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0]!
    previous[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j]!
      previous[j] = Math.min(previous[j]! + 1, previous[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
      diagonal = above
    }
  }
  return previous[b.length]!
}

/** Suggests the building for a place name; anything unrecognised is outside the company's buildings. */
export function suggestTarget(key: string, projects: readonly { id: number; name: string }[]): PlaceTarget {
  const place = compact(key)
  const exact = projects.find(project => compact(project.name) === place)
  if (exact) return exact.id
  const close = projects.filter(project => place.length >= 5 && editDistance(compact(project.name), place) <= 1)
  if (close.length === 1) return close[0]!.id
  for (const rule of aliasRules) {
    if (!rule.place.test(key)) continue
    const matches = projects.filter(project => rule.project.test(project.name.toLowerCase()))
    if (matches.length === 1) return matches[0]!.id
  }
  return 'outside'
}

/** The building that used the most material is usually the one keeping the register. */
export function suggestStore(parsed: ParsedSheet, mapping: Record<string, PlaceTarget>): number | null {
  const counts = new Map<number, number>()
  for (const row of parsed.rows) {
    const target = mapping[normalizePlace(row.place)]
    if (row.movement === 'Used' && typeof target === 'number') counts.set(target, (counts.get(target) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

const noMaterial = '(material not written)'

/**
 * Decides the building for every row. Register transfers name the receiving
 * building; they leave the store building chosen for the import.
 */
export function planImport(
  parsed: ParsedSheet,
  projects: readonly { id: number; name: string }[],
  mapping: Record<string, PlaceTarget>,
  storeId: number,
): ImportPlan {
  const names = new Map(projects.map(project => [project.id, project.name]))
  const storeName = names.get(storeId) ?? 'the store'
  const rows: ImportPlan['rows'] = []
  const skipped = [...parsed.skipped]
  const targetOf = (place: string): PlaceTarget | 'blank' => {
    const key = normalizePlace(place)
    return key ? mapping[key] ?? 'outside' : 'blank'
  }

  for (const row of parsed.rows) {
    const review = [...row.review]
    const notes = [...row.notes]
    if (!row.material && !row.quantity && !row.paid && !Object.keys(row.direct).length) {
      skipped.push({ sheetRow: row.sheetRow, reason: 'No material, quantity or payment written', summary: describe(row) })
      continue
    }
    let material = row.material
    if (!material && (row.quantity || Object.keys(row.direct).length)) { material = noMaterial; review.push('Material not written') }
    const quantities: Partial<Record<(typeof historyQuantityKeys)[number], string>> = { ...row.direct }
    let projectId: number
    let counterpartProjectId: number | null = null
    let counterpart: string | null = null
    const target = targetOf(row.place)
    const placeLabel = tidyPlace(row.place)
    const resolvedHere = () => {
      if (target === 'blank') {
        // A sheet without a Building column belongs to the chosen building; a blank cell in a register is an assumption.
        if (parsed.hasBuildingColumn) review.push(`Building not written; recorded at ${storeName}`)
        return storeId
      }
      return target
    }
    const missingQuantity = (what: string) => { if (!row.quantity && !Object.keys(row.direct).length) review.push(`Quantity not written (${what})`) }

    if (row.movement === 'Received' || row.movement === 'Ordered') {
      const here = resolvedHere()
      if (here === 'outside') {
        skipped.push({ sheetRow: row.sheetRow, reason: `Delivered to "${placeLabel}", which is not one of your buildings`, summary: describe(row) })
        continue
      }
      projectId = here
      if (row.quantity) quantities[row.movement === 'Ordered' ? 'ordered' : 'received'] = row.quantity
      missingQuantity(row.movement === 'Ordered' ? 'order' : 'delivery')
      if (/\b(taken to|from)\b/i.test(notes.join(' '))) review.push('The note mentions a transfer; check where this came from')
    } else if (row.movement === 'Used') {
      const here = resolvedHere()
      if (here === 'outside') {
        // The store's book records material leaving for a place the company does not track as a building.
        projectId = storeId
        counterpart = placeLabel
        if (row.quantity) quantities.transferredOut = row.quantity
        if (!notes.join(' ').toLowerCase().includes(placeLabel.toLowerCase())) notes.push(`Used at ${placeLabel}`)
      } else {
        projectId = here
        if (row.quantity) quantities.used = row.quantity
        if (/\b(taken to|from)\b/i.test(notes.join(' '))) review.push('The note mentions a transfer; check whether this was moved or used')
      }
      missingQuantity('use')
    } else if (row.movement === 'Transfer') {
      projectId = storeId
      if (target === 'blank') { counterpart = 'Not written'; review.push('Destination not written') }
      else if (target === 'outside') counterpart = placeLabel
      else if (target === storeId) {
        const from = /\bfrom\s+([a-z][\w ]{1,40}?)(?:\s*\(|;|,|$)/i.exec(notes.join('; '))?.[1]?.trim()
        counterpart = from ? tidyPlace(from) : 'Not written'
        if (!from) review.push('Where this came from is not written')
        if (row.quantity) quantities.transferredIn = row.quantity
      } else counterpartProjectId = target
      if (target !== storeId && row.quantity) quantities.transferredOut = row.quantity
      const from = /\bfrom\s+([a-z][\w ]{1,40}?)(?:\s*\(|;|,|$)/i.exec(notes.join('; '))?.[1]
      if (from && target !== storeId && typeof target === 'number' && suggestTarget(normalizePlace(from), projects) === target) {
        review.push(`The note says "from ${from.trim()}"; check the direction of this transfer`)
      }
      missingQuantity('transfer')
    } else if (row.movement === 'TransferOut' || row.movement === 'TransferIn') {
      const here = resolvedHere()
      if (here === 'outside') {
        skipped.push({ sheetRow: row.sheetRow, reason: `"${placeLabel}" is not one of your buildings`, summary: describe(row) })
        continue
      }
      projectId = here
      const other = row.fromTo ? targetOf(row.fromTo) : 'blank'
      if (row.movement === 'TransferOut' && typeof other === 'number' && other !== here) counterpartProjectId = other
      else counterpart = row.fromTo ? tidyPlace(row.fromTo) : 'Not written'
      if (row.quantity) quantities[row.movement === 'TransferOut' ? 'transferredOut' : 'transferredIn'] = row.quantity
      missingQuantity('transfer')
    } else if (row.movement === 'Payment') {
      const here = resolvedHere()
      if (here === 'outside') {
        skipped.push({ sheetRow: row.sheetRow, reason: `Paid for "${placeLabel}", which is not one of your buildings`, summary: describe(row) })
        continue
      }
      projectId = here
    } else {
      skipped.push({ sheetRow: row.sheetRow, reason: 'Could not tell whether this was received, used or transferred', summary: describe(row) })
      continue
    }

    // A destination building needs a quantity; without one the place is kept as text until someone fills it in.
    if (counterpartProjectId !== null && !quantities.transferredOut) {
      counterpart = names.get(counterpartProjectId) ?? null
      counterpartProjectId = null
    }
    const hasQuantity = Object.keys(quantities).length > 0
    const line = {
      projectId,
      date: row.date,
      material: material,
      unit: hasQuantity ? row.unit ?? 'units' : row.unit,
      ...Object.fromEntries(historyQuantityKeys.map(key => [key, quantities[key] ?? null])),
      paid: row.paid,
      counterpartProjectId,
      counterpart,
      supplier: row.supplier,
      reference: row.reference,
      receiptType: row.receiptType,
      vehicle: row.vehicle,
      person: row.person,
      notes: notes.join('; ').slice(0, 500) || null,
      needsReview: review.length > 0,
      reviewNote: [...new Set(review)].join('; ').slice(0, 500) || null,
      sourceRef: row.sourceRef.slice(0, 120),
    }
    const parsedLine = historyImportRowSchema.safeParse(line)
    if (!parsedLine.success) {
      skipped.push({ sheetRow: row.sheetRow, reason: historyIssue(parsedLine.error.issues[0]!), summary: describe(row) })
      continue
    }
    rows.push({ ...parsedLine.data, sheetRow: row.sheetRow })
  }
  skipped.sort((a, b) => a.sheetRow - b.sheetRow)
  return { rows, skipped }
}

export function skippedCsv(skipped: readonly SkippedRow[]) {
  const quote = (value: string | number) => `"${String(value).replaceAll('"', '""')}"`
  return ['Sheet row,Reason,What the row says', ...skipped.map(item => [item.sheetRow, item.reason, item.summary].map(quote).join(','))].join('\r\n')
}
