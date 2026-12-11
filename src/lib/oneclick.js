// Cobro recurrente con tarjeta: Transbank Webpay Oneclick Mall (API REST v1.2).
// Los datos de la tarjeta se ingresan en el formulario de Transbank: este sistema nunca los ve.
// Solo guarda el token de la inscripción (tbk_user), el tipo de tarjeta y sus últimos 4 dígitos.
//
// TBK_AMBIENTE=integracion  → ambiente de pruebas de Transbank con sus credenciales públicas (por defecto)
// TBK_AMBIENTE=produccion   → requiere TBK_COMERCIO, TBK_COMERCIO_TIENDA y TBK_API_KEY entregados por Transbank
// TBK_AMBIENTE=simulado     → sin Transbank, solo para pruebas locales (no cobra nada; se bloquea en producción)
import crypto from 'node:crypto';

const INTEGRACION = {
  base: 'https://webpay3gint.transbank.cl',
  comercio: '597055555541', // Oneclick Mall (integración)
  tienda: '597055555542', // tienda hija (integración)
  apiKey: '579B532A7440BB0C9079DED94D31EA1615BACEB56610332264630D42D0A36B1C',
};
const PATH = '/rswebpaytransaction/api/oneclick/v1.2';

export function config() {
  const ambiente = ['produccion', 'simulado'].includes(process.env.TBK_AMBIENTE) ? process.env.TBK_AMBIENTE : 'integracion';
  if (ambiente === 'produccion') {
    return { ambiente, base: 'https://webpay3g.transbank.cl', comercio: process.env.TBK_COMERCIO || '', tienda: process.env.TBK_COMERCIO_TIENDA || '', apiKey: process.env.TBK_API_KEY || '' };
  }
  return { ambiente, ...INTEGRACION };
}

export function estadoPasarela() {
  const c = config();
  const nube = process.env.NUBE === '1' || Boolean(process.env.RAILWAY_ENVIRONMENT);
  // En la nube, con tarjetas de prueba cualquiera "pagaría" una suscripción: solo se abre en producción
  // o si se permite explícitamente con TBK_PERMITIR_PRUEBAS=1 (los pedidos de prueba quedan marcados y sin venta).
  const listo = c.ambiente === 'produccion' ? Boolean(c.comercio && c.tienda && c.apiKey) : (!nube || process.env.TBK_PERMITIR_PRUEBAS === '1');
  return { ambiente: c.ambiente, comercio: c.comercio, tienda: c.tienda, listo, formAction: c.ambiente === 'simulado' ? null : c.base };
}

async function tbk(method, ruta, body) {
  const c = config();
  if (c.ambiente === 'produccion' && !(c.comercio && c.apiKey)) throw new Error('Faltan las credenciales de Transbank para producción.');
  let res;
  try {
    res = await fetch(c.base + PATH + ruta, {
      method,
      headers: { 'Tbk-Api-Key-Id': c.comercio, 'Tbk-Api-Key-Secret': c.apiKey, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error('No se pudo conectar con Transbank. Revisa la conexión a internet.');
  }
  const txt = await res.text();
  let data = {};
  try { data = txt ? JSON.parse(txt) : {}; } catch { /* respuesta no JSON */ }
  if (!res.ok) throw new Error(`Transbank respondió ${res.status}${data.error_message ? `: ${data.error_message}` : ''}`);
  return data;
}

// ---------- Simulación local (sin red). Solo para pruebas.
const sim = { inscripciones: new Map(), cobros: new Map() };
export const simulado = sim;

// Inicia la inscripción: devuelve el token y la URL a la que el navegador envía TBK_TOKEN por POST.
export async function iniciarInscripcion(username, email, responseUrl) {
  if (config().ambiente === 'simulado') {
    const token = 'sim_' + crypto.randomBytes(16).toString('hex');
    sim.inscripciones.set(token, { username, email, responseUrl });
    return { token, url: '/pago/simulado' };
  }
  const r = await tbk('POST', '/inscriptions', { username, email, response_url: responseUrl });
  return { token: r.token, url: r.url_webpay };
}

// Termina la inscripción cuando la persona vuelve desde Transbank.
export async function terminarInscripcion(token, aprobadaSimulada = true) {
  if (config().ambiente === 'simulado') {
    if (!sim.inscripciones.has(token)) throw new Error('Inscripción no encontrada.');
    sim.inscripciones.delete(token);
    return aprobadaSimulada ? { ok: true, tbkUser: 'simu_' + crypto.randomBytes(8).toString('hex'), tarjeta: 'Visa', ultimos4: '6623', autorizacion: '1213', codigo: 0 } : { ok: false, codigo: -1 };
  }
  const r = await tbk('PUT', `/inscriptions/${encodeURIComponent(token)}`);
  return { ok: r.response_code === 0, codigo: r.response_code, tbkUser: r.tbk_user, tarjeta: r.card_type || '', ultimos4: String(r.card_number || '').replace(/\D/g, '').slice(-4), autorizacion: r.authorization_code || '' };
}

export async function eliminarInscripcion(tbkUser, username) {
  if (config().ambiente === 'simulado') return true;
  await tbk('DELETE', '/inscriptions', { tbk_user: tbkUser, username });
  return true;
}

// Cobra un monto a la tarjeta inscrita. buyOrder: hasta 26 caracteres.
export async function cobrar({ username, tbkUser, buyOrder, monto }) {
  const c = config();
  if (c.ambiente === 'simulado') {
    const ok = !tbkUser.startsWith('simu_rechazo');
    const r = { ok, codigo: ok ? 0 : -1, autorizacion: ok ? String(100000 + sim.cobros.size) : '', estado: ok ? 'AUTHORIZED' : 'FAILED', monto };
    sim.cobros.set(buyOrder, r);
    return r;
  }
  const r = await tbk('POST', '/transactions', { username, tbk_user: tbkUser, buy_order: buyOrder, details: [{ commerce_code: c.tienda, buy_order: buyOrder + 'T', amount: monto, installments_number: 1 }] });
  return detalle(r, monto);
}

// Consulta un cobro (para resolver un cobro que quedó en curso por un corte).
export async function consultarCobro(buyOrder, monto) {
  if (config().ambiente === 'simulado') return sim.cobros.get(buyOrder) || { ok: false, codigo: null, estado: 'NO_EXISTE' };
  try { return detalle(await tbk('GET', `/transactions/${encodeURIComponent(buyOrder)}`), monto); }
  catch (e) { if (/404/.test(e.message)) return { ok: false, codigo: null, estado: 'NO_EXISTE' }; throw e; }
}

export async function reembolsar(buyOrder, monto) {
  const c = config();
  if (c.ambiente === 'simulado') return { ok: true };
  const r = await tbk('POST', `/transactions/${encodeURIComponent(buyOrder)}/refunds`, { commerce_code: c.tienda, detail_buy_order: buyOrder + 'T', amount: monto });
  return { ok: ['REVERSED', 'NULLIFIED'].includes(r.type) || r.response_code === 0, tipo: r.type };
}

function detalle(r, monto) {
  const d = (r.details || [])[0] || {};
  const ok = d.response_code === 0 && d.status === 'AUTHORIZED' && (!monto || d.amount === monto);
  return { ok, codigo: d.response_code ?? null, autorizacion: d.authorization_code || '', estado: d.status || 'FAILED', monto: d.amount };
}
