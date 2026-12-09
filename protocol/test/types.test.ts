import { describe, expectTypeOf, it } from 'vitest'
import type {
  PaymentIntent,
  PaymentIntentEventType,
  PaymentIntentStatus,
  Refund,
  RefundEventType,
  RefundStatus,
  WebhookEvent,
  WebhookEventType,
} from '../src'

// Comprobaciones de tipos: las verifica `tsc` (npm run typecheck), no vitest.
describe('public states and events', () => {
  it('there is no failed state', () => {
    expectTypeOf<PaymentIntentStatus>().toEqualTypeOf<
      'created' | 'settled' | 'expired' | 'cancelled'
    >()
  })

  it('one event per payment state, and no failed event', () => {
    expectTypeOf<PaymentIntentEventType>().toEqualTypeOf<`payment_intent.${PaymentIntentStatus}`>()
  })

  it('one event per refund state; going back to pending is not an event', () => {
    expectTypeOf<RefundEventType>().toEqualTypeOf<
      `refund.${Exclude<RefundStatus, 'pending'>}` | 'refund.created'
    >()
  })

  it('the events are those of payments and refunds', () => {
    expectTypeOf<WebhookEventType>().toEqualTypeOf<PaymentIntentEventType | RefundEventType>()
  })

  it('the type of an event says what its data is', () => {
    const datos = (e: WebhookEvent) => {
      if (e.type === 'refund.succeeded') expectTypeOf(e.data).toEqualTypeOf<Refund>()
      if (e.type === 'payment_intent.settled') expectTypeOf(e.data).toEqualTypeOf<PaymentIntent>()
    }
    void datos
  })
})
