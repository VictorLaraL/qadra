# Qadra — cobro real de un centavo registrado por el monto del cobro

Objetivo: en toda la demo, cada QR o cobro al celular cobra $0.01 real y Qadra registra el pago por el monto mostrado.
Rama: `feat/demo-hackaton` · Entrega: igual que la demo (`main` avanza solo si el usuario lo pide) · Pruebas:
`node --test` y e2e contra `wrangler dev`.

## Specs

- **S1. Un centavo en toda la demo.** "lo que buscamos hoy es que en toda la demo todos los QR que salgan solo cobren
  0.01 pesos aunque diga que esta cobrando 360 pesos por ejemplo". Alcance: QR del gestor, cobro al celular, QR fijo
  de la landing y QR fijo de un crédito; también en simulación, para que la demo se vea igual.
- **S2. Traducción y transparencia.** "y es importante mencionarlo, que el cobro es de 0.01 una vez efectuado el sistema
  lo registra y traduce como si de verdad hubiera cobrado otra cantidad." Cada pantalla que muestra un cobro o un pago
  dice que el cobro real es de $0.01 y por cuánto se registró.
- **S3. QR CoDi reales.** "veo que aun no aaprecen los qr de codi que nos hace falta?" Responder qué falta y quitar lo
  que en el código impediría verlos al configurar pey.
- Supuestos (no los pidió el usuario; se anotan para confirmarlos):
  - A1. Se activa con la variable `COBRO_DEMO_CENTAVOS="1"`, que reemplaza el tope `TOPE_DEMO_CENTAVOS`.
  - A2. Un pago se traduce solo si identifica un cobro (o el QR fijo) y su monto es exactamente el cobro real; si no
    (otro monto, transferencia sin referencia, pagos de ejemplo), se registra lo que de verdad llegó.
  - A3. El QR fijo de la landing registra cada pago como lo que falta de la cuota actual del crédito de ejemplo.
  - A4. El cuadre contra pey compara lo cobrado de verdad (centavos contra centavos).
  - A5. El crédito de ejemplo de la landing tiene más cuotas para que los pagos del día no lo liquiden.

## Tasks

| ID | Specs | Ruta | Estado | Commit / evidencia |
|---|---|---|---|---|
| T1 | S1, S2, S3 | inline | hecho | RED: `montoARegistrar` inexistente (3) y cobros/QR fijo (5); GREEN 112/112 unitarias, 33/33 e2e, `tsc` limpio. Ajustadas con motivo: el cuadre ahora espera el centavo real, `/api/estado` dice `cobroDemoCentavos`, se quitó la prueba del tope |
| T2 | S2 | inline | hecho | RED: `notaDeCobroDemo`/`notaDePagoDemo` inexistentes; GREEN 114/114. Revisión `review-561815065d8e310d` aprobada; sus observaciones (comparación `<`, nota compartida, misma regla en el portal) en el commit siguiente, RED→GREEN 115/115. Revisado en el navegador (gestor, portal, pago) y en Edge sin ventana (landing: 6 tamaños sin desbordes, oficina +607 a +620 ms tras "Pagado") |
| T3 | S2, S3 | inline | hecho | README y `docs/entrega.md` (descripción 490 palabras, instrucciones 659). Desplegado: Worker `783ab8d5` con la migración 0003 en D1 de producción |

- **T1** Servidor: regla `montoARegistrar` con pruebas; migración 0003 (`cobros.cobro_real_centavos`,
  `qr_fijos.representa`, `pagos.cobrado_centavos`); cobros y QR fijos por el monto real; conciliación que traduce;
  simulación, cuadre, recibos, eventos y exportación con lo cobrado; QR simulados que no se reutilizan al configurar
  pey. Risk: item 1 (migración de la base de producción) → commit propio.
- **T2** Pantallas: app del gestor, portal, página de pago y landing dicen el cobro real y lo registrado.
- **T3** Documentos (README, `docs/entrega.md`), despliegue y respuesta de qué falta para los QR reales.

