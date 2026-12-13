# Agentes de tesorería

Un agente propone. El contrato garantiza. Lo que el agente puede hacer vive en un mandato on-chain, no en el proceso que lo corre. El mismo conector MCP sirve para el agente de Fluuix, el de un ERP o uno propio. Si no hay agente, el estudio contable opera con la clave del titular.

## Un hash, tres papeles

`agent_mandate` tiene un solo handler, `else`. Aiken compila mint, spend, withdraw y publish al mismo script. Ese hash es:

- la dirección de pago, donde están los fondos y el NFT del mandato;
- la credencial de stake, cuyo withdraw-0 autoriza al script frente a `is_authorized`;
- la policy del NFT `mandate`.

El neteo no cambia. Deudor y acreedor ya son un `Credential`, y un script le alcanza. Separar el spend del withdraw produciría dos hashes: los fondos quedarían en uno y la autorización en el otro.

El script está parametrizado por el UTxO semilla. Cada empresa tiene el suyo.

## Datum

| Campo | Quién lo usa |
| --- | --- |
| `owner` | Clave del titular. Puede todo, incluso revocar o reescribir. |
| `agent` | Clave delegada. No puede cambiar el mandato. |
| `can_settle_netting` | Habilita la liquidación. |
| `max_amount_per_tx`, `max_amount_per_period`, `period_length`, `period_start`, `spent_in_period` | Tope del movimiento de capital. El neteo no los consume: el lote ya está topeado por la posición neta. `period_length = 0` no reinicia el contador. |
| `allowed_scripts` | Hashes que pueden recibir el activo. Tiene que incluir el script de neteo y los mandatos de las contrapartes. No hace falta incluir el propio. |
| `expiry` | POSIX ms. Una transacción del agente necesita cota superior finita y no posterior. |
| `revoked` | El agente deja de poder actuar. El titular no. |
| `asset` | Activo que miden los topes. En la demo es el token mock. |

Redeemers, en este orden: `Owner`, `Settle`, `Capital`, `Register`.

## Reglas

- **Owner.** Firma el titular. El NFT sigue en el script y no se vuelve a mintear. Puede pagar a una clave, revocar y cambiar los términos. Ignora vencimiento y topes.
- **Settle.** Firma el agente o el titular. El mandato está vigente y `can_settle_netting` es verdadero, salvo que firme el titular. El datum no cambia, ni los contadores. El activo que sale llega a alguna salida. Toda salida es este script o uno de la lista. Hay un withdraw-0 de otro script de la lista: el de neteo. No alcanza con retirar del propio mandato.
- **Capital.** Igual destino y conservación. Lo que sale no pasa `max_amount_per_tx` ni, sumado a lo ya gastado en el período, `max_amount_per_period`. Si el período venció, el contador vuelve a cero. El agente no puede cambiar los términos.
- **Register.** Solo como withdraw. El activo medido no se mueve. Sirve para dar de alta o cancelar una obligación, cuya salida vive en el script de obligación y por eso no se le exige la lista de destinos. El alta sigue pidiendo la cofirma de la contraparte: eso lo exige el script de obligación, no el agente.
- **Publish.** Solo el registro de credencial de stake. El resto de los certificados falla.

El agente no puede mandar fondos a una clave, no puede editar su mandato y no puede actuar vencido o revocado. Esos casos están en los tests de `validators/agent_mandate.ak`.

## Niveles

| Nivel | Qué puede | Qué lo frena |
| --- | --- | --- |
| Leer | `get_position`, `list_opportunities` | Solo ve obligaciones en las que la empresa es parte |
| Proponer | `propose_obligation`, `publish_liquidity` | No hay transacción hasta la cofirma |
| Aceptar | `accept_obligation` | Las dos credenciales autorizan el alta |
| Liquidar neteo | `settle_batch` | `can_settle_netting`, lista, vigencia. El neteo ya capa lo que cada parte paga |
| Mover capital | redeemer `Capital` | Lista de scripts y topes por transacción y por período |
| Nunca | Pagar una clave, cambiar el mandato, actuar vencido o revocado | El script rechaza la transacción |

## Identidad

