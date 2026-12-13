# Anillo, o tanda empresarial

Diseño. No está implementado. No hay validador, ni transacción, ni pantalla
de este instrumento: el hackathon construye el netting y el Radar. Esto queda
escrito para la topología que sigue.

## Qué sería

Un grupo de empresas que se conocen por el mismo estudio aporta, por turnos,
a un fondo común. En cada ronda una empresa recibe el bote y el resto sigue
aportando. Sirve cuando la red es un anillo: pocas firmas, relación larga, y
una necesidad de capital que rota en vez de compensarse en el acto.

El netting no alcanza ahí. En un anillo chico las deudas a veces no se
cruzan en el mismo vencimiento, y lo que hace falta es adelantar un flujo que
todavía no existe. La tanda es ese adelanto, pactado.

## Por qué no entra en esta entrega

- Custodia. El bote es plata de varias empresas en un mismo script. El
  estudio quedaría cerca de captar depósitos, que es justo lo que el netting
  evita.
- Estado largo. Hay rondas, un orden de cobro, aportes ya hechos y aportes
  que faltan. La superficie de ataque no se cierra en el tiempo de este
  hackathon.
- La pregunta que el diseño no responde: quién ya cobró, ¿sigue obligado a
  aportar, o sale? Y si sale, ¿cuánto de eso cubre una reserva y quién la
  pone? Sin esa regla no hay validador honesto.

## Forma que tendría, el día que la regla exista

- Un NFT de membresía por empresa, aceptado por la empresa y por el operador,
  con el mismo `Credential` que ya usa el netting.
- Un UTxO de ronda con el orden, el monto del aporte, la reserva y el índice
  de quién cobra ahora.
- Aportar y cobrar en la misma transacción de la ronda: entra el aporte de
  cada una, sale el bote hacia quien corresponde, y el NFT de ronda sigue.
- La reserva no se toca en una ronda normal. Solo se mueve con una regla de
  incumplimiento que todavía no está decidida, y que tiene que decir si el
  que ya cobró permanece.
- El Radar podría marcar una red como anillo y ofrecer este instrumento al
  lado del netting. Hoy se limita a clasificar la red; no promete la tanda.

Hasta que esa regla de salida esté cerrada con quien opera el estudio, el
anillo no se despliega.
