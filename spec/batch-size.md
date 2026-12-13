# Tamaño de lote

Una liquidación mete en una transacción: el withdraw-0 de netting, un input por obligación, la quema de cada NFT, el UTxO de Settings como referencia, y —cuando hay plata que mover— los outputs de quienes cobran.

El diseño esperaba un techo cerca de 8 partes y 12 obligaciones. En esta devnet el techo medido es más alto, y lo marca la memoria de los scripts, no el tamaño en bytes.

## Cómo se midió

`just measure` contra un Yaci DevKit 0.12 local (`just -f devnet/Justfile dev`):

1. Despliega Settings con `max_parties = 40` y fee 0, para que el tope del datum no corte antes que la red.
2. Para cada tamaño N arma un anillo de N obligaciones del mismo monto. El neto de cada parte es 0: no se mueve el token, y el script igual recorre cada obligación.
3. Liquida ese anillo en una transacción.
4. Se detiene en el primer tamaño que la red rechaza.

El anillo de la demo, con movimiento de tokens y fee, es el test de punta a punta (`just test`): 3 obligaciones, 3 partes.

Presupuesto de ejecución de la devnet: 16.500.000 de memoria y 10.000.000.000 de pasos.

## Resultado

Corrida del 12 de diciembre de 2026. Anillos de neto cero.

| Partes | Obligaciones | Resultado |
| --- | --- | --- |
| 3 | 3 | entra (`b660c8cd…`) |
| 6 | 6 | entra (`58b3fe3d…`) |
| 8 | 8 | entra (`ad3ea40c…`) |
| 10 | 10 | entra (`43ed7d0b…`) |
| 12 | 12 | entra (`cc8947ad…`) |
| 14 | 14 | entra (`2a1a5744…`) |
| 16 | 16 | entra (`f74a9157…`) |
| 20 | 20 | entra (`cd50489c…`) |
| 21 | 21 | no entra: los scripts piden 17.110.919 de memoria, por encima de 16.500.000 |
| 22 | 22 | no entra: 18.337.346 de memoria |
| 24 | 24 | no entra: 21.198.619 de memoria y 9.694.752.248 pasos |

El lote más grande que pasó es **20 partes y 20 obligaciones**. En 21 la memoria pasa el presupuesto; los pasos siguen debajo de 10.000.000.000.

Ese número es el de un anillo que no mueve el asset. Un lote que además paga a los acreedores recorre inputs y outputs extra, así que el punto de operación de la demo sigue siendo el anillo de 3, y el diseño de ~8 partes queda holgado respecto de este techo.
