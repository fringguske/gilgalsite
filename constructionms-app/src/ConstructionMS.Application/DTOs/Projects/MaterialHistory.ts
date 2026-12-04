import { z } from 'zod'
import { dec } from '../../Common/Money'

export const historyBatchLimit = 500
export const historyImportLimit = 3000
export const historyPageSize = 25
export const unnamedHistoryMaterial = '(material not written)'
export const historyWriters = ['CEO', 'Finance Officer', 'Storekeeper'] as const
export const historyReaders = [...historyWriters, 'Contractor', 'Auditor'] as const
export const historyQuantityKeys = ['ordered', 'received', 'used', 'transferredIn', 'transferredOut'] as const
export const receiptTypes = ['Sales receipt', 'Invoice receipt', 'Delivery note'] as const
export type ReceiptType = (typeof receiptTypes)[number]

export function isUnnamedHistoryMaterial(value: string | null) {
  return value?.trim().toLowerCase() === unnamedHistoryMaterial
}

const kenyaDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Nairobi', year: 'numeric', month: '2-digit', day: '2-digit',
})

export function todayInKenya() { return kenyaDate.format(new Date()) }

const optionalText = (length: number) => z.string().trim().max(length)
  .refine(value => !value.includes('\u0000'), 'Remove the null character.')
  .nullish().transform(value => value || null)

// Keep decimal values exact from the spreadsheet through PostgreSQL.
function decimal(scale: number) {
  const format = new RegExp('^(?:\\d+|\\d{1,3}(?:,\\d{3})+)(?:\\.\\d{1,' + scale + '})?$')
  return z.union([z.string(), z.number()]).nullish().transform((raw, ctx) => {
    const value = String(raw ?? '').trim()
    if (!value) return null
    const [integer, fraction = ''] = value.replaceAll(',', '').split('.')
    const whole = integer!.replace(/^0+(?=\d)/, '')
    if (!format.test(value) || whole.length > 15 - scale) {
      ctx.addIssue({ code: 'custom', message: `Enter a positive number or zero, with up to ${scale} decimal places and ${15 - scale} digits before the decimal point.` })
      return z.NEVER
    }
    const digits = fraction.replace(/0+$/, '')
    return digits ? `${whole}.${digits}` : whole
  })
}

const recordDate = z.union([z.string(), z.null()]).optional().transform((raw, ctx) => {
  const value = (raw ?? '').trim()
  if (!value) return null
  if (!z.iso.date().safeParse(value).success || value < '0001-01-01') {
    ctx.addIssue({ code: 'custom', message: 'Use a date in the form YYYY-MM-DD.' })
    return z.NEVER
  }
  if (value > todayInKenya()) {
    ctx.addIssue({ code: 'custom', message: 'Use today or an earlier date.' })
    return z.NEVER
  }
  return value
})

const flag = z.union([z.boolean(), z.string(), z.null()]).optional()
  .transform(value => value === true || (typeof value === 'string' && /^(y|yes|true|1|review)$/i.test(value.trim())))

const projectReference = z.union([z.number(), z.string(), z.null()]).optional().transform((raw, ctx) => {
  if (raw === null || raw === undefined || raw === '') return null
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    ctx.addIssue({ code: 'custom', message: 'Choose a building from the list.' })
    return z.NEVER
  }
  return value
})

const receiptType = z.union([z.string(), z.null()]).optional().transform((raw, ctx) => {
  const value = (raw ?? '').trim()
  if (!value) return null
  const match = receiptTypes.find(item => item.toLowerCase() === value.toLowerCase())
  if (!match) {
    ctx.addIssue({ code: 'custom', message: `Choose ${receiptTypes.join(', ')} or leave it blank.` })
    return z.NEVER
  }
  return match
})

const lineShape = {
  date: recordDate,
  material: optionalText(150),
  unit: optionalText(40),
  ordered: decimal(3),
  received: decimal(3),
  used: decimal(3),
  transferredIn: decimal(3),
  transferredOut: decimal(3),
  paid: decimal(2),
  counterpartProjectId: projectReference,
  counterpart: optionalText(150),
  supplier: optionalText(150),
  reference: optionalText(120),
  receiptType,
  vehicle: optionalText(40),
  person: optionalText(100),
  notes: optionalText(500),
  needsReview: flag,
  reviewNote: optionalText(500),
  sourceRef: optionalText(120),
}

