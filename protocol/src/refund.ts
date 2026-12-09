// SPDX-License-Identifier: Apache-2.0
//
// Refunds (ADR-010). A refund moves USDC straight from one of the merchant's
// wallets to the wallet that paid, with an ERC-3009 `TransferWithAuthorization`
// the merchant signs. CoatiPay never holds the money: an API relayer only pays
// the gas. Nothing here touches the contracts.
//
// Single source of truth for the SDK (builds what the merchant signs) and the
// API (checks it), like `intent.ts` for payments. The three SDKs reproduce it
// through `vectors/reembolso.json`.

import { type Address, encodeAbiParameters, getAddress, type Hex, isAddress, keccak256, toHex, zeroAddress } from 'viem'
import { type SupportedChain, TRANSFER_WITH_AUTHORIZATION_TYPES, type UsdcEip712Domain, usdcDomain } from './erc3009'

/**
 * The shape of a refund id: `re_` followed by ASCII letters, digits, `_` or
 * `-`, and nothing else. As with `PAYMENT_INTENT_ID_PATTERN`, the SDKs check
 * it before putting an id into a request path (in Python use `re.fullmatch`,
 * in PHP the `D` modifier: their `$` accepts a trailing newline).
 */
export const REFUND_ID_PATTERN = /^re_[A-Za-z0-9_-]+$/

export function isRefundId(id: string): boolean {
  return REFUND_ID_PATTERN.test(id)
}

/** Domain tag of `refundNonce`: a refund nonce can never be a payment's. */
const REFUND_NONCE_TAG = keccak256(toHex('CoatiPay refund'))

/**
 * The ERC-3009 nonce of a refund (ADR-010 §6):
 * `keccak256(abi.encode(keccak256("CoatiPay refund"), keccak256(utf8(id))))`.
 *
 * USDC lets each wallet use a nonce once, so a signature can execute that
 * refund, once; and the `AuthorizationUsed(wallet, nonce)` event USDC emits
 * shows on-chain which refund a transfer was. Signing again for the same
 * refund is safe: same nonce, only one can go through.
 *
 * Throws on anything that is not a refund id (see `REFUND_ID_PATTERN`): a
 * nonce computed from a payment id or a typo would look valid and belong to
 * no refund.
 */
export function refundNonce(refundId: string): Hex {
  if (!isRefundId(refundId)) {
    throw new Error(`refundNonce: not a refund id (re_…): ${JSON.stringify(refundId)}`)
  }
  return keccak256(
    encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [REFUND_NONCE_TAG, keccak256(toHex(refundId))]),
  )
}

/**
 * How long a refund authorization the API prepares stays valid: one hour
 * from `validAfter` (ADR-010 §5.1). If it is not executed by then, the refund
 * goes back to `pending` and the merchant signs again.
 */
export const REFUND_AUTHORIZATION_TTL_SECONDS = 3600

export interface RefundAuthorizationParams {
  chain: SupportedChain
  /** The source wallet: one of the merchant's refund sources (ADR-010 §5.2). */
  from: string
  /** The wallet that paid (`payer_address` of the payment). */
  to: string
  /** USDC base units (6 decimals). */
  value: bigint
  validAfter: bigint
  validBefore: bigint
  refundId: string
}

export interface RefundTypedData {
  domain: UsdcEip712Domain
  types: typeof TRANSFER_WITH_AUTHORIZATION_TYPES
  primaryType: 'TransferWithAuthorization'
  message: {
    from: Address
    to: Address
    value: bigint
    validAfter: bigint
    validBefore: bigint
    nonce: Hex
  }
}

function direccion(campo: string, valor: string): Address {
  if (!isAddress(valor, { strict: false })) {
    throw new Error(`refundTypedData: ${campo} is not an address: ${JSON.stringify(valor)}`)
  }
  const normalizada = getAddress(valor)
  if (normalizada === zeroAddress) throw new Error(`refundTypedData: ${campo} is the zero address`)
  return normalizada
}

/**
 * The EIP-712 typed data of a refund: the USDC `TransferWithAuthorization`
 * the merchant signs with the source wallet. The signature fixes source,
 * destination, amount and nonce: whoever submits it cannot change any of it.
 *
 * Rejects what would make a refund that cannot exist: a zero or malformed
 * address, source equal to destination (a payer cannot "refund" themselves
 * so the records say the merchant paid it back), a zero amount, or a window
 * that closes before it opens.
 */
