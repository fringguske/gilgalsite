import type { ReactNode } from 'react'

/**
 * The secondary line of a flat record: short facts separated by dots. When the line wraps on a narrow screen,
 * the dot that would start the new line is clipped, so no line begins or ends with a stray separator.
 */
export function FlatMeta({ items }: { items: ReactNode[] }) {
  const shown = items.filter(item => item !== null && item !== undefined && item !== false && item !== '')
  return (
    <p className="flat-record-meta">
      <span>{shown.map((item, index) => <span key={index}>{item}</span>)}</span>
    </p>
  )
}
