import { encodeEventTopics, type Hex, parseAbiItem, toHex } from 'viem'
import { describe, expect, it, vi } from 'vitest'
import {
  type ChainClient,
  PUBLIC_RPC_URLS,
  parseRpcUrlList,
  resolveRpcUrls,
  verifyRefundTransfer,
  verifyUsdcTransfer,
} from '../src'

// USDC de Base Sepolia, el comercio y un tercero cualquiera.
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'
const OTRO_TOKEN = '0x4200000000000000000000000000000000000006'
const DESTINO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const OTRO = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'
const PAGADOR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const TX = `0x${'ab'.repeat(32)}` as Hex

const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
const APPROVAL = parseAbiItem(
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
)

function transferLog(opts: { token?: string; to?: string; value: bigint }) {
  return {
    address: opts.token ?? USDC,
    topics: encodeEventTopics({
      abi: [TRANSFER],
      eventName: 'Transfer',
      args: { from: PAGADOR, to: (opts.to ?? DESTINO) as Hex },
    }),
    data: toHex(opts.value, { size: 32 }),
  }
}

/** Un cliente que solo sabe devolver un recibo (o fallar), como el RPC. */
function cliente(recibo: unknown) {
  const getTransactionReceipt = vi.fn(async () => {
    if (recibo instanceof Error) throw recibo
    return recibo
  })
  return { client: { getTransactionReceipt } as unknown as ChainClient, getTransactionReceipt }
}

function recibo(logs: unknown[], status: 'success' | 'reverted' = 'success') {
  return { status, logs }
}

describe('verifyUsdcTransfer', () => {
  it('acepta una transferencia de USDC al destino por el importe exacto', async () => {
    const { client, getTransactionReceipt } = cliente(recibo([transferLog({ value: 50_000n })]))
    const r = await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)
    expect(r).toEqual({ valid: true })
    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: TX })
  })

  it('acepta un importe mayor que el esperado', async () => {
    const { client } = cliente(recibo([transferLog({ value: 50_001n })]))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({ valid: true })
  })

  // El fallo que motivó centralizar esta función: una copia multiplicaba el
  // importe por 1e6 otra vez. El importe entra en unidades base y se compara tal cual.
  it('compara en unidades base, sin volver a escalar el importe', async () => {
    const { client } = cliente(recibo([transferLog({ value: 50_000n })]))
    expect((await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).valid).toBe(true)
    const { client: c2 } = cliente(recibo([transferLog({ value: 49_999n })]))
    expect(await verifyUsdcTransfer(c2, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'insufficient_amount',
    })
  })

  it('rechaza un importe menor', async () => {
    const { client } = cliente(recibo([transferLog({ value: 1n })]))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 2, USDC)).toEqual({
      valid: false,
      reason: 'insufficient_amount',
    })
  })

  it('rechaza una transferencia a otro destinatario', async () => {
    const { client } = cliente(recibo([transferLog({ to: OTRO, value: 50_000n })]))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'wrong_recipient',
    })
  })

  it('no distingue mayúsculas en el destino ni en la dirección del USDC', async () => {
    const { client } = cliente(
      recibo([{ ...transferLog({ value: 50_000n }), address: USDC.toLowerCase() }]),
    )
    expect(await verifyUsdcTransfer(client, TX, DESTINO.toLowerCase(), 50_000, USDC)).toEqual({
      valid: true,
    })
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC.toUpperCase())).toEqual({
      valid: true,
    })
  })

  it('rechaza una transacción revertida aunque traiga el evento', async () => {
    const { client } = cliente(recibo([transferLog({ value: 50_000n })], 'reverted'))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'transaction_failed',
    })
  })

  it('rechaza un recibo sin eventos', async () => {
    const { client } = cliente(recibo([]))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'no_usdc_transfer_found',
    })
  })

  it('ignora el Transfer de otro token, aunque vaya al destino', async () => {
    const { client } = cliente(recibo([transferLog({ token: OTRO_TOKEN, value: 10n ** 18n })]))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'no_usdc_transfer_found',
    })
  })

  it('ignora otros eventos del USDC (Approval no es un pago)', async () => {
    const approval = {
      address: USDC,
      topics: encodeEventTopics({
        abi: [APPROVAL],
        eventName: 'Approval',
        args: { owner: PAGADOR, spender: DESTINO },
      }),
      data: toHex(50_000n, { size: 32 }),
    }
    const { client } = cliente(recibo([approval]))
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'no_usdc_transfer_found',
    })
  })

  it('encuentra el Transfer del USDC entre otros eventos', async () => {
    const { client } = cliente(
      recibo([
        transferLog({ token: OTRO_TOKEN, to: OTRO, value: 1n }),
        transferLog({ value: 50_000n }),
      ]),
    )
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({ valid: true })
  })

  // Solo mira el PRIMER Transfer de USDC. Con varios, si el primero no va al
  // destino la respuesta es «no»: falla cerrada, nunca da por bueno un pago
  // que no se pueda atribuir.
  it('con varios Transfer de USDC decide por el primero y falla cerrada', async () => {
    const { client } = cliente(
      recibo([transferLog({ to: OTRO, value: 50_000n }), transferLog({ value: 50_000n })]),
    )
    expect(await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).toEqual({
      valid: false,
      reason: 'wrong_recipient',
    })
  })

  it('devuelve verification_failed y conserva el error si el RPC falla', async () => {
    const fallo = new Error('HTTP 429')
    const { client } = cliente(fallo)
    const r = await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)
    expect(r).toEqual({ valid: false, reason: 'verification_failed', error: fallo })
  })

  it('un evento malformado no se da por bueno', async () => {
    const { client } = cliente(recibo([{ ...transferLog({ value: 0n }), data: '0x' }]))
    const r = await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)
    expect(r.valid).toBe(false)
    expect(r.reason).toBe('verification_failed')
  })

  it('un evento sin destinatario indexado no se da por bueno', async () => {
    const log = transferLog({ value: 50_000n })
    const { client } = cliente(recibo([{ ...log, topics: log.topics.slice(0, 2) }]))
    expect((await verifyUsdcTransfer(client, TX, DESTINO, 50_000, USDC)).valid).toBe(false)
  })
})

