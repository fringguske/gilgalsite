import { z } from 'zod'

export const historyColumns = ['date', 'material', 'unit', 'ordered', 'received', 'used', 'paid', 'supplier', 'reference', 'notes'] as const
export const historyBatchLimit = 500
export const historyPageSize = 25
export const historyWriters = ['CEO', 'Finance Officer'] as const
export const historyReaders = [...historyWriters, 'Auditor'] as const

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

export const historyLineSchema = z.strictObject({
  date: z.iso.date().refine(date => date >= '0001-01-01' && date <= todayInKenya(), 'Use today or an earlier date.'),
  material: optionalText(150),
  unit: optionalText(40),
  ordered: decimal(3),
  received: decimal(3),
  used: decimal(3),
  paid: decimal(2),
  supplier: optionalText(150),
  reference: optionalText(120),
  notes: optionalText(500),
}).superRefine((line, ctx) => {
  const quantities = [line.ordered, line.received, line.used]
  if (![...quantities, line.paid].some(value => value !== null && value !== '0')) {
    ctx.addIssue({ code: 'custom', message: 'Enter a quantity or an amount paid greater than zero.' })
  }
  if (quantities.some(value => value !== null) && (!line.material || !line.unit)) {
    ctx.addIssue({ code: 'custom', message: 'Include the material and its unit for quantities.' })
  }
})

export type HistoryLine = z.output<typeof historyLineSchema>
export type HistoryEntry = HistoryLine & { id: number; recordedBy: number; recorder: string; recordedRole: string }
export interface MaterialHistory {
  total: number
  paid: string
  entries: HistoryEntry[]
  materials: Pick<HistoryLine, 'material' | 'unit' | 'ordered' | 'received' | 'used' | 'paid'>[]
}

export function historyIssue(issue: { path: readonly PropertyKey[]; message: string }) {
  return [issue.path.join('.'), issue.message].filter(Boolean).join(' — ')
}
