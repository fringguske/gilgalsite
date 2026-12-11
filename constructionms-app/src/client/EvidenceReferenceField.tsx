import { useId } from 'react'
import './evidence-reference.css'

type Props = {
  label: string
  value: string
  onChange: (value: string) => void
  required?: boolean
  disabled?: boolean
  placeholder?: string
}

/** A typed reference to paper evidence, such as a count sheet or statement number. Files are not attached. */
export function EvidenceReferenceField({
  label,
  value,
  onChange,
  required = false,
  disabled = false,
  placeholder = 'Reference number',
}: Props) {
  const inputId = useId()
  return <div className="evidence-field">
    <label htmlFor={inputId}>{label}{required ? '' : ' (optional)'}</label>
    <input
      id={inputId}
      required={required}
      disabled={disabled}
      maxLength={500}
      value={value}
      onChange={event => onChange(event.currentTarget.value)}
      placeholder={placeholder}
    />
  </div>
}
