import type { PaymentIntent } from './payment-intent'
import type { Refund } from './refund'

/**
 * One event per status change of a payment intent or a refund. Delivery is at
 * least once and not ordered: deduplicate by `id`, and trust `data.status` and
 * `created` over the order of arrival. A `payment_intent.settled` can follow
 * an `expired` or `cancelled` one (see `PaymentIntentStatus`); a refund can go
 * back from `processing` to `pending` (see `RefundStatus`), and that is not an
 * event: the next one is `refund.processing` again.
 */
export type PaymentIntentEventType =
  | 'payment_intent.created'
  | 'payment_intent.settled'
  | 'payment_intent.expired'
  | 'payment_intent.cancelled'

export type RefundEventType =
  | 'refund.created'
  | 'refund.processing'
  | 'refund.succeeded'
  | 'refund.failed'
  | 'refund.canceled'

export type WebhookEventType = PaymentIntentEventType | RefundEventType

/** `data` is the payment intent or the refund, by the prefix of `type`. */
export type WebhookEvent =
  | { id: string; type: PaymentIntentEventType; created: number; data: PaymentIntent }
  | { id: string; type: RefundEventType; created: number; data: Refund }
