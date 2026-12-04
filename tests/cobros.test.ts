import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { asegurarQrFijo, crearCobro, type FilaQrFijo } from "../src/worker/cobros.ts";
import { ErrorPey } from "../src/worker/pey.ts";

// Base de datos de mentira que solo apunta, en orden, qué se hizo. Así se prueba el orden entre guardar el cobro y
// llamar a pey sin levantar un Worker. `valores` guarda, por sentencia, los valores con que se ejecutó.
function baseFalsa(registro: string[], valores: Record<string, unknown[]> = {}) {
  const nombre = (sql: string): string => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT * FROM cobros WHERE credito_id")) return "buscar-vigente";
    if (s.startsWith("SELECT 1 AS x FROM cobros WHERE folio")) return "folio-libre";
    if (s.startsWith("INSERT INTO cobros")) return "guardar-cobro";
    if (s.startsWith("UPDATE cobros SET pey_id")) return "completar-cobro";
    if (s.startsWith("DELETE FROM cobros WHERE id")) return "borrar-cobro";
    return `otra: ${s.slice(0, 40)}`;
  };
  return {
    prepare(sql: string) {
      const sentencia = {
        bind: (...args: unknown[]) => {
          valores[nombre(sql)] = args;
          return sentencia;
        },
        first: async () => {
          registro.push(nombre(sql));
          return null;
        },
        run: async () => {
          registro.push(nombre(sql));
          return { meta: { changes: 1 } };
        },
      };
      return sentencia;
    },
  };
}

function entorno(registro: string[], valores: Record<string, unknown[]> = {}, extra: Record<string, string> = {}) {
  return { DB: baseFalsa(registro, valores), PEY_API_KEY: "llave-de-prueba", SIMULACION: "1", ...extra } as unknown as Env;
}

const fetchOriginal = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchOriginal;
});

/** Sustituye a pey: apunta la llamada y responde lo que se le pida. */
function pey(registro: string[], responder: () => Response | Promise<Response>) {
  const llamadas: Array<{ url: string; cuerpo: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    registro.push("pey");
    llamadas.push({ url: String(url), cuerpo: JSON.parse(String(init?.body ?? "{}")) });
    return responder();
  }) as typeof fetch;
  return llamadas;
}

const QR = { creditoId: "004512", montoCentavos: 45_000, medio: "qr" as const, telefono: null };

test("el cobro se guarda antes de pedirlo a pey y se completa con el IDC que pey regresa", async () => {
  const registro: string[] = [];
  const llamadas = pey(registro, () => Response.json({ id: "IDC123", qrString: '{"TYP":1}' }, { status: 201 }));
  const { cobro, reutilizado } = await crearCobro(entorno(registro), QR, "g1");

  assert.deepEqual(registro, ["buscar-vigente", "folio-libre", "guardar-cobro", "pey", "completar-cobro"]);
  assert.deepEqual([reutilizado, cobro.pey_id, cobro.qr_string, cobro.estado, cobro.simulado], [false, "IDC123", '{"TYP":1}', "pendiente", 0]);
  const pedido = llamadas[0];
  assert.equal(pedido.url, "https://api.pey.mx/codi/qr");
  assert.deepEqual(
    { amount: pedido.cuerpo.amount, concept: pedido.cuerpo.concept, expiration: pedido.cuerpo.expiration, numRef: pedido.cuerpo.numRef, metadata: pedido.cuerpo.metadata },
    { amount: 450, concept: "Abono credito 004512", expiration: 600, numRef: String(cobro.folio), metadata: { cobro: cobro.id, credito: "004512" } },
  );
});

test("si pey no responde a tiempo, el cobro queda guardado: un pago tardío se podrá identificar por su folio", async () => {
  const registro: string[] = [];
  pey(registro, () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  });
  await assert.rejects(crearCobro(entorno(registro), QR, "g1"), { name: "TimeoutError" });
  assert.deepEqual(registro, ["buscar-vigente", "folio-libre", "guardar-cobro", "pey"], "no se borra: no se sabe si pey lo creó");
});

test("si pey rechaza el cobro, no queda ningún cobro guardado", async () => {
  const registro: string[] = [];
  pey(registro, () => Response.json({ error: { message: "Amount must be a number greater than 0", type: "INVALID_AMOUNT" } }, { status: 400 }));
  await assert.rejects(crearCobro(entorno(registro), QR, "g1"), (error: unknown) => {
    assert.ok(error instanceof ErrorPey);
    assert.deepEqual([error.status, error.tipo], [400, "INVALID_AMOUNT"]);
    return true;
  });
  assert.deepEqual(registro, ["buscar-vigente", "folio-libre", "guardar-cobro", "pey", "borrar-cobro"]);
});

