import { dto, f, validationResult, type InferDto, type ValidationResult } from '../../Common/Validation'
import { DefaultDateOnly, DefaultedDtoSchema } from './CreateProjectRequestDto'

const detailsFields = {
  name: f.string().required().stringLength(150, 2),
  location: f.string().nullable().stringLength(300),
  startDate: f.dateOnly(),
  endDate: f.dateOnly().nullable(),
  /** Allowed values: "Active", "On Hold", "Completed", "Cancelled". */
  status: f.string().required().regex('^(Active|On Hold|Completed|Cancelled)$'),
}

function validateProjectDates(v: { startDate: string; endDate: string | null }) {
  const results: ValidationResult[] = []
  if (v.startDate === DefaultDateOnly) {
    results.push(validationResult('StartDate is required.', ['StartDate']))
  }

  if (v.endDate !== null && v.startDate !== DefaultDateOnly && v.endDate < v.startDate) {
    results.push(validationResult('EndDate cannot be earlier than StartDate.', ['EndDate']))
  }

  return results
}

export const UpdateProjectDetailsRequestDto = dto(detailsFields, validateProjectDates)
export type UpdateProjectDetailsRequestDto = InferDto<typeof UpdateProjectDetailsRequestDto>

const base = dto({
  name: detailsFields.name,
  location: detailsFields.location,
  budget: f.decimal().range('0', '9999999999999999.99').decimalPrecision(18, 2),
  startDate: detailsFields.startDate,
  endDate: detailsFields.endDate,
  status: detailsFields.status,
}, validateProjectDates)

/** Request body for updating a project. */
export const UpdateProjectRequestDto = new DefaultedDtoSchema<InferDto<typeof base>>(
  base.shape, base.validator, { status: 'Active' })
export type UpdateProjectRequestDto = InferDto<typeof base>
