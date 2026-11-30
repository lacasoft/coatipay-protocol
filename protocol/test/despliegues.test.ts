import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  erroresDeForma,
  MANIFIESTO,
  type Manifiesto,
  sinInmutables,
  sinMetadatos,
} from '../scripts/verificar-despliegues'
import { OPERATOR_SHARE_BPS, PROTOCOL_FEE_BPS, TREASURY_SHARE_BPS } from '../src'

const leer = () => JSON.parse(readFileSync(MANIFIESTO, 'utf8')) as Manifiesto
const raiz = resolve(MANIFIESTO, '../../..')

describe('manifiesto de despliegues', () => {
  it('el publicado no tiene errores de forma', () => {
    expect(erroresDeForma(leer())).toEqual([])
  })

  it('lleva el reparto del contrato', () => {
    const p = leer().activeDeployment.parameters
    expect([p.protocolFeeBps, p.operatorShareBps, p.treasuryShareBps]).toEqual([
      PROTOCOL_FEE_BPS,
      OPERATOR_SHARE_BPS,
      TREASURY_SHARE_BPS,
    ])
  })

  it('la prueba contra los contratos desplegados usa los activos', () => {
    const prueba = readFileSync(resolve(raiz, 'contracts/test/IntentSignerGateProd.fork.t.sol'), 'utf8')
    const { settlementHub, intentSignerGate } = leer().activeDeployment.contracts
    expect(prueba).toContain(`HUB = ${settlementHub.address}`)
    expect(prueba).toContain(`GATE = ${intentSignerGate.address}`)
  })

  it('señala una dirección que está a la vez activa y en el historial', () => {
    const m = leer()
    m.history[0]!.contracts.nodeRegistry!.address = m.activeDeployment.contracts.nodeRegistry.address
    expect(erroresDeForma(m)).toEqual([expect.stringContaining('ya está en activeDeployment.nodeRegistry')])
  })

  it('señala una dirección sin checksum', () => {
    const m = leer()
    const hub = m.activeDeployment.contracts.settlementHub
    hub.address = hub.address.toLowerCase() as typeof hub.address
    expect(erroresDeForma(m)).toEqual([expect.stringContaining('checksum')])
  })

  it('señala un contrato que falta', () => {
    const m = leer()
    delete (m.activeDeployment.contracts as Partial<typeof m.activeDeployment.contracts>).intentSignerGate
    expect(erroresDeForma(m)).toEqual(['activeDeployment no tiene: intentSignerGate'])
  })

  it('señala un reparto que no suma la comisión', () => {
    const m = leer()
    m.activeDeployment.parameters.treasuryShareBps = 44
    expect(erroresDeForma(m)).toEqual([expect.stringContaining('no suman')])
  })
})

describe('comparación del código', () => {
  it('pone a cero solo los huecos de los immutable', () => {
    expect(sinInmutables('0x11223344', { a: [{ start: 1, length: 2 }] })).toBe('0x11000044')
    expect(sinInmutables('0x11223344', undefined)).toBe('0x11223344')
  })

  it('quita los metadatos del final y nada más', () => {
    // Dos bytes de código, tres de metadatos y su longitud (0x0003).
    expect(sinMetadatos('0x6080aabbcc0003')).toBe('0x6080')
    expect(sinMetadatos('0x')).toBe('0x')
  })
})