type ShapeOutput = { [K in keyof typeof lineShape]: z.output<(typeof lineShape)[K]> }

function checkLine(line: ShapeOutput, ctx: z.RefinementCtx) {
  const quantities = historyQuantityKeys.map(key => line[key])
  if (![...quantities, line.paid].some(value => value !== null && value !== '0') && !line.needsReview) {
    ctx.addIssue({ code: 'custom', message: 'Enter a quantity or an amount paid greater than zero, or mark the record for review.' })
  }
  if (quantities.some(value => value !== null) && (!line.material || !line.unit)) {
    ctx.addIssue({ code: 'custom', message: 'Include the material and its unit for quantities.' })
  }
  if (!line.date && !line.needsReview) {
    ctx.addIssue({ code: 'custom', message: 'Enter the record date, or mark the record for review until it is known.' })
  }
  if (line.counterpartProjectId !== null && line.transferredOut === null) {
    ctx.addIssue({ code: 'custom', message: 'A destination building needs a quantity transferred out.' })
  }
}

export const historyLineSchema = z.strictObject(lineShape).superRefine(checkLine)

/** An import row names its building, so one workbook can fill several buildings in one step. */
export const historyImportRowSchema = z.strictObject({ ...lineShape, projectId: z.number().int().positive() })
  .superRefine((row, ctx) => {
    checkLine(row, ctx)
    if (row.counterpartProjectId === row.projectId) {
      ctx.addIssue({ code: 'custom', message: 'A transfer needs two different buildings.' })
    }
  })

export const historyUpdateSchema = z.strictObject({
  ...lineShape,
  projectId: z.number().int().positive(),
  reason: z.string().trim().min(3, 'Say why the record is changing.').max(300),
}).superRefine((row, ctx) => {
  checkLine(row, ctx)
  if (row.counterpartProjectId === row.projectId) {
    ctx.addIssue({ code: 'custom', message: 'A transfer needs two different buildings.' })
  }
})

export const historyReasonSchema = z.strictObject({ reason: z.string().trim().min(3, 'Say why.').max(300) })

export const historyRenameSchema = z.strictObject({
  material: z.string().trim().min(1).max(150),
  unit: z.string().trim().min(1).max(40),
  toMaterial: z.string().trim().min(1, 'Enter the new material name.').max(150),
  toUnit: z.string().trim().min(1, 'Enter the unit.').max(40),
  factor: decimal(6).refine(value => value !== '0', 'Use a number greater than zero.'),
  reason: z.string().trim().min(3, 'Say why the records are changing.').max(300),
})

export const historyVoidBatchSchema = z.strictObject({
  batch: z.string().trim().min(1).max(40).nullable(),
  projectId: z.number().int().positive().nullable(),
  reason: z.string().trim().min(3, 'Say why the records are being voided.').max(300),
})

export type HistoryLine = z.output<typeof historyLineSchema>
export type HistoryImportRow = z.output<typeof historyImportRowSchema>
export type HistoryUpdate = z.output<typeof historyUpdateSchema>
export type HistoryRename = z.output<typeof historyRenameSchema>

export interface HistoryEntry extends HistoryLine {
  id: number
  projectId: number
  projectName: string
  counterpartProjectName: string | null
  importBatch: string | null
  recordedBy: number
  recorder: string
  recordedRole: string
  recordedAt: string
  updatedAt: string | null
  updater: string | null
  changeReason: string | null
  voidedAt: string | null
  voidReason: string | null
  canEdit: boolean
}

export interface HistoryPaidRecord {
  id: number
  date: string | null
  projectName: string
  material: string | null
  received: string | null
  ordered: string | null
  unit: string | null
  supplier: string | null
  reference: string | null
  receiptType: ReceiptType | null
  paid: string
  hasReceiptFile: boolean
}

export interface HistoryPaidRecordFilters {
  reference?: string
  projectId?: number
  supplier?: string
  material?: string
  from?: string
  to?: string
}

export interface HistoryBalance {
  key: string
  material: string
  unit: string
  ordered: string
  received: string
  transferredIn: string
  used: string
  transferredOut: string
  /** Received and transferred in, minus used and transferred out. */
  balance: string
  paid: string
  records: number
  flagged: number
  lastDate: string | null
}

export interface HistoryBalanceWithStock extends HistoryBalance {
  catalog: { id: number; name: string; unit: string } | null
  /** Quantity in the live stock ledger for the matched catalog material, or null when it is not tracked yet. */
  inStock: string | null
  openingPending: boolean
}

