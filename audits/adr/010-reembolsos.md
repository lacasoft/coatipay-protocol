# ADR-010 — Reembolsos y cancelaciones

> **Status**: 🟡 **Propuesto**: decisiones D1–D11 tomadas el 2026-12-09; falta aceptarlo y publicarlo
> **Date**: 2026-10-26; **rehecho el 2026-12-09** sobre el proceso de fondo: qué
> pasa, quién hace qué y qué ve cada parte. Las integraciones con plataformas de
> tienda (WooCommerce y otras) van en un ADR aparte, construido sobre este.
> **Supersede**: — No cambia ningún contrato. Añade al contrato público de la API
> el objeto `Refund`, sus eventos y sus errores; a los SDK, los métodos para
> crearlo y firmarlo; al panel, el reembolso; y a la página del cobro, el
> comprobante que ve el pagador.

## Contexto

Un comercio necesita poder **deshacer una venta**: el cliente se arrepiente, el
pedido no se puede servir, se cobró dos veces o se devuelve una parte. Hoy
CoatíPay solo permite **cancelar un cobro antes de que se pague**
(`POST /v1/payment_intents/:id/cancel`, con un 409 `payment_in_progress` si el
pago ya va camino de la cadena). Una vez `settled`, no hay nada: el comercio
tendría que mandar USDC a mano a una dirección que tiene que buscar en Basescan;
el pagador recibiría USDC de una dirección que no reconoce; y ni el sistema del
comercio ni CoatíPay sabrían que esa transferencia era una devolución.

En una pasarela con custodia, reembolsar es descontar de un saldo que la pasarela
guarda. **CoatíPay no guarda saldos**: el 98,5% llega a la cartera del comercio
en la misma transacción del pago, y solo el comercio puede moverlo. Eso fija el
modelo:

- **El dinero de un reembolso sale de una cartera del comercio, y solo con su
  firma.** La plataforma no puede reembolsar por él, ni quien robe una clave de
  API.
- **No hay contracargos.** Un pago con USDC es final. Reembolsar es una decisión
  del comercio; el pagador la pide al comercio, no a CoatíPay (el sistema de
  disputas se retiró en ADR-004 y esto no lo reintroduce).
- **Lo que aporta la plataforma** es lo que falta hoy: saber a quién y cuánto
  devolver, que el comercio no necesite ETH, atar cada devolución a su venta,
  comprobarla en la cadena y **que las dos partes vean lo mismo**.

**Lo que ya existe y este diseño usa** (comprobado en el código):

- Cada cobro guarda la cartera exacta que lo cobró (`merchant_wallet`, fijada al
  crearlo, ADR-009) y la del pagador (`payer_address`), que el reconciliador lee
  del evento `IntentSettled` del hub, nunca de un nodeit.
- Los cobros están en USDC (`amount` en unidades de 6 decimales). El panel puede
  calcular el importe a partir de una cantidad en moneda local al crear el cobro,
  pero lo que se guarda y se paga es USDC.
- El pagador vuelve a su cobro por la página `/pay/pi_…` (protegida por el
  `client_secret`). CoatíPay no tiene su correo.
- USDC implementa ERC-3009 `transferWithAuthorization`, en la variante `(v, r, s)`
  y en la de firma `bytes` (carteras ERC-1271), con el typehash estándar
  (comprobado contra el USDC de Base Sepolia).

## Principios

1. **Sin custodia, también al devolver.** Ningún paso deja a la plataforma mover
   dinero de un comercio.
2. **La firma es el consentimiento, y solo cuenta la de una cartera del
   comercio.** Un reembolso solo ocurre si una cartera que el comercio controla
   firmó exactamente ese reembolso: ese destino, ese importe, una vez. Con solo
   una clave de API robada no se completa ninguno.
