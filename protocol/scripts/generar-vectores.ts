// Vectores compartidos entre los SDK de CoatiPay (JS, Python, PHP).
//
// Un mismo juego de casos —entrada y salida esperada— que los tres SDK tienen
// que reproducir. Donde cada SDK implementa lo mismo por su cuenta (la firma
// EIP-712 se hashea a mano en Python y en PHP; la verificación de webhooks la
// escribió cada uno a su manera), una divergencia deja de ser una sorpresa en
// producción: es un test rojo.
//
// Salida: protocol/vectors/*.json, publicados dentro del paquete npm. Cada SDK
// guarda una copia y su CI comprueba que es la publicada.
//
// Uso:
//   npm run generate:vectores     # escribe los ficheros
//   npm run check:vectores        # sale con 1 si difieren de lo que se genera
//
// Las salidas esperadas no se escriben a mano: las calculan viem (firma) y
// node:crypto (HMAC). El separador de dominio de cada red, además, lo contrasta
// con el USDC desplegado `npm run check:dominios`.
import { createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { domainSeparator, hashMessage, hashTypedData } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { docUrl, ERROR_CATALOG, type ErrorCategory, type ErrorDefinition } from '../src/errors'
import {
  RECEIVE_WITH_AUTHORIZATION_TYPES,
  type SupportedChain,
  usdcDomain,
} from '../src/erc3009'
import { intentIdOf, intentRef, isPaymentIntentId, PAYMENT_INTENT_ID_PATTERN } from '../src/intent'
import {
  isRefundId,
  parseRefundSourceProofMessage,
  REFUND_AUTHORIZATION_TTL_SECONDS,
  REFUND_ID_PATTERN,
  REFUND_SOURCE_PROOF_MAX_AGE_SECONDS,
  refundNonce,
  refundSourceProofMessage,
  refundTypedData,
} from '../src/refund'

export const DIRECTORIO = resolve(__dirname, '../vectors')

/// Versión del formato de los vectores. Sube si cambia la forma de un fichero.
/// 2: el nonce lleva dentro la cartera del comercio (ADR-009 §3).
const FORMATO = 2

// ── nonce ──────────────────────────────────────────────────────────

/// Carteras de comercio de prueba: las cuentas 1 y 2 de Anvil/Hardhat,
/// públicas. Dos, para que se vea que el mismo cobro con otro comercio da
/// otro nonce. La segunda va en minúsculas: la cartera se normaliza.
const COMERCIO = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const
const OTRO_COMERCIO = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc' as const

function vectoresNonce() {
  const casos: [string, string][] = [
    ['pi_V1StGXR8_Z5jdHi6B-myT', COMERCIO],
    ['pi_V1StGXR8_Z5jdHi6B-myT', OTRO_COMERCIO], // mismo cobro, otro comercio: otro nonce
    ['pi_a', COMERCIO],
    ['0xdeadbeef', COMERCIO], // parece hexadecimal: se hashea como texto
    ['pi_ñandú', COMERCIO], // no ASCII: UTF-8
  ]
  return {
    formato: FORMATO,
    descripcion:
      'El nonce de la autorización ERC-3009 es el id on-chain del cobro (ADR-009 §3): keccak256(abi.encode(merchant, ref)), donde merchant es la cartera del comercio (address, 32 bytes con ceros a la izquierda) y ref = keccak256 de los bytes UTF-8 del id del cobro. Nunca del id leído como hexadecimal. Es lo que calcula SettlementHub.intentIdOf. Los casos de `rechazados` se rechazan con un error, sin hashear: su hash daría un nonce que parece válido y no es el de ningún cobro.',
    casos: casos.map(([intent_id, merchant]) => ({
      intent_id,
      merchant,
      ref: intentRef(intent_id),
      nonce: intentIdOf(merchant, intent_id),
    })),
    rechazados: [
      { intent_id: '', merchant: COMERCIO, motivo: 'id vacío' },
      { intent_id: '   ', merchant: COMERCIO, motivo: 'id de solo espacios' },
      {
        intent_id: `0x${'ab'.repeat(32)}`,
        merchant: COMERCIO,
        motivo: 'el id ya es un id on-chain (bytes32): hashearlo otra vez daría otro nonce',
      },
      {
        intent_id: 'pi_a',
        merchant: '0x0000000000000000000000000000000000000000',
        motivo: 'cartera cero: el hub no registra un comercio cero',
      },
      { intent_id: 'pi_a', merchant: '0x1234', motivo: 'la cartera no es una dirección' },
    ],
  }
}

// ── id de cobro ────────────────────────────────────────────────────

function vectoresIds() {
  const aceptados = [
    'pi_V1StGXR8_Z5jdHi6B-myT0k1', // la forma que da la API: pi_ + nanoid(24)
    'pi_a',
    'pi_-_-',
    'pi_0123456789ABCDEFGHIJabcdefghij',
  ]
  const rechazados: { id: string; motivo: string }[] = [
    { id: '', motivo: 'vacío' },
    { id: 'pi_', motivo: 'nada después del prefijo' },
    { id: 'PI_abc', motivo: 'el prefijo va en minúsculas' },
    { id: 'whk_abc', motivo: 'no es un id de cobro' },
    { id: '../webhooks', motivo: 'cambiaría la ruta' },
    { id: 'pi_abc/cancel', motivo: '`/` cambiaría la ruta' },
    { id: 'pi_abc/../../webhooks', motivo: '`/` y `..` cambiarían la ruta' },
    { id: 'pi_abc?limit=1', motivo: '`?` empezaría una consulta' },
    { id: 'pi_abc#x', motivo: '`#` empezaría un fragmento' },
    { id: 'pi_abc%2F', motivo: '`%` es un escape' },
    { id: 'pi_abc.def', motivo: '`.` no está en la forma' },
    { id: ' pi_abc', motivo: 'espacio delante' },
    { id: 'pi_abc ', motivo: 'espacio detrás' },
    { id: 'pi_abc\n', motivo: 'salto de línea final: el `$` de Python (re.match) y PHP (sin D) lo acepta' },
    { id: 'pi_abc\r\nX-Otra: 1', motivo: 'salto de línea en medio' },
    { id: 'pi_ñandú', motivo: 'no ASCII' },
    { id: `0x${'ab'.repeat(32)}`, motivo: 'es un id on-chain, no el id del cobro' },
  ]
  // El generador se comprueba a sí mismo: un caso mal clasificado no se escribe.
  for (const id of aceptados) {
    if (!isPaymentIntentId(id)) throw new Error(`aceptado que no cumple la forma: ${JSON.stringify(id)}`)
  }
  for (const { id } of rechazados) {
    if (isPaymentIntentId(id)) throw new Error(`rechazado que cumple la forma: ${JSON.stringify(id)}`)
  }
  return {
    formato: FORMATO,
    descripcion:
      'La forma del id de un cobro (pi_…) que los SDK comprueban antes de ponerlo en una ruta (/payment_intents/<id>, …/cancel, …/authorize). Con otra forma lanzan un error sin hacer la petición. `patron` es la expresión entera: sin salto de línea al final (en Python usa re.fullmatch; en PHP, el modificador D). Los aceptados se codifican como componente de ruta, que los deja igual.',
    patron: PAYMENT_INTENT_ID_PATTERN.source,
    aceptados,
    rechazados,
  }
}

// ── autorización ERC-3009 ──────────────────────────────────────────

/// Clave de prueba pública (la cuenta 0 de Anvil/Hardhat). Nunca tiene fondos
/// en las redes de CoatiPay: sirve para que la firma sea reproducible.
const CLAVE_DE_PRUEBA = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const
const HUB_DE_PRUEBA = '0x00000000000000000000000000000000000c0a71' as const

async function vectoresAutorizacion() {
  const pagador = privateKeyToAccount(CLAVE_DE_PRUEBA)
  const casos = []
  for (const [red, intentId, importe] of [
    ['base-sepolia', 'pi_V1StGXR8_Z5jdHi6B-myT', 1_500_000n],
    ['base', 'pi_V1StGXR8_Z5jdHi6B-myT', 1_500_000n],
    ['base-sepolia', 'pi_a', 300_000n],
  ] as const satisfies readonly [SupportedChain, string, bigint][]) {
    const dominio = usdcDomain(red)
    const mensaje = {
      from: pagador.address,
      to: HUB_DE_PRUEBA,
      value: importe,
      validAfter: 0n,
      validBefore: 1_790_000_000n,
      nonce: intentIdOf(COMERCIO, intentId),
    }
    const tipado = {
      domain: dominio,
      types: RECEIVE_WITH_AUTHORIZATION_TYPES,
      primaryType: 'ReceiveWithAuthorization' as const,
      message: mensaje,
    }
    const firma = await pagador.signTypedData(tipado)
    casos.push({
      entrada: {
        chain: red,
        intent_id: intentId,
        merchant: COMERCIO,
        amount: importe.toString(),
        payer_private_key: CLAVE_DE_PRUEBA,
        settlement_hub: HUB_DE_PRUEBA,
        valid_after: '0',
        valid_before: '1790000000',
      },
      esperado: {
        domain: dominio,
        domain_separator: domainSeparator({ domain: dominio }),
        message: {
          from: mensaje.from,
          to: mensaje.to,
          value: mensaje.value.toString(),
          validAfter: '0',
          validBefore: '1790000000',
          nonce: mensaje.nonce,
        },
        digest: hashTypedData(tipado),
        /// 65 bytes: r ‖ s ‖ v, con `s` bajo y `v` 27/28 (el USDC rechaza el resto).
        signature: firma,
        /// El cuerpo de `POST /v1/payment_intents/:id/authorize`.
        api_body: {
          payer: pagador.address,
          valid_after: '0',
          valid_before: '1790000000',
          nonce: mensaje.nonce,
          signature: firma,
        },
      },
    })
  }
  return {
    formato: FORMATO,
    descripcion:
      'Autorizaciones ERC-3009 ReceiveWithAuthorization. Dominio EIP-712: el del USDC de la red (name "USDC" en Base Sepolia y "USD Coin" en Base, version "2"). La clave de prueba es pública (cuenta 0 de Anvil): la firma es determinista (RFC 6979) y con s bajo.',
    casos,
  }
}

// ── reembolsos (ADR-010) ───────────────────────────────────────────

/// El pagador del cobro que se reembolsa: la cuenta 3 de Anvil/Hardhat. El
/// comercio firma con la clave de prueba (cuenta 0): es su cartera de origen.
const PAGADOR_DEL_COBRO = '0x90F79bf6EB2c4f870365E785982E1f101E93b906' as const

async function vectoresReembolso() {
  const comercio = privateKeyToAccount(CLAVE_DE_PRUEBA)

  // ── forma del id ──
  const aceptados = ['re_V1StGXR8_Z5jdHi6B-myT0k1', 're_a', 're_-_-']
  const rechazadosId: { id: string; motivo: string }[] = [
    { id: '', motivo: 'vacío' },
    { id: 're_', motivo: 'nada después del prefijo' },
    { id: 'RE_abc', motivo: 'el prefijo va en minúsculas' },
    { id: 'pi_V1StGXR8_Z5jdHi6B-myT', motivo: 'es un id de cobro: su nonce no sería el de ningún reembolso' },
    { id: 're_abc/cancel', motivo: '`/` cambiaría la ruta' },
    { id: 're_abc\n', motivo: 'salto de línea final: el `$` de Python (re.match) y PHP (sin D) lo acepta' },
    { id: ' re_abc', motivo: 'espacio delante' },
    { id: 're_ñandú', motivo: 'no ASCII' },
    { id: `0x${'ab'.repeat(32)}`, motivo: 'ya es un bytes32, no el id del reembolso' },
  ]
  for (const id of aceptados) {
    if (!isRefundId(id)) throw new Error(`aceptado que no cumple la forma: ${JSON.stringify(id)}`)
  }
  for (const { id } of rechazadosId) {
    if (isRefundId(id)) throw new Error(`rechazado que cumple la forma: ${JSON.stringify(id)}`)
    let lanzo = false
    try {
      refundNonce(id)
    } catch {
      lanzo = true
    }
    if (!lanzo) throw new Error(`refundNonce no rechaza: ${JSON.stringify(id)}`)
  }

  // ── autorización TransferWithAuthorization ──
  const validAfter = 1_789_996_400n
  const validBefore = validAfter + BigInt(REFUND_AUTHORIZATION_TTL_SECONDS)
  const autorizaciones = []
  for (const [red, refundId, importe] of [
    ['base-sepolia', 're_V1StGXR8_Z5jdHi6B-myT0k1', 1_500_000n],
    ['base', 're_V1StGXR8_Z5jdHi6B-myT0k1', 1_500_000n],
    ['base-sepolia', 're_a', 1n],
  ] as const satisfies readonly [SupportedChain, string, bigint][]) {
    const tipado = refundTypedData({
      chain: red,
      from: comercio.address,
      to: PAGADOR_DEL_COBRO,
      value: importe,
      validAfter,
      validBefore,
      refundId,
    })
    const firma = await comercio.signTypedData(tipado)
    const m = tipado.message
    autorizaciones.push({
      entrada: {
        chain: red,
        refund_id: refundId,
        source: comercio.address,
        destination: PAGADOR_DEL_COBRO,
        amount: importe.toString(),
        source_private_key: CLAVE_DE_PRUEBA,
        valid_after: validAfter.toString(),
        valid_before: validBefore.toString(),
      },
      esperado: {
        domain: tipado.domain,
        domain_separator: domainSeparator({ domain: tipado.domain }),
        primary_type: tipado.primaryType,
        message: {
          from: m.from,
          to: m.to,
          value: m.value.toString(),
          validAfter: m.validAfter.toString(),
          validBefore: m.validBefore.toString(),
          nonce: m.nonce,
        },
        digest: hashTypedData(tipado),
        signature: firma,
        /// El cuerpo de `POST /v1/refunds/:id/signature`.
        api_body: {
          from: comercio.address,
          valid_after: validAfter.toString(),
          valid_before: validBefore.toString(),
          signature: firma,
        },
      },
    })
  }
  const base = {
    chain: 'base-sepolia' as const,
    from: comercio.address,
    to: PAGADOR_DEL_COBRO,
    value: 1_500_000n,
    validAfter,
    validBefore,
    refundId: 're_a',
  }
  const rechazadasAut = [
    { cambio: { to: comercio.address }, motivo: 'el origen es el destino' },
    { cambio: { from: '0x0000000000000000000000000000000000000000' }, motivo: 'origen cero' },
    { cambio: { to: '0x1234' }, motivo: 'el destino no es una dirección' },
    { cambio: { value: 0n }, motivo: 'importe cero' },
    { cambio: { validBefore: validAfter }, motivo: 'la ventana se cierra cuando se abre' },
    { cambio: { refundId: 'pi_a' }, motivo: 'no es un id de reembolso' },
  ].map(({ cambio, motivo }) => {
    const p = { ...base, ...cambio }
    let lanzo = false
    try {
      refundTypedData(p)
    } catch {
      lanzo = true
    }
    if (!lanzo) throw new Error(`refundTypedData no rechaza: ${motivo}`)
    return {
      entrada: {
        chain: p.chain,
        refund_id: p.refundId,
        source: p.from,
        destination: p.to,
        amount: p.value.toString(),
        valid_after: p.validAfter.toString(),
        valid_before: p.validBefore.toString(),
      },
      motivo,
    }
  })

  // ── prueba de que una cartera es del comercio ──
  const pruebas = []
  for (const [merchantId, address, chainId] of [
    ['mid_3f9a1c0e5b7d2a4c6e8f0a1b', comercio.address, 84532],
    // en minúsculas: el mensaje lleva siempre el checksum EIP-55
    ['mid_3f9a1c0e5b7d2a4c6e8f0a1b', comercio.address.toLowerCase(), 8453],
  ] as const) {
    const issuedAt = 1_789_996_400
    const mensaje = refundSourceProofMessage({ merchantId, address, chainId, issuedAt })
    pruebas.push({
      entrada: { merchant_id: merchantId, address, chain_id: chainId, issued_at: issuedAt },
      esperado: {
        message: mensaje,
        /// EIP-191: keccak256("\x19Ethereum Signed Message:\n" + longitud en bytes + mensaje).
        hash: hashMessage(mensaje),
        signature: await comercio.signMessage({ message: mensaje }),
      },
    })
  }
  const valido = pruebas[0]?.esperado.message as string
  const mensajesRechazados = [
    { message: valido.replace(comercio.address, comercio.address.toLowerCase()), motivo: 'cartera sin checksum' },
    { message: `${valido}\n`, motivo: 'salto de línea final' },
    { message: `${valido}\nOtra: 1`, motivo: 'una línea de más' },
    { message: valido.replace('CoatíPay', 'CoatiPay'), motivo: 'otro título' },
    { message: valido.replace('Z', '.000Z'), motivo: 'la fecha con fracción' },
    { message: valido.replace('\n', '\r\n'), motivo: 'saltos de línea CRLF' },
    { message: valido.replace('mid_', 'pi_'), motivo: 'no es un id de comercio' },
  ]
  for (const { message, motivo } of mensajesRechazados) {
    if (message === valido) throw new Error(`el rechazado no cambia el mensaje: ${motivo}`)
    if (parseRefundSourceProofMessage(message) !== null) throw new Error(`se acepta: ${motivo}`)
  }

  return {
    formato: FORMATO,
    descripcion:
      'Reembolsos (ADR-010). El comercio devuelve USDC al pagador firmando un ERC-3009 TransferWithAuthorization desde una de sus carteras de origen; el relayer de la API solo paga el gas. El nonce es refundNonce(id) = keccak256(abi.encode(keccak256("CoatiPay refund"), keccak256(utf8(id)))): una firma ejecuta ese reembolso una vez, y nunca coincide con el nonce de un cobro. Dominio EIP-712: el del USDC de la red. La clave de prueba es pública (cuenta 0 de Anvil).',
    ids: {
      descripcion:
        'La forma del id de un reembolso (re_…), que los SDK comprueban antes de ponerlo en una ruta y que refundNonce exige: con otra forma, error y sin hash. `patron` es la expresión entera (Python: re.fullmatch; PHP: modificador D).',
      patron: REFUND_ID_PATTERN.source,
      aceptados,
      rechazados: rechazadosId,
    },
    nonces: aceptados.map((refund_id) => ({ refund_id, nonce: refundNonce(refund_id) })),
    autorizacion: {
      descripcion:
        'TransferWithAuthorization (mismos campos que ReceiveWithAuthorization, otro tipo primario y otro digest). `from` es la cartera de origen, `to` el pagador del cobro. La API prepara una ventana de `ttl_segundos` desde ahora. Los `rechazados` lanzan un error al construir los datos tipados, sin firmar.',
      ttl_segundos: REFUND_AUTHORIZATION_TTL_SECONDS,
      casos: autorizaciones,
      rechazados: rechazadasAut,
    },
    prueba_de_origen: {
      descripcion:
        'El texto que firma una cartera (EIP-191 personal_sign, o ERC-1271 si es un contrato) para ser cartera de origen del comercio: título, comercio, cartera con checksum EIP-55, id de la red y fecha UTC ISO 8601 sin fracción, unidas con \\n y sin salto final. La API lo reconstruye y lo compara byte a byte; rechaza una prueba de más de `antiguedad_maxima_segundos` o de otra red. Los `rechazados` no son una prueba aunque se parezcan.',
      antiguedad_maxima_segundos: REFUND_SOURCE_PROOF_MAX_AGE_SECONDS,
      casos: pruebas,
      rechazados: mensajesRechazados,
    },
  }
}

// ── webhooks ───────────────────────────────────────────────────────

export type MotivoWebhook = 'malformed_header' | 'timestamp_out_of_tolerance' | 'no_matching_signature'

/// La verificación de referencia. Cabecera `X-Signature: t=<segundos>,v1=<hex>`:
///   1. Partes separadas por comas, sin espacios alrededor. Cada parte es
///      `clave=valor`: una sin `=`, o sin clave, es cabecera mal formada.
///   2. Un solo `t`, solo dígitos. Al menos un `v1`. Otras claves se ignoran.
///   3. |ahora − t| ≤ tolerancia (300 s por defecto), límite incluido.
///   4. HMAC-SHA256 del secreto sobre `<t>.<cuerpo>`, en hex minúsculas:
///      vale si coincide con CUALQUIER `v1` (rotación de secretos).
export function verificarWebhook(
  cuerpo: string,
  cabecera: string,
  secreto: string,
  ahora: number,
  tolerancia = 300,
): { ok: true } | { ok: false; motivo: MotivoWebhook } {
  const ts: string[] = []
  const firmas: string[] = []
  for (const bruta of cabecera.split(',')) {
    const parte = bruta.trim()
    const igual = parte.indexOf('=')
    if (igual <= 0) return { ok: false, motivo: 'malformed_header' }
    const clave = parte.slice(0, igual)
    const valor = parte.slice(igual + 1)
    if (clave === 't') ts.push(valor)
    if (clave === 'v1') firmas.push(valor)
  }
  const t = ts[0]
  if (ts.length !== 1 || t === undefined || !/^\d+$/.test(t) || firmas.length === 0) {
    return { ok: false, motivo: 'malformed_header' }
  }
  if (Math.abs(ahora - Number(t)) > tolerancia) {
    return { ok: false, motivo: 'timestamp_out_of_tolerance' }
  }
  const esperada = createHmac('sha256', secreto).update(`${t}.${cuerpo}`).digest('hex')
  return firmas.includes(esperada) ? { ok: true } : { ok: false, motivo: 'no_matching_signature' }
}

function vectoresWebhooks() {
  const secreto = 'whsec_vector_de_prueba'
  const ahora = 1_790_000_000
  const evento = {
    id: 'evt_0123456789abcdef0123456789abcdef',
    type: 'payment_intent.settled',
    created: ahora - 5,
    data: {
      id: 'pi_V1StGXR8_Z5jdHi6B-myT',
      merchant_id: 'mid_ejemplo',
      amount: 1500000,
      currency: 'usdc',
      chain: 'base',
      status: 'settled',
      node_operator: '0x00000000000000000000000000000000000000aa',
      payer_address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
      tx_hash: `0x${'ab'.repeat(32)}`,
      fee_amount: 22500,
      metadata: { order_id: 'o_1' },
      created_at: ahora - 600,
      expires_at: ahora + 1200,
      settled_at: ahora - 5,
    },
  }
  const cuerpo = JSON.stringify(evento)
  const firma = (t: number | string, s = secreto, c = cuerpo) =>
    createHmac('sha256', s).update(`${t}.${c}`).digest('hex')
  const buena = firma(ahora)
  const mala = firma(ahora, 'whsec_otro')

  const casos: { nombre: string; cabecera: string; cuerpo?: string; ahora?: number; tolerancia?: number }[] = [
    { nombre: 'valida', cabecera: `t=${ahora},v1=${buena}` },
    { nombre: 'en_el_limite_de_la_tolerancia', cabecera: `t=${ahora - 300},v1=${firma(ahora - 300)}` },
    { nombre: 'fuera_de_tolerancia', cabecera: `t=${ahora - 301},v1=${firma(ahora - 301)}` },
    { nombre: 'del_futuro_fuera_de_tolerancia', cabecera: `t=${ahora + 301},v1=${firma(ahora + 301)}` },
    { nombre: 'tolerancia_propia', cabecera: `t=${ahora - 600},v1=${firma(ahora - 600)}`, tolerancia: 900 },
    { nombre: 'cuerpo_alterado', cabecera: `t=${ahora},v1=${buena}`, cuerpo: cuerpo.replace('1500000', '1500001') },
    { nombre: 'otro_secreto', cabecera: `t=${ahora},v1=${mala}` },
    { nombre: 'rotacion_la_buena_segunda', cabecera: `t=${ahora},v1=${mala},v1=${buena}` },
    { nombre: 'rotacion_la_buena_primera', cabecera: `t=${ahora},v1=${buena},v1=${mala}` },
    { nombre: 'claves_desconocidas_se_ignoran', cabecera: `t=${ahora},v0=abc,v1=${buena},v2=def` },
    { nombre: 'espacios_tras_las_comas', cabecera: `t=${ahora}, v1=${buena}` },
    { nombre: 'firma_en_mayusculas', cabecera: `t=${ahora},v1=${buena.toUpperCase()}` },
    { nombre: 'sin_t', cabecera: `v1=${buena}` },
    { nombre: 'sin_v1', cabecera: `t=${ahora}` },
    { nombre: 'parte_sin_igual', cabecera: `t=${ahora},v1` },
    { nombre: 'clave_vacia', cabecera: `t=${ahora},=${buena}` },
    { nombre: 't_con_exponente', cabecera: `t=1e9,v1=${firma('1e9')}` },
    { nombre: 't_decimal', cabecera: `t=${ahora}.5,v1=${firma(`${ahora}.5`)}` },
    { nombre: 't_negativo', cabecera: `t=-${ahora},v1=${firma(`-${ahora}`)}` },
    { nombre: 't_repetido', cabecera: `t=${ahora},t=${ahora},v1=${buena}` },
    { nombre: 'cabecera_vacia', cabecera: '' },
  ]

  return {
    formato: FORMATO,
    descripcion:
      'Verificación de la cabecera X-Signature (t=<segundos>,v1=<hex>): partes separadas por comas (se ignoran los espacios alrededor), cada una clave=valor; un solo t, solo dígitos; al menos un v1; otras claves se ignoran. Vale si |ahora − t| ≤ tolerancia (300 s por defecto, límite incluido) y el HMAC-SHA256 del secreto sobre "<t>.<cuerpo>", en hex minúsculas, coincide con CUALQUIER v1. Orden: formato, tolerancia, firma. Motivos: malformed_header, timestamp_out_of_tolerance, no_matching_signature.',
    secreto,
    ahora,
    tolerancia_por_defecto: 300,
    cuerpo,
    evento,
    casos: casos.map((c) => {
      const r = verificarWebhook(c.cuerpo ?? cuerpo, c.cabecera, secreto, c.ahora ?? ahora, c.tolerancia)
      return {
        nombre: c.nombre,
        cabecera: c.cabecera,
        ...(c.cuerpo !== undefined ? { cuerpo: c.cuerpo } : {}),
        ...(c.tolerancia !== undefined ? { tolerancia: c.tolerancia } : {}),
        esperado: r.ok ? { valida: true } : { valida: false, motivo: r.motivo },
      }
    }),
  }
}

// ── errores ────────────────────────────────────────────────────────

/// La clase de error de cada categoría. Las que no tienen clase propia
/// (not_found, conflict, unavailable, internal) usan la base.
const CLASES: Record<ErrorCategory, string> = {
  auth: 'AuthError',
  validation: 'ValidationError',
  not_found: 'CoatiPaySDKError',
  conflict: 'CoatiPaySDKError',
  payment: 'PaymentError',
  routing: 'RoutingError',
  rate_limit: 'RateLimitError',
  unavailable: 'CoatiPaySDKError',
  internal: 'CoatiPaySDKError',
}

type Respuesta = { status: number; cuerpo: string } | null

type Interpretacion =
  | { ok: true }
  | { ok: false; clase: string; code: string; status: number | null; param: string | null; doc_url: string }

const esObjeto = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/// Cómo interpreta un SDK la respuesta HTTP de la API, o su ausencia
/// (implementación de referencia; de aquí salen los casos esperados):
///   1. Sin respuesta (red, DNS, timeout) → NetworkError, status null.
///   2. Un cuerpo que no es JSON → NetworkError con el status, sea cual sea
///      (un 502 en HTML del proxy, un 200 que no es JSON).
///   3. 2xx con JSON → éxito.
///   4. Un error de CoatiPay es un objeto JSON cuyo `error` es un objeto con
///      `code` de texto no vacío → la clase de su categoría (la base si el SDK
///      no conoce el código); `param` null si no viene; sin `doc_url`, la
///      página del código.
///   5. Cualquier otro JSON de error (sin `error`, o el `error` de texto que
///      pone Fastify por defecto) no es de CoatiPay → NetworkError con el status.
/// NetworkError tiene code `network_error` y hereda de CoatiPaySDKError.
export function interpretarRespuesta(r: Respuesta): Interpretacion {
  const deRed = (status: number | null): Interpretacion => ({
    ok: false,
    clase: 'NetworkError',
    code: 'network_error',
    status,
    param: null,
    doc_url: docUrl('network_error'),
  })
  if (r === null) return deRed(null)
  let cuerpo: unknown
  try {
    cuerpo = JSON.parse(r.cuerpo)
  } catch {
    return deRed(r.status)
  }
  if (r.status >= 200 && r.status < 300) return { ok: true }
  const error = esObjeto(cuerpo) ? cuerpo.error : undefined
  if (!esObjeto(error) || typeof error.code !== 'string' || error.code === '') return deRed(r.status)
  const definicion = (ERROR_CATALOG as Record<string, ErrorDefinition>)[error.code]
  return {
    ok: false,
    clase: definicion ? CLASES[definicion.category] : 'CoatiPaySDKError',
    code: error.code,
    status: r.status,
    param: typeof error.param === 'string' ? error.param : null,
    doc_url: typeof error.doc_url === 'string' ? error.doc_url : docUrl(error.code),
  }
}

function vectoresErrores() {
  const deLaApi = (code: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      error: { code, message: 'Mensaje de la API', param: null, doc_url: docUrl(code), ...extra },
    })

  const casos: { nombre: string; respuesta: Respuesta }[] = [
    { nombre: 'exito', respuesta: { status: 200, cuerpo: '{"id":"pi_1","status":"created"}' } },
    { nombre: 'error_de_la_api', respuesta: { status: 409, cuerpo: deLaApi('payment_in_progress') } },
    { nombre: 'error_de_la_api_con_su_clase', respuesta: { status: 401, cuerpo: deLaApi('invalid_api_key') } },
    {
      nombre: 'error_con_param',
      respuesta: { status: 400, cuerpo: deLaApi('amount_below_minimum', { param: 'amount' }) },
    },
    {
      nombre: 'error_sin_doc_url',
      respuesta: {
        status: 400,
        cuerpo: JSON.stringify({ error: { code: 'invalid_request', message: 'm', param: 'amount' } }),
      },
    },
    { nombre: 'codigo_desconocido', respuesta: { status: 418, cuerpo: deLaApi('codigo_de_una_api_mas_nueva') } },
    { nombre: 'sin_respuesta', respuesta: null },
    { nombre: 'proxy_502_en_html', respuesta: { status: 502, cuerpo: '<html><body>502 Bad Gateway</body></html>' } },
    { nombre: 'proxy_503_vacio', respuesta: { status: 503, cuerpo: '' } },
    {
      nombre: 'error_por_defecto_de_fastify',
      respuesta: {
        status: 500,
        cuerpo: '{"statusCode":500,"error":"Internal Server Error","message":"boom"}',
      },
    },
    { nombre: 'json_sin_error', respuesta: { status: 500, cuerpo: '{"message":"boom"}' } },
    { nombre: 'error_sin_code', respuesta: { status: 400, cuerpo: '{"error":{"message":"m"}}' } },
    { nombre: 'error_con_code_vacio', respuesta: { status: 400, cuerpo: '{"error":{"code":"","message":"m"}}' } },
    { nombre: 'json_que_no_es_objeto', respuesta: { status: 400, cuerpo: '["invalid_request"]' } },
    { nombre: 'exito_que_no_es_json', respuesta: { status: 200, cuerpo: 'OK' } },
  ]

  return {
    formato: FORMATO,
    descripcion:
      'Cada código del catálogo con su estado HTTP, su categoría y la clase de error que lanza el SDK. Todas heredan de CoatiPaySDKError. Un código que el SDK no conoce (una API más nueva) lanza CoatiPaySDKError, nunca un fallo.',
    codigos: Object.fromEntries(
      Object.entries(ERROR_CATALOG).map(([codigo, { http, category }]) => [
        codigo,
        { http, category, clase: CLASES[category] },
      ]),
    ),
    desconocido: { code: 'codigo_que_no_existe', clase: 'CoatiPaySDKError' },
    respuestas: {
      descripcion:
        'Cómo interpreta el SDK la respuesta HTTP de una llamada, o su ausencia. Un error de CoatiPay es un objeto JSON cuyo `error` es un objeto con `code` de texto no vacío: lanza la clase de su categoría, con `param` null si no viene y, sin `doc_url`, la página del código. Sin respuesta (red, DNS, timeout), un cuerpo que no es JSON (aunque sea un 2xx) o un JSON de error que no es de CoatiPay → NetworkError: code network_error, hereda de CoatiPaySDKError, con `status` (el HTTP, o null si no hubo respuesta). Un 2xx con JSON es éxito. `respuesta` null = no hubo respuesta.',
      casos: casos.map((c) => {
        const r = interpretarRespuesta(c.respuesta)
        return {
          nombre: c.nombre,
          respuesta: c.respuesta,
          esperado: r.ok
            ? { ok: true }
            : {
                ok: false,
                clase: r.clase,
                code: r.code,
                ...(r.clase === 'NetworkError' ? { status: r.status } : {}),
                param: r.param,
                doc_url: r.doc_url,
              },
        }
      }),
    },
  }
}

