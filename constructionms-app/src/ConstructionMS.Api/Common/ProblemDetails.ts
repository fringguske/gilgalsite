import type { ValidationErrors } from '@/ConstructionMS.Application/Common/Validation'

/** Problem body returned when a request fails validation. */
export function validationProblemDetails(errors: ValidationErrors, traceId: string) {
  return {
    type: 'https://tools.ietf.org/html/rfc9110#section-15.5.1',
    title: 'One or more validation errors occurred.',
    status: 400,
    errors,
    traceId,
  }
}