3. **El pagador recupera lo que pagó,** en la cartera con la que pagó.
4. **Cada reembolso está atado a su venta**, de forma verificable en la cadena.
5. **Las dos partes ven lo mismo**: el comercio en su panel y su sistema, el
   pagador en la página de su cobro; y las dos cosas salen de la cadena.
6. **Sin ETH para el comercio,** igual que el pago no se lo exige al pagador.
7. **Sin contratos nuevos.** No amplía la auditoría de contratos.

## Decisión (propuesta)

### 1. Las partes

| Parte | Qué hace en un reembolso | Qué ve |
|---|---|---|
| **Comercio** | Decide reembolsar, cuánto y por qué; firma con su cartera | Panel, API y webhooks: estado, coste, transacción |
| **Pagador** | Nada: no firma ni paga gas. Si quiere un reembolso, se lo pide al comercio | La página de su cobro, que pasa a ser su comprobante (§8), y el USDC en su cartera |
| **CoatíPay (API)** | Prepara lo que hay que firmar, lo envía a la cadena con su relayer, lo confirma y avisa | — |
| **Nodeit** | Nada. Los reembolsos no pasan por el hub ni por la cola de los nodeits | — |

### 2. Cancelar y reembolsar

| Estado del cobro | Qué puede hacer el comercio | Mueve dinero |
|---|---|---|
| `created`, nadie ha firmado | **Cancelar** el cobro (ya existe) | No |
| `created`, con la firma del pagador en la cola | **Pedir la cancelación** (§2.1) | Solo si el pago llega a liquidarse |
| `settled` | **Reembolsar**, total o en partes | Sí: de una cartera del comercio al pagador |
| `expired`, `cancelled` | Nada: no hubo pago | — |

#### 2.1 Cancelar con el pago en camino

Hoy esta carrera no tiene salida: el pagador ya firmó y el nodeit ya tomó la
autorización cuando el comercio quiere cancelar. La firma del pagador **no se
puede anular** (es válida hasta su `validBefore` y cualquiera puede llevarla a la
cadena), así que la API no puede prometer que el pago no ocurrirá. Lo que hace:

1. Responde 409 `payment_in_progress`, como hoy, pero **anota la petición**
   (`cancel_requested_at`) y lo dice en la respuesta.
2. Si la autorización vence sin liquidarse, cancela el cobro y emite
   `payment_intent.cancelled`.
3. Si el pago se liquida, emite `payment_intent.settled` y **crea un reembolso
   total** con `reason = cancellation_requested`, que queda esperando la firma del
   comercio como cualquier otro (§4). No sale solo: el dinero lo pone el comercio.

Así el comercio no tiene que vigilar la carrera: o el cobro acaba cancelado, o
tiene un reembolso preparado para firmar.

### 3. Qué se puede reembolsar

- **Moneda: USDC.** Se devuelve USDC, en unidades del cobro. Si el comercio
  pensaba en pesos al cobrar, el panel puede mostrar la equivalencia a título
  informativo, pero el reembolso no recalcula nada con el tipo de cambio de hoy.
- **Importe: hasta lo que pagó el pagador** (`amount` del cobro), en uno o varios
  reembolsos. Lo disponible es `amount − (pending + processing + succeeded)`; un
  reembolso `failed` o `canceled` libera su parte.
- **Destino: siempre la cartera que pagó** (`payer_address`), sin poder cambiarla.
  Con ERC-3009 el pagador firmó con su propia cartera (no pudo pagar desde un
  exchange), así que esa dirección siempre es suya. Cambiar el destino abriría la
  puerta a la ingeniería social («devuélvemelo a esta otra»). El checkout lo dice
  antes de pagar (§8).
- **Plazo: ninguno impuesto por CoatíPay.** Lo marca la política del comercio.
- **Las comisiones no se devuelven.** El 1,5% ya se repartió en la cadena (nodeit
  y tesorería) por un pago que sí ocurrió; devolverlo exigiría retirar
  comisiones acreditadas, y eso cambia el contrato. Es el criterio de Stripe.
  **Consecuencia que el comercio tiene que ver antes de firmar**: en un cobro de
  100 USDC recibió 98,50; devolverlo entero le cuesta 100. El panel lo muestra
  así, con números (§9).

