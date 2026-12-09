/**
 * - `pending`: created; waiting for the merchant's signature (or transfer).
 *   It does not expire. An error when signing keeps it here.
 * - `processing`: the signature was accepted and sent to the chain (or a
 *   `tx_hash` was registered); waiting for confirmation. If the transaction
 *   reverts or the signature expires unexecuted, it goes back to `pending`.
 * - `succeeded`: confirmed on-chain. Final.
 * - `failed`: impossible for a reason the merchant cannot fix from CoatiPay
 *   (`failure_code`). Final; frees its amount.
 * - `canceled`: canceled by the merchant before it was signed. Final; frees
 *   its amount.
 *
 * Only the chain moves a refund to `succeeded` (ADR-010 §4).
 */
export type RefundStatus = 'pending' | 'processing' | 'succeeded' | 'failed' | 'canceled'

export type RefundReason =
  | 'requested_by_customer'
  | 'duplicate'
  /** Created by CoatiPay: the merchant cancelled a payment that was already on its way (ADR-010 §2.1). */
  | 'cancellation_requested'
  | 'fraudulent'
  | 'other'

/**
 * - `signature`: the merchant signed a USDC `TransferWithAuthorization`; the
 *   API's relayer submitted it.
 * - `manual_transfer`: the merchant sent the USDC itself and registered the
 *   `tx_hash`.
 */
export type RefundMethod = 'signature' | 'manual_transfer'

/** Why a refund ended `failed`. */
export type RefundFailureCode = 'payer_blacklisted'

export interface Refund {
  /** `re_…` */
  id: string
  /** The payment it refunds (`pi_…`). */
  payment_intent: string
  /** USDC base units (6 decimals). */
  amount: number
  status: RefundStatus
  reason: RefundReason | null
  /**
   * The refund source the money leaves from (ADR-010 §5.2). `null` while
   * `pending` with no source chosen yet.
   */
  source: string | null
  /** The wallet that paid (`payer_address` of the payment). Fixed. */
  destination: string
  /** `null` while `pending`. */
  method: RefundMethod | null
  /** The refund's transaction, once there is one. */
  tx_hash: string | null
  /** The last recoverable error (the refund went back to `pending`), if any. */
  last_error: string | null
  /** Only on `failed`. */
  failure_code: RefundFailureCode | null
  metadata: Record<string, string>
  created_at: number
  updated_at: number
  succeeded_at: number | null
}

export interface CreateRefundParams {
  /** The payment to refund (`pi_…`). It must be `settled`. */
  payment_intent: string
  /** USDC base units. Default: everything not yet refunded. */
  amount?: number
  reason?: RefundReason
  metadata?: Record<string, string>
}

/** One of the merchant's refund sources (ADR-010 §5.2). */
export interface RefundSource {
  address: string
  /**
   * - `payment_wallet`: the merchant's current receiving wallet.
   * - `registered`: added from the dashboard, with a proof of ownership.
   *
   * The wallet that received each payment (`merchant_wallet`) is a source for
   * that payment's refunds without being listed.
   */
  kind: 'payment_wallet' | 'registered'
  /** When it was registered; `null` for `payment_wallet`. */
  created_at: number | null
}