El operador, el estudio, hace el KYB fuera de la cadena. Al abrir el mandato pone la clave del titular como `owner`. Esa es la vinculación: la credencial que ve la red es el script, y el titular es la clave que puede revocarla. El operador no custodia el saldo. El agente recibe otra clave, la delegada.

## Liquidación por el agente

En un anillo solo firma quien queda con posición neta negativa. Las otras dos empresas firman antes, al registrar cada pata.

El residuo del fee se queda en el deudor. El builder no puede agregar una salida a la clave del operador: el mandato la rechazaría. Los acreedores cobran el mínimo que exige el neteo, en su dirección de script.

Esa salida de cobro no lleva el NFT del mandato. El validador exige datum inline para gastar, así que consolidarla de vuelta al UTxO del NFT es un acto del titular (`Owner`). El cambio de ADA que el builder deja como segunda salida del script, sin datum, queda inmovilizado: es el costo de no tener una salida a una clave. Conviene que el UTxO de fee sea chico.

## Conector MCP

`agents/mcp-server`, `just mcp`. Habla JSON-RPC por stdin con frames `Content-Length`.

Herramientas: `get_position`, `list_opportunities`, `propose_obligation`, `accept_obligation`, `publish_liquidity`, `settle_batch`.

Sin `TOPOLOGIES_STATE` responden el libro sintético del Radar y no envían transacciones. Con ese archivo, el demo abre los mandatos y el servidor firma. La clave del operador de ese archivo es una clave de prueba. No va al repositorio.

Un agente externo:

```json
{
  "mcpServers": {
    "fluuix-topologies": {
      "command": "just",
      "args": ["mcp"],
      "cwd": "/ruta/a/Fluuix-Topologies"
    }
  }
}
```

Tres caminos:

1. **Agente de Fluuix.** Usa estas mismas herramientas, hospedado por Fluuix.
2. **Cualquier agente**, de un ERP o propio, con la config de arriba.
3. **El estudio, como respaldo.** Opera con la clave del titular. No hace falta un agente para registrar o liquidar: el mandato lo permite.

## Demo

`just agent-demo` levanta un devnet si no hay uno, abre tres mandatos, y un cliente MCP hace proponer, aceptar y liquidar. Andes, Sur y Pampeana. El token es mock. `just agent-demo` no forma parte de `just test`.

La cota superior de cada transacción del agente es de 90 segundos. En el devnet de Yaci el pronóstico de slots no cubre una cota de horas: el nodo rechaza la traducción (`TimeTranslationPastHorizon`). En preprod esa misma cota entra en el horizonte y alcanza para que el bloque la incluya.

`npx tsx agents/demo-agent/src/main.ts --preprod`, desde `off-chain/`, repite el ciclo sobre el despliegue que ya está en preprod, con un anillo chico (100 / 80 / 70) distinto del que ya se liquidó. Usa `off-chain/.env.local`. Si ese archivo no está, el comando lo dice y no pide nada.

## Superávit y déficit

El Radar arma ofertas a partir del caja sintético. Por encima de dos veces la reserva, la empresa ofrece el excedente al 4% a 30 días. En el piso o por debajo, pide la diferencia y paga hasta el 9%. Un cruce existe cuando la tasa mínima del prestamista no supera la máxima del tomador. El importe es el menor de los dos y el plazo el más corto. Nada de eso se mueve solo.

`publish_liquidity` publica una oferta: importe, plazo, tasa mínima o máxima.

## Siguiente paso: `liquidity_offer`

No está implementado. El cruce de hoy es off-chain.

El contrato mínimo, cuando se escriba:

- El agente del prestamista bloquea el superávit con el redeemer `Capital`, dentro de sus topes y hacia el script de la oferta, que tiene que estar en `allowed_scripts`.
- El tomador retira contra un importe de devolución y un vencimiento.
- Pasado el vencimiento, el prestamista recupera. Si el tomador no devolvió, la recuperación es el incumplimiento: se documenta, no se penaliza con un activo extra.
- Prenda opcional: los NFT de obligación a favor del tomador. Es el paso de después. El script de obligación no sabe de prendas, y encadenarlo sin cambiar el neteo pide un diseño propio.