### 4. Ciclo de vida de un reembolso

```
                 firma válida y simulación OK
  ┌─────────┐   (o tx_hash que cuadra, §5.3)   ┌────────────┐  confirmado en la   ┌───────────┐
  │ pending │ ───────────────────────────────► │ processing │ ──── cadena ──────► │ succeeded │
  └────┬────┘                                  └─────┬──────┘                     └───────────┘
       │ el comercio lo anula                        │ la transacción revierte o no
       ▼                                             │ entra antes de validBefore
  ┌──────────┐                                       │ (el nonce sigue sin usar)
  │ canceled │       vuelve a pending ◄──────────────┘
  └──────────┘
       pending / processing ── causa permanente (pagador en la lista negra de USDC) ──► failed
```

| Estado | Significa | Sale de ahí |
|---|---|---|
| `pending` | Creado; falta la firma (o la transferencia) del comercio. **No caduca**: espera hasta que el comercio firme o lo anule | Firma válida → `processing`; anulación → `canceled`; pagador en la lista negra → `failed` |
| `processing` | Firma aceptada y enviada a la cadena (o `tx_hash` registrado); falta la confirmación | Confirmado → `succeeded`; revierte o caduca sin entrar → `pending`, con el motivo en `last_error` |
| `succeeded` | Confirmado en la cadena, con el margen del reconciliador. Final | — |
| `failed` | No se puede hacer por una causa que el comercio no resuelve desde CoatíPay. Final; libera el importe | — |
| `canceled` | El comercio lo anuló antes de firmar. Final; libera el importe | — |

Reglas que hacen el proceso predecible:

- **Un error al firmar no consume el reembolso.** Firma inválida, firma
  caducada, cartera sin saldo, USDC en pausa: la API responde con el error y el
  reembolso sigue `pending`. El comercio corrige y vuelve a firmar.
- **Volver a firmar es seguro.** El nonce es el mismo para todo el reembolso
  (§6): aunque el comercio firme dos veces, USDC solo deja ejecutar una.
- **Solo la cadena hace avanzar a `succeeded`**, nunca la palabra del relayer.

### 5. Cómo se mueve el dinero

#### 5.1 Firma del comercio (la vía normal)

1. El comercio crea el reembolso (panel o API). Queda `pending`.
2. Cuando va a firmar, la API le prepara la autorización:
   `from` = la cartera que cobró ese pago (`merchant_wallet`), u otra cartera de
   origen del comercio si la elige (§5.2), `to` = `payer_address`, `value` = el importe,
   `validAfter` = ahora, `validBefore` = ahora + 1 hora, `nonce = refundNonce(re_…)`.
3. El comercio la firma con su cartera: sin gas.
4. La API comprueba la firma, **simula** la transferencia y, si pasa, la envía con
   su relayer (§7). El USDC va directo de la cartera del comercio a la del
   pagador; el relayer nunca lo toca.

La firma fija origen, destino, importe y nonce: quien la presente no puede cambiar
nada.

#### 5.2 Carteras de origen

Un reembolso solo puede salir de una **cartera de origen** del comercio:

1. **la cartera que cobró ese pago** (`merchant_wallet` del cobro), la de por
   defecto;
2. **su cartera de cobro actual** (`wallet_address` del comercio; hoy coincide
   con la anterior, porque no se puede cambiar por API);
3. **otras carteras que el comercio haya dado de alta** como carteras de origen.

**Dar de alta una cartera de origen**:

- **Solo desde la sesión del panel**, nunca con la clave de API. Así, quien robe
  la clave de API puede crear reembolsos `pending`, pero no completarlos: la firma
  tiene que venir de una cartera que el comercio ya controlaba.
