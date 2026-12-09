import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { type Hex, hashMessage, hashTypedData, recoverMessageAddress, recoverTypedDataAddress } from 'viem'
import { describe, expect, it } from 'vitest'
import {
  type CoatiPayError,
  CoatiPaySDKError,
  classifyError,
  ERROR_CATALOG,
  NetworkError,
  parseRefundSourceProofMessage,
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  REFUND_ID_PATTERN,
  refundNonce,
  refundTypedData,
  TRANSFER_WITH_AUTHORIZATION_TYPES,
} from '../src'
import { DIRECTORIO, generarVectores } from '../scripts/generar-vectores'

/// El orden de la curva secp256k1: una firma con s > n/2 la rechaza el USDC.
const MITAD_DE_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n

const leer = (nombre: string) => JSON.parse(readFileSync(resolve(DIRECTORIO, nombre), 'utf8'))

describe('vectores compartidos entre SDK', () => {
  it('los ficheros publicados son los que genera el script', async () => {
    const generados = await generarVectores()
    for (const [nombre, contenido] of Object.entries(generados)) {
      expect(readFileSync(resolve(DIRECTORIO, nombre), 'utf8'), `${nombre}: npm run generate:vectores`).toBe(contenido)
    }
  })

  it('cada firma de autorización es del pagador, con s bajo y v 27/28', async () => {
    for (const c of leer('autorizacion.json').casos) {
      const e = c.esperado
      const tipado = {
        domain: e.domain,
        types: RECEIVE_WITH_AUTHORIZATION_TYPES,
        primaryType: 'ReceiveWithAuthorization' as const,
        message: {
          ...e.message,
          value: BigInt(e.message.value),
          validAfter: BigInt(e.message.validAfter),
          validBefore: BigInt(e.message.validBefore),
        },
      }
      expect(hashTypedData(tipado)).toBe(e.digest)
      const firmante = await recoverTypedDataAddress({ ...tipado, signature: e.signature as Hex })
      expect(firmante).toBe(e.api_body.payer)
      const s = BigInt(`0x${(e.signature as string).slice(66, 130)}`)
      expect(s <= MITAD_DE_N, 's bajo').toBe(true)
      expect(['1b', '1c']).toContain((e.signature as string).slice(-2))
    }
  })

  it('el nonce de cada autorización es el de su cobro y su comercio', () => {
    const clave = (id: string, comercio: string) => `${id}|${comercio.toLowerCase()}`
    const nonces = Object.fromEntries(
      leer('nonce.json').casos.map((c: { intent_id: string; merchant: string; nonce: string }) => [
        clave(c.intent_id, c.merchant),
        c.nonce,
      ]),
    )
    for (const c of leer('autorizacion.json').casos) {
      expect(c.esperado.message.nonce).toBe(nonces[clave(c.entrada.intent_id, c.entrada.merchant)])
    }
  })

  it('cada firma de reembolso es de la cartera de origen, con s bajo y v 27/28', async () => {
    const r = leer('reembolso.json')
    const nonces = Object.fromEntries(r.nonces.map((n: { refund_id: string; nonce: string }) => [n.refund_id, n.nonce]))
    for (const c of r.autorizacion.casos) {
      const e = c.esperado
      const tipado = {
        domain: e.domain,
        types: TRANSFER_WITH_AUTHORIZATION_TYPES,
        primaryType: 'TransferWithAuthorization' as const,
        message: {
          ...e.message,
          value: BigInt(e.message.value),
          validAfter: BigInt(e.message.validAfter),
          validBefore: BigInt(e.message.validBefore),
        },
      }
      expect(e.primary_type).toBe('TransferWithAuthorization')
      expect(hashTypedData(tipado)).toBe(e.digest)
      expect(e.message.nonce).toBe(nonces[c.entrada.refund_id])
      expect(e.message.from).toBe(c.entrada.source)
      expect(e.message.to).toBe(c.entrada.destination)
      const firmante = await recoverTypedDataAddress({ ...tipado, signature: e.signature as Hex })
      expect(firmante).toBe(e.api_body.from)
      expect(firmante).toBe(c.entrada.source)
      const sBajo = BigInt(`0x${(e.signature as string).slice(66, 130)}`)
      expect(sBajo <= MITAD_DE_N, 's bajo').toBe(true)
      expect(['1b', '1c']).toContain((e.signature as string).slice(-2))
    }
  })

  it('los reembolsos rechazados se rechazan y los nonces son los del paquete', () => {
    const r = leer('reembolso.json')
    expect(r.ids.patron).toBe(REFUND_ID_PATTERN.source)
    for (const n of r.nonces) expect(refundNonce(n.refund_id)).toBe(n.nonce)
    for (const { id } of r.ids.rechazados) expect(() => refundNonce(id), JSON.stringify(id)).toThrow()
    for (const { entrada, motivo } of r.autorizacion.rechazados) {
      expect(
        () =>
          refundTypedData({
            chain: entrada.chain,
            from: entrada.source,
            to: entrada.destination,
            value: BigInt(entrada.amount),
            validAfter: BigInt(entrada.valid_after),
            validBefore: BigInt(entrada.valid_before),
            refundId: entrada.refund_id,
          }),
        motivo,
      ).toThrow()
    }
  })

  it('cada prueba de origen la firma su cartera, y los textos rechazados no son prueba', async () => {
    const r = leer('reembolso.json').prueba_de_origen
    for (const c of r.casos) {
      const { message, hash, signature } = c.esperado
      expect(hashMessage(message)).toBe(hash)
      const leido = parseRefundSourceProofMessage(message)
      expect(leido?.address.toLowerCase()).toBe(c.entrada.address.toLowerCase())
      expect(await recoverMessageAddress({ message, signature })).toBe(leido?.address)
    }
    for (const { message, motivo } of r.rechazados) expect(parseRefundSourceProofMessage(message), motivo).toBeNull()
  })

  it('los errores cubren el catálogo entero', () => {
    expect(Object.keys(leer('errores.json').codigos).sort()).toEqual(Object.keys(ERROR_CATALOG).sort())
  })

  // Las clases de `respuestas` las pone la referencia del script; aquí se
  // contrastan con las clases reales de este paquete, que usa el SDK de JS.
  it('cada respuesta esperada es la clase que construye este paquete', () => {
    for (const c of leer('errores.json').respuestas.casos) {
      const e = c.esperado
      if (e.ok) continue
      const real =
        e.clase === 'NetworkError'
          ? new NetworkError('m', undefined, e.status)
          : classifyError({ code: e.code, message: 'm', param: e.param, doc_url: e.doc_url } as CoatiPayError)
      expect(real.name, c.nombre).toBe(e.clase)
      expect(real, c.nombre).toBeInstanceOf(CoatiPaySDKError)
      expect({ code: real.code, param: real.param, doc_url: real.doc_url }, c.nombre).toEqual({
        code: e.code,
        param: e.param,
        doc_url: e.doc_url,
      })
    }
  })
})