test("si pey responde con un error suyo (5xx), no se sabe si creó el cobro: se conserva", async () => {
  const registro: string[] = [];
  pey(registro, () => Response.json({ error: { message: "Error creating CoDi QR", type: "INTERNAL_SERVER_ERROR" } }, { status: 500 }));
  await assert.rejects(crearCobro(entorno(registro), QR, "g1"), { name: "ErrorPey", status: 500 });
  assert.deepEqual(registro, ["buscar-vigente", "folio-libre", "guardar-cobro", "pey"]);
});

test("sin API key y sin simulación no se llama a pey y no queda ningún cobro guardado", async () => {
  const registro: string[] = [];
  pey(registro, () => Response.json({}));
  const sinLlave = { ...entorno(registro), PEY_API_KEY: "", SIMULACION: "0" } as unknown as Env;
  await assert.rejects(crearCobro(sinLlave, QR, "g1"), { name: "ErrorPey", tipo: "SIN_CONFIGURAR" });
  assert.deepEqual(registro, ["buscar-vigente", "folio-libre", "guardar-cobro", "borrar-cobro"]);
});

test("el cobro al celular manda el número a pey, guarda solo sus últimos 4 dígitos y no reutiliza cobros", async () => {
  const registro: string[] = [];
  const llamadas = pey(registro, () => Response.json({ transactionId: "01TXPUSH", codiId: "12345678901234567890" }));
  const { cobro } = await crearCobro(entorno(registro), { ...QR, medio: "push", telefono: "9991234567" }, "g1");

  assert.deepEqual(registro, ["folio-libre", "guardar-cobro", "pey", "completar-cobro"]);
  assert.equal(llamadas[0].url, "https://api.pey.mx/codi/pn");
  assert.equal(llamadas[0].cuerpo.phoneNumber, "9991234567");
  assert.deepEqual([cobro.pey_id, cobro.telefono_fin, cobro.qr_string], ["01TXPUSH", "4567", null]);
  assert.doesNotMatch(JSON.stringify(cobro), /9991234567/);
});

test("cobro de demostración: pey cobra un centavo y el cobro guarda el monto que se muestra y el que de verdad se cobra", async () => {
  const registro: string[] = [];
  const valores: Record<string, unknown[]> = {};
  const llamadas = pey(registro, () => Response.json({ id: "IDC360", qrString: '{"TYP":1}' }, { status: 201 }));
  const { cobro } = await crearCobro(entorno(registro, valores, { COBRO_DEMO_CENTAVOS: "1" }), { ...QR, montoCentavos: 36_000 }, "g1");

  assert.equal(llamadas[0].cuerpo.amount, 0.01, "a pey se le pide un centavo");
  assert.deepEqual([cobro.monto_centavos, cobro.cobro_real_centavos], [36_000, 1]);
  assert.ok(valores["guardar-cobro"].includes(1), "el cobro real se guarda con el cobro");
});

test("un QR pendiente solo se reutiliza si es del mismo tipo: con API key no se reutiliza uno simulado, y nunca uno de otro cobro real", async () => {
  const registro: string[] = [];
  const valores: Record<string, unknown[]> = {};
  pey(registro, () => Response.json({ id: "IDC1", qrString: '{"TYP":1}' }, { status: 201 }));
  await crearCobro(entorno(registro, valores, { COBRO_DEMO_CENTAVOS: "1" }), QR, "g1");
  const [, , , simulado, cobroReal] = valores["buscar-vigente"];
  assert.deepEqual([simulado, cobroReal], [0, 1], "busca uno real (no simulado) con el mismo cobro real");
});

