import {
  historyBatchLimit, historyColumns, historyIssue, historyLineSchema, type HistoryLine,
} from '@/ConstructionMS.Application/DTOs/Projects/MaterialHistory'

/** Accepts quoted CSV files and tab-separated selections copied out of a spreadsheet. */
export function readMaterialHistorySheet(source: string): HistoryLine[] {
  const text = source.replace(/^\uFEFF/, '').trimEnd()
  if (!text.trim()) throw new Error('Choose a CSV or paste spreadsheet rows including the headings.')
  const delimiter = text.split(/\r?\n/, 1)[0]!.includes('\t') ? '\t' : ','
  const records: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let closed = false
  function finishCell() { row.push(cell.trim()); cell = ''; closed = false }
  function finishRow() {
    finishCell()
    if (row.some(Boolean)) records.push(row)
    row = []
    if (records.length > historyBatchLimit + 1) throw new Error(`Import up to ${historyBatchLimit} rows at a time.`)
  }
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted) {
      if (char !== '"') cell += char
      else if (text[i + 1] === '"') { cell += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (char === delimiter) finishCell()
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++
      finishRow()
    } else if (char === '"' && !cell && !closed) quoted = true
    else if (char === '"' || (closed && char.trim())) throw new Error(`Check the quotation marks in row ${records.length + 1}.`)
    else cell += char
  }
  if (quoted) throw new Error('A quoted cell is missing its closing quotation mark.')
  finishRow()

  const headers = records.shift()?.map(header => header.toLowerCase()) ?? []
  if (!headers.includes('date')) throw new Error('Include the date heading. The blank template has all available columns.')
  const known = new Set<string>(historyColumns)
  for (const header of headers) {
    if (!known.has(header)) throw new Error(`Unknown column "${header}". Use the headings in the template.`)
  }
  if (new Set(headers).size !== headers.length) throw new Error('Each heading should appear once.')
  if (!records.length) throw new Error('Add at least one row below the headings.')
  return records.map((cells, index) => {
    const label = `Spreadsheet row ${index + 2}`
    if (cells.length > headers.length) throw new Error(`${label} has more values than headings. Put amounts containing commas in quotes.`)
    const record = Object.fromEntries(headers.map((header, i) => [header, cells[i] ?? '']))
    const date = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(record.date ?? '')
    if (date) record.date = `${date[3]}-${date[2]!.padStart(2, '0')}-${date[1]!.padStart(2, '0')}`
    const result = historyLineSchema.safeParse(record)
    if (!result.success) throw new Error(`${label}: ${historyIssue(result.error.issues[0]!)}`)
    return result.data
  })
}
