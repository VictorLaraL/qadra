// Rutas públicas (sin clave): la demo en vivo de la landing y la página de pago que recibe el acreditado.
//
// GET  /api/estado                  modo de la demo (simulación o cobros reales) para la pantalla de entrada
// GET  /api/demo                    crédito de la demo, su QR fijo de un centavo (que registra la cuota) y los últimos pagos
// GET  /api/demo/en-vivo            WebSocket: avisa cada pago al QR de la demo
// POST /api/demo/simular            solo en simulación: paga el QR de la demo
// GET  /api/pago/:token             un cobro, para quien tiene su link: monto, QR, estado y recibo
// GET  /api/pago/:token/en-vivo     WebSocket: avisa cuando ese cobro se paga
// POST /api/pago/:token/simular     solo en simulación: paga ese cobro

import { estadoCredito } from "../core/conciliacion.ts";
import { CREDITO_DEMO, FINANCIERA } from "../core/ejemplo.ts";
import { diaCdmx, inicioDelDiaCdmx } from "../core/fechas.ts";
import { enmascararRastreo } from "../core/validaciones.ts";
import { asegurarQrFijo, cobroPorToken, estadoDelCobro, reciboDelCobro, type FilaQrFijo } from "./cobros.ts";
import { credito, cuotasDe } from "./db.ts";
import type { Canal } from "./difusor.ts";
import { qrFijoVisible } from "./consultas.ts";
import { claveDemoActiva, cobroDemo, modoSimulacion } from "./entorno.ts";
import type { Avisador } from "./eventos.ts";
import { json, log } from "./http.ts";
import { ErrorPey } from "./pey.ts";
import { ponerAlDia } from "./semilla.ts";
import { limiteDeSimulacion, pagoDelCobro, simularPago, SOLO_SIMULACION } from "./simular.ts";

/**
 * Lo que cobra el QR fijo de la demo pública: un centavo, para que cualquiera lo pruebe con su banco. Con cobro de
 * demostración, cada pago se registra como lo que falta de la cuota actual del crédito de ejemplo.
 */
const MONTO_DEMO_CENTAVOS = 1;
const TOKEN_DE_COBRO = /^[A-Za-z0-9_-]{32}$/;

// Esta ruta no pide clave. Si crear el QR en pey falla, no se vuelve a intentar con cada visita: se espera un minuto.
const PAUSA_TRAS_FALLO_MS = 60_000;
let ultimoFallo = { cuando: 0, mensaje: "" };

async function qrDeLaDemo(env: Env): Promise<{ fijo: FilaQrFijo | null; error: string | null }> {
  if (Date.now() - ultimoFallo.cuando < PAUSA_TRAS_FALLO_MS) return { fijo: null, error: ultimoFallo.mensaje };
  try {
    const demo = cobroDemo(env);
    return { fijo: await asegurarQrFijo(env, CREDITO_DEMO, demo > 0 ? demo : MONTO_DEMO_CENTAVOS, { representa: demo > 0 }), error: null };
  } catch (error) {
    // Sin API key (y sin simulación) o con pey caído: la landing lo dice en lugar de romperse.
    log("demo_sin_qr", { mensaje: error instanceof Error ? error.message : String(error) });
    const sinCuenta = error instanceof ErrorPey && error.tipo === "SIN_CONFIGURAR";
    ultimoFallo = { cuando: Date.now(), mensaje: sinCuenta ? "La demo aún no tiene configurada su cuenta de pey." : "No se pudo preparar el QR de la demo. Intenta en unos minutos." };
    return { fijo: null, error: ultimoFallo.mensaje };
  }
}

async function demo(env: Env): Promise<Response> {
  const hoy = diaCdmx();
  const fila = await credito(env.DB, CREDITO_DEMO);
  const base = { simulacion: modoSimulacion(env), financiera: FINANCIERA, hoy };
  if (!fila) return json({ ...base, credito: null, qr: null, aviso: "La cartera de ejemplo no está cargada en este momento.", pagosHoy: 0, pagosReales: 0, ultimos: [] });

  const [cuotas, { fijo, error }, consultas] = await Promise.all([
    cuotasDe(env.DB, CREDITO_DEMO),
    qrDeLaDemo(env),
    env.DB.batch([
      env.DB
        .prepare(
          `SELECT monto_centavos, COALESCE(cobrado_centavos, monto_centavos) AS cobrado_centavos, medio, banco, clave_rastreo, fecha_pago, origen FROM pagos
           WHERE credito_id = ? AND via = 'qr-fijo' ORDER BY recibido_en DESC LIMIT 5`,
        )
        .bind(CREDITO_DEMO),
      env.DB.prepare("SELECT COUNT(*) AS n FROM pagos WHERE credito_id = ? AND via = 'qr-fijo' AND fecha_pago >= ?").bind(CREDITO_DEMO, inicioDelDiaCdmx()),
      env.DB.prepare("SELECT COUNT(*) AS n FROM recibidos WHERE origen = 'codi'"),
    ]),
  ]);
  const [ultimos, hoyN, reales] = consultas as [
    D1Result<{ monto_centavos: number; cobrado_centavos: number; medio: string; banco: string | null; clave_rastreo: string | null; fecha_pago: string; origen: string }>,
    D1Result<{ n: number }>,
    D1Result<{ n: number }>,
  ];
  const estado = estadoCredito(cuotas, hoy);

  return json({
    ...base,
    credito: {
      id: fila.id,
      acreditado: fila.acreditado,
      producto: fila.producto,
      grupo: fila.grupo,
      colonia: fila.colonia,
      situacion: estado.situacion,
      saldoCentavos: estado.saldoCentavos,
      cuotasPagadas: estado.cuotasPagadas,
      cuotasTotales: estado.cuotasTotales,
      cuota: estado.cuotaActual,
    },
    qr: fijo?.qr_string ? qrFijoVisible(fijo, estado.cuotaActual?.pendienteCentavos ?? null) : null,
    aviso: fijo?.qr_string ? null : (error ?? "El QR de la demo se está preparando. Vuelve a cargar en unos segundos."),
    pagosHoy: hoyN.results[0].n,
    pagosReales: reales.results[0].n,
    ultimos: ultimos.results.map((p) => ({
      montoCentavos: p.monto_centavos,
      cobradoCentavos: p.cobrado_centavos,
      medio: p.medio,
      banco: p.banco,
      claveRastreo: enmascararRastreo(p.clave_rastreo),
      fecha: p.fecha_pago,
      origen: p.origen,
    })),
  });
}