// ── salida ─────────────────────────────────────────────────────────

export async function generarVectores(): Promise<Record<string, string>> {
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`
  return {
    'nonce.json': json(vectoresNonce()),
    'ids.json': json(vectoresIds()),
    'autorizacion.json': json(await vectoresAutorizacion()),
    'reembolso.json': json(await vectoresReembolso()),
    'webhooks.json': json(vectoresWebhooks()),
    'errores.json': json(vectoresErrores()),
  }
}

async function main() {
  const ficheros = await generarVectores()
  if (process.argv.includes('--check')) {
    const distintos = Object.entries(ficheros).filter(([nombre, contenido]) => {
      try {
        return readFileSync(resolve(DIRECTORIO, nombre), 'utf8') !== contenido
      } catch {
        return true
      }
    })
    if (distintos.length) {
      console.error(`Vectores desactualizados: ${distintos.map(([n]) => n).join(', ')}`)
      console.error('Regenera con: npm run generate:vectores')
      process.exit(1)
    }
    console.log(`OK — ${Object.keys(ficheros).length} ficheros de vectores al día`)
  } else {
    mkdirSync(DIRECTORIO, { recursive: true })
    for (const [nombre, contenido] of Object.entries(ficheros)) {
      writeFileSync(resolve(DIRECTORIO, nombre), contenido)
    }
    console.log(`Escritos ${Object.keys(ficheros).length} ficheros en ${DIRECTORIO}`)
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
