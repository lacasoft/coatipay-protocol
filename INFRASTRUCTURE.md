# Guía de Infraestructura de CoatiPay

*Todo lo que necesitas para convertirte en un experto técnico en CoatiPay. Este documento cubre arquitectura, componentes internos, ciclo de vida de transacciones, modelo económico, seguridad, despliegue e integración en profundidad total.*

---

## Tabla de Contenidos

1. [Visión General del Sistema](#1-visión-general-del-sistema)
2. [Mapa de Componentes](#2-mapa-de-componentes)
3. [Settlement Layer](#3-settlement-layer)
4. [Capa de Smart Contracts](#4-capa-de-smart-contracts)
5. [Routing Engine](#5-routing-engine)
6. [Capa de API](#6-capa-de-api)
7. [Node Daemon](#7-node-daemon)
8. [Capa de SDK](#8-capa-de-sdk)
9. [Protocolo x402](#9-protocolo-x402)
10. [Ciclo de Vida de la Transacción](#10-ciclo-de-vida-de-la-transacción)
11. [Modelo Económico](#11-modelo-económico)
12. [Modelo de Seguridad](#12-modelo-de-seguridad)
13. [Guía de Operación de Node](#13-guía-de-operación-de-node)
14. [Guía de Integración para Comercios](#14-guía-de-integración-para-comercios)
15. [Guía de Despliegue](#15-guía-de-despliegue)
16. [Análisis Comparativo](#16-análisis-comparativo)
17. [Invariantes y Garantías](#17-invariantes-y-garantías)

---

## 1. Visión General del Sistema

CoatiPay es un sistema de routing de pagos de cinco capas. Cada capa tiene una única responsabilidad bien definida y se comunica con las capas adyacentes a través de interfaces documentadas.

```
┌──────────────────────────────────────────────────────────┐
│  SDK Layer                                               │
│  @lacasoft/coatipay-sdk (TS) · coatipay-sdk (Py) · coatipay-sdk (PHP)  │
│  x402 middleware for Fastify · Next.js · Express         │
├──────────────────────────────────────────────────────────┤
│  API Layer                                               │
│  Fastify REST API · PostgreSQL · Redis                   │
│  Routing Engine · Webhook Delivery · Auth                │
├──────────────────────────────────────────────────────────┤
│  Routing Layer                                           │
│  Node discovery · Score computation · Intent assignment  │
├──────────────────────────────────────────────────────────┤
│  Protocol Layer (on-chain)                               │
│  NodeRegistry · StakeManager · SettlementHub             │
├──────────────────────────────────────────────────────────┤
│  Settlement Layer                                        │
│  Base (USDC) — live · Polygon / Solana — roadmap        │
└──────────────────────────────────────────────────────────┘
```

**La invariante no negociable a través de todas las capas:**
Los fondos fluyen directamente del payer al comercio. Ninguna capa, componente o node retiene fondos en ningún momento. Los nodes observan, confirman y ganan fees del monto liquidado — nunca están en la ruta de los fondos.

---

## 2. Mapa de Componentes

### Grafo de dependencias de paquetes

```
@lacasoft/coatipay-protocol          (público — tipos, constantes, errores)
    ├── @lacasoft/coatipay-sdk       (público — SDK de JS/TS)
    └── la plataforma                (privada — API, dashboard, nodeit)

coatipay-sdk (PyPI)      ─┐
lacasoft/coatipay-sdk    ─┴─ independientes: reimplementan el protocolo
  (Packagist, PHP)            en su lenguaje, sin depender del paquete TS

contracts/  (Solidity)   ── independiente de los paquetes TS
```

### Cómo está repartido el código

El protocolo y los SDKs son **públicos**; la implementación que opera CoatiPay
es **privada**. Un integrador nunca necesita clonar nada: instala un SDK.

```
lacasoft/coatipay-protocol        🌐 público   ← estás aquí
├── contracts/                       Solidity + Foundry
│   ├── src/
│   │   ├── SettlementHub.sol        liquida y reparte
│   │   ├── NodeRegistry.sol         registro de nodeits
│   │   ├── StakeManager.sol         custodia del stake
│   │   └── Pausable.sol
│   ├── test/                        147 tests (unitarios, fuzz e invariantes)
│   └── deployments/sepolia.json     direcciones canónicas
└── protocol/                        @lacasoft/coatipay-protocol
    └── src/
        ├── types/                   PaymentIntent, NodeInfo, WebhookEvent, x402
        ├── constants.ts             generado desde SettlementHub.sol
        └── errors.ts                CoatiPaySDKError, códigos de error

lacasoft/coatipay-js-sdk          🌐 público   @lacasoft/coatipay-sdk
lacasoft/coatipay-python-sdk      🌐 público   coatipay-sdk (PyPI)
lacasoft/coatipay-php-sdk         🌐 público   lacasoft/coatipay-sdk (Packagist)

lacasoft/openrelay-platform       🔒 privado
├── packages/api/                    API del comercio (Fastify)
├── packages/dashboard/              panel y checkout (Next.js)
└── packages/node/                   daemon del nodeit
```

> **Por qué la plataforma es privada.** El dashboard y el checkout son
> superficie de phishing: una copia fiel del panel de cobro es una herramienta
> de fraude lista para usar. El protocolo —lo que hay que poder auditar y
> verificar— es justo lo que sí está abierto.


---

## 3. Settlement Layer

### 3.1 Por qué Base + USDC

Base es un L2 sobre Ethereum respaldado por Coinbase. Fue seleccionado como la settlement layer primaria por tres razones:

**Fees.** Las transacciones en Base cuestan entre $0.001 y $0.005, haciendo los micropagos económicamente viables. En Ethereum mainnet, un pago de $0.001 costaría entre $2–5 en gas. En Base, el costo de gas es menor que el pago.

**Ecosistema x402.** El protocolo x402 (HTTP 402 Payment Required para pagos máquina-a-máquina) fue diseñado con Base como el chain primario. La implementación de referencia de x402.org apunta a Base Sepolia para pruebas.

**Liquidez de USDC.** El USDC de Circle en Base tiene liquidez profunda, es redimible 1:1 por USD, y es la unidad de cuenta estándar para transacciones cripto business-to-business.

### 3.2 Dirección del contrato USDC

```
Base mainnet:  0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
Base Sepolia:  0x036CbD53842c5426634e7929541eC2318f3dCF7e
```

### 3.3 Representación de montos

Todos los montos de USDC en CoatiPay usan micro-unidades de 6 decimales:

```
1 USDC         = 1,000,000 micro-units
$10.00 USDC    = 10,000,000
$0.001 USDC    = 1,000
$100.00 USDC   = 100,000,000
```

**Nunca confundir unidades.** Cada endpoint de API, método del SDK y función de smart contract usa micro-unidades. El único lugar donde aparecen montos legibles por humanos es en la capa de visualización del dashboard del comercio.

### 3.4 Lightning — fuera de alcance

Lightning fue **considerado y descartado** (fuera de alcance): no se va a implementar y el enum de chains ya no lo incluye. CoatiPay liquida exclusivamente en EVM/USDC — Base hoy, con Polygon y Solana en la hoja de ruta (ver §3.1).

### 3.5 Margen antes de dar un pago por liquidado

| Chain | Margen | Duración de un bloque |
|---|---|---|
| Base | 10 segundos | ~0,2 segundos (medido en noviembre de 2026) |
| Ethereum mainnet (futuro) | 12 bloques, ~2.5 minutos | ~12 segundos |

En Base el margen se mide con las horas de los bloques, no contando bloques: cuánto dura un bloque lo decide la red, y pasó de 2 a 0,2 segundos.

---

## 4. Capa de Smart Contracts

Cuatro contratos no actualizables en Base definen todas las reglas del protocolo on-chain: `NodeRegistry`, `StakeManager`, `SettlementHub` e `IntentSignerGate` (los tres primeros extienden una base `Pausable` compartida). El diseño de la versión actual está en [ADR-009](audits/adr/009-una-parte-que-falla-no-detiene-a-las-demas.md): **una parte que falla no detiene a las demás**.

### Estado del deploy

Los contratos de ADR-009 están desplegados en **Base Sepolia (chainId 84532)**, con el código fuente verificado en Basescan. La fuente canónica de verdad para las direcciones desplegadas, el bloque y los parámetros del constructor es `contracts/deployments/sepolia.json` (`activeDeployment`; lo reemplazado está en `history`). Ningún servicio lee ese JSON al arrancar: la API y el daemon llevan las direcciones en su configuración y las comprueban contra la cadena. `npm run check:despliegues`, en `protocol/`, contrasta el JSON con la cadena, y la CI lo ejecuta. Mainnet permanece bloqueado por la auditoría externa pendiente.

El paso del despliegue de agosto a este fue un corte limpio —contratos nuevos primero, y después API y daemon apuntando a las direcciones nuevas en la misma ventana—: la API y el daemon de esta versión no arrancan contra un hub anterior (su preflight le pide a la cadena `intentIdOf` y compara el resultado), y los anteriores no entienden el hub nuevo. Lo que quedó en el hub de agosto se queda allí: no tenía rescate.

### Principios de diseño

- **No actualizables:** Sin patrones proxy y sin admin keys que muevan fondos — nadie puede mover fondos ni reescribir estado. **Sí** existe una pausa de emergencia (la base `Pausable` compartida) controlada por un guardian (en mainnet, un multisig —previsto de 3-de-5—, no una sola key; hoy, en testnet, una sola cartera). La pausa frena el riesgo nuevo —registrar nodos e intents, depositar stake—, pero **no retiene el dinero de nadie**: con los contratos en pausa se puede retirar stake y cobrar las comisiones acreditadas. Los intents ya registrados se pagan igual; como la plataforma registra cada intent al liquidarlo, pausar el hub detiene también los pagos aún no registrados. El guardian lo mantiene la Fundación (sin migración a gobernanza on-chain comprometida). Lo que se audita es lo que corre. Si un bug requiere una corrección, la respuesta correcta es un nuevo despliegue con una ruta de migración aprobada por RFC.
- **Una parte que falla no detiene a las demás:** un comercio, un nodeit o la tesorería con problemas —p. ej., en la lista negra del emisor de USDC— afectan a lo suyo, no a los pagos de los demás. Lo que no se puede arreglar en el acto queda retenido y recuperable, no bloqueando.
- **Ninguna palanca de una sola llave es irreversible:** lo que una llave puede romper —el `minStake`, el guardian, la clave que firma los registros— se ve venir y se deshace.
- **Superficie mínima:** Cada contrato hace exactamente una cosa. Sin preocupaciones cruzadas.
- **Denominado en USDC:** Todo el stake y los fees son en USDC. Sin token de protocolo.
- **Orientado a eventos:** Todos los cambios de estado emiten eventos. La API y el node daemon leen los event logs, no confían en lo que diga una parte.

---

### 4.1 NodeRegistry.sol

**Responsabilidad:** Registro y descubrimiento de nodes sin permisos.

**Estado:**
```solidity
mapping(address => Node) private _nodes;
address[] private _activeOperators;

uint256 public constant MIN_STAKE_DELAY = 7 days;
uint256 public minStake;               // nunca cero
uint256 public pendingMinStake;        // propuesta en curso
uint256 public minStakeEffectiveAt;    // cuándo se puede aplicar; 0 = sin propuesta
```

**Funciones clave:**

`register(string endpoint)`
- Invocable por cualquiera que **ya tenga stake depositado**. Flujo de 3 tx: `usdc.approve(stakeManager, amount)` → `stakeManager.deposit(amount)` → `register(endpoint)`
- Requiere `staked >= minStake` (100 USDC en mainnet · 40 USDC en Sepolia testnet). **NO transfiere USDC**: solo verifica el stake on-chain vía `StakeManager.getStakeInfo()` (least-privilege — el registry no mueve fondos)
- Hace push del operator a `_activeOperators`
- Emite `NodeRegistered`

`deactivate()`
- Remueve al operator de `_activeOperators`
- Revierte con `NotActive` si ya estaba inactivo, igual que `activate()` con `AlreadyActive` si ya estaba activo
- NO libera el stake — debe pasar por StakeManager
- Emite `NodeDeactivated`

`getActiveNodes() → address[]`, `activeNodeCount()`, `getActiveNodesPage(offset, limit)`
- La lista de operators activos, entera o por páginas. La lista crece con los nodeits; la API la lee por páginas, para que leerla nunca deje de ser posible

`proposeMinStake(nuevo)` (guardian) → `applyMinStake()` (cualquiera, pasados 7 días) · `cancelMinStakeProposal()` (guardian)
- `minStake` cambia con una semana de aviso, al alza o a la baja, y nunca a cero. Una propuesta nueva sustituye a la pendiente y su plazo vuelve a empezar: no hay forma de acortar el aviso. Un error se corrige proponiendo el valor anterior; una llave robada se ve venir y se cancela. El vigía de la plataforma avisa de cualquier propuesta pendiente

**Eventos:**
```
NodeRegistered(address indexed operator, string endpoint, uint256 stake)
NodeUpdated(address indexed operator, string endpoint)
NodeDeactivated(address indexed operator)
MinStakeProposed(uint256 current, uint256 proposed, uint256 effectiveAt)
MinStakeProposalCancelled(uint256 proposed)
MinStakeChanged(uint256 previous, uint256 newMin)
```

**Invariantes de seguridad:**
- Una dirección no puede registrarse dos veces (verificado vía `registeredAt != 0`)
- Un operator está en `_activeOperators` si y solo si está activo, y una sola vez
- El stake lo retiene StakeManager, no NodeRegistry — el registry no tiene balance de tokens
- `minStake` solo cambia aplicando una propuesta que esperó `MIN_STAKE_DELAY`, y nunca es cero

---

### 4.2 StakeManager.sol

**Responsabilidad:** Custodia del stake en USDC y timelock de retiro.

**Estado:**
```solidity
uint256 public constant WITHDRAWAL_TIMELOCK = 7 days;
address public immutable treasury;   // solo recibe lo que sobra
uint256 public totalHeld;            // lo depositado más lo que está saliendo

mapping(address => StakeInfo) private _stakes;

struct StakeInfo {
    uint256 staked;
    uint256 pendingWithdrawal;
    uint256 unlockAt;
}
```

**Qué es el stake — y qué no.**

El stake es fianza y barrera anti-Sybil: acredita a un nodeit para entrar en el
registro y compromete capital propio. **No es confiscable** (ADR-004): el
contrato no tiene ninguna función que mueva stake a un tercero. El USDC entra
desde la dirección del nodeit y solo puede salir hacia esa misma dirección.

**El timelock de retiro:**

El timelock de 7 días entre `requestWithdrawal()` y `executeWithdrawal()` es lo
que convierte al stake en un compromiso de capital en vez de un depósito de un
bloque. Sin él, la barrera anti-Sybil sería cosmética: la misma bolsa de USDC
podría depositarse, acreditar una identidad, retirarse y volver a empezar en la
transacción siguiente, tantas veces como se quisiera y sin costo real.

El timelock también hace pública la salida. `requestWithdrawal()` descuenta el
importe de `staked` en el acto y emite
`WithdrawalRequested(operator, amount, unlockAt)`, así que un nodeit que se está
yendo cae por debajo del mínimo de forma inmediata y visible on-chain — la API
lo ve en `getStakeInfo()` y deja de asignarle liquidaciones siete días antes de
que pueda tocar el dinero.

**Control de acceso:**
- `deposit()`, `requestWithdrawal()`, `executeWithdrawal()` — invocables por
  cualquier dirección, y siempre actúan sobre `msg.sender`. No hay parámetro
  `from` arbitrario, así que ninguna de las tres puede tocar el stake ajeno
- No existe `depositFor()`: `NodeRegistry` no proxea transferencias de USDC —
  comprueba el stake ya depositado vía `getStakeInfo()` (least-privilege)
- La pausa frena `deposit()`, no los retiros: el guardian no puede retener el
  stake de nadie
- `sweepSurplus()` y `sweepToken(token)`, invocables por cualquiera, envían a la
  tesorería lo que llegó por error —USDC sin pasar por `deposit`, u otro token—.
  Nunca tocan `totalHeld`: el stake de los nodeits queda fuera de su alcance

---

### 4.3 SettlementHub.sol

**Responsabilidad:** Settlement trustless on-chain. Es el contrato que **mueve los fondos** — jala el USDC del payer, paga al comercio en la misma transacción y **acredita** las comisiones del nodeit y de la tesorería, reemplazando el modelo de confianza previo de "el daemon del operador reenvía los fondos".

**Reparto *pull* (ADR-009 §1):** para cualquier `amount`, el contrato envía el 98.5% al comercio en la misma transacción, y acredita el 1.05% al nodeit y el 0.45% a la tesorería (`accrued[cuenta]`, con la suma en `totalAccrued`). Cada uno cobra lo suyo con `claim()`; `claimFor(cuenta)` lo puede llamar cualquiera —el dinero solo sale hacia su dueño—, así que una tarea periódica puede barrer lo de la tesorería sin tener sus llaves. Las dos funcionan en pausa. Las constantes de fee son `public constant` — no configurables, sin forma de cambiar el fee post-deploy:

```solidity
uint16  public constant PROTOCOL_FEE_BPS   = 150;  // 1.5% fee total
uint16  public constant OPERATOR_SHARE_BPS = 105;  // 1.05% al nodeit
uint16  public constant TREASURY_SHARE_BPS = 45;   // 0.45% a la tesorería
uint256 public constant MAX_BATCH_SIZE     = 50;   // tope de batch (x402)
```

Por qué *pull*: si el emisor de USDC pone en su lista negra a la tesorería o a
un nodeit, una transferencia a esa dirección revierte. Con el reparto en el
momento, revertía el pago entero —con la tesorería bloqueada, **todos** los
pagos—, y solo se arreglaba redesplegando. Ahora los pagos siguen y la comisión
de quien está bloqueado espera acreditada. No se puede cobrar hacia otra
dirección (una cuenta bloqueada no puede desviar su saldo), y la tesorería es
inmutable. Un comercio bloqueado no cobra: su pago revierte, porque acreditarle
el pago dejaría retenido el dinero del pagador. De paso, un pago cuesta menos
gas: dos escrituras en el almacenamiento del hub en vez de dos transferencias de
USDC (medido con USDC real: 53.9k frente a 84.1k cuando el nodeit ya tiene saldo
acreditado; cada `claim`, unos 60k).

**El `intentId` lleva dentro al comercio (ADR-009 §3).** `intentIdOf(merchant, ref)`
es `keccak256(abi.encode(merchant, ref))`, donde `ref` es `keccak256` del id del
cobro (`pi_…`). El registro lleva `ref` y el hub calcula el id; el pagador firma
ese id como nonce. Así ni quien controle `intentSigner` puede atar a otro
comercio un pago que el pagador ya firmó.

**Registro de intents firmado (ADR-004).** `registerIntent(IntentRegistration)`
solo acepta un registro acompañado de una firma EIP-712 de `intentSigner` sobre
`(intentId, merchant, operator, amount, expiresAt)`, con el `intentId` que
calcula el propio hub:

```solidity
bytes32 public constant REGISTER_INTENT_TYPEHASH = keccak256(
    "RegisterIntent(bytes32 intentId,address merchant,address operator,uint256 amount,uint64 expiresAt)"
);
```

El nodeit sigue enviando la transacción y pagando el gas, pero no puede alterar
su contenido: si sustituye la dirección del comercio —o el importe, o el
operador que cobra— la firma deja de ser válida para `intentSigner` y el
contrato revierte con `InvalidIntentSignature`. El registro va en un struct
(`IntentRegistration`) en vez de en arreglos paralelos, lo que elimina de raíz
la clase de fallo de longitudes descuadradas. El tipo y el dominio EIP-712 se
generan del contrato en el paquete del protocolo (`REGISTER_INTENT_TYPES`,
`settlementHubDomain`), igual que las comisiones.

**Un registro inválido no hunde el lote (ADR-009 §2).** `registerIntentBatch`
exige la firma **elemento por elemento** —el lote no es un atajo para registrar
sin autorización— y registra cada uno por separado: el que revertiría se salta
con `IntentRegistrationSkipped(intentId, motivo)` y los demás se registran. Lo
ya registrado se salta en silencio; la pausa revierte el lote entero.

El separador de dominio EIP-712 (`CoatiPay SettlementHub`, versión `1`) se
recalcula en cada llamada en vez de cachearse, de modo que una bifurcación de la
cadena invalida automáticamente las firmas de la cadena original.

La **dirección** `intentSigner` es **inmutable a propósito**: el guardian no
puede cambiar quién autoriza registros. Es una centralización real y está
declarada como tal en §17. En producción es un `IntentSignerGate` (§4.4), que
permite rotar la clave que firma sin cambiar esa dirección.

**Atadura de la autorización a su intent (ADR-004).** La firma ERC-3009 del
pagador cubre `from`, `to`, `value`, `validAfter`, `validBefore` y `nonce` — no
cubre el intent; y como USDC exige `msg.sender == to`, el `to` firmado es
siempre el hub y nunca puede nombrar al comercio. Por eso el contrato exige
`auth.nonce == auth.intentId` y revierte con `AuthorizationNotBoundToIntent` si
no cuadra: cada firma queda encerrada en un intent concreto —y, con ADR-009, en
su comercio—. Efecto secundario deseable: el mapa de nonces de USDC garantiza
además una sola liquidación por intent, con independencia del estado del intent.

**Lo que llega por error tiene salida (ADR-009 §8).** `sweepSurplus()` acredita
a la tesorería el USDC del hub que no está acreditado a nadie, y
`sweepToken(token)` le envía cualquier otro token. Los puede llamar cualquiera;
nunca tocan lo acreditado a otros. El hub no acepta ETH.

**Tres pay paths** — el path gasless ERC-3009 es el de la Fase 1:
- `payIntent` — approve + pay
- `payIntentWithPermit` — EIP-2612
- `payIntentWithAuthorization` — **ERC-3009 gasless** (el payer firma off-chain una autorización `ReceiveWithAuthorization`; el nodeit la submitea y paga el gas) + `payIntentBatchWithAuthorization` para batch x402 (hasta `MAX_BATCH_SIZE = 50`)

`IntentSettled` es la **fuente de verdad** del settlement — la API lo lee de la cadena ella misma y marca el intent como `settled`; ningún nodeit lo reporta (ADR-007). `SettlementHub` usa `nonReentrant` en cada pay path y sigue Checks-Effects-Interactions.

### 4.4 IntentSignerGate.sol

**Responsabilidad:** ser el `intentSigner` del hub (ADR-009 §4).

- **`signer`**: la clave caliente con la que la API firma cada registro. El gate
  implementa ERC-1271 y acepta su firma sobre el digest EIP-712 del hub tal cual.
  `signer` puede ser a su vez un contrato ERC-1271.
- **`admin`**: lo único que puede cambiar `signer` (`setSigner`), al instante. En
  mainnet, un multisig frío. Se transfiere en dos pasos
  (`transferAdmin` + `acceptAdmin`).
- `setSigner(address(0))` es el **freno de emergencia**: ningún registro nuevo
  pasa hasta nombrar otra clave.

Una clave caliente robada o perdida se retira sin redesplegar el hub, y quien la
robe no puede rotarla ni tocar el admin. Lo que puede hacer mientras siga vigente
está acotado por el hub: no puede atar a otro comercio un pago ya firmado (el
`intentId` lleva dentro al comercio), y lo que sí podría —registrar intents con
otro operador— solo desvía la comisión del 1.05%, nunca el pago. El vigía de la
plataforma avisa si el gate deja de aceptar la clave de la API o tiene el freno
puesto.

### 4.5 Orden de despliegue de contratos

No hay dependencias circulares: los contratos reciben al **guardian real en su
constructor**, así que el deployer no llega a tener autoridad sobre el protocolo
en ningún momento.

```
1. StakeManager      (usdc, guardian, treasury)
2. NodeRegistry      (stakeManager, guardian, minStake inicial)
3. IntentSignerGate  (admin, clave caliente de la API)
4. SettlementHub     (usdc, treasury, guardian, gate)
```

`NodeRegistry` no se cablea dentro de `StakeManager`: los nodeits depositan
directamente con `stakeManager.deposit()` y el registro consulta el stake vía
`stakeManager.getStakeInfo(operator)`.

`script/Deploy.s.sol` despliega los cuatro y aborta si un rol colapsa con otro:
el deployer no puede ser tesorería, guardian ni admin del gate; guardian y
tesorería no pueden coincidir; y la clave caliente no puede ser el deployer, el
guardian, la tesorería ni **su propio admin** (si lo fuera, quien la robara
podría rotarla). En la red principal de Base exige además que tesorería,
guardian y admin del gate sean **multisig de verdad** —un contrato, que no sea
una cartera con delegación EIP-7702 (tiene «código» y sigue siendo una sola
clave) y, si es un Safe, con umbral de 2 o más— y que el USDC sea el de Circle.
Al terminar verifica on-chain cada inmutable y las constantes de fee.

---

## 5. Routing Engine — Fase 2 (planificado, no implementado)

> **Estado:** El motor de routing multi-node descrito en esta sección **no está implementado.** Hoy la red opera con un solo bootstrap nodeit: cada intent va a una cola de la API y es liquidado por ese nodeit vía ERC-3009 (ver §7 y §10), sin descubrimiento de nodeits, sin scoring y sin racing. El descubrimiento de candidatos desde `NodeRegistry.sol`, el scoring por reputación y el racing paralelo son una feature de **Fase 2**. La especificación se conserva aquí como referencia de diseño para esa fase.

Cuando haya múltiples nodeits registrados on-chain, la capa de API seleccionará un nodeit por intent con el algoritmo siguiente.

### 5.1 Fórmula del score del node

```
Score = (uptime_weight × 0.40)
      + (speed_weight  × 0.40)
      + (stake_weight  × 0.20)

Where:
  uptime_weight   = node.uptime_30d  (0.0–1.0, from /info endpoint)

  speed_weight    = 1 - (node.avg_settlement_ms / MAX_SETTLEMENT_MS)
                   MAX_SETTLEMENT_MS = 30,000ms
                   Capped at 0.0 (never negative)

  stake_weight    = min(node.stake / TARGET_STAKE, 1.0)
                   TARGET_STAKE = 10,000 USDC = 10,000,000,000 micro-units
                   A node with 100 USDC (minimum) has stake_weight = 0.01
                   A node with 10,000+ USDC has stake_weight = 1.0
```

**Interpretación:** El score tiene tres términos. Antes tenía cuatro: el cuarto
era un historial de conducta dictado por terceros, pesaba 0.20, y ADR-004 lo
eliminó junto con el sistema que lo alimentaba. **Ese peso se reparte a partes
iguales entre uptime y velocidad** (0.30 → 0.40 cada uno), y el reparto no es
caprichoso: retirado el castigo económico, la única mala conducta que le queda a
un nodeit es **negarse a liquidar o tardar demasiado**, que es justo lo que miden
esos dos términos. La señal de confianza deja de estar declarada por un tercero y
pasa a ser observada por la red. El stake conserva su 0.20 como compromiso de
capital y barrera anti-Sybil, aunque ya no sea confiscable.

### 5.2 Filtros duros (aplicados antes del scoring)

Los nodes que fallan cualquier filtro duro son excluidos del routing sin importar el score:

| Filtro | Condición |
|---|---|
| Registro on-chain | No está en NodeRegistry |
| Flag activo | `active = false` en el registry |
| Soporte de chain | No lista el chain solicitado en `/health` |
| Capacidad | `/health` devuelve `capacity < 0.1` |
| Latencia | Round-trip a `/health` > 5 segundos |
| Whitelist del comercio | No está en la `node_whitelist` del comercio (si está configurada) |
| Blacklist del comercio | Está en la `node_blacklist` del comercio (si está configurada) |
| Stake mínimo | Por debajo de la preferencia `min_stake` del comercio |
| Score mínimo | Por debajo de la preferencia `min_score` del comercio |

### 5.3 Algoritmo de racing paralelo

```typescript
async function routeIntent(intent, candidates): Promise<RouteResult | null> {
  // 1. Apply hard filters
  const eligible = candidates
    .filter(c => passesHardFilters(c, intent, merchantPrefs))
    .sort((a, b) => b.score - a.score)
    .slice(0, ROUTING_CANDIDATES)  // top 5

  if (eligible.length === 0) return null

  // 2. Race concurrent assignment requests
  const results = await Promise.allSettled(
    eligible.map(c => assignToNode(c.node.endpoint, intent))
  )

  // 3. Return first accepted response
  for (const result of results) {
    if (result.status === 'fulfilled') return result.value
  }

  return null  // all candidates rejected
}
```

**Por qué paralelo, no secuencial:** Si el nodeit con mayor score está temporalmente al máximo de capacidad, el routing secuencial esperaría por un timeout antes de intentar el siguiente candidato. El racing paralelo distribuye la autorización ERC-3009 a varios candidatos a la vez, y el primer nodeit en concretar el settlement on-chain gana el fee.

**Manejo de rechazos:** Si un nodeit candidato no toma ni liquida la autorización, lo hace el siguiente candidato. Si ningún candidato liquida, el intent permanece en `created` hasta `expires_at`.

### 5.4 Cacheado de scores

Los scores se cachean en Redis con un TTL de 60 segundos. Esto significa:
- Los scores de los nodes se refrescan como máximo una vez por minuto
- Los scores obsoletos persisten hasta por 60 segundos después de que un node cambia de estado
- El routing engine NO re-obtiene los scores para cada intent — usa el valor cacheado

El TTL de 60 segundos es un balance deliberado entre la frescura y el rendimiento. A escala, re-computar scores para cada intent desde los datos en vivo de `/info` del node sería prohibitivamente costoso.

---

## 6. Capa de API

### 6.1 Stack tecnológico

| Preocupación | Elección | Razón |
|---|---|---|
| Framework | Fastify 4 | 3× más rápido que Express. Validación nativa de JSON schema. Mejor sistema de plugins. |
| Base de datos | PostgreSQL 16 | JSONB para metadata. TIMESTAMPTZ nativo. Garantías ACID. |
| Cache | Redis 7 | Cacheado de scores. Rate limiting. Protección contra replay de x402. |
| Validación | Zod | Seguridad de tipos en runtime en todos los bordes de la API. |
| Auth | API key (Bearer) | Auth más simple viable para tooling de desarrolladores. |

### 6.2 Autenticación

Cada request de API (excepto health check) requiere un header `Authorization: Bearer <key>`.

Formatos de key:
```
sk_live_xxx   Clave secreta — acceso completo
pk_live_xxx   Clave publicable — solo lo que puede verse en un navegador
sk_test_xxx   Clave secreta — testnet
pk_test_xxx   Clave publicable — testnet
```

Una clave publicable sirve para consultar un cobro por su id (sin su `client_secret`), consultar los nodeits y verificar un pago x402. Todo lo demás —crear, cancelar, **listar** y resumir cobros, y los webhooks— exige la secreta: con una publicable es 403 `insufficient_permissions`. Las claves se crean y se revocan desde el panel.

Las keys se almacenan en `api_keys.key_hash` como **HMAC-SHA256 con un pepper del servidor** (ver `lib/auth-hash.ts`). La key en texto plano se devuelve una sola vez al momento de la creación y nunca se almacena. Si se pierde, la key debe ser regenerada.

> **Revocación.** Desde el panel (`POST /v1/account/keys/:id/revoke`, con
> sesión): marca la key como revocada y borra su entrada de la caché de auth,
> para que deje de valer sin esperar a que venza (`AUTH_CACHE_TTL_SECONDS`, 60 s
> por defecto). Quien la revoque a mano en la base debe hacer los dos pasos:
>
> ```sql
> UPDATE api_keys SET revoked_at = now() WHERE id = 'key_xxx';
> ```
> ```bash
> redis-cli DEL "cache:auth:<key_hash>"
> ```

### 6.3 Resumen del schema de la base de datos

```sql
merchants           -- merchant accounts, wallet addresses, routing prefs
api_keys            -- hashed API keys with prefix metadata
payment_intents     -- full intent lifecycle with status machine
webhook_endpoints   -- registered webhook URLs with event subscriptions
webhook_deliveries  -- delivery attempts, retry state, response codes
x402_payments_used  -- tx_hash uniqueness table for replay protection
```

El schema completo (baseline) está en `packages/api/src/lib/schema.sql`,
con `IF NOT EXISTS` en todo para que sea re-aplicable. Para cambios
incrementales sobre una DB existente, hay un sistema de migraciones
versionadas en `packages/api/migrations/` que se aplica con
`pnpm migrate` (en la plataforma). El runner traquea cada versión
en la tabla `schema_migrations` y aplica cada archivo en su propia
transacción. Ver `packages/api/migrations/README.md`.

### 6.4 Rate limiting

El rate limiting se aplica globalmente por API key vía Redis:
- 100 requests por minuto para keys estándar
- Headers de límite devueltos en cada respuesta (`X-RateLimit-Remaining`, etc.)
- Las respuestas 429 incluyen el header `Retry-After`

### 6.5 Entrega de webhooks

El endpoint se registra con `POST /v1/webhooks` y debe ser `https://` y público: la API no acepta `http://`, `localhost` ni direcciones internas, y tampoco entrega por http. El cuerpo de cada evento lleva los datos del cobro, así que no viaja en claro.

Cada cambio de estado deja su evento en una bandeja de salida (`webhook_outbox`), en la misma transacción que el cambio; el worker de webhooks la vacía hacia la cola de entrega. Si Redis o la API fallan a mitad, el evento sigue en la bandeja: la entrega es al menos una vez.

Los webhooks se entregan con reintento de backoff exponencial:

```
Attempt 1:   immediate
Attempt 2:   30 seconds
Attempt 3:   5 minutes
Attempt 4:   30 minutes
Attempt 5:   2 hours
Attempt 6:   12 hours
After 6 failures: dead-letter queue (DLQ)
```

Lo que agota los reintentos queda en el DLQ, y el comercio lo ve y lo reenvía: `GET /v1/webhooks/dead_letters` y `POST /v1/webhooks/dead_letters/:id/replay`. Ahí queda también, sin esperar a los seis intentos, una entrega que no se pudo intentar o reprogramar: `attempts` es entonces menor y `last_error` dice por qué.

Los payloads de webhook se firman con HMAC-SHA256:
```
Header: X-Signature: t=<timestamp>,v1=<hmac_hex>
HMAC input: <timestamp>.<payload_json>
```

Los comercios verifican las firmas con `relay.webhooks.verify(payload, signature, secret)`. Las reglas son las mismas en los tres SDK y las fijan vectores compartidos (`protocol/vectors/webhooks.json`):

- Partes `clave=valor` separadas por comas: un solo `t`, solo dígitos; al menos un `v1`; otras claves se ignoran.
- `|ahora − t|` no puede pasar de la tolerancia: 300 s por defecto, límite incluido.
- Vale si coincide **cualquier** `v1`. La API manda un solo `v1`, o dos mientras dura una rotación del secreto: el del nuevo y el del anterior.
- Si no vale, el error dice por qué: `malformed_header`, `timestamp_out_of_tolerance` o `no_matching_signature`.

Para cambiar el secreto de un endpoint: `POST /v1/webhooks/:id/rotate_secret` devuelve uno nuevo, una sola vez (`webhooks.rotateSecret` en los SDK de JS y PHP, `rotate_secret` en el de Python). El anterior sigue firmando junto a él durante `keep_previous_for` segundos —24 h por defecto, hasta 7 días—: cada entrega lleva dos `v1` y el verificador acepta cualquiera, así que el comercio cambia el suyo sin perder entregas. Con `keep_previous_for: 0` el anterior deja de valer en el acto, para un secreto que se filtró. Nunca conviven más de dos: rotar otra vez dentro del plazo retira el más antiguo.

---

## 7. Node Daemon

### 7.1 Qué hace un node

El daemon del nodeit es un servidor HTTP que:
1. Se registra on-chain en `NodeRegistry.sol` al iniciarse
2. Expone dos rutas públicas: `/health` e `/info`
3. Poletea la cola de autorizaciones ERC-3009 de la API y toma las pendientes
4. Submitea `payIntentWithAuthorization` a `SettlementHub.sol` (pagando el gas) por cada autorización tomada
5. Confirma el settlement vía el evento on-chain `IntentSettled` y notifica a la API
6. Mantiene su propio store local de intents liquidados para auditoría

### 7.2 Rutas del node en detalle

**`GET /health`** — liveness pública
```json
{
  "status": "ok",
  "version": "0.1.0",
  "operator": "0x...",
  "chains": ["base"],
  "capacity": 0.87
}
```
`capacity` es un float de 0–1 que representa el margen disponible del nodeit. Lo consume el motor de routing multi-node de Fase 2 (ver §5).

**`GET /info`** — métricas públicas de reputación
```json
{
  "operator": "0x...",
  "version": "0.1.0",
  "uptime_30d": 0.997,
  "avg_settlement_ms": 4200,
  "total_settled": 8432,
  "stake": "5000000000"
}
```
`stake` se devuelve como string para evitar problemas de precisión con BigInt de JavaScript.

`/health` e `/info` son los únicos endpoints HTTP que el daemon expone. El settlement no se hace por una ruta HTTP del nodeit (ver §7.3).

### 7.3 Settlement ERC-3009 (interno)

El settlement no se dispara por un endpoint HTTP expuesto del nodeit, sino por un loop interno del daemon:

1. El payer firma off-chain una autorización EIP-712 `ReceiveWithAuthorization` con su propia wallet. El SDK la envía a la API, que **verifica la firma contra la cadena** —cartera normal, ERC-1271 o ERC-6492— y solo entonces la encola (ADR-006).
2. El daemon del nodeit poletea esa cola, toma una autorización pendiente y submitea `payIntentWithAuthorization` a `SettlementHub.sol`. **El nodeit paga el gas de esta transacción.**
3. `SettlementHub.sol` jala el USDC del payer, paga el 98.5% al comercio en la misma transacción, acredita el 1.05% al nodeit y el 0.45% a la tesorería, y emite `IntentSettled`. El nodeit cobra lo acreditado con `claim()` cuando le conviene; el daemon lo hace solo.
4. La API lee el evento `IntentSettled` de la cadena, con 10 segundos de margen (§3.5), y marca el intent como `settled`. El nodeit no informa de nada: la API no aceptaría su palabra (ADR-007).

El nodeit se autentica ante la API **firmando cada petición con su propia clave** (EIP-191), y la API comprueba en el `NodeRegistry` que esa dirección está registrada, activa y con stake suficiente. El contrato solo mira el stake al registrarse; después lo exige la API en cada petición, y un nodeit que baja del mínimo deja de recibir trabajo en 30 segundos como mucho (ADR-008). No hay un secreto compartido entre los dos: antes lo había, y cualquiera que lo tuviera podía hacerse pasar por cualquier nodeit. El comercio nunca define una dirección de pago — el USDC va del payer al comercio dentro de la misma transacción del contrato.

### 7.4 Modelo de pago ERC-3009

CoatiPay liquida pagos con el estándar **ERC-3009 (`ReceiveWithAuthorization`)**, no con direcciones de pago derivadas por intent.

El payer firma off-chain una autorización EIP-712 — una estructura que incluye `from`, `to`, `value`, `validAfter`, `validBefore` y un `nonce` — usando su propia wallet. Esa firma autoriza a `SettlementHub.sol` a jalar exactamente ese monto de USDC del payer cuando el contrato la presente on-chain.

Esto elimina por completo la necesidad de una dirección de pago única por intent y de derivación de HD wallet:

- No hay dirección derivada por intent — el payer paga desde su propia wallet.
- El `value` de la autorización fija el monto exacto; el contrato rechaza cualquier discrepancia. No es posible que un payer pague el monto equivocado y reclame otro intent.
- El `nonce` **es el identificador del intent** (`nonce == intentId`, ADR-004): ata la firma a ese intent concreto, y el contrato rechaza cualquier autorización que no cuadre. Sin esa atadura, quien envía la transacción podía aplicar la firma del pagador a un intent propio (ver §4.3). Y como el identificador es `intentIdOf(comercio, ref)` (ADR-009), la firma lleva dentro al comercio que cobra: el checkout lo muestra antes de firmar.
- El `nonce` se consume on-chain en el primer uso, lo que previene replay de la autorización.
- El pago es **gasless para el payer**: el nodeit submitea la transacción y paga el gas.
- **Funciona con monederos inteligentes.** Uno ya desplegado firma por ERC-1271 y USDC lo valida al liquidar. Uno sin desplegar firma con ERC-6492, y el nodeit lo despliega antes de liquidar; por eso **solo ejecuta `createAccount` en las fábricas de Coinbase Smart Wallet**. La fábrica y los datos los elige quien firma, y sin esa restricción el nodeit ejecutaría, desde su cuenta, la llamada que un tercero quisiera (F-4, ADR-006).

---

## 8. Capa de SDK

### 8.1 Filosofía de diseño

El SDK está diseñado para sentirse idéntico al SDK de Stripe para los desarrolladores que han usado Stripe. Los mismos patrones: clases de recurso, async/await, verificación de webhooks, manejo de errores. El objetivo es cero fricción para la migración.

### 8.2 Flujo de request

```typescript
const relay = new CoatiPay({ apiKey: 'sk_live_xxx' })

// Creates a PaymentIntents resource instance
// All resource instances share the same HTTP client and config

await relay.paymentIntents.create(params)
// → POST https://api.coatipay.com/v1/payment_intents
// → Authorization: Bearer sk_live_xxx
// → Content-Type: application/json
// → CoatiPay-Version: 0.1
```

### 8.3 Manejo de errores

```typescript
try {
  const intent = await relay.paymentIntents.create({ ... })
} catch (e) {
  if (e instanceof CoatiPaySDKError) {
    console.log(e.code)    // 'invalid_api_key'
    console.log(e.message) // 'Missing or malformed Authorization header.'
    console.log(e.doc_url) // 'https://coatipay.com/docs/errors/invalid_api_key'
    if (e instanceof NetworkError) console.log(e.status) // 502, o null sin respuesta
  }
}
```

Todo lo que lanza una llamada es un `CoatiPaySDKError`, con la clase de su categoría (`AuthError`, `ValidationError`, `RoutingError`, `PaymentError`, `RateLimitError`; la base para las demás y para un código que el SDK no conoce). Cuando no hay respuesta de CoatiPay —fallo de red, DNS o timeout, o una respuesta que no es un error de CoatiPay, como el 502 en HTML de un proxy— es un `NetworkError` con code `network_error` y el `status` HTTP (o `null`). Entonces no se sabe si la petición surtió efecto: antes de repetir una escritura, compruébalo. La regla es la misma en los tres SDK (`protocol/vectors/errores.json`, `respuestas`).

### 8.4 Configuración del host

El SDK apunta a la API de CoatiPay por defecto; `baseUrl` solo se usa para
entornos de prueba o instancias internas.

```typescript
const relay = new CoatiPay({ apiKey: 'sk_live_xxx' })
// baseUrl por defecto: 'https://api.coatipay.com'
```

---

## 9. Protocolo x402

### 9.1 Qué es x402

x402 es una implementación de HTTP 402 Payment Required para pagos máquina-a-máquina. Permite que cualquier servidor HTTP requiera un micropago antes de servir una respuesta, y que cualquier cliente HTTP (incluyendo agentes de IA) haga ese pago autónomamente.

Este es el primitivo de pago que hace posibles las economías de agentes de IA. Un agente que necesita datos de una API premium puede pagar por ellos sin intervención humana, tarjetas de crédito ni suscripciones.

### 9.2 El flujo HTTP de x402

```
Step 1 — Agent requests resource:
  GET /api/premium-data HTTP/1.1
  Host: merchant.example.com

Step 2 — Server responds with 402:
  HTTP/1.1 402 Payment Required
  Content-Type: application/json

  {
    "x402Version": 1,
    "accepts": [{
      "scheme": "exact",
      "network": "base",
      "maxAmountRequired": "1000",
      "resource": "https://merchant.example.com/api/premium-data",
      "description": "Premium data access",
      "mimeType": "application/json",
      "payTo": "0x...",              // merchant wallet on Base
      "maxTimeoutSeconds": 300,
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",  // USDC
      "extra": { "name": "USDC", "version": "2" }
    }]
  }

Step 3 — Agent constructs and signs a USDC transfer on Base

Step 4 — Agent retries with payment proof:
  GET /api/premium-data HTTP/1.1
  Host: merchant.example.com
  X-PAYMENT: <base64_encoded_payment_payload>

Step 5 — Server verifies payment on-chain via CoatiPay API:
  POST /v1/x402/verify
  { "payment": "<X-PAYMENT value>", "amount": 1000, "chain": "base" }

Step 6 — Server serves the resource:
  HTTP/1.1 200 OK
  X-PAYMENT-RESPONSE: <verification_result>
  Content-Type: application/json

  { "data": "premium content" }
```

### 9.3 Protección contra replay

El endpoint de verificación de x402 almacena cada `tx_hash` verificado en la tabla de PostgreSQL `x402_payments_used`. Las requests subsecuentes con el mismo `tx_hash` se rechazan con `402 Payment Required` — el agente debe hacer un nuevo pago on-chain.

Esto también se cachea en Redis para rendimiento: la primera verificación escribe tanto en PostgreSQL como en Redis. Las verificaciones subsecuentes pegan a Redis primero. El TTL de Redis es de 24 horas (más largo que la ventana de finalidad de Base).

### 9.4 Umbrales de micropagos

> **Diseño de Fase 2 (no implementado).** El routing por monto depende del motor de routing multi-nodo (roadmap) — hoy todo pago se liquida directo. Además, ojo con el piso económico (~$0.30/llamada): el ejemplo `price: 1000` ($0.001) está por debajo y sería rechazado.

Diseño previsto: los pagos chicos usan verificación directa on-chain (el overhead de asignación/routing/confirmación no se justifica); los pagos grandes se enrutan por la red de nodes.
```typescript
// (diseño Fase 2) amount < 10,000 → directo ; amount >= 10,000 → enrutado
relay.x402.middleware({ price: 1000 })  // $0.001 → directo (bajo el piso — ilustrativo)
relay.x402.middleware({ price: 50000 }) // $0.05  → enrutado
```

---

## 10. Ciclo de Vida de la Transacción

### 10.1 Flujo completo desde la llamada del SDK hasta el webhook

```
[Merchant code]
  relay.paymentIntents.create({ amount: 10_000_000, ... })
        │
        ▼
[POST /v1/payment_intents]   status: created
  API validates request
  Generates ID: pi_xxx
  Stores in PostgreSQL
        │
        ▼
[Payer firma la autorización ERC-3009]
  El payer firma off-chain una autorización EIP-712
  ReceiveWithAuthorization con su propia wallet
  (from, to, value, validAfter, validBefore, nonce = intentId)
  El SDK envía la firma a la API
        │
        ▼
[API encola la autorización]
  La autorización ERC-3009 entra en la cola de settlement
        │
        ▼
[Daemon del nodeit poletea la cola]
  Toma la autorización pendiente
  Submitea payIntentWithAuthorization a SettlementHub.sol
  (el nodeit paga el gas)
        │
        ▼
[SettlementHub.sol — una transacción on-chain]
  Jala el USDC del payer vía ERC-3009
  Reparte el monto:
    98.5% → wallet del comercio, en la misma transacción
    1.05% → acreditado al nodeit (OPERATOR_SHARE_BPS = 105)
    0.45% → acreditado a la tesorería (TREASURY_SHARE_BPS = 45)
  Emite el evento IntentSettled
  (cada uno cobra lo acreditado con claim(); ADR-009)
        │
        ▼
[La API lo lee de la cadena]  status: settled
  Su reconciliador lee IntentSettled (cursor persistente,
  margen de 10 s, detección de reorganizaciones)
  Marca el intent como settled en PostgreSQL
  Encola la entrega del webhook
        │
        ▼
[Webhook delivered to merchant]
  POST merchant's registered webhook URL
  Body: { id: 'evt_xxx', type: 'payment_intent.settled', data: { intent } }
  Signed with HMAC-SHA256
  Merchant fulfills order on verification
```

> **Nota — routing:** El flujo de arriba describe el modelo actual: un solo bootstrap nodeit poletea la cola. La selección de un nodeit entre varios candidatos según score es el motor de routing multi-node de Fase 2 (ver §5).

### 10.2 Transiciones de la máquina de estados (canónicas)

```
created → settled
  Triggered: el evento on-chain IntentSettled se confirma
  Condition: SettlementHub.sol liquidó el intent

created → expired
  Triggered: se alcanza el timestamp expires_at
  Condition: el intent no llegó a settled y ningún nodeit tomó una autorización
  Effect:    las autorizaciones en cola se descartan (el hub rechaza liquidar desde expiresAt)

created → cancelled
  Triggered: el comercio cancela el intent
  Condition: el intent aún no está settled y ningún nodeit tomó una autorización
             (si la tomó: 409 payment_in_progress, no se cancela)
  Effect:    las autorizaciones en cola se descartan

cancelled | expired → settled   (excepcional: la cadena manda)
  Triggered: el evento on-chain IntentSettled se confirma
  Condition: el pago ya iba camino de la cadena (una autorización tomada y liberada por atascada)
```

No hay estado `failed`: un pago que no pasa deja el intent en `created`.

**Estas transiciones son exhaustivas y exclusivas.** No existe transición fuera de esta tabla. Cualquier código que intente una transición no listada debe ser tratado como un bug.

---

## 11. Modelo Económico

### 11.1 Flujo de fees por transacción

Para un pago de $100.00 USDC:

```
Payer authorizes:  $100.000000 USDC vía firma ERC-3009 ReceiveWithAuthorization

On-chain:          SettlementHub.sol jala el USDC del payer y, en la misma
                   transacción, paga al comercio (sin payment_address
                   intermedia — el USDC va directo del payer al comercio)

Merchant receives: $98.500000 USDC   en el acto
Node receives:     $01.050000 USDC   acreditado; lo cobra con claim() (70% of 1.5% fee)
Treasury receives: $00.450000 USDC   acreditado; claimFor(treasury) (30% of 1.5% fee)
```

Para un micropago x402 de $0.001 USDC (ilustrativo — está POR DEBAJO del piso económico:
la participación de $0.0000105 del node no cubre ~$0.003 de gas, así que el node no
liquidaría esto individualmente; sub-cent necesita netting):
```
Total fee:     $0.0000150 (1.5% of $0.001)
Node receives: $0.0000105
Treasury:      $0.0000045
```

El fee del protocolo es puramente proporcional (1.5%, sin componente fijo), pero cada settlement on-chain le cuesta al nodeit gas que paga de su 1.05%, así que un settlement on-chain **individual** solo alcanza el punto de equilibrio alrededor de **~$0.30/llamada** — y la API impone un piso `MIN_PAYMENT_AMOUNT` (default $0.30), rechazando intents por debajo. Los micropagos sub-cent reales solo son viables con **netting** off-chain (acumular muchas llamadas y liquidar la suma una vez), que está en el roadmap. Aun así, el modelo proporcional de CoatiPay le gana a los procesadores tradicionales cuyo fee fijo (~$0.30 *por* transacción) hace antieconómico cualquier pago pequeño a cualquier volumen.

### 11.2 Modelo de rentabilidad del node

Un node operator puede estimar las ganancias esperadas:

```
monthly_volume    = transactions_per_day × avg_amount × 30
monthly_gross_fee = monthly_volume × 0.015
node_earnings     = monthly_gross_fee × 0.70

Example: 1,000 tx/day, avg $50
  monthly_volume    = $1,500,000
  monthly_gross_fee = $22,500
  node_earnings     = $15,750/month in USDC
```

Costos para un node básico:
```
VPS (2 vCPU, 2GB RAM):  ~$20/month
Minimum stake (100 USDC mainnet · 40 USDC testnet): one-time, recoverable
Base gas for registration: ~$0.005
```

El umbral de rentabilidad ronda los $2,000 de volumen mensual (≈200 transacciones a $10, o 40 a $50) — el punto donde las ganancias del node cubren el costo del VPS. Muy por debajo de lo que cualquier comercio activo generaría.

### 11.3 Modelo del treasury

El treasury acumula el 30% de todos los protocol fees de la red hospedada. Uso en Fase 1:
- Auditorías de seguridad (requeridas antes de mainnet)
- Bounties para contribuidores
- Costos de desarrollo core

La asignación del treasury la decide la Fundación; el balance es públicamente visible on-chain (y vía un dashboard público planificado).

---

## 12. Modelo de Seguridad

### 12.1 Modelo de amenazas por actor

**Node operator malicioso**

*Amenaza:* Liquidar un intent y desviar los fondos a una dirección distinta de la del comercio.
*Mitigación:* El reparto lo ejecuta `SettlementHub.sol` on-chain — el nodeit no controla el destino de los fondos. La dirección del comercio está fijada en el intent y **autenticada**: el contrato solo registra intents firmados por `intentSigner` (§4.3), así que el nodeit que envía la transacción no puede sustituirla por la suya. Y la autorización ERC-3009 del pagador solo sirve para el intent cuyo identificador es su nonce —que lleva dentro al comercio—, así que tampoco puede aplicarse a un intent ajeno. El nodeit solo submitea la transacción y paga el gas; no puede tocar ni redirigir el USDC.

*Amenaza:* Aceptar trabajo y luego irse offline sin liquidar el intent.
*Mitigación:* No hay nada que capturar: mientras el intent no se liquida, el USDC sigue en la wallet del payer. Un nodeit que no liquida **se autocastiga** — no cobra su 1.05% — y el intent caduca en `expires_at`; cualquiera puede cerrarlo con `cancelExpired()` y el comercio emite uno nuevo. El timelock de retiro de 7 días hace además que la salida del nodeit sea visible on-chain con una semana de antelación (§4.2).

**Compromiso de la clave `intentSigner`**

*Amenaza:* Quien controle la clave caliente que firma los registros puede registrar intents nuevos con los datos que quiera.
*Mitigación:* Es un riesgo **acotado y declarado**, no eliminado (ADR-004, ADR-009 §3-§4): la plataforma es autoritativa sobre qué intents existen. Lo que la clave **no** puede hacer: atar a otro comercio un pago que el pagador ya firmó (el `intentId`, que es su nonce, lleva dentro al comercio), redirigir intents ya registrados (`registerIntent` salta los repetidos), tocar los liquidados ni mover fondos. Lo que sí podría —registrar intents con otro operador— solo desvía la comisión del 1.05%, nunca el pago. Y no hace falta redesplegar para responder: `intentSigner` es el `IntentSignerGate` (§4.4), cuyo admin frío retira la clave al instante con `setSigner` —o pone el freno, `setSigner(0)`— sin tocar el hub. Quien robe la clave caliente no puede rotarla ni tocar el admin. El vigía de la plataforma avisa si el gate deja de aceptar la clave de la API.

**Ataque Sybil (muchos nodes falsos)**

*Amenaza:* Crear cientos de nodes de baja calidad para capturar volumen de routing.
*Mitigación:* El stake mínimo (100 USDC previstos en mainnet; 40 en Sepolia) hace los ataques Sybil costosos ($100 por node en mainnet). Un node con stake mínimo tiene `stake_weight = 0.01` — necesitaría uptime y velocidad muy altos para competir con nodes bien stakeados. En 100 nodes falsos, el ataque cuesta $10,000 en USDC bloqueado.

**Compromiso de la key del comercio**

*Amenaza:* El atacante roba la secret API key del comercio y crea payment intents apuntando a su wallet.
*Mitigación:* La dirección del wallet del comercio se configura a nivel de cuenta, no por intent. Una API key comprometida no puede cambiar la wallet de destino — solo puede crear intents, ver historial y registrar webhooks. Los cambios de wallet requieren re-autenticación.

**Ataque de replay de x402**

*Amenaza:* Reutilizar un payment proof para múltiples llamadas a la API.
*Mitigación:* Cada `tx_hash` se almacena en `x402_payments_used` en el primer uso. Los intentos subsecuentes con el mismo `tx_hash` se rechazan. Redis cachea hashes recientes para rendimiento. PostgreSQL es el store durable.

**Replay de una autorización ERC-3009**

*Amenaza:* Reutilizar una autorización `ReceiveWithAuthorization` firmada para jalar fondos del payer más de una vez.
*Mitigación:* Cada autorización lleva un `nonce` único que `SettlementHub.sol` consume on-chain en el primer uso. Cualquier intento de presentar la misma autorización de nuevo es rechazado por el contrato. La autorización también acota la ventana de validez vía `validAfter`/`validBefore`.

**Double-spend**

*Amenaza:* El payer firma una autorización y luego intenta una reorganización de chain para revertir el settlement.
*Mitigación:* El settlement es una sola transacción de `SettlementHub.sol`; el intent solo pasa a `settled` cuando el evento `IntentSettled` se confirma on-chain. La API lo lee con 10 segundos de margen (§3.5). Si una reorganización se lleva un bloque ya leído, relee lo que aún no es definitivo y como mínimo los 30 minutos anteriores; un pago que desaparece queda señalado para revisarlo con el comercio. Base tarda 15-19 minutos en finalizar (medido en noviembre de 2026): para importes altos, el comercio puede esperar a que el bloque sea `finalized` antes de despachar.

### 12.2 Qué está explícitamente fuera de alcance

- **Gestión de keys del comercio** — responsabilidad del comercio
- **Seguridad del wallet del payer** — responsabilidad del payer
- **Cumplimiento KYC/AML** — responsabilidad del comercio bajo su jurisdicción
- **PCI DSS** — no aplica; no se procesan datos de tarjeta

### 12.3 Invariantes de smart contracts

Estas invariantes deben preservarse a través de todas las actualizaciones de contratos (despliegues) y pueden ser usadas por auditores para verificar la corrección:

1. `StakeManager`: **conservación exacta del USDC** — `totalHeld` es exactamente la suma de `staked + pendingWithdrawal` de todos los operadores, lo depositado es igual a esa suma más lo retirado, y el saldo del contrato es esa suma más lo que llegó por error y aún no se barrió. Retirado el castigo económico (ADR-004), el stake no tiene fuga posible hacia la tesorería ni hacia ningún tercero: a la tesorería solo llega lo que sobraba
2. `StakeManager`: un retiro no puede ser ejecutado antes de `unlockAt` (el timelock se aplica estrictamente), y la pausa no impide ejecutar uno cuyo plazo venció
3. `NodeRegistry.getActiveNodes()` nunca contiene una dirección con `active = false`, y `minStake` solo cambia aplicando una propuesta que esperó `MIN_STAKE_DELAY`
4. `SettlementHub`: ningún intent queda registrado sin una firma válida de `intentSigner`, y un `intentId` no puede registrarse dos veces
5. `SettlementHub`: una autorización ERC-3009 solo puede aplicarse al intent cuyo identificador es su nonce, y cada intent liquida como máximo una vez
6. `SettlementHub`: cada parte recibe exactamente su parte del importe liquidado (98.5% pagado / 1.05% / 0.45% acreditados); `totalAccrued` es la suma de lo acreditado, y el saldo del hub nunca es menor que `totalAccrued`
7. `Pausable`: el guardian nunca es cero y solo cambia cuando el propuesto acepta

### 12.4 Requisitos de auditoría

Los cuatro contratos (`NodeRegistry`, `StakeManager`, `SettlementHub` e `IntentSignerGate`, más la base `Pausable` compartida) requieren auditorías de seguridad completas antes del despliegue en Base mainnet:
- Análisis estático (Slither, Mythril)
- Revisión manual por al menos dos investigadores de seguridad independientes
- Fuzzing con forge test --fuzz-runs 10000
- Simulación de ataques económicos

Los reportes de auditoría serán publicados en `/audits` en el repositorio. La comunidad debe tratar cualquier despliegue en mainnet sin una auditoría publicada como no confiable.

---

## 13. Guía de Operación de Node

### 13.1 Requisitos mínimos

| Recurso | Mínimo | Recomendado para producción |
|---|---|---|
| CPU | 1 vCPU | 2 vCPU |
| RAM | 512 MB | 2 GB |
| Almacenamiento | 10 GB SSD | 50 GB SSD |
| Red | 100 Mbps | 1 Gbps |
| SLA de Uptime | 99% | 99.9% |
| Stake de USDC | 100 USDC (mainnet) · 40 USDC (testnet) | 1,000+ USDC |
| RPC de Base | Público (rate limited) | Dedicado (Alchemy, QuickNode) + backups vía `BASE_RPC_FALLBACK_URLS` |

### 13.2 Correr un nodeit

**La red es permissionless, y el daemon es público:**
[`coatipay-node`](https://github.com/lacasoft/coatipay-node).

No hay whitelist, ni alta que aprobar, ni secreto que pedirnos:

- El **registro on-chain** (`NodeRegistry.register`) acepta a cualquier dirección
  con stake suficiente.
- El **stake** y sus reglas viven en contratos públicos y auditables, en este
  repositorio.
- La **reputación** se computa a partir de datos on-chain.
- La **autenticación** contra el API es por **firma del operador**: el daemon
  firma cada llamada con la llave con la que se registró, y el API recupera esa
  dirección y la comprueba contra `NodeRegistry`. Un operador solo puede actuar
  como sí mismo, porque no puede firmar con la llave de otro.

Para recibir trabajo hay que estar **registrado y activo** **y** mantener el
**stake bonded por encima del mínimo**. Las dos condiciones importan:
`NodeRegistry` solo comprueba el stake **al registrarse**, así que un nodo puede
seguir `active` después de retirarlo. Por eso la API vuelve a comprobar el stake
en vivo antes de repartir trabajo: un nodeit por debajo del mínimo deja de
recibir liquidaciones aunque el registro lo siga listando como activo.

```bash
# 1. Depositar el stake — register() NO transfiere USDC por ti
#    USDC.approve(StakeManager, 40_000_000)
#    StakeManager.deposit(40_000_000)

# 2. Registrar el endpoint — verifica que ya tengas >= minStake depositado
#    NodeRegistry.register("https://tu-nodo.example.com")

# 3. Levantar el daemon (ver el README de coatipay-node)
#    docker run -d --env-file .env ghcr.io/lacasoft/node:latest
```

### 13.3 Rotar la identidad del operador

No hay secreto compartido que rotar. El daemon firma con
`NODE_OPERATOR_PRIVATE_KEY`, que **es** su identidad on-chain.

Cambiarla no es rotar una credencial: es cambiar de nodo. El camino pasa por el
registro —dar de alta la dirección nueva con su propio stake, dejar que empiece
a tomar trabajo, y retirar la anterior— y hasta que la nueva esté registrada y
con stake, el API no le dará liquidaciones.

Protege esa llave como protegerías la wallet que respalda tu stake, porque es
exactamente eso.

### 13.4 Recomendaciones de monitoreo

Métricas a rastrear:
- `uptime_pct` — porcentaje de uptime rolling de 30 días
- `avg_settlement_ms` — tiempo promedio rolling de settlement
- `intents_claimed` — autorizaciones ERC-3009 tomadas de la cola de la API
- `intents_settled` — intents confirmados exitosamente
- `authorizations_rejected` — autorizaciones que no se pudieron liquidar (el intent sigue `created`)
- `stake_balance` — stake actual de USDC (alertar si se acerca al mínimo)

Alertas recomendadas:
- `uptime_pct < 0.99` — investigar inmediatamente (impacto en score)
- `stake_balance < 200_000_000` (200 USDC) — recargar stake

---

## 14. Guía de Integración para Comercios

### 14.1 Preferencias de routing

```typescript
// Merchants can configure routing via API key settings
{
  routing: {
    mode: 'auto',           // 'auto' | 'whitelist' | 'blacklist'
    node_whitelist: [],     // only use these node operators
    node_blacklist: [],     // never use these node operators
    min_stake: 500_000_000, // minimum 500 USDC stake
    min_score: 0.8,         // minimum node score
  }
}
```

### 14.3 Mejores prácticas de webhooks

```typescript
// Always verify webhook signatures
app.post('/webhooks/coatipay', express.raw({ type: 'application/json' }), (req, res) => {
  let event
  try {
    event = relay.webhooks.verify(
      req.body.toString(),
      req.headers['x-signature'],
      process.env.WEBHOOK_SECRET
    )
  } catch (e) {
    // Invalid signature — reject immediately
    return res.status(400).send('Invalid signature')
  }

  // Idempotency: use event.id to deduplicate
  if (await db.eventProcessed(event.id)) {
    return res.status(200).send('Already processed')
  }

  // Process the event
  switch (event.type) {
    case 'payment_intent.settled':
      await fulfillOrder(event.data.metadata.orderId)
      break
    case 'payment_intent.expired':
    case 'payment_intent.cancelled':
      await releaseStock(event.data.metadata.orderId)
      break
  }

  // Respond quickly — process async if needed
  res.status(200).send('OK')
})
```

**Crítico:** CoatiPay reintenta los webhooks hasta 6 veces. Sin verificaciones de idempotencia, procesarás los eventos múltiples veces.

---

## 15. Guía de Despliegue

### 15.1 Desarrollo local

Este repositorio contiene el **protocolo y los contratos**. Lo que puedes correr
en local desde aquí:

```bash
# Contratos — tests, fuzz e invariantes
cd contracts
forge test -vvv

# Desplegar tu propia instancia de los contratos
forge script script/Deploy.s.sol --rpc-url $BASE_SEPOLIA_RPC_URL --broadcast

# Paquete de tipos y constantes
cd protocol
npm install && npm run build
npm run check:fee-constants   # verifica que no haya drift con SettlementHub.sol
```

El **API, el dashboard y el daemon del nodeit** no viven en este repositorio
(ver §2). Si solo quieres cobrar, no necesitas nada de esto: instala un SDK y
apunta a la API hospedada.

### 15.2 Despliegue en testnet (Base Sepolia)

El deploy de referencia en Base Sepolia ya está live — las direcciones canónicas están en `contracts/deployments/sepolia.json`. Los pasos a continuación son para operadores que quieren su propio deploy independiente en Sepolia; para solo conectar un node/API al deploy existente, lee ese JSON directamente.

```bash
# 1. Get testnet USDC
# Bridge from Ethereum Sepolia or use a faucet

# 2. Configure deployment .env
DEPLOYER_PRIVATE_KEY=0x...
USDC_ADDRESS=0x036CbD53842c5426634e7929541eC2318f3dCF7e  # Base Sepolia USDC
TREASURY_ADDRESS=0x...              # cobra el 0.45%; inmutable; distinta del deployer
GUARDIAN_ADDRESS=0x...              # pausa y minStake (con aviso); distinta del deployer y del treasury
INTENT_SIGNER_ADMIN_ADDRESS=0x...   # admin del IntentSignerGate: el único que cambia la clave
INTENT_SIGNER_KEY_ADDRESS=0x...     # clave caliente con la que la API firma los registros
MIN_STAKE_USDC_UNITS=40000000       # opcional — 40 USDC por defecto
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org

# 3. Deploy contracts
cd contracts
forge script script/Deploy.s.sol \
  --rpc-url $BASE_SEPOLIA_RPC_URL \
  --broadcast \
  --verify

# 4. Copy output contract addresses to root .env
NODE_REGISTRY_ADDRESS=0x...
STAKE_MANAGER_ADDRESS=0x...
SETTLEMENT_HUB_ADDRESS=0x...
# (el IntentSignerGate no lo configura nadie: la API lo lee del hub, intentSigner())

# 5. Start API and Node with testnet config
```

### 15.3 Despliegue en producción

Para despliegue en producción, consideraciones adicionales:

**Node daemon:**
- Correr detrás de nginx con TLS (Let's Encrypt)
- Usar un RPC dedicado de Base (Alchemy o QuickNode) y configurar **RPCs de respaldo** con `BASE_RPC_FALLBACK_URLS` (failover automático; el RPC público de Base ya se añade como último recurso)
- Configurar alertas para downtime, fallos de liquidación y saldo de gas bajo
- Almacenar el secret HMAC en un secrets manager (no en archivo .env)

**Capa de API:**
- PostgreSQL con backups automatizados (diario mínimo)
- Redis con persistencia habilitada (AOF)
- Rate limiting ajustado al tráfico esperado
- API keys almacenadas como HMAC-SHA256 con pepper (nunca almacenar texto plano)

**Monitoreo:**
- Endpoint de health check monitoreado externamente (p. ej., UptimeRobot)
- Alertas en fallos de settlement y en stake por debajo del mínimo
- Log de queries lentas de PostgreSQL habilitado

---

## 16. Análisis Comparativo

### 16.1 CoatiPay vs. Stripe

| | CoatiPay | Stripe |
|---|---|---|
| Fee por transacción | 1.5% | 2.9% + $0.30 |
| Transacción mínima | ~$0.30 (piso económico; sub-cent necesita netting — roadmap) | ~$0.50 (los fees hacen antieconómicas las menores) |
| Soporte de fiat | No | Sí (Visa, MC, ACH) |
| Soporte de cripto | USDC, BTC | Limitado |
| x402 (agentes de IA) | Nativo | No |
| Código abierto | Sí | No |
| Cobertura en México | Completa | Limitada (algunos productos) |
| Tiempo de setup | 1–2 horas | 30 minutos |
| Cumplimiento (KYC/AML) | Responsabilidad del comercio | Stripe lo maneja |

**Cuándo usar Stripe:** Cuando necesitas fiat (tarjetas de crédito, transferencias bancarias) o necesitas que alguien más maneje el cumplimiento. Stripe y CoatiPay son complementarios — muchos comercios deberían usar ambos.

**Cuándo usar CoatiPay:** Cuando aceptas cripto, quieres una comisión baja y verificable on-chain, necesitas micropagos, estás construyendo infraestructura de agentes de IA, o estás en un mercado donde Stripe no llega.

### 16.2 CoatiPay vs. BTCPay Server

| | CoatiPay | BTCPay Server |
|---|---|---|
| Activo primario | USDC (stablecoin) | BTC |
| Soporte de x402 | Nativo | No |
| Red comunitaria | Sí (los nodeits ganan fees) | No |
| DX del SDK | Tipo Stripe | Más complejo |
| Enfoque en LATAM | Explícito | General |
| Lightning | No (fuera de alcance) | Sí (maduro) |
| Soporte de stablecoin | Foco principal | Secundario |

BTCPay Server es el precedente más cercano a CoatiPay. CoatiPay es esencialmente "BTCPay Server para USDC y la era de los agentes de IA."

### 16.3 CoatiPay vs. Alternativas institucionales (productos de BlackRock, CoinShares)

| | CoatiPay | Institucional |
|---|---|---|
| Propiedad | Comunidad / nadie | Accionistas |
| Fees | 1.5% (constante del contrato) | Por determinar (típicamente 0.5–2%) |
| Censurable | No (nodes sin permisos) | Sí (cumplimiento regulatorio) |
| Auditable | Totalmente (código abierto) | Parcialmente |
| Nativo para agentes de IA | Sí | No |
| Claridad regulatoria | Menor (problema del comercio) | Mayor (la institución maneja) |
| Modelo de confianza | Impuesto por el protocolo | Impuesto por la institución |

**El caso de coexistencia:** CoatiPay está posicionado para ser la capa de routing debajo de los productos institucionales, no para competir por clientes institucionales. Un banco desplegando un producto cripto de BlackRock necesita routing de pagos — CoatiPay puede proporcionar ese routing sin que la institución necesite controlar los rieles.

---

## 17. Invariantes y Garantías

Estas son las propiedades que CoatiPay garantiza a todos los participantes. Deben preservarse a través de todas las versiones, implementaciones y despliegues del protocolo.

### Para comercios

1. Los fondos recibidos en el wallet del comercio son tuyos — ningún participante del protocolo puede recuperarlos o congelarlos después del settlement. Cobras en la misma transacción del pago: nada queda retenido en el hub
2. La dirección que cobra el 98.5% está autenticada: `SettlementHub` solo registra un intent si viene firmado por `intentSigner`, así que el nodeit que envía la transacción no puede sustituirla por la suya; y el `intentId` que firma el pagador lleva dentro tu dirección, así que su firma no sirve para pagar a otro
3. Tu API key nunca se transmite en logs o mensajes de error — solo el prefijo de la key se almacena para identificación
4. Las firmas de webhook se computan sobre el payload exacto — cualquier modificación invalida la firma

### Para node operators

1. Tu stake **no es confiscable**: `StakeManager` no tiene ninguna función que lo mueva a un tercero — entra desde tu dirección y solo puede salir hacia tu dirección
2. El timelock de retiro es exactamente 7 días — esto no puede ser extendido o acortado por ninguna parte, y la pausa no te impide retirar
3. Tu comisión queda acreditada en el hub y la cobras con `claim()` cuando quieras, también con el hub en pausa; solo puede salir hacia tu dirección. Si tu dirección está bloqueada por el emisor de USDC, tus pagos siguen liquidándose y lo tuyo espera
4. `minStake` no cambia por sorpresa: cualquier cambio se propone on-chain y espera 7 días antes de poder aplicarse
5. Tu capacidad de routing se respeta — si devuelves `capacity < 0.1`, el routing engine no te asignará nuevos intents

### Para payers

1. Los pagos van al wallet del comercio — no a una cuenta custodia que podría ser congelada
2. Los pagos de x402 se verifican on-chain — un servidor no puede reclamar que el pago fue inválido para una transferencia on-chain confirmada

### Para el protocolo

1. No existe admin key que pueda mover fondos, actualizar o reescribir el estado de los contratos desplegados. Las acciones privilegiadas del guardian son la **pausa de emergencia** (la base `Pausable`), proponer un `minStake` nuevo (con 7 días de aviso) y transferir el rol en dos pasos: en mainnet, un multisig —previsto de 3-de-5—; hoy, en testnet, una sola cartera. Ninguna puede mover fondos ni cambiar las reglas; la pausa detiene, mientras dura, los pagos aún no registrados, pero **no retiene el dinero de nadie**: los retiros de stake y el cobro de las comisiones siguen funcionando
2. El fee split (70/30 nodeit/treasury, 150 bps total — ver ADR-002, revisado en ADR-005) está codificado en el protocolo (`SettlementHub.sol` constants) y no puede cambiarse sin un nuevo despliegue
3. El stake mínimo (`minStake`) cambia solo con aviso: el guardian lo propone, cualquiera lo aplica pasados `MIN_STAKE_DELAY` (7 días), y nunca puede ser cero. Puede subir —la red aumenta la barrera anti-Sybil conforme madura— o bajar —un error o una llave robada se deshacen proponiendo el valor anterior— (valor inicial: 100 USDC en mainnet, 40 USDC en Sepolia testnet).
4. Todos los registros de nodes son sin permisos — ningún comité de whitelist puede bloquear a un node de unirse
5. Existe una centralización, y está declarada: `intentSigner`, la dirección cuya firma autoriza registrar intents (ADR-004). Decide qué intents existen y **no puede mover fondos** — ni atar a otro comercio un pago ya firmado, ni redirigir intents ya registrados, ni tocar los liquidados. La dirección es inmutable a propósito, así que ni el guardian puede cambiarla; es el `IntentSignerGate` (ADR-009 §4), cuyo admin —un multisig frío en mainnet— rota la clave caliente que firma, o la retira, sin redesplegar el hub
6. Una parte con problemas no detiene a las demás (ADR-009): un nodeit o la tesorería en la lista negra del emisor de USDC no frena ningún pago, y un registro inválido no hunde el lote en que va

---

*Este documento refleja el estado de CoatiPay en v0.2. Se actualiza con cada decisión arquitectónica significativa.*

*Para preguntas, abre una discusión en GitHub. Para problemas de seguridad, envía un email a security@coatipay.com.*