// ── verifyRefundTransfer (ADR-010 §5.3) ─────────────────────────────

// El comercio devuelve desde su cartera de cobro (DESTINO, arriba) o desde una
// cartera de origen registrada; el reembolso va al PAGADOR.
const COBRO = DESTINO
const REGISTRADA = '0x90F79bf6EB2c4f870365E785982E1f101E93b906'
const BLOQUE_DEL_PAGO = 1_000n

function transferDe(opts: { from: string; to?: string; value: bigint; token?: string }) {
  return {
    address: opts.token ?? USDC,
    topics: encodeEventTopics({
      abi: [TRANSFER],
      eventName: 'Transfer',
      args: { from: opts.from as Hex, to: (opts.to ?? PAGADOR) as Hex },
    }),
    data: toHex(opts.value, { size: 32 }),
  }
}

function reciboEn(logs: unknown[], blockNumber = BLOQUE_DEL_PAGO + 1n, status: 'success' | 'reverted' = 'success') {
  return { status, logs, blockNumber }
}

const reembolso = (extra: Partial<Parameters<typeof verifyRefundTransfer>[1]> = {}) => ({
  txHash: TX,
  usdcAddress: USDC,
  allowedSources: [COBRO, REGISTRADA],
  destination: PAGADOR,
  amount: 50_000n,
  afterBlock: BLOQUE_DEL_PAGO,
  ...extra,
})

