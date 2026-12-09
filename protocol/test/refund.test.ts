import { hashTypedData, keccak256, recoverMessageAddress, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, it } from 'vitest'
import {
  intentIdOf,
  isRefundId,
  parseRefundSourceProofMessage,
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  REFUND_AUTHORIZATION_TTL_SECONDS,
  refundNonce,
  refundSourceProofMessage,
  refundTypedData,
  TRANSFER_WITH_AUTHORIZATION_TYPES,
  usdcDomain,
} from '../src'

const COMERCIO = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const PAGADOR = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'

const base = {
  chain: 'base-sepolia' as const,
  from: COMERCIO.address,
  to: PAGADOR,
  value: 1_500_000n,
  validAfter: 1_789_996_400n,
  validBefore: 1_789_996_400n + BigInt(REFUND_AUTHORIZATION_TTL_SECONDS),
  refundId: 're_a',
}

describe('refundNonce', () => {
  it('es determinista y distinto por reembolso', () => {
    expect(refundNonce('re_a')).toBe(refundNonce('re_a'))
    expect(refundNonce('re_a')).not.toBe(refundNonce('re_b'))
  })

  it('no es el hash del id a secas: lleva la etiqueta de reembolso', () => {
    expect(refundNonce('re_a')).not.toBe(keccak256(toHex('re_a')))
  })

  it('nunca coincide con el nonce de un cobro con el mismo texto', () => {
    // intentIdOf(cartera, id) = keccak256(abi.encode(cartera, keccak256(id))): otra
    // primera palabra, otro hash. Con la etiqueta como «cartera» tampoco valdría:
    // la etiqueta no es una dirección.
    expect(refundNonce('re_a')).not.toBe(intentIdOf(COMERCIO.address, 're_a'))
  })

  it('rechaza lo que no es un id de reembolso', () => {
    for (const id of ['', 're_', 'pi_a', 'RE_a', 're_a\n', ' re_a', 're_a/cancel', 're_ñ', `0x${'ab'.repeat(32)}`]) {
      expect(() => refundNonce(id), JSON.stringify(id)).toThrow()
      expect(isRefundId(id)).toBe(false)
    }
  })
})

describe('refundTypedData', () => {
  it('construye un TransferWithAuthorization del USDC de la red con el nonce del reembolso', () => {
    const t = refundTypedData(base)
    expect(t.domain).toEqual(usdcDomain('base-sepolia'))
    expect(t.primaryType).toBe('TransferWithAuthorization')
    expect(t.message).toEqual({
      from: COMERCIO.address,
      to: PAGADOR,
      value: 1_500_000n,
      validAfter: base.validAfter,
      validBefore: base.validBefore,
      nonce: refundNonce('re_a'),
    })
  })

  it('normaliza las direcciones a checksum', () => {
    const t = refundTypedData({ ...base, from: COMERCIO.address.toLowerCase(), to: PAGADOR.toLowerCase() })
    expect(t.message.from).toBe(COMERCIO.address)
    expect(t.message.to).toBe(PAGADOR)
  })

  it('tiene los campos de ReceiveWithAuthorization, pero no es el mismo digest', () => {
    expect(TRANSFER_WITH_AUTHORIZATION_TYPES.TransferWithAuthorization).toEqual(
      RECEIVE_WITH_AUTHORIZATION_TYPES.ReceiveWithAuthorization,
    )
    const t = refundTypedData(base)
    const comoReceive = { ...t, types: RECEIVE_WITH_AUTHORIZATION_TYPES, primaryType: 'ReceiveWithAuthorization' as const }
    expect(hashTypedData(t)).not.toBe(hashTypedData(comoReceive))
  })

  it('el dominio cambia con la red', () => {
    expect(hashTypedData(refundTypedData(base))).not.toBe(hashTypedData(refundTypedData({ ...base, chain: 'base' })))
  })

  it('rechaza un reembolso que no puede existir', () => {
    const casos: Partial<typeof base>[] = [
      { to: COMERCIO.address },
      { to: COMERCIO.address.toLowerCase() },
      { from: '0x0000000000000000000000000000000000000000' },
      { to: '0x0000000000000000000000000000000000000000' },
      { from: '0x1234' },
      { value: 0n },
      { value: -1n },
      { validBefore: base.validAfter },
      { validBefore: base.validAfter - 1n },
      { validAfter: -1n, validBefore: 10n },
      { refundId: 'pi_a' },
    ]
    for (const cambio of casos) {
      expect(() => refundTypedData({ ...base, ...cambio }), JSON.stringify(cambio, (_, v) => String(v))).toThrow()
    }
  })
})

describe('prueba de cartera de origen', () => {
  const prueba = { merchantId: 'mid_3f9a', address: COMERCIO.address, chainId: 84532, issuedAt: 1_789_996_400 }

  it('nombra comercio, cartera, red y fecha', () => {
    expect(refundSourceProofMessage(prueba)).toBe(
      [
        'CoatíPay: autorizo esta cartera como origen de reembolsos',
        'Comercio: mid_3f9a',
        `Cartera: ${COMERCIO.address}`,
        'Red: 84532',
        'Fecha: 2026-09-21T13:13:20Z',
      ].join('\n'),
    )
  })

  it('lleva la cartera con checksum aunque llegue en minúsculas', () => {
    expect(refundSourceProofMessage({ ...prueba, address: COMERCIO.address.toLowerCase() })).toBe(
      refundSourceProofMessage(prueba),
    )
  })

  it('se lee de vuelta, y la firma recupera la cartera', async () => {
    const mensaje = refundSourceProofMessage(prueba)
    expect(parseRefundSourceProofMessage(mensaje)).toEqual(prueba)
    const firma = await COMERCIO.signMessage({ message: mensaje })
    expect(await recoverMessageAddress({ message: mensaje, signature: firma })).toBe(COMERCIO.address)
  })

  it('un texto que no es exactamente el canónico no es una prueba', () => {
    const m = refundSourceProofMessage(prueba)
    for (const malo of [
      '',
      `${m}\n`,
      `\n${m}`,
      `${m}\nOtra: 1`,
      m.replace('\n', '\r\n'),
      m.replace(COMERCIO.address, COMERCIO.address.toLowerCase()),
      m.replace('CoatíPay', 'CoatiPay'),
      m.replace('Z', '.000Z'),
      m.replace('mid_', 'pi_'),
      m.replace('84532', '084532'),
      m.replace('2026-09-21', '2026-02-31'),
      m.replace('Comercio: mid_3f9a\nCartera', 'Cartera'),
    ]) {
      expect(parseRefundSourceProofMessage(malo), JSON.stringify(malo)).toBeNull()
    }
  })

  it('rechaza campos que no se pueden escribir', () => {
    for (const cambio of [
      { merchantId: 'mid_a\nRed: 1' },
      { merchantId: 'pi_a' },
      { address: '0x1234' },
      { address: '0x0000000000000000000000000000000000000000' },
      { chainId: 0 },
      { chainId: 1.5 },
      { issuedAt: -1 },
      { issuedAt: 1.5 },
    ]) {
      expect(() => refundSourceProofMessage({ ...prueba, ...cambio }), JSON.stringify(cambio)).toThrow()
    }
  })
})