/** Base de mentira con una sola tabla de QR fijos (un renglón como máximo), para probar cuándo se reemplaza. */
function baseDeQrFijos(inicial: FilaQrFijo | null, registro: string[]) {
  let fila = inicial;
  return {
    fila: () => fila,
    db: {
      prepare(sql: string) {
        const s = sql.replace(/\s+/g, " ").trim();
        let args: unknown[] = [];
        const sentencia = {
          bind: (...a: unknown[]) => ((args = a), sentencia),
          first: async () => (s.startsWith("SELECT * FROM qr_fijos") ? fila : null),
          run: async () => {
            if (s.startsWith("DELETE FROM qr_fijos")) {
              registro.push("borrar-fijo");
              const borra = fila !== null && (!s.includes("pey_id = ?") || fila.pey_id === args[1]) && (!s.includes("pey_id IS NULL") || fila.pey_id === null);
              if (borra) fila = null;
              return { meta: { changes: borra ? 1 : 0 } };
            }
            if (s.startsWith("INSERT INTO qr_fijos")) {
              if (fila) return { meta: { changes: 0 } };
              registro.push("reclamar-fijo");
              const [credito_id, monto_centavos, folio, representa, creado_en] = args as [string, number, number, number, string];
              fila = { credito_id, pey_id: null, qr_string: null, monto_centavos, folio, simulado: 0, representa, creado_en };
              return { meta: { changes: 1 } };
            }
            if (s.startsWith("UPDATE qr_fijos SET pey_id") && fila) {
              registro.push("completar-fijo");
              fila = { ...fila, pey_id: args[0] as string, qr_string: args[1] as string, simulado: args[2] as number };
            }
            if (s.startsWith("UPDATE qr_fijos SET representa") && fila) {
              registro.push("marcar-representa");
              fila = { ...fila, representa: args[0] as number };
            }
            return { meta: { changes: 1 } };
          },
        };
        return sentencia;
      },
    },
  };
}

const FIJO_SIMULADO: FilaQrFijo = { credito_id: "004512", pey_id: "SIMQR_abc", qr_string: "QADRA SIMULADO", monto_centavos: 1, folio: 1234567, simulado: 1, representa: 0, creado_en: "2026-11-25T00:00:00.000Z" };

test("con API key, el QR fijo que se creó en simulación se reemplaza por uno real de pey", async () => {
  const registro: string[] = [];
  const base = baseDeQrFijos(FIJO_SIMULADO, registro);
  const llamadas = pey(registro, () => Response.json({ id: "IDCFIJO", qrString: '{"TYP":1,"real":1}' }, { status: 201 }));
  const env = { DB: base.db, PEY_API_KEY: "llave-de-prueba", SIMULACION: "1", COBRO_DEMO_CENTAVOS: "1" } as unknown as Env;
  const fijo = await asegurarQrFijo(env, "004512", 1, { representa: true });

  assert.deepEqual(registro, ["borrar-fijo", "reclamar-fijo", "pey", "completar-fijo"]);
  assert.equal(llamadas[0].cuerpo.amount, 0.01);
  assert.deepEqual([fijo?.pey_id, fijo?.simulado, fijo?.representa], ["IDCFIJO", 0, 1]);
});

test("un QR fijo real del mismo monto se conserva; solo se marca que registra la cuota, sin pedir otro a pey", async () => {
  const registro: string[] = [];
  const base = baseDeQrFijos({ ...FIJO_SIMULADO, pey_id: "IDCREAL", simulado: 0 }, registro);
  pey(registro, () => Response.json({}));
  const env = { DB: base.db, PEY_API_KEY: "llave-de-prueba", SIMULACION: "1", COBRO_DEMO_CENTAVOS: "1" } as unknown as Env;
  const fijo = await asegurarQrFijo(env, "004512", 1, { representa: true });

  assert.deepEqual(registro, ["marcar-representa"]);
  assert.deepEqual([fijo?.pey_id, fijo?.representa], ["IDCREAL", 1]);
});

test("un QR fijo real de otro monto (por ejemplo, la cuota completa) se reemplaza por el del cobro de demostración", async () => {
  const registro: string[] = [];
  const base = baseDeQrFijos({ ...FIJO_SIMULADO, pey_id: "IDCCUOTA", simulado: 0, monto_centavos: 45_000 }, registro);
  const llamadas = pey(registro, () => Response.json({ id: "IDCNUEVO", qrString: '{"TYP":1}' }, { status: 201 }));
  const env = { DB: base.db, PEY_API_KEY: "llave-de-prueba", SIMULACION: "1", COBRO_DEMO_CENTAVOS: "1" } as unknown as Env;
  const fijo = await asegurarQrFijo(env, "004512", 1, { representa: true });

  assert.equal(llamadas[0].cuerpo.amount, 0.01);
  assert.deepEqual([fijo?.pey_id, fijo?.monto_centavos], ["IDCNUEVO", 1]);
});