export interface HistoryBatch {
  batch: string | null
  recordedAt: string
  recorder: string
  active: number
  voided: number
  /** Buildings this import added records to. */
  buildings: string[]
}

export interface MaterialHistory {
  total: number
  paid: string
  counts: { active: number; review: number; voided: number }
  entries: HistoryEntry[]
  balances: HistoryBalanceWithStock[]
  suppliers: { supplier: string; paid: string }[]
  batches: HistoryBatch[]
}

export interface BuildingHistoryBalances {
  projectId: number
  projectName: string
  paid: string
  review: number
  balances: HistoryBalanceWithStock[]
}

export interface HistoryRevision {
  id: number
  changedAt: string
  changedBy: string
  changedRole: string
  reason: string
  changes: { field: string; before: unknown; after: unknown }[]
}

const issueLabels: Record<string, string> = {
  date: 'Record date', material: 'Material', unit: 'Unit', ordered: 'Ordered', received: 'Received', used: 'Used',
  transferredIn: 'Transferred in', transferredOut: 'Transferred out', paid: 'Paid (KES)', counterpartProjectId: 'Sent to building',
  counterpart: 'Other place', supplier: 'Supplier', reference: 'Reference', receiptType: 'Receipt type', vehicle: 'Vehicle', person: 'Person', notes: 'Notes',
  reviewNote: 'What needs checking', sourceRef: 'Source', projectId: 'Building', reason: 'Reason', factor: 'Multiply by',
  toMaterial: 'New name', toUnit: 'Unit',
}

/** "Received: Enter a positive number…", using the field name a person sees on the form. */
/** Removes the transcriber phrase "not explicitly stated on page" from a note. */
export function withoutTranscriberPhrase(text: string): string
export function withoutTranscriberPhrase(text: string | null): string | null
export function withoutTranscriberPhrase(text: string | null): string | null {
  if (text === null) return null
  return text.replace(/\s*;?\s*not explicitly stated on (the )?page\.?/gi, '').replace(/^[\s;]+|[\s;]+$/g, '') || null
}

export function historyIssue(issue: { path: readonly PropertyKey[]; message: string }) {
  const field = issue.path.map(String).filter(part => !/^\d+$/.test(part)).at(-1)
  return field ? `${issueLabels[field] ?? field}: ${issue.message}` : issue.message
}

const unitWords: Record<string, string> = {
  bag: 'bags', bags: 'bags', pc: 'pcs', pcs: 'pcs', piece: 'pcs', pieces: 'pcs', pce: 'pcs', nos: 'pcs',
  tonne: 'tonnes', tonnes: 'tonnes', ton: 'tonnes', tons: 'tonnes', t: 'tonnes',
  ft: 'ft', feet: 'ft', foot: 'ft', roll: 'rolls', rolls: 'rolls',
  litre: 'litres', litres: 'litres', liter: 'litres', liters: 'litres', ltr: 'litres', ltrs: 'litres', l: 'litres',
  trip: 'trips', trips: 'trips', kg: 'kg', kgs: 'kg', packet: 'packets', packets: 'packets',
  package: 'packages', packages: 'packages', dozen: 'dozens', dozens: 'dozens', box: 'boxes', boxes: 'boxes',
  sheet: 'sheets', sheets: 'sheets', length: 'lengths', lengths: 'lengths',
  m: 'm', metre: 'm', metres: 'm', meter: 'm', meters: 'm',
}

/** One spelling per unit: "bag", "Bags" and "bags" are the same unit, but bags and tonnes never are. */
export function canonicalUnit(value: string): string {
  const unit = value.trim().replace(/\s+/g, ' ')
  return unitWords[unit.toLowerCase().replace(/\.$/, '')] ?? unit
}

/** Spelling-insensitive material identity: "SIKA BAR(WATER BAR)" and "Sika bar (water bar)" match. */
export function materialKey(value: string): string {
  return value.normalize('NFKC').toLowerCase()
    .replace(/[‐-―]/g, '-').replaceAll('-', ' ')
    .replace(/[“”″]/g, '"')
    .replace(/\s*\(\s*/g, ' (').replace(/\s*\)\s*/g, ') ')
    .replace(/(\d)\s*[x×]\s*(?=\d)/g, '$1x')
    .replace(/\s+/g, ' ').trim()
}

export function balanceKey(material: string, unit: string) {
  return JSON.stringify([materialKey(material), canonicalUnit(unit).toLowerCase()])
}