async function simularDemo(request: Request, env: Env, url: URL, avisar: Avisador): Promise<Response> {
  if (!modoSimulacion(env)) return json({ error: SOLO_SIMULACION }, 404);
  const excedido = await limiteDeSimulacion(request, env);
  if (excedido) return excedido;
  const { fijo } = await qrDeLaDemo(env);
  if (!fijo?.pey_id) return json({ error: "La demo no tiene QR en este momento." }, 503);
  return simularPago(env, url, { tipo: "qr", peyId: fijo.pey_id, folio: fijo.folio, cobroId: null, creditoId: fijo.credito_id, montoCentavos: fijo.monto_centavos }, { conAviso: true }, avisar);
}

async function verPago(env: Env, token: string): Promise<Response> {
  const cobro = await cobroPorToken(env.DB, token);
  if (!cobro) return json({ error: "Este link de pago no existe." }, 404);
  return json({
    simulacion: modoSimulacion(env),
    financiera: FINANCIERA,
    cobro: {
      folio: cobro.folio,
      // Solo el número de crédito: la página de pago no muestra el nombre del acreditado.
      creditoId: cobro.credito_id,
      montoCentavos: cobro.monto_centavos,
      cobroRealCentavos: cobro.cobro_real_centavos,
      medio: cobro.medio,
      estado: estadoDelCobro(cobro),
      qrString: cobro.qr_string,
      simulado: cobro.simulado === 1,
      venceEn: cobro.vence_en,
    },
    // Quien tiene el link es quien paga: ve su clave de rastreo completa como comprobante.
    recibo: await reciboDelCobro(env.DB, cobro, { rastreoCompleto: true }),
  });
}

async function simularCobro(request: Request, env: Env, url: URL, token: string, avisar: Avisador): Promise<Response> {
  if (!modoSimulacion(env)) return json({ error: SOLO_SIMULACION }, 404);
  const cobro = await cobroPorToken(env.DB, token);
  if (!cobro) return json({ error: "Este link de pago no existe." }, 404);
  if (estadoDelCobro(cobro) === "vencido") return json({ error: "Este cobro ya venció." }, 409);
  const excedido = await limiteDeSimulacion(request, env);
  if (excedido) return excedido;
  return simularPago(env, url, pagoDelCobro(cobro), { conAviso: true }, avisar);
}

export async function manejarPublico(request: Request, env: Env, url: URL, avisar: Avisador, conectar: (canal: Canal) => Promise<Response>): Promise<Response> {
  const metodo = request.method;
  const ruta = url.pathname;

  // Lo mínimo para pintar la pantalla de entrada: si la demo está en simulación y si se entra con la clave "demo".
  if (ruta === "/api/estado" && metodo === "GET") {
    return json({ simulacion: modoSimulacion(env), claveDemo: claveDemoActiva(env), cobroDemoCentavos: cobroDemo(env), financiera: FINANCIERA });
  }
  if (ruta === "/api/demo/en-vivo" && metodo === "GET") return conectar("demo");
  if (ruta === "/api/demo" && metodo === "GET") {
    await ponerAlDia(env, avisar);
    return demo(env);
  }
  if (ruta === "/api/demo/simular" && metodo === "POST") return simularDemo(request, env, url, avisar);

  const m = /^\/api\/pago\/([^/]{1,80})(\/en-vivo|\/simular)?$/.exec(ruta);
  if (m) {
    const token = m[1];
    if (!TOKEN_DE_COBRO.test(token)) return json({ error: "Este link de pago no existe." }, 404);
    if (!m[2] && metodo === "GET") return verPago(env, token);
    if (m[2] === "/simular" && metodo === "POST") return simularCobro(request, env, url, token, avisar);
    if (m[2] === "/en-vivo" && metodo === "GET") {
      return (await cobroPorToken(env.DB, token)) ? conectar(`cobro:${token}`) : json({ error: "Este link de pago no existe." }, 404);
    }
  }
  return json({ error: "No encontrado" }, 404);
}