- **Con prueba de propiedad**: la cartera firma un mensaje que nombra al comercio,
  la cartera y la fecha (EIP-191, o ERC-1271 si es un contrato), y la API lo
  comprueba contra la cadena como ya hace con las firmas del pagador.
- **Con aviso**: la API manda un correo al comercio cada vez que se da de alta o
  de baja una cartera de origen.
- **El origen de un reembolso nunca puede ser su destino**: un pagador no puede
  «reembolsarse» a sí mismo para que el registro diga que el comercio le devolvió
  el dinero.

Sirve para dos cosas:

- el comercio ya movió lo cobrado a otra cartera;
- el comercio quiere **reembolsar de forma automática desde su servidor**: da de
  alta una cartera aparte para devoluciones, con poco saldo, y su backend firma
  con el SDK. El riesgo de esa clave es solo suyo y está acotado a ese saldo; la
  documentación lo dice.

Por qué no vale **cualquier cartera que firme**, aunque nadie pueda perder dinero
que no sea suyo: quien robara la clave de API podría completar reembolsos
pagándolos con su propio dinero, y el registro del comercio diría «reembolsado»
sin que el comercio haya pagado nada. Si su sistema hace algo con valor al
recibir `refund.succeeded` (cancelar una suscripción, reponer existencias, dar
saldo a favor), eso es explotable; y aunque no lo haga, sus finanzas dejarían de
cuadrar. Con carteras de origen se mantiene la garantía: **todo reembolso
`succeeded` salió de una cartera que el comercio demostró controlar**.

#### 5.3 Transferencia manual (alternativa)

Para carteras que no pueden firmar datos tipados (algunos multisig, carteras de
hardware antiguas), o para un reembolso que el comercio ya hizo por su cuenta: la
API da destino e importe, el comercio transfiere USDC con su cartera (pagando su
gas) y registra el `tx_hash`. Se acepta solo si, leída de la cadena, es una
transferencia de USDC **desde una cartera de origen del comercio (§5.2), al
pagador, por el importe exacto, posterior al pago y no usada antes por otro
reembolso** (`verifyRefundTransfer`, §11).

Ata el reembolso a la venta con menos fuerza que la firma (la transferencia no
lleva el id del reembolso dentro), y por eso no es la vía normal.

### 6. Atadura a la venta

`refundNonce(id) = keccak256(abi.encode(keccak256("CoatiPay refund"), keccak256(bytes(id))))`

La genera el paquete del protocolo, con vectores compartidos por los tres SDK,
igual que `intentIdOf`. USDC no deja usar un nonce dos veces por cartera: **una
firma solo puede ejecutar ese reembolso, una vez**. Cualquiera puede comprobar en
la cadena que una transferencia es el reembolso `re_…`: el evento
`AuthorizationUsed(cartera, nonce)` de USDC lleva el nonce.

### 7. El relayer

Una cartera **dedicada** de la API, con ETH para el gas y ningún otro papel: no
es la clave del gate, ni la tesorería, ni el guardian, ni el relayer de x402, y no
tiene USDC. Si la robaran, solo se perdería su ETH: no puede crear reembolsos ni
desviarlos. Antes de cada envío simula la transacción, para no gastar gas en algo
que va a revertir. El vigía avisa cuando le queda poco ETH y cuando un reembolso
lleva demasiado tiempo en `processing`. El gas de cada reembolso es el de un
`transferWithAuthorization` (se mide en la fase 2; en Base, fracciones de
céntimo) y lo absorbe la plataforma.

### 8. Lo que ve el pagador

El pagador no tiene cuenta en CoatíPay, pero sí la página de su cobro. Esa página
pasa a ser **su comprobante**:

- **Antes de pagar**, el checkout dice en una línea: «Si el comercio te hace un
  reembolso, llegará a esta misma cartera». Y, si el comercio lo configuró, cómo
  contactarlo para pedirlo (correo o URL de soporte).