describe('verifyRefundTransfer', () => {
  it('acepta una transferencia de una cartera de origen al pagador por el importe exacto', async () => {
    const { client, getTransactionReceipt } = cliente(reciboEn([transferDe({ from: COBRO, value: 50_000n })]))
    expect(await verifyRefundTransfer(client, reembolso())).toEqual({
      valid: true,
      from: COBRO,
      blockNumber: BLOQUE_DEL_PAGO + 1n,
    })
    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: TX })
  })

  it('acepta cualquier cartera de origen, y dice de cuál salió (con checksum)', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: REGISTRADA.toLowerCase(), value: 50_000n })]))
    const r = await verifyRefundTransfer(client, reembolso({ allowedSources: [COBRO, REGISTRADA.toLowerCase()] }))
    expect(r.valid).toBe(true)
    expect(r.from).toBe(REGISTRADA)
  })

  it('acepta el importe como number', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: COBRO, value: 50_000n })]))
    expect((await verifyRefundTransfer(client, reembolso({ amount: 50_000 }))).valid).toBe(true)
  })

  it('no distingue mayúsculas en destino, orígenes ni USDC', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: COBRO, value: 50_000n, token: USDC.toLowerCase() })]))
    const r = await verifyRefundTransfer(
      client,
      reembolso({
        usdcAddress: USDC.toUpperCase().replace('0X', '0x'),
        destination: PAGADOR.toLowerCase(),
        allowedSources: [COBRO.toUpperCase().replace('0X', '0x')],
      }),
    )
    expect(r.valid).toBe(true)
  })

  // A diferencia de x402, pagar de más no es ese reembolso.
  it('rechaza un importe mayor o menor', async () => {
    for (const value of [50_001n, 49_999n]) {
      const { client } = cliente(reciboEn([transferDe({ from: COBRO, value })]))
      expect(await verifyRefundTransfer(client, reembolso())).toEqual({
        valid: false,
        reason: 'wrong_amount',
        blockNumber: BLOQUE_DEL_PAGO + 1n,
      })
    }
  })

  // Lo que impide D7: quien robe la clave de API no puede pagar el reembolso
  // con su dinero y dejar el registro diciendo que el comercio devolvió.
  it('rechaza una transferencia que no sale de una cartera de origen', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: OTRO, value: 50_000n })]))
    expect((await verifyRefundTransfer(client, reembolso())).reason).toBe('source_not_allowed')
  })

  it('el pagador nunca es origen de su propio reembolso, aunque esté en la lista', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: PAGADOR, value: 50_000n })]))
    const r = await verifyRefundTransfer(client, reembolso({ allowedSources: [COBRO, PAGADOR.toLowerCase()] }))
    expect(r.reason).toBe('source_not_allowed')
  })

  it('lanza si no queda ninguna cartera de origen distinta del destino', async () => {
    const { client } = cliente(reciboEn([]))
    await expect(verifyRefundTransfer(client, reembolso({ allowedSources: [] }))).rejects.toThrow()
    await expect(verifyRefundTransfer(client, reembolso({ allowedSources: [PAGADOR] }))).rejects.toThrow()
  })

  it('lanza con un importe cero o negativo', async () => {
    const { client } = cliente(reciboEn([]))
    await expect(verifyRefundTransfer(client, reembolso({ amount: 0n }))).rejects.toThrow()
    await expect(verifyRefundTransfer(client, reembolso({ amount: -1 }))).rejects.toThrow()
  })

  it('rechaza una transferencia a otro destinatario', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: COBRO, to: OTRO, value: 50_000n })]))
    expect((await verifyRefundTransfer(client, reembolso())).reason).toBe('wrong_recipient')
  })

  it('rechaza una transferencia del mismo bloque del pago o anterior', async () => {
    for (const bloque of [BLOQUE_DEL_PAGO, BLOQUE_DEL_PAGO - 1n]) {
      const { client } = cliente(reciboEn([transferDe({ from: COBRO, value: 50_000n })], bloque))
      expect(await verifyRefundTransfer(client, reembolso())).toEqual({
        valid: false,
        reason: 'transfer_before_payment',
        blockNumber: bloque,
      })
    }
  })

  it('rechaza una transacción revertida aunque traiga el evento', async () => {
    const { client } = cliente(reciboEn([transferDe({ from: COBRO, value: 50_000n })], undefined, 'reverted'))
    expect((await verifyRefundTransfer(client, reembolso())).reason).toBe('transaction_failed')
  })

  it('ignora el Transfer de otro token y otros eventos del USDC', async () => {
    const aprobacion = {
      address: USDC,
      topics: encodeEventTopics({ abi: [APPROVAL], eventName: 'Approval', args: { owner: COBRO, spender: PAGADOR } }),
      data: toHex(50_000n, { size: 32 }),
    }
    const { client } = cliente(
      reciboEn([transferDe({ from: COBRO, value: 50_000n, token: OTRO_TOKEN }), aprobacion]),
    )
    expect((await verifyRefundTransfer(client, reembolso())).reason).toBe('no_usdc_transfer_found')
  })

  // Un multisig o un lote puede emitir otros Transfer: vale cualquiera que cuadre.
  it('encuentra el Transfer que cuadra entre otros, en cualquier posición', async () => {
    const { client } = cliente(
      reciboEn([
        transferDe({ from: COBRO, to: OTRO, value: 50_000n }),
        transferDe({ from: COBRO, value: 1n }),
        transferDe({ from: OTRO, value: 50_000n }),
        transferDe({ from: REGISTRADA, value: 50_000n }),
      ]),
    )
    const r = await verifyRefundTransfer(client, reembolso())
    expect(r.valid).toBe(true)
    expect(r.from).toBe(REGISTRADA)
  })

  it('el motivo dice qué no cuadra: destino, luego origen, luego importe', async () => {
    const motivo = async (logs: unknown[]) =>
      (await verifyRefundTransfer(cliente(reciboEn(logs)).client, reembolso())).reason
    // origen y destino buenos en Transfer distintos no son un reembolso
    expect(
      await motivo([transferDe({ from: COBRO, to: OTRO, value: 50_000n }), transferDe({ from: OTRO, value: 50_000n })]),
    ).toBe('source_not_allowed')
    expect(
      await motivo([transferDe({ from: OTRO, value: 50_000n }), transferDe({ from: COBRO, value: 7n })]),
    ).toBe('wrong_amount')
  })

  it('un evento sin destinatario indexado no se da por bueno', async () => {
    const log = transferDe({ from: COBRO, value: 50_000n })
    const { client } = cliente(reciboEn([{ ...log, topics: log.topics.slice(0, 2) }]))
    expect((await verifyRefundTransfer(client, reembolso())).valid).toBe(false)
  })

  it('un Transfer con un tema de más no es el del USDC', async () => {
    const log = transferDe({ from: COBRO, value: 50_000n })
    const { client } = cliente(reciboEn([{ ...log, topics: [...log.topics, toHex(1n, { size: 32 })] }]))
    expect((await verifyRefundTransfer(client, reembolso())).reason).toBe('no_usdc_transfer_found')
  })

  it('devuelve verification_failed y conserva el error si el RPC falla', async () => {
    const fallo = new Error('RPC caído')
    const { client } = cliente(fallo)
    expect(await verifyRefundTransfer(client, reembolso())).toEqual({
      valid: false,
      reason: 'verification_failed',
      error: fallo,
    })
  })
})

