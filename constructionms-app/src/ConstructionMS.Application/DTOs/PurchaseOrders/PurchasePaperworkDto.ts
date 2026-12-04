export type PurchasePaperKind = 'order' | 'delivery' | 'invoice' | 'payment'

export interface PurchasePaperDto {
  kind: PurchasePaperKind
  id: number
  reference: string
  date: string
  detail: string
  path: string | null
}

export interface PurchasePaperworkDto {
  request: {
    id: number
    projectName: string
    materialName: string
    headline: string
    waitingOn: string | null
  }
  orders: {
    order: PurchasePaperDto
    next: { owner: string; detail: string; path: string | null } | null
    records: PurchasePaperDto[]
  }[]
}