- **Después de pagar**, la misma página muestra: pagado (importe, fecha,
  transacción) y, debajo, cada reembolso: importe, estado (*en camino* o
  *devuelto*), fecha, la cartera de la que sale y la transacción.
- **Estado del cobro en palabras**: *Pagado*, *Reembolsado en parte (40 de 100
  USDC)*, *Reembolsado*.

Así, cuando al pagador le llegan USDC de una dirección que no conoce, el comercio
puede mandarle el enlace de su cobro y ahí se explica todo, con la transacción
para comprobarlo. Los reembolsos `pending` no se le muestran (todavía no son un
hecho; el comercio puede no firmarlos nunca).

### 9. Lo que ve el comercio

- **Al reembolsar** (panel): importe (todo lo que queda, por defecto) y motivo;
  y **antes de firmar**, el resumen: «Devuelves 100,00 USDC a `0xabc…` (la
  cartera que pagó). Sale de tu cartera `0xdef…`. Recibiste 98,50 por este cobro;
  la comisión de 1,50 no se recupera». Firma sin gas.
- **Seguimiento**: el estado se actualiza solo, con enlace a Basescan. Un error
  dice qué pasó y qué hacer («tu cartera tiene 12 USDC y el reembolso es de 100;
  recarga y vuelve a firmar»).
- **Bandeja de reembolsos por firmar**: todos los `pending` (los creados por API
  y los de cancelaciones pedidas con el pago en camino, §2.1), con firma
  encadenada.
- **Carteras de origen**: alta con prueba de propiedad, baja, y el riesgo de
  una cartera cuya clave está en un servidor, explicado (§5.2).
