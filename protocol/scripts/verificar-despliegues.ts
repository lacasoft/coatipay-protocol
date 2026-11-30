// Compara un manifiesto de `contracts/deployments/` con la cadena y dice, dato
// a dato, MATCH o MISMATCH.
//
// Uso: npm run check:despliegues -- [--fuente [--estricto]] [--rpc URL]
//   --fuente    compara además lo desplegado con lo compilado en
//               `contracts/out` (antes: `forge build`). Si difiere solo avisa:
//               un arreglo de contrato se mergea antes de desplegarse.
//   --estricto  con --fuente, que difiera también es un MISMATCH.
//   --rpc URL   otro RPC (por defecto, el público de Base Sepolia).
//
// Sale con 1 si algo no coincide. Si la red no responde, avisa y sale con 0: un
// RPC público caído no es un fallo nuestro. Un contrato en pausa, un traspaso
// de rol o un cambio de minStake en curso son AVISO: es el estado de hoy, no un
// error del manifiesto.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  type Address,
  type Hex,
  createPublicClient,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  zeroAddress,
} from 'viem'

const FUENTES = {
  stakeManager: 'StakeManager',
  nodeRegistry: 'NodeRegistry',
  intentSignerGate: 'IntentSignerGate',
  settlementHub: 'SettlementHub',
} as const
type Nombre = keyof typeof FUENTES
const NOMBRES = Object.keys(FUENTES) as Nombre[]

type Contrato = { address: Address; deployBlock: number; deployTx: Hex }
export type Manifiesto = {
  schemaVersion: number
  chainId: number
  activeDeployment: {
    deployer: Address
    contracts: Record<Nombre, Contrato & { runtimeCodeHash: Hex }>
    parameters: Record<
      | 'usdc'
      | 'minStakeUsdc'
      | 'minStakeDelaySeconds'
      | 'withdrawalTimelockSeconds'
      | 'protocolFeeBps'
      | 'operatorShareBps'
      | 'treasuryShareBps'
      | 'maxBatchSize',
      string | number
    >
    roles: Record<'treasury' | 'guardian' | 'intentSignerGateAdmin' | 'intentSignerKey', Address>
  }
  history: { name: string; replacedAt: string; contracts: Record<string, Contrato> }[]
}

/// Lo que se puede comprobar sin la cadena.
export function erroresDeForma(m: Manifiesto): string[] {
  const errores: string[] = []
  const vistas = new Map<string, string>()
  const faltan = NOMBRES.filter((n) => !m.activeDeployment.contracts[n])
  if (m.schemaVersion !== 2) errores.push(`schemaVersion ${m.schemaVersion}, se esperaba 2`)
  if (faltan.length) errores.push(`activeDeployment no tiene: ${faltan.join(', ')}`)
  const grupos: [string, Record<string, Contrato>][] = [
    ['activeDeployment', m.activeDeployment.contracts],
    ...m.history.map((h): [string, Record<string, Contrato>] => [h.name, h.contracts]),
  ]
  for (const [grupo, contratos] of grupos) {
    for (const [nombre, c] of Object.entries(contratos)) {
      const donde = `${grupo}.${nombre}`
      if (!isAddress(c.address) || getAddress(c.address) !== c.address) {
        errores.push(`${donde}: dirección sin checksum válido (${c.address})`)
        continue
      }
      const antes = vistas.get(c.address)
      if (antes) errores.push(`${donde}: la dirección ya está en ${antes}`)
      vistas.set(c.address, donde)
    }
  }
  const p = m.activeDeployment.parameters
  if (Number(p.operatorShareBps) + Number(p.treasuryShareBps) !== Number(p.protocolFeeBps)) {
    errores.push('parameters: operatorShareBps + treasuryShareBps no suman protocolFeeBps')
  }
  return errores
}

/// Pone a cero los huecos de los `immutable`: el compilador los deja en cero y
/// el constructor los rellena. Sus valores se comprueban con los getters.
export function sinInmutables(
  codigo: Hex,
  refs: Record<string, { start: number; length: number }[]> | undefined,
): Hex {
  let hex = codigo.slice(2)
  for (const { start, length } of Object.values(refs ?? {}).flat()) {
    hex = hex.slice(0, start * 2) + '0'.repeat(length * 2) + hex.slice((start + length) * 2)
  }
  return `0x${hex}`
}