describe('parseRpcUrlList', () => {
  it('parte por comas, recorta y descarta vacíos', () => {
    expect(parseRpcUrlList(' https://a , ,https://b,')).toEqual(['https://a', 'https://b'])
  })

  it('sin valor devuelve una lista vacía', () => {
    expect(parseRpcUrlList(undefined)).toEqual([])
    expect(parseRpcUrlList('')).toEqual([])
  })
})

describe('resolveRpcUrls', () => {
  it('pone primero el principal, luego los de respaldo y al final el público', () => {
    expect(resolveRpcUrls('https://p', ['https://f1', 'https://f2'])).toEqual([
      'https://p',
      'https://f1',
      'https://f2',
      PUBLIC_RPC_URLS.baseSepolia,
    ])
  })

  it('usa el RPC público de mainnet fuera de testnet', () => {
    expect(resolveRpcUrls('https://p', [], false)).toEqual(['https://p', PUBLIC_RPC_URLS.base])
  })

  it('no repite direcciones, tampoco el público si ya venía', () => {
    expect(
      resolveRpcUrls(PUBLIC_RPC_URLS.baseSepolia, ['https://f', 'https://f', PUBLIC_RPC_URLS.baseSepolia]),
    ).toEqual([PUBLIC_RPC_URLS.baseSepolia, 'https://f'])
  })
})
