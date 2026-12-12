# Netting multilateral

Fluuix Topologies liquida un lote de obligaciones en una sola transacción.
Nadie custodia el saldo: cada deudor firma y paga su posición neta, y el
contrato rechaza el lote si alguien paga de más o cobra de menos que esa
posición, dentro del tope de fee.

## Actores

- **Deudor y acreedor.** Cada uno es un `Credential` de ContractsLibrary
  (`authorization`): hoy una clave, mañana un script que se autoriza con un
  withdraw-0. Los dos tienen que autorizar el alta. En la liquidación autoriza
  quien queda con posición neta negativa.
- **Operador.** El estudio contable. Está en Settings y, fuera de la cadena,
  es quien arma el lote y recibe el fee. No custodia fondos.
- **Red.** Una instancia de Settings. El asset de liquidación, el tope de fee,
  el máximo de partes y el script de netting viven ahí.

## Assets

- **Settings NFT.** El de ContractsLibrary (`settings_typed`). El valor activo
  es `NetworkSettings { config }`, un constructor de un solo campo, que es la
  forma que `settings_typed` admite.
- **NFT de obligación.** Uno por obligación, política del propio validador
  `obligation`. El nombre es `blake2b_256` de la referencia del UTxO semilla
  (id de transacción concatenado con el índice en 8 bytes big-endian).
- **Asset de liquidación.** El que diga Settings. En devnet y preprod es el
  token mock `MOCK`, sin valor, acuñado por `mock_stablecoin`. Se puede
  cambiar por USDCx de preprod
  (`31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66` + `5553444378`)
  sin tocar la regla, solo el parámetro.

`NetworkConfig` guarda: asset, `fee_cap_bps` (0 a 10000), operador,
`max_parties` y la credencial del script de netting.

## Validadores

### `settings_typed`

Envoltorio del validador de referencia de ContractsLibrary v0.2.0. Mint y
spend delegan en `contracts_library/settings/reference` con el predicado
`settings/typed.validate_datum`. El alta, la propuesta, la aplicación con
timelock y el cierre son las reglas de la librería.

### `obligation` (mint + spend)

Parámetros: política y nombre del NFT de Settings.

**Mint.** Gasta una semilla, acuña exactamente un NFT y lo deja en la
dirección del script con el datum inline. El datum tiene deudor, acreedor,
monto positivo, asset y vencimiento. El asset tiene que ser el de Settings.
Deudor y acreedor tienen que ser distintos y los dos autorizan.

El vencimiento se guarda para el Radar. La liquidación no lo compara con el
reloj: la regla de conservación no depende de él, y las partes pueden
liquidar antes.

**Spend / Settle.** Tiene que haber un withdraw de 0 lovelace de la
credencial de netting que figura en Settings, y el NFT se quema.

**Spend / Cancel.** Los dos autorizan y el NFT se quema. No entra en el neto.

### `netting` (withdraw + publish)

Parámetros: política y nombre de Settings, y la política de `obligation`.
Ese orden de compilación evita el ciclo de hashes: `obligation` no recibe el
hash de netting como parámetro; lo lee del datum de Settings, que se escribe
después de compilar los dos scripts.

**Publish.** `contracts_library/withdraw_zero.accept_registration`: solo
acepta registrar la credencial. No se puede desregistrar, así que el depósito
no vuelve.

**Withdraw.** Corre una vez por transacción. Exige que el monto retirado sea
0 y que Settings apunte a esta misma credencial. Después aplica la regla de
abajo. No acuñar ni quemar el asset de liquidación.

### `mock_stablecoin`

Política de prueba. El admin puede acuñar; cualquiera puede quemar. No tiene
valor. No es parte de la regla de netting.

## Transacciones

1. **Alta de Settings.** El operador acuña el NFT y deja la config inicial,
   con la credencial de netting ya conocida.
2. **Registro del script de netting.** Certificado `RegisterCredential`.
3. **Alta de obligación.** Una por transacción en esta versión: semilla,
   mint del NFT, datum, dos firmas.
4. **Liquidación.** Referencia a Settings, todas las obligaciones del lote
   como inputs con redeemer `Settle`, quema de sus NFT, withdraw-0 de
   netting, firmas de los deudores netos, y pagos del asset.
5. **Cancelación.** Los dos firman y el NFT se quema. Puede convivir con una
   liquidación; ese input no suma al neto.

## Regla de conservación

Sea `net(p)` lo que a `p` le deben menos lo que `p` debe, en el asset de
Settings, sobre las obligaciones gastadas con `Settle`. Sea `delta(p)` lo que
`p` recibe de ese asset en la transacción menos lo que aporta.

- Si `net(p) > 0`, `delta(p)` es al menos `net(p) - floor(net(p) * fee_cap_bps / 10000)`.
- Si `net(p) < 0`, `delta(p)` es al menos `net(p)` (no paga más que el módulo) y `p` autorizó.
- Si `net(p) = 0`, `delta(p)` es al menos 0.
- La cantidad de partes distintas no pasa de `max_parties`.
- Cada NFT de obligación gastado se quema, los nombres no se repiten, y el
  asset de liquidación no viaja en el UTxO de la obligación.

El residuo del fee puede ir a cualquier dirección. El cliente lo manda al
operador. El contrato limita el recorte; no retiene el fee.

La suma de las posiciones netas de un conjunto de obligaciones es 0. Hay un
test de propiedad sobre eso, y tests de ataque: pagar de más, cobrar de
menos, asset equivocado, firma que falta, NFT sin quemar.