/// Quita los metadatos CBOR del final (su longitud son los dos últimos bytes).
/// Llevan un hash que cambia con los comentarios y los remappings sin que cambie
/// nada de lo que se ejecuta: basta con no bajar los submódulos anidados.
export function sinMetadatos(codigo: Hex): Hex {
  const largo = (Number.parseInt(codigo.slice(-4), 16) + 2) * 2
  return codigo.length - 2 > largo ? (codigo.slice(0, -largo) as Hex) : codigo
}

const ABI = parseAbi([
  'function usdc() view returns (address)',
  'function treasury() view returns (address)',
  'function guardian() view returns (address)',
  'function pendingGuardian() view returns (address)',
  'function intentSigner() view returns (address)',
  'function stakeManager() view returns (address)',
  'function admin() view returns (address)',
  'function pendingAdmin() view returns (address)',
  'function signer() view returns (address)',
  'function paused() view returns (bool)',
  'function PROTOCOL_FEE_BPS() view returns (uint16)',
  'function OPERATOR_SHARE_BPS() view returns (uint16)',
  'function TREASURY_SHARE_BPS() view returns (uint16)',
  'function MAX_BATCH_SIZE() view returns (uint256)',
  'function WITHDRAWAL_TIMELOCK() view returns (uint256)',
  'function MIN_STAKE_DELAY() view returns (uint256)',
  'function minStake() view returns (uint256)',
  'function pendingMinStake() view returns (uint256)',
])
type Funcion = (typeof ABI)[number]['name']

/// La cadena respondió, y lo que dice es que ahí no está ese contrato.
const VEREDICTOS = new Set([
  'AbiDecodingDataSizeTooSmallError',
  'ContractFunctionZeroDataError',
  'ContractFunctionRevertedError',
  'ExecutionRevertedError',
])
/// No hubo respuesta, o fue «ahora no». Todo lo demás es un fallo y se ve.
const SIN_RED = new Set([
  'HttpRequestError',
  'TimeoutError',
  'LimitExceededRpcError',
  'InternalRpcError',
  'ResourceUnavailableRpcError',
])
/// Por nombre y en toda la cadena de causas: viem envuelve unos en otros.
function esAlguno(nombres: Set<string>, err: unknown): boolean {
  for (let e = err, i = 0; e instanceof Error && i < 10; e = e.cause, i++) {
    if (nombres.has(e.name)) return true
  }
  return false
}

const RAIZ = resolve(__dirname, '../..')
export const MANIFIESTO = resolve(RAIZ, 'contracts/deployments/sepolia.json')