/**
 * Matches a material from the paper records to the catalog name used by the stock ledger.
 * A pack size at the end of a catalog name ("Cement 50kg") is ignored, and "D12" means "D12 metal bars".
 */
export function catalogMatchName(value: string): string {
  const name = materialKey(value).replace(/\s*\d+(?:\.\d+)?\s*kgs?$/, '')
  if (/^d\d+$/.test(name)) return `${name} metal bars`
  return name === 'sika bar (water bar)' ? 'sika bar' : name
}

// Bars are counted in pieces or lengths and boards in pieces or sheets: each is a count of whole items.
const countUnits = new Set(['pcs', 'lengths', 'sheets'])

export function catalogMatchUnit(value: string): string {
  const unit = canonicalUnit(value).toLowerCase()
  return countUnits.has(unit) ? 'each' : unit
}

export interface BalanceInput {
  projectId: number
  counterpartProjectId: number | null
  date: string | null
  material: string | null
  unit: string | null
  ordered: string | null
  received: string | null
  used: string | null
  transferredIn: string | null
  transferredOut: string | null
  paid: string | null
  needsReview: boolean
}

/**
 * Per material and unit for one building: everything received or transferred in,
 * less everything used or transferred out. A transfer recorded at the sending
 * building counts as transferred in at the receiving building.
 */
export function historyBalances(rows: readonly BalanceInput[], projectId: number, asOf?: string): HistoryBalance[] {
  const groups = new Map<string, {
    spellings: Map<string, number>; units: Map<string, number>
    ordered: ReturnType<typeof dec>; received: ReturnType<typeof dec>; transferredIn: ReturnType<typeof dec>
    used: ReturnType<typeof dec>; transferredOut: ReturnType<typeof dec>; paid: ReturnType<typeof dec>
    records: number; flagged: number; lastDate: string | null
  }>()
  for (const row of rows) {
    if (!row.material || !row.unit || isUnnamedHistoryMaterial(row.material)) continue
    if (asOf && row.date && row.date > asOf) continue
    const own = row.projectId === projectId
    const incoming = !own && row.counterpartProjectId === projectId && row.transferredOut !== null
    if (!own && !incoming) continue
    const key = balanceKey(row.material, row.unit)
    let group = groups.get(key)
    if (!group) {
      group = {
        spellings: new Map(), units: new Map(), ordered: dec(0), received: dec(0), transferredIn: dec(0),
        used: dec(0), transferredOut: dec(0), paid: dec(0), records: 0, flagged: 0, lastDate: null,
      }
      groups.set(key, group)
    }
    const spelling = row.material.trim()
    group.spellings.set(spelling, (group.spellings.get(spelling) ?? 0) + 1)
    const unit = canonicalUnit(row.unit)
    group.units.set(unit, (group.units.get(unit) ?? 0) + 1)
    group.records++
    if (row.needsReview) group.flagged++
    if (row.date && (!group.lastDate || row.date > group.lastDate)) group.lastDate = row.date
    if (incoming) {
      group.transferredIn = group.transferredIn.plus(row.transferredOut!)
      continue
    }
    group.ordered = group.ordered.plus(row.ordered ?? 0)
    group.received = group.received.plus(row.received ?? 0)
    group.transferredIn = group.transferredIn.plus(row.transferredIn ?? 0)
    group.used = group.used.plus(row.used ?? 0)
    group.transferredOut = group.transferredOut.plus(row.transferredOut ?? 0)
    group.paid = group.paid.plus(row.paid ?? 0)
  }
  const mostUsed = (counts: Map<string, number>) => [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || Number(/^[a-z]/.test(a[0])) - Number(/^[a-z]/.test(b[0])))[0]![0]
  return [...groups.entries()].map(([key, group]) => ({
    key,
    material: mostUsed(group.spellings),
    unit: mostUsed(group.units),
    ordered: group.ordered.toString(),
    received: group.received.toString(),
    transferredIn: group.transferredIn.toString(),
    used: group.used.toString(),
    transferredOut: group.transferredOut.toString(),
    balance: group.received.plus(group.transferredIn).minus(group.used).minus(group.transferredOut).toString(),
    paid: group.paid.toString(),
    records: group.records,
    flagged: group.flagged,
    lastDate: group.lastDate,
  })).sort((a, b) => a.material.localeCompare(b.material) || a.unit.localeCompare(b.unit))
}