- **El cobro** muestra lo reembolsado y sus reembolsos.
- **Finanzas** (el resumen de #348): ventas, reembolsado y **neto**; comisiones
  aparte. La exportación incluye los reembolsos.
- **Webhooks** para su sistema (§11).

### 10. Conciliación y finalidad

Un reconciliador de reembolsos, con las mismas reglas que el de pagos:

- Por cada reembolso `processing`, consulta `authorizationState(cartera, nonce)`
  de USDC; cuando está usado, localiza la transacción por los temas indexados de
  `AuthorizationUsed` y comprueba su `Transfer` (origen, destino, importe). En la
  vía manual, verifica el `tx_hash` registrado.
- Marca `succeeded` con el mismo margen en segundos que los pagos
  (`RECONCILER_MARGIN_SECONDS`) y detecta reorganizaciones: si la transacción deja
  de ser canónica, el reembolso vuelve a `processing` (la firma sigue siendo
  válida hasta `validBefore` y puede volver a entrar).
- Una firma que caduca sin entrar devuelve el reembolso a `pending`.
- La suma de lo reembolsado se comprueba **bajo bloqueo de fila del cobro**: dos
  reembolsos simultáneos no pueden pasarse de lo pagado.

### 11. Contrato público

**API** (clave secreta `sk_…` o sesión del panel; `Idempotency-Key` como en el
resto):

```
POST /v1/refunds                        { payment_intent, amount?, reason?, metadata? } → Refund
GET  /v1/refunds/:id
GET  /v1/refunds?payment_intent=pi_…&status=…    (paginado como /v1/payment_intents)
POST /v1/refunds/:id/authorization      { from? }        → la autorización a firmar (typed data)
POST /v1/refunds/:id/signature          { from, signature, validAfter, validBefore }
                                                         → simula y la envía; → processing
POST /v1/refunds/:id/transfer           { tx_hash }      → vía manual (§5.3)
POST /v1/refunds/:id/cancel             solo en pending

GET    /v1/refund_sources               carteras de origen (lectura: también con clave secreta)
POST   /v1/refund_sources               { address, message, signature }   SOLO sesión del panel
DELETE /v1/refund_sources/:address                                         SOLO sesión del panel
```

Sin `amount`, se reembolsa todo lo que queda. El SDK junta crear, preparar y
firmar en una llamada para quien firma desde su servidor (§5.2).

**`Refund`**:

```
id               re_…
payment_intent   pi_…
amount           USDC, 6 decimales
status           pending | processing | succeeded | failed | canceled
reason           requested_by_customer | duplicate | cancellation_requested | fraudulent | other   (opcional)
source           la cartera de origen de la que sale (§5.2)
destination      payer_address del cobro, solo lectura
method           signature | manual_transfer
tx_hash          la transacción del reembolso, cuando la hay
last_error       el último error recuperable (vuelve a pending), si lo hubo
failure_code     por qué falló, solo en failed
metadata         libre, como en PaymentIntent
created_at, updated_at, succeeded_at
```

**`PaymentIntent`** gana `amount_refunded`, `refund_status`
(`none | partial | full`) y `cancel_requested_at`. La vista pública del checkout
gana los reembolsos `processing` y `succeeded` y el contacto del comercio.

**Webhooks** (del `webhook_outbox`, firmados como los demás): `refund.created`,
`refund.processing`, `refund.succeeded`, `refund.failed`, `refund.canceled`.

**Errores** (catálogo del protocolo): `payment_intent_not_settled`,
`refund_amount_exceeds_available`, `refund_not_cancelable`,
`refund_signature_invalid`, `refund_signature_expired`,
`refund_source_not_allowed`, `refund_source_proof_invalid`,
`refund_source_insufficient_balance`, `refund_transfer_not_matching`,
`usdc_paused`, `payer_blacklisted`.

**Paquete del protocolo 0.3.0**: tipos y errores de arriba, `refundNonce`, el
tipo EIP-712 de `TransferWithAuthorization`, `verifyRefundTransfer` (exige el
emisor y el importe exacto; `verifyUsdcTransfer` no sirve, es para x402) y
vectores.

### 12. Casos límite

| Caso | Qué pasa |
|---|---|
| La cartera del comercio no tiene saldo suficiente | Error al firmar (`refund_source_insufficient_balance`, con el saldo); sigue `pending`. Recarga, o firma desde otra cartera (§5.2) |
| El comercio movió lo cobrado a otra cartera | La da de alta como cartera de origen desde el panel y firma desde ella (§5.2) |
| Firma de una cartera que no es de origen | `refund_source_not_allowed`; sigue `pending` |
| El pagador está en la lista negra de USDC | `failed` (`payer_blacklisted`): USDC no deja enviarle. El comercio lo resuelve fuera de CoatíPay |
| USDC en pausa (Circle) | Error al firmar (`usdc_paused`); sigue `pending` |
| La firma caduca sin entrar (relayer caído, gas disparado) | Vuelve a `pending` con `last_error`; se vuelve a firmar |
| El relayer se queda sin ETH | Las firmas esperan en `processing` hasta que el vigía avisa y se recarga; si caducan, vuelven a `pending` |
| El pagador perdió acceso a su cartera | El destino no cambia. El comercio lo resuelve fuera de CoatíPay (y no lo registra como reembolso) |
| El pagador paga con una cartera inteligente | Recibe USDC como cualquier dirección: ya está desplegada desde el pago |
| Dos reembolsos simultáneos que juntos superan lo pagado | El segundo recibe `refund_amount_exceeds_available` (bloqueo de fila) |
| El pago se reorganiza después de reembolsarlo | Muy improbable con el margen del reconciliador. El cobro se marca (`settlement_reorged_at`, ya existe) y el vigía avisa: el reembolso ya salió y el comercio decide |
| Cobro de un hub anterior a ADR-009 (`merchant_wallet` nulo) | Se reembolsa igual, desde la cartera de cobro actual o una dada de alta (§5.2) |
| El comercio hizo la devolución por su cuenta, fuera de CoatíPay | La registra por la vía manual (§5.3) para que cuadren panel, webhook y comprobante |

### 13. Amenazas

| Amenaza | Por qué no |
|---|---|
| Robo de la clave de API del comercio | Crea reembolsos `pending`, no los completa: la firma tiene que ser de una cartera de origen, y darlas de alta exige la sesión del panel |
| Completar un reembolso con dinero ajeno al comercio para falsear el registro (incluido el pagador «reembolsándose» a sí mismo) | Solo valen carteras de origen con prueba de propiedad; el origen nunca puede ser el destino |
| Robo de la sesión del panel | Puede dar de alta una cartera de origen suya, pero el comercio recibe un correo al instante; y con ella solo puede gastar su propio dinero en reembolsos. Sigue sin poder mover dinero del comercio |
| Robo de la clave del relayer | Solo tiene ETH. No firma por el comercio ni cambia destino o importe |
| Desviar el reembolso a otra cartera | El destino lo fija la firma y es el `payer_address` leído de la cadena |
| Ejecutar dos veces el mismo reembolso | El nonce de USDC se usa una sola vez por cartera |
| Hacer pasar una transferencia ajena por reembolso | Por firma, el nonce lo ata. Por la vía manual: emisor, destino, importe exacto, fecha y `tx_hash` de un solo uso |
| Reembolsar más de lo pagado | Suma bajo bloqueo de fila |
| Un tercero lleva a la cadena una firma de reembolso antes que el relayer | Da igual quién la envíe: va al pagador por el importe firmado, y el reconciliador la reconoce por el nonce |
| Reorganización tras `succeeded` | Margen en segundos y detección, como en los pagos |

## Fuera de alcance

- **Integraciones con plataformas de tienda** (WooCommerce, Shopify, Tiendanube…):
  ADR aparte, sobre este proceso.
- **Contracargos y disputas:** no existen con USDC (ADR-004).
- **Reembolsar a otra dirección** que la del pagador.
- **Devolver la comisión del protocolo.**
- **Que el pagador pida el reembolso a través de CoatíPay:** se lo pide al
  comercio; CoatíPay solo muestra cómo contactarlo.
- **Correos al pagador:** CoatíPay no tiene su correo (ver D10).
- **Reembolsos de pagos x402:** micropagos sin cobro asociado.
- **Cashback como recompensa:** es un pago del comercio al cliente sin venta.

## Alternativas descartadas

- **Un contrato de reembolsos.** El hub no guarda al pagador (solo lo emite en el
  evento), así que un contrato no podría comprobar el destino sin cambiar el hub,
  que no es actualizable. Amplía la auditoría sin ganar seguridad: la atadura ya
  la da el nonce de USDC.
- **Retener parte de cada pago para reembolsos (escrow).** Es custodia.
- **Que el comercio apruebe (`approve`) al relayer, o le dé un permiso de gasto.**
  El relayer podría mandar ese USDC a cualquier sitio: custodia de hecho.
- **Solo la vía manual.** Exige ETH al comercio, ata peor el reembolso a la venta
  y el pagador no puede comprobarlo por el nonce.

## Decisiones

Todas tomadas por el responsable del proyecto el 2026-12-09.

| # | Decisión | Decidido |
|---|---|---|
| D1 | ¿Quién lleva las firmas a la cadena? | ✅ Relayer dedicado de la API (§7) |
| D2 | ¿Se devuelve la comisión? | ✅ No, y se muestra el coste antes de firmar (§3, §9) |
| D3 | ¿Destino configurable? | ✅ No (§3) |
| D4 | ¿Plazo máximo para reembolsar? | ✅ Ninguno impuesto por CoatíPay |
| D5 | ¿Vía manual desde el principio? | ✅ Sí, como alternativa (§5.3) |
| D6 | ¿Quién crea reembolsos? | ✅ Clave secreta y sesión del panel; lo que autoriza de verdad es la firma de la cartera |
| D7 | ¿De qué carteras puede salir un reembolso? | ✅ Solo de carteras de origen: la que cobró el pago, la de cobro actual y las dadas de alta desde la sesión del panel con prueba de propiedad y aviso por correo; nunca el propio destino (§5.2) |
| D8 | ¿Cancelar con el pago en camino deja un reembolso preparado? | ✅ Sí, `pending`, esperando la firma (§2.1) |
| D9 | ¿La página del cobro hace de comprobante para el pagador, con el contacto del comercio? | ✅ Sí (§8). Añade al comercio un campo opcional de contacto de soporte |
| D10 | ¿Correo de comprobante al pagador si el comercio nos da su correo al crear el cobro (`receipt_email`)? | ✅ No en esta versión: es guardar datos personales que hoy no tenemos. Revisarlo después |
| D11 | ¿Entra en la auditoría que se está cotizando? | ✅ No: no toca contratos y el relayer no puede mover dinero. Ofrecerlo como ampliación del alcance fuera de la cadena si las fechas lo permiten |

## Plan por fases

Cada fase se valida antes de pasar a la siguiente, y nada se publica sin probarlo
en Base Sepolia. Todo se puede construir en testnet mientras se contrata la
auditoría.

| Fase | Qué | Hecho cuando |
|---|---|---|
| 0 | Este ADR, con D1–D11 decididas (✅ 2026-12-09) | Aceptado y publicado |
| 1 | **Protocolo 0.3.0**: `Refund`, eventos, errores, `refundNonce`, `TransferWithAuthorization`, `verifyRefundTransfer`, vectores | Publicado en npm; vectores iguales en TS, Python y PHP; pruebas con mutaciones |
| 2 | **API**: tabla `refunds` (migración sin romper el esquema anterior), endpoints, carteras de origen (alta solo por sesión, prueba de propiedad, correo), cancelación pedida (§2.1), relayer con simulación, reconciliador de reembolsos, webhooks, `amount_refunded` y `refund_status`, contacto de soporte del comercio, reembolsos en la vista pública del checkout y en el resumen financiero, OpenAPI, vigía, informe diario | Suites con Postgres real; E2E en bifurcación con el USDC real: total, parcial, varios parciales, simultáneos, desde una cartera de origen dada de alta, firma de una cartera no permitida, sin saldo, pagador en la lista negra, firma caducada, vía manual, cancelación con el pago en camino |
| 3 | **Panel y página del cobro**: reembolsar con el coste a la vista, bandeja de firmas, carteras de origen, finanzas netas, vía manual; comprobante del pagador | Pruebas y `next build`; probado en navegador y en teléfono con carteras reales en Sepolia, mirando las dos caras: comercio y pagador |
| 4 | **SDK 0.3.0 ×3**: `refunds.*` y firmar desde el servidor | Vectores cruzados; un reembolso de punta a punta con cada SDK |
| 5 | **Docs**: PROTOCOL, INFRASTRUCTURE, COMPLIANCE (la política de reembolsos es del comercio), guía de reembolsos, FAQ de la landing | Revisados ES/EN |
| 6 | **Producción**: relayer con ETH, despliegue, reembolso real total y parcial | Verificado en la cadena, con el webhook recibido y el comprobante del pagador correcto |

## Consecuencias

- Los comercios pueden devolver ventas, total o en partes, sin ETH y sin buscar
  direcciones, sabiendo antes de firmar cuánto les cuesta.
- El pagador tiene un comprobante que explica de dónde le llega el dinero.
- El modelo sin custodia se mantiene: ninguna pieza de CoatíPay puede mover el
  dinero de un comercio.
- Aparece una cartera nueva con fondos, el relayer, acotada a su ETH.
- El contrato público crece (objeto, eventos, errores): versión menor del
  protocolo y de los SDK, sin romper nada.
- Las integraciones con tiendas se construyen encima sin cambiar este proceso.