async function main() {
  const { values: op } = parseArgs({
    options: {
      rpc: { type: 'string', default: 'https://sepolia.base.org' },
      manifiesto: { type: 'string', default: MANIFIESTO },
      out: { type: 'string', default: resolve(RAIZ, 'contracts/out') },
      fuente: { type: 'boolean', default: false },
      estricto: { type: 'boolean', default: false },
    },
  })
  const m = JSON.parse(readFileSync(op.manifiesto, 'utf8')) as Manifiesto

  let mal = 0
  const aviso = (t: string) => console.log(`::warning::AVISO     ${t}`)
  const dato = (que: string, manifiesto: unknown, cadena: unknown) => {
    if (String(manifiesto).toLowerCase() === String(cadena).toLowerCase()) {
      console.log(`MATCH     ${que}`)
      return
    }
    mal++
    console.error(`::error::MISMATCH  ${que}: manifiesto ${manifiesto}, cadena ${cadena}`)
  }

  const forma = erroresDeForma(m)
  for (const e of forma) console.error(`::error::MISMATCH  ${e}`)
  if (forma.length) process.exit(1)

  const { contracts: c, parameters: p, roles: r, deployer } = m.activeDeployment
  const cliente = createPublicClient({ transport: http(op.rpc, { retryCount: 3 }) })
  const leer = async (nombre: Nombre, functionName: Funcion): Promise<unknown> => {
    try {
      return await cliente.readContract({ address: c[nombre].address, abi: ABI, functionName })
    } catch (err) {
      if (esAlguno(VEREDICTOS, err)) return '(no responde: ahí no está ese contrato)'
      throw err
    }
  }

  const contrastar = async () => {
    dato('red', m.chainId, await cliente.getChainId())
    if (mal) return

    for (const nombre of NOMBRES) {
      const k = c[nombre]
      const codigo = (await cliente.getCode({ address: k.address })) ?? '0x'
      dato(`${nombre}: código desplegado`, k.runtimeCodeHash, keccak256(codigo))
      // Un RPC público puede no guardar transacciones antiguas.
      const recibo = await cliente.getTransactionReceipt({ hash: k.deployTx }).catch(() => null)
      if (recibo) {
        dato(`${nombre}: lo creó deployTx`, k.address, recibo.contractAddress)
        dato(`${nombre}: deployBlock`, k.deployBlock, recibo.blockNumber)
        dato(`${nombre}: deployer`, deployer, recibo.from)
      } else {
        aviso(`${nombre}: este RPC no devuelve su transacción de creación; no comprobada`)
      }
      if (!op.fuente) continue
      const { object, immutableReferences } = JSON.parse(
        readFileSync(resolve(op.out, `${FUENTES[nombre]}.sol/${FUENTES[nombre]}.json`), 'utf8'),
      ).deployedBytecode
      const ejecutable = (x: Hex) => sinMetadatos(sinInmutables(x, immutableReferences))
      if (ejecutable(object) === ejecutable(codigo)) {
        console.log(`MATCH     ${nombre}: el código de este checkout es el desplegado`)
      } else if (op.estricto) {
        mal++
        console.error(`::error::MISMATCH  ${nombre}: el código de este checkout no es el desplegado`)
      } else {
        aviso(`${nombre}: el código de este checkout no es el desplegado`)
      }
    }

    const esperado: [Nombre, Funcion, unknown][] = [
      ['settlementHub', 'usdc', p.usdc],
      ['settlementHub', 'treasury', r.treasury],
      ['settlementHub', 'guardian', r.guardian],
      ['settlementHub', 'intentSigner', c.intentSignerGate.address],
      ['settlementHub', 'PROTOCOL_FEE_BPS', p.protocolFeeBps],
      ['settlementHub', 'OPERATOR_SHARE_BPS', p.operatorShareBps],
      ['settlementHub', 'TREASURY_SHARE_BPS', p.treasuryShareBps],
      ['settlementHub', 'MAX_BATCH_SIZE', p.maxBatchSize],
      ['stakeManager', 'usdc', p.usdc],
      ['stakeManager', 'treasury', r.treasury],
      ['stakeManager', 'guardian', r.guardian],
      ['stakeManager', 'WITHDRAWAL_TIMELOCK', p.withdrawalTimelockSeconds],
      ['nodeRegistry', 'stakeManager', c.stakeManager.address],
      ['nodeRegistry', 'guardian', r.guardian],
      ['nodeRegistry', 'MIN_STAKE_DELAY', p.minStakeDelaySeconds],
      ['nodeRegistry', 'minStake', p.minStakeUsdc],
      ['intentSignerGate', 'admin', r.intentSignerGateAdmin],
    ]
    for (const [n, f, v] of esperado) dato(`${n}.${f}`, v, await leer(n, f))

    // La clave del gate a cero es el freno de emergencia puesto, no un error.
    const firmante = await leer('intentSignerGate', 'signer')
    if (firmante === zeroAddress) aviso('intentSignerGate.signer es cero: freno de emergencia puesto')
    else dato('intentSignerGate.signer', r.intentSignerKey, firmante)

    const enCurso: [Nombre, Funcion, unknown][] = [
      ['settlementHub', 'paused', false],
      ['stakeManager', 'paused', false],
      ['nodeRegistry', 'paused', false],
      ['settlementHub', 'pendingGuardian', zeroAddress],
      ['stakeManager', 'pendingGuardian', zeroAddress],
      ['nodeRegistry', 'pendingGuardian', zeroAddress],
      ['intentSignerGate', 'pendingAdmin', zeroAddress],
      ['nodeRegistry', 'pendingMinStake', 0n],
    ]
    for (const [n, f, reposo] of enCurso) {
      const v = await leer(n, f)
      if (v !== reposo) aviso(`${n}.${f} = ${v}`)
    }
  }

  let completo = true
  try {
    await contrastar()
  } catch (err) {
    if (!esAlguno(SIN_RED, err)) throw err
    completo = false
    aviso(`la red no respondió (${(err as Error).message.split('\n')[0]}); comprobación incompleta`)
  }
  if (mal) {
    console.error(`\nMISMATCH: ${mal} dato(s) no coinciden con la cadena`)
    process.exit(1)
  }
  if (completo) console.log('\nMATCH: el manifiesto coincide con la cadena')
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
