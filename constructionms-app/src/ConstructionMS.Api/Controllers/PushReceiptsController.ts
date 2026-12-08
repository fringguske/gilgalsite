import { PushReceiptRequestDto } from '@/ConstructionMS.Application/DTOs/Notifications/PushDtos'
import type { PushDeliveryProcessor } from '@/ConstructionMS.Infrastructure/Services/Notifications/PushDeliveryProcessor'
import { isValidPushReceipt } from '@/ConstructionMS.Infrastructure/Services/Notifications/PushReceiptToken'
import { ApiResponse } from '../Common/ApiResponse'
import { ControllerBase, type ActionResult, type ControllerMetadata } from '../Common/ControllerBase'

/**
 * The phone confirms it received a push. No sign-in is needed (the phone's session may have expired); the
 * receipt code in the push proves it, and it can only mark that one push as delivered.
 */
export class PushReceiptsControllerImpl extends ControllerBase {
  constructor(private readonly deliveries: PushDeliveryProcessor) { super() }

  async record(): Promise<ActionResult> {
    const request = await this.fromBody(PushReceiptRequestDto)
    if (!isValidPushReceipt(request.deliveryId, request.token)) {
      return this.badRequest(ApiResponse.fail<string>('The receipt is not valid.'))
    }
    const found = await this.deliveries.recordReceiptAsync(request.deliveryId)
    if (!found) return this.notFound(ApiResponse.fail<string>('The push was not found.'))
    return this.noContent()
  }
}

export const PushReceiptsController: ControllerMetadata<PushReceiptsControllerImpl> = {
  route: 'push-receipts',
  allowAnonymous: true,
  create: services => new PushReceiptsControllerImpl(services.pushDeliveryProcessor),
  actions: [
    { method: 'POST', template: '', allowAnonymous: true, rateLimit: 'push-receipt', handler: c => c.record() },
  ],
}
