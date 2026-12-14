/** An earlier request for the same thing (building, material, quantity and unit) that is still in progress. */
export interface OpenDuplicateDto {
  id: number
  reference: string
  requestedByName: string | null
  requestedAt: string
  quantity: number
  unit: string
  materialName: string
  projectName: string
}