Rutas: todo inline. No hay unidades independientes: las pantallas dependen de los campos nuevos del servidor.

## Log

- **L1 (2026-12-04):** "vale para que la demo funcione que hace falta? lo que buscamos hoy es que en toda la demo todos
  los QR que salgan solo cobren 0.01 pesos aunque diga que esta cobrando 360 pesos por ejemplo,  y es importante
  mencionarlo, que el cobro es de 0.01 una vez efectuado el sistema lo registra y traduce como si de verdad hubiera
  cobrado otra cantidad. veo que aun no aaprecen los qr de codi que nos hace falta?"
- **L2 Hallazgos:** el Worker no tiene ningún secreto (`wrangler secret list` → `[]`): corre en simulación y los QR son
  simulados. Además `asegurarQrFijo` regresa el QR fijo guardado aunque sea simulado, y `crearCobro` reutiliza un QR
  pendiente sin mirar si era simulado: al configurar `PEY_API_KEY`, la landing seguiría mostrando el QR SIMULADO.
- **L3 Verificación independiente de T1 (`ba2e1c2`, Risk: item 1):** S1, S2 (servidor) y S3 (código) **pasan**, sin
  bloqueos; migración solo aditiva. Sondas: pago repetido no se aplica dos veces, pago recuperado se traduce, reintento por
  choque de cuota recalcula el monto, no se reutilizan QR simulados con API key. Nota atendida en `41d00f4` (RED→GREEN
  e2e): un segundo centavo al mismo cobro ya pagado se registra como un centavo.
- **L4 RDD del servidor (`6d9f189..41d00f4`, escalado a alto por la migración):** el usuario concedió la revisión;
  `review-14ce771d09aff07b` con lentes riesgo, resiliencia y confiabilidad: **aprobada y confirmada**. Advertencias
  aceptadas con motivo: (1) al reemplazar un QR fijo real por otro (cambio de monto o de simulado a real), un pago
  posterior al QR viejo queda como excepción "sin identificar" (no se pierde; se asigna a mano). En producción no hay
  ningún QR fijo real todavía, así que hoy no aplica. (2) Sin el tope, si se pusiera `COBRO_DEMO_CENTAVOS` en 0 con API
  key, los cobros serían por el monto completo: queda escrito en `docs/entrega.md`.
- **L5 Pantallas:** la nota del cobro real se pinta igual en las cuatro páginas (`.nota-demo`, reglas en
  `web/reglas.js`). En la landing la nota hizo que el contenido se saliera de la pantalla del teléfono en laptops bajas;
  se unieron las notas y se acortaron los pasos. El cuadre del portal dice "Qadra cobró (real)" cuando hay cobros de
  demostración.
- **L6 (2026-12-04) RDD de pantallas:** `review-561815065d8e310d` (`22f33a7`) y `a8e07d9` (sus observaciones), ambas
  concedidas por el usuario y **aprobadas y confirmadas**.
- **L7 Publicación:** `npm run deploy` aplicó la migración 0003 en la D1 remota y subió el Worker `783ab8d5`. Se forzó
  la regeneración de la cartera de ejemplo en producción (`ajustes.dia` en blanco: lo mismo que pasa a medianoche) para
  que el crédito de la landing tuviera ya sus 40 cuotas. En producción: `/api/estado` con `cobroDemoCentavos: 1`; QR de
  la landing por $450.00 con cobro real de $0.01; un cobro de $360.00 simulado quedó pagado, registrado por $360.00 y
  cobrado $0.01; el cuadre contra pey cuadra. Sigue en simulación: el Worker no tiene ningún secreto configurado.
- **L8 (2026-12-04):** "Sí, pasar a main". `main` avanza directo (sin commit de fusión) hasta `feat/demo-hackaton` con el
  cobro de demostración.
