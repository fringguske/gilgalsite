/**
 * Reads the cell values of an .xlsx workbook without a third-party library.
 * An .xlsx file is a zip of XML parts; this unzips the parts it needs with the
 * built-in DecompressionStream and reads shared strings, dates and numbers.
 */
export type SheetCell = string | number | boolean | null
export interface Sheet { name: string; rows: SheetCell[][] }

const decoder = new TextDecoder()

interface ZipEntry { name: string; method: number; compressedSize: number; offset: number }

function zipEntries(data: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let end = -1
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { end = i; break }
  }
  if (end < 0) throw new Error('This file is not a readable Excel workbook (.xlsx).')
  const total = view.getUint16(end + 10, true)
  let pointer = view.getUint32(end + 16, true)
  const entries = new Map<string, ZipEntry>()
  for (let i = 0; i < total; i++) {
    if (view.getUint32(pointer, true) !== 0x02014b50) throw new Error('The workbook is damaged. Save it again in Excel and retry.')
    const method = view.getUint16(pointer + 10, true)
    const compressedSize = view.getUint32(pointer + 20, true)
    const nameLength = view.getUint16(pointer + 28, true)
    const extraLength = view.getUint16(pointer + 30, true)
    const commentLength = view.getUint16(pointer + 32, true)
    const offset = view.getUint32(pointer + 42, true)
    const name = decoder.decode(data.subarray(pointer + 46, pointer + 46 + nameLength))
    entries.set(name, { name, method, compressedSize, offset })
    pointer += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

async function readEntry(data: Uint8Array, entry: ZipEntry): Promise<string> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (view.getUint32(entry.offset, true) !== 0x04034b50) throw new Error('The workbook is damaged. Save it again in Excel and retry.')
  const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true)
  const raw = data.slice(start, start + entry.compressedSize)
  if (entry.method === 0) return decoder.decode(raw)
  if (entry.method !== 8) throw new Error('The workbook uses a compression this page cannot read. Save it again in Excel.')
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return decoder.decode(await new Response(stream).arrayBuffer())
}

function unescapeXml(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, code: string) => {
    const lower = code.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    return String.fromCodePoint(lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10))
  })
}

function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
  return match ? unescapeXml(match[1]!) : null
}

function textRuns(xml: string) {
  const withoutPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')
  return [...withoutPhonetic.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map(match => unescapeXml(match[1]!)).join('')
}

const builtInDateFormats = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])

function dateStyles(stylesXml: string | null): Set<number> {
  const dates = new Set<number>()
  if (!stylesXml) return dates
  const custom = new Map<number, string>()
  for (const match of stylesXml.matchAll(/<numFmt\b[^>]*>/g)) {
    const id = Number(attribute(match[0], 'numFmtId'))
    custom.set(id, attribute(match[0], 'formatCode') ?? '')
  }
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml)?.[1] ?? ''
  let index = 0
  for (const match of cellXfs.matchAll(/<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g)) {
    const id = Number(attribute(match[0], 'numFmtId') ?? 0)
    const code = (custom.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')
    if (builtInDateFormats.has(id) || (custom.has(id) && /[dy]/i.test(code))) dates.add(index)
    index++
  }
  return dates
}

function columnIndex(reference: string) {
  const letters = /^[A-Z]+/.exec(reference)?.[0] ?? 'A'
  return [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1
}

/** Excel stores dates as days since 30 December 1899. */
export function excelSerialToIsoDate(serial: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(serial * 86_400_000)).toISOString().slice(0, 10)
}

function parseSheet(xml: string, shared: string[], dates: Set<number>): SheetCell[][] {
  const rows: SheetCell[][] = []
  for (const rowMatch of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowNumber = Number(attribute(rowMatch[0].slice(0, rowMatch[0].indexOf('>') + 1), 'r') ?? rows.length + 1)
    const cells: SheetCell[] = []
    for (const cellMatch of rowMatch[2]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const tag = `<c${cellMatch[1]}>`
      const body = cellMatch[2] ?? ''
      const reference = attribute(tag, 'r')
      const type = attribute(tag, 't') ?? 'n'
      const style = Number(attribute(tag, 's') ?? 0)
      const rawValue = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1]
      let value: SheetCell = null
      if (type === 's' && rawValue !== undefined) value = shared[Number(rawValue)] ?? null
      else if (type === 'inlineStr') value = textRuns(body)
      else if (type === 'str' || type === 'e') value = rawValue === undefined ? null : unescapeXml(rawValue)
      else if (type === 'b') value = rawValue === '1'
      else if (rawValue !== undefined && rawValue !== '') {
        const number = Number(rawValue)
        value = dates.has(style) && Number.isFinite(number) ? excelSerialToIsoDate(number) : number
      }
      const index = reference ? columnIndex(reference) : cells.length
      cells[index] = typeof value === 'string' && value.trim() === '' ? null : value
    }
    rows[rowNumber - 1] = Array.from(cells, cell => cell ?? null)
  }
  return Array.from(rows, row => row ?? [])
}

/** Returns every worksheet in the order shown in Excel. */
export async function readXlsx(bytes: ArrayBuffer | Uint8Array): Promise<Sheet[]> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const entries = zipEntries(data)
  const read = async (name: string) => {
    const entry = entries.get(name)
    return entry ? readEntry(data, entry) : null
  }
  const workbook = await read('xl/workbook.xml')
  if (!workbook) throw new Error('This file is not an Excel workbook (.xlsx). Save it as .xlsx or CSV and retry.')
  const relations = await read('xl/_rels/workbook.xml.rels') ?? ''
  const targets = new Map<string, string>()
  for (const match of relations.matchAll(/<Relationship\b[^>]*>/g)) {
    const target = attribute(match[0], 'Target') ?? ''
    targets.set(attribute(match[0], 'Id') ?? '', target.startsWith('/') ? target.slice(1) : `xl/${target}`)
  }
  const sharedXml = await read('xl/sharedStrings.xml')
  const shared = sharedXml ? [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(match => textRuns(match[1]!)) : []
  const dates = dateStyles(await read('xl/styles.xml'))
  const sheets: Sheet[] = []
  for (const match of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attribute(match[0], 'name') ?? `Sheet ${sheets.length + 1}`
    const id = attribute(match[0], 'r:id') ?? ''
    const xml = await read(targets.get(id) ?? '')
    if (xml) sheets.push({ name, rows: parseSheet(xml, shared, dates) })
  }
  return sheets
}