export function refundTypedData(params: RefundAuthorizationParams): RefundTypedData {
  const from = direccion('from', params.from)
  const to = direccion('to', params.to)
  if (from === to) throw new Error('refundTypedData: the source wallet is the destination')
  if (params.value <= 0n) throw new Error('refundTypedData: value must be positive')
  if (params.validAfter < 0n) throw new Error('refundTypedData: validAfter must not be negative')
  if (params.validBefore <= params.validAfter) {
    throw new Error('refundTypedData: validBefore must be after validAfter')
  }
  return {
    domain: usdcDomain(params.chain),
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from,
      to,
      value: params.value,
      validAfter: params.validAfter,
      validBefore: params.validBefore,
      nonce: refundNonce(params.refundId),
    },
  }
}

// ── Proof that a wallet is the merchant's (ADR-010 §5.2) ─────────────

/**
 * How old a refund-source proof can be when the API checks it. A proof names
 * its time; an older one is rejected (`refund_source_proof_invalid`).
 */
export const REFUND_SOURCE_PROOF_MAX_AGE_SECONDS = 600

/** The shape of a merchant id (`mid_…`). */
const MERCHANT_ID_PATTERN = /^mid_[A-Za-z0-9_-]+$/

export interface RefundSourceProof {
  merchantId: string
  address: string
  chainId: number
  /** Unix seconds. Written in the message as UTC, ISO 8601, without fraction. */
  issuedAt: number
}

const TITULO = 'CoatíPay: autorizo esta cartera como origen de reembolsos'

/**
 * The text a wallet signs (EIP-191 `personal_sign`, or ERC-1271 for a
 * contract wallet) to become one of the merchant's refund sources. It names
 * the merchant, the wallet, the network and the time, so a proof is good for
 * one merchant, one wallet, one network, for a few minutes.
 *
 * Lines joined with `\n`, no trailing newline; the wallet's address with its
 * EIP-55 checksum. The API rebuilds the text from the fields it expects and
 * compares it byte for byte.
 */
export function refundSourceProofMessage(proof: RefundSourceProof): string {
  if (!MERCHANT_ID_PATTERN.test(proof.merchantId)) {
    throw new Error(`refundSourceProofMessage: not a merchant id (mid_…): ${JSON.stringify(proof.merchantId)}`)
  }
  if (!isAddress(proof.address, { strict: false })) {
    throw new Error(`refundSourceProofMessage: not an address: ${JSON.stringify(proof.address)}`)
  }
  const address = getAddress(proof.address)
  if (address === zeroAddress) throw new Error('refundSourceProofMessage: the zero address')
  if (!Number.isSafeInteger(proof.chainId) || proof.chainId <= 0) {
    throw new Error(`refundSourceProofMessage: invalid chainId: ${proof.chainId}`)
  }
  if (!Number.isSafeInteger(proof.issuedAt) || proof.issuedAt < 0) {
    throw new Error(`refundSourceProofMessage: issuedAt must be unix seconds: ${proof.issuedAt}`)
  }
  const fecha = new Date(proof.issuedAt * 1000).toISOString().replace('.000Z', 'Z')
  return [TITULO, `Comercio: ${proof.merchantId}`, `Cartera: ${address}`, `Red: ${proof.chainId}`, `Fecha: ${fecha}`].join(
    '\n',
  )
}

/**
 * Reads the fields back from a proof text. `null` unless the text is exactly
 * what `refundSourceProofMessage` writes for them: a text with anything added,
 * reordered or reformatted is not a proof.
 */
export function parseRefundSourceProofMessage(message: string): RefundSourceProof | null {
  const m = /^Comercio: (\S+)\nCartera: (\S+)\nRed: (\d+)\nFecha: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/.exec(
    message.startsWith(`${TITULO}\n`) ? message.slice(TITULO.length + 1) : '',
  )
  if (!m) return null
  const issuedAtMs = Date.parse(m[4] as string)
  if (Number.isNaN(issuedAtMs)) return null
  const proof: RefundSourceProof = {
    merchantId: m[1] as string,
    address: m[2] as string,
    chainId: Number(m[3]),
    issuedAt: issuedAtMs / 1000,
  }
  try {
    return refundSourceProofMessage(proof) === message ? { ...proof, address: getAddress(proof.address) } : null
  } catch {
    return null
  }
}
