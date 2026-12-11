// Suscripciones con despacho periódico y cobro automático a tarjeta (Transbank Oneclick).
// La persona inscribe su tarjeta en el formulario de Transbank; aquí solo queda el token de la inscripción.
// Cobramos unos días antes de cada entrega (para cosechar a pedido) y el pedido entra pagado al sistema.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import crypto from 'node:crypto';
import { getDb, save, newId, audit, hashIp } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse, validRut, fmtRut } from '../lib/validate.js';
import { POLITICA_VERSION } from './public.js';
import { contenidoReceta, moverStockPedido } from './inventario.js';
import { registrarVentaPedido } from './tienda.js';
import * as oc from '../lib/oneclick.js';

export const publicSus = Router();
export const adminSus = Router();

const FRECUENCIAS = { semanal: { dias: 7, nombre: 'Cada semana' }, quincenal: { dias: 14, nombre: 'Cada 2 semanas' }, mensual: { meses: 1, nombre: 'Cada mes' } };
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MAX_INTENTOS = 3;

// ---------- Fechas (Chile continental)
export const hoyCL = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
const d2s = (d) => d.toISOString().slice(0, 10);
const s2d = (s) => new Date(s + 'T12:00:00Z');
const sumarDias = (s, n) => { const d = s2d(s); d.setUTCDate(d.getUTCDate() + n); return d2s(d); };
const diaSemana = (s) => s2d(s).getUTCDay();
function siguienteEntrega(desde, frecuencia) {
  const f = FRECUENCIAS[frecuencia];
  if (f.dias) return sumarDias(desde, f.dias);
  const d = s2d(desde); const dia = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimo));
  // Si el mes siguiente cae en otro día de la semana, se corre al próximo día de despacho.
  return ajustarADiaEntrega(d2s(d));
}
function ajustarADiaEntrega(s) {
  const dias = cfg().diasEntrega;
  for (let i = 0; i < 7; i++) { const x = sumarDias(s, i); if (dias.includes(diaSemana(x))) return x; }
  return s;
}
// Primera entrega posible: debe dejar tiempo para cobrar y cosechar.
function primeraEntregaPosible() { return ajustarADiaEntrega(sumarDias(hoyCL(), cfg().diasCobroAntes + 1)); }
const fechaCobro = (entrega) => sumarDias(entrega, -cfg().diasCobroAntes);

// ---------- Configuración
const CFG_DEFECTO = { activo: true, cobroAutomatico: true, descuentoPct: 0, frecuencias: ['semanal', 'quincenal', 'mensual'], diasEntrega: [4], diasCobroAntes: 2, comunas: '', nota: '' };
export function cfg() {
  const db = getDb();
  db.meta.suscripciones = { ...CFG_DEFECTO, ...(db.meta.suscripciones || {}) };
  return db.meta.suscripciones;
}
const lista = () => { const db = getDb(); db.suscripciones ||= []; return db.suscripciones; };
const productoSuscribible = (p) => p && p.activo && (p.tipo || 'fisico') === 'fisico' && ['Canastas', 'Cajas de vino'].includes(p.categoria);
const precioSus = (p) => Math.round((p.precio * (100 - cfg().descuentoPct)) / 100);
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const publicUrl = () => (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3890}`).replace(/\/$/, '');

function resumen(s, admin = false) {
  const db = getDb();
  const p = db.products.find((x) => x.id === s.productId);
  const monto = p ? precioSus(p) * s.qty : s.monto;
  const base = {
    id: s.id, numero: s.numero, estado: s.estado, producto: p?.nombre || s.producto, img: p?.img, qty: s.qty, frecuencia: s.frecuencia, frecuenciaTxt: FRECUENCIAS[s.frecuencia].nombre,
    monto, proximaEntrega: s.proximaEntrega, proximoCobro: s.estado === 'activa' ? fechaCobro(s.proximaEntrega) : null,
    tarjeta: s.tarjeta?.ultimos4 ? `${s.tarjeta.tipo} terminada en ${s.tarjeta.ultimos4}` : null,
    cliente: admin ? s.cliente : { nombre: s.cliente.nombre, direccion: s.cliente.direccion, comuna: s.cliente.comuna },
    cobros: s.cobros.slice(-(admin ? 50 : 6)).reverse().map((c) => ({ fecha: c.at.slice(0, 10), entrega: c.entrega, monto: c.monto, estado: c.estado, pedido: c.pedido || null, ...(admin ? { codigo: c.codigo, autorizacion: c.autorizacion, buyOrder: c.buyOrder, detalle: c.detalle } : {}) })),
    contenido: p ? contenidoReceta(p) : [], createdAt: s.createdAt,
  };
  if (admin) Object.assign(base, { nota: s.nota, alerta: s.alerta || '', historial: s.historial.slice(-30).reverse(), ambiente: s.ambiente });
  return base;
}

// ---------- Cobro de una entrega
let corriendo = false;
export async function procesarCobros({ soloId, forzar = false, por = 'automático' } = {}) {
  if (corriendo) return { ocupado: true };
  corriendo = true;
  const out = { revisadas: 0, aprobados: 0, rechazados: 0, sinStock: 0, errores: 0 };
  try {
    const hoy = hoyCL();
    for (const s of lista()) {
      if (soloId && s.id !== soloId) continue;
      if (s.estado !== 'activa' || !s.tbkUser) continue;
      if (!forzar && fechaCobro(s.proximaEntrega) > hoy) continue;
      if (!soloId && !cfg().cobroAutomatico) continue;
      out.revisadas++;
      const r = await cobrarEntrega(s, hoy, forzar, por);
      if (r) out[r]++;
    }
  } finally { corriendo = false; }
  return out;
}

async function cobrarEntrega(s, hoy, forzar, por) {
  const db = getDb();
  const entrega = s.proximaEntrega;
  const delPeriodo = s.cobros.filter((c) => c.entrega === entrega);
  // Un cobro que quedó a medias (corte de luz o red): se consulta a Transbank antes de reintentar.
  const enCurso = delPeriodo.find((c) => c.estado === 'en-curso');
  if (enCurso) {
    if (Date.now() - Date.parse(enCurso.at) < 10 * 60_000) return null;
    try {
      const r = await oc.consultarCobro(enCurso.buyOrder, enCurso.monto);
      if (r.ok) { Object.assign(enCurso, { estado: 'aprobado', codigo: r.codigo, autorizacion: r.autorizacion }); crearPedido(s, enCurso); avanzar(s, 'Cobro confirmado tras consulta'); save(); return 'aprobados'; }
      Object.assign(enCurso, { estado: r.estado === 'NO_EXISTE' ? 'error' : 'rechazado', codigo: r.codigo, detalle: 'Resuelto por consulta' });
      save();
    } catch (e) { enCurso.detalle = e.message; save(); return 'errores'; }
  }
  if (delPeriodo.some((c) => c.estado === 'aprobado')) { avanzar(s, 'Entrega ya cobrada'); save(); return null; }
  if (!forzar && delPeriodo.some((c) => c.at.slice(0, 10) === hoy && c.estado !== 'en-curso')) return null; // un intento por día

  const p = db.products.find((x) => x.id === s.productId);
  if (!productoSuscribible(p)) { s.alerta = 'El producto ya no está disponible: revisa la suscripción.'; save(); return 'errores'; }
  const monto = precioSus(p) * s.qty;
  // Prioridad del suscriptor: se verifica stock antes de cobrar; si no alcanza, no se cobra y se avisa al equipo.
  const falta = faltaStock(p, s.qty);
  if (falta) {
    s.cobros.push({ id: newId(), entrega, at: new Date().toISOString(), monto, estado: 'sin-stock', detalle: `No alcanza ${falta}` });
    s.alerta = `Sin stock para la entrega del ${entrega}: falta ${falta}. No se cobró.`;
    save();
    return 'sinStock';
  }
  db.meta.susSeq = (db.meta.susSeq || 0) + 1;
  const buyOrder = `CPS${String(db.meta.susSeq).padStart(6, '0')}${Date.now().toString(36).toUpperCase()}`.slice(0, 25);
  const cobro = { id: newId(), entrega, at: new Date().toISOString(), monto, estado: 'en-curso', buyOrder };
  s.cobros.push(cobro);
  save();
  try {
    const r = await oc.cobrar({ username: s.username, tbkUser: s.tbkUser, buyOrder, monto });
    Object.assign(cobro, { estado: r.ok ? 'aprobado' : 'rechazado', codigo: r.codigo, autorizacion: r.autorizacion });
  } catch (e) {
    // No sabemos si Transbank alcanzó a cobrar: queda en curso y se consulta en la próxima pasada.
    cobro.detalle = e.message;
    save();
    return 'errores';
  }
  if (cobro.estado === 'aprobado') {
    crearPedido(s, cobro);
    avanzar(s, `Cobro aprobado $${monto} (${por})`);
    save();
    return 'aprobados';
  }
  const rechazos = s.cobros.filter((c) => c.entrega === entrega && c.estado === 'rechazado').length;
  if (rechazos >= MAX_INTENTOS) {
    s.estado = 'pago-rechazado';
    s.alerta = `La tarjeta rechazó ${rechazos} cobros. La suscripción quedó detenida hasta que la persona actualice su tarjeta.`;
    s.historial.push({ at: new Date().toISOString(), por, txt: 'Detenida por pago rechazado' });
  } else s.alerta = `Cobro rechazado (${rechazos} de ${MAX_INTENTOS}); se reintenta mañana.`;
  save();
  return 'rechazados';
}

function faltaStock(p, qty) {
  const db = getDb();
  if (p.stock !== null && p.stock !== undefined && p.stock < qty) return p.nombre.toLowerCase();
  for (const x of p.receta || []) {
    const item = (db.items || []).find((i) => i.id === x.itemId);
    if (!item || item.disponible + 1e-9 < x.cantidad * qty) return item ? item.nombre.toLowerCase() : 'un producto';
  }
  return '';
}

function crearPedido(s, cobro) {
  const db = getDb();
  if (cobro.pedido) return;
  const p = db.products.find((x) => x.id === s.productId);
  const precio = Math.round(cobro.monto / s.qty);
  if (p && p.stock !== null && p.stock !== undefined) p.stock -= s.qty;
  db.meta.orderSeq += 1;
  const numero = 'CP-' + String(db.meta.orderSeq).padStart(4, '0');
  const ahora = new Date().toISOString();
  const order = {
    id: newId(), numero, items: [{ productId: s.productId, nombre: p?.nombre || s.producto, categoria: p?.categoria || 'Canastas', tipo: 'fisico', precio, qty: s.qty, subtotal: cobro.monto }],
    total: cobro.monto, estado: 'pagado', createdAt: ahora, suscripcion: s.numero,
    cliente: { ...s.cliente }, giftcard: null, giftcards: [], entrega: 'despacho', fechaEntrega: cobro.entrega, pago: 'tarjeta', nota: s.nota,
    consentimiento: s.consentimiento, historial: [{ estado: 'pagado', at: ahora, por: `suscripción ${s.numero} · autorización ${cobro.autorizacion}` }],
  };
  // En la nube, los cobros del ambiente de pruebas de Transbank no son dinero real: el pedido queda pendiente y sin venta.
  const enNube = process.env.NUBE === '1' || Boolean(process.env.RAILWAY_ENVIRONMENT);
  if (enNube && oc.config().ambiente !== 'produccion') {
    order.estado = 'pendiente';
    order.prueba = true;
    order.nota = `PRUEBA (Transbank ${oc.config().ambiente}): no se cobró dinero real. ${order.nota || ''}`.trim();
    order.historial[0].estado = 'pendiente';
    db.orders.push(order);
    moverStockPedido(order, -1, 'suscripción');
    cobro.pedido = numero;
    audit(null, 'cobro_suscripcion_prueba', `${s.numero} ${numero} $${cobro.monto}`);
    return;
  }
  db.orders.push(order);
  moverStockPedido(order, -1, 'suscripción');
  registrarVentaPedido(order, 0, '', 'suscripción', 'credito');
  cobro.pedido = numero;
  audit(null, 'cobro_suscripcion', `${s.numero} ${numero} $${cobro.monto}`);
}

function avanzar(s, txt) {
  const antes = s.proximaEntrega;
  s.proximaEntrega = siguienteEntrega(s.proximaEntrega, s.frecuencia);
  s.alerta = '';
  s.historial.push({ at: new Date().toISOString(), por: 'sistema', txt: `${txt}. Entrega ${antes}; la próxima es el ${s.proximaEntrega}` });
}

// ---------- Acciones comunes (cliente y equipo)
async function accion(s, a, por) {
  const ahora = new Date().toISOString();
  const hoy = hoyCL();
  if (s.estado === 'cancelada') throw new Error('La suscripción está cancelada.');
  if (a === 'pausar') {
    if (s.estado !== 'activa') throw new Error('Solo se puede pausar una suscripción activa.');
    s.estado = 'pausada';
  } else if (a === 'reanudar') {
    if (!['pausada', 'pago-rechazado'].includes(s.estado)) throw new Error('La suscripción no está pausada.');
    if (!s.tbkUser) throw new Error('Primero hay que inscribir una tarjeta.');
    s.estado = 'activa';
    if (fechaCobro(s.proximaEntrega) < hoy) s.proximaEntrega = primeraEntregaPosible();
    s.alerta = '';
  } else if (a === 'saltar') {
    if (s.estado !== 'activa') throw new Error('Solo se puede saltar una entrega de una suscripción activa.');
    if (s.cobros.some((c) => c.entrega === s.proximaEntrega && ['aprobado', 'en-curso'].includes(c.estado))) throw new Error('Esa entrega ya está pagada y en preparación.');
    const antes = s.proximaEntrega;
    s.proximaEntrega = siguienteEntrega(s.proximaEntrega, s.frecuencia);
    s.historial.push({ at: ahora, por, txt: `Saltó la entrega del ${antes}` });
    return;
  } else if (a === 'cancelar') {
    if (s.tbkUser) {
      try { await oc.eliminarInscripcion(s.tbkUser, s.username); } catch (e) { s.historial.push({ at: ahora, por: 'sistema', txt: `No se pudo borrar la tarjeta en Transbank: ${e.message}` }); }
    }
    s.estado = 'cancelada';
    s.tbkUser = '';
    s.canceladaAt = ahora;
    s.alerta = '';
  } else throw new Error('Acción no válida.');
  s.historial.push({ at: ahora, por, txt: { pausar: 'Pausada', reanudar: 'Reanudada', cancelar: 'Cancelada y tarjeta eliminada' }[a] });
}

// ---------- Público
const limiteGestion = rateLimit({ windowMs: 10 * 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Demasiados intentos. Espera unos minutos.' } });
const limiteAlta = rateLimit({ windowMs: 10 * 60_000, limit: 6, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Demasiados intentos. Espera unos minutos.' } });

publicSus.get('/planes', (_req, res) => {
  const c = cfg();
  const db = getDb();
  const productos = db.products.filter(productoSuscribible).sort((a, b) => a.orden - b.orden).map((p) => ({ id: p.id, nombre: p.nombre, categoria: p.categoria, img: p.img, detalle: p.detalle, descripcion: p.descripcion, precio: p.precio, precioSuscripcion: precioSus(p), contenido: contenidoReceta(p) }));
  const pas = oc.estadoPasarela();
  res.json({
    activo: c.activo && pas.listo, descuentoPct: c.descuentoPct, frecuencias: c.frecuencias.map((k) => ({ id: k, nombre: FRECUENCIAS[k].nombre })),
    diasEntrega: c.diasEntrega.map((d) => DIAS[d]), diasEntregaNum: c.diasEntrega, diasCobroAntes: c.diasCobroAntes, comunas: c.comunas, nota: c.nota,
    primeraEntrega: primeraEntregaPosible(), productos, pruebas: pas.ambiente !== 'produccion', simulado: pas.ambiente === 'simulado',
  });
});

const altaSchema = z.object({
  productId: z.string().min(1).max(40),
  qty: z.coerce.number().int().min(1).max(5),
  frecuencia: z.enum(Object.keys(FRECUENCIAS)),
  primeraEntrega: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  nombre: z.string().trim().min(2).max(80),
  telefono: z.string().trim().min(8).max(20).regex(/^[+\d\s()-]+$/, { error: 'Teléfono no válido' }),
  correo: z.email().max(120),
  rut: z.string().trim().max(15).optional().default(''),
  direccion: z.string().trim().min(5).max(160),
  comuna: z.string().trim().min(2).max(60),
  nota: z.string().trim().max(400).optional().default(''),
  consentimiento: z.literal(true, { error: 'Debes aceptar la política de privacidad' }),
  autorizaCobro: z.literal(true, { error: 'Debes autorizar el cobro automático' }),
  marketing: z.boolean().optional().default(false),
  web: z.string().max(0).optional().default(''),
});

publicSus.post('/', limiteAlta, async (req, res) => {
  const d = parse(altaSchema, req.body, res);
  if (!d) return;
  const c = cfg();
  if (!c.activo || !oc.estadoPasarela().listo) return res.status(503).json({ error: 'Las suscripciones no están disponibles por ahora. Escríbenos por WhatsApp.' });
  if (!c.frecuencias.includes(d.frecuencia)) return res.status(400).json({ error: 'Frecuencia no disponible' });
  if (d.rut && !validRut(d.rut)) return res.status(400).json({ error: 'RUT inválido' });
  const db = getDb();
  const p = db.products.find((x) => x.id === d.productId);
  if (!productoSuscribible(p)) return res.status(400).json({ error: 'Ese producto no está disponible para suscripción' });
  if (d.primeraEntrega < primeraEntregaPosible() || !c.diasEntrega.includes(diaSemana(d.primeraEntrega))) return res.status(400).json({ error: `Elige un ${c.diasEntrega.map((x) => DIAS[x]).join(' o ')} desde el ${primeraEntregaPosible()}` });
  db.meta.susNum = (db.meta.susNum || 0) + 1;
  const id = newId();
  const token = crypto.randomBytes(24).toString('base64url');
  const s = {
    id, numero: 'SUS-' + String(db.meta.susNum).padStart(4, '0'), estado: 'pendiente-tarjeta', productId: p.id, producto: p.nombre, qty: d.qty, frecuencia: d.frecuencia,
    proximaEntrega: d.primeraEntrega, monto: precioSus(p) * d.qty,
    cliente: { nombre: d.nombre, telefono: d.telefono, correo: d.correo, rut: d.rut ? fmtRut(d.rut) : '', direccion: d.direccion, comuna: d.comuna },
    nota: d.nota, username: 'cp' + crypto.randomBytes(6).toString('hex'), tbkUser: '', tarjeta: null, gestionHash: hash(token), gestionTemp: token,
    consentimiento: { fecha: new Date().toISOString(), politica: POLITICA_VERSION, marketing: d.marketing, autorizaCobro: true }, ipHash: hashIp(req.ip),
    cobros: [], historial: [{ at: new Date().toISOString(), por: 'cliente', txt: 'Suscripción creada; falta inscribir la tarjeta' }], createdAt: new Date().toISOString(), ambiente: oc.config().ambiente,
  };
  try {
    const r = await oc.iniciarInscripcion(s.username, d.correo, `${publicUrl()}/pago/oneclick/retorno`);
    s.inscripcionToken = r.token;
    lista().push(s);
    audit(null, 'suscripcion_alta', `${s.numero} ${p.nombre} ×${d.qty} ${d.frecuencia}`);
    save();
    res.status(201).json({ numero: s.numero, url: r.url, token: r.token });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Gestión por la propia persona con el enlace privado que recibe al suscribirse (va en el header, no en la URL).
function porToken(req, res) {
  const t = String(req.get('X-Gestion') || '');
  const s = t.length >= 20 ? lista().find((x) => x.gestionHash === hash(t)) : null;
  if (!s) { res.status(404).json({ error: 'Enlace no válido. Escríbenos por WhatsApp y te ayudamos.' }); return null; }
  return s;
}
publicSus.get('/gestion', (req, res) => { const s = porToken(req, res); if (s) res.json({ ...resumen(s), frecuencias: cfg().frecuencias.map((k) => ({ id: k, nombre: FRECUENCIAS[k].nombre })) }); });
publicSus.post('/gestion/accion', limiteGestion, async (req, res) => {
  const s = porToken(req, res); if (!s) return;
  const d = parse(z.object({ accion: z.enum(['pausar', 'reanudar', 'saltar', 'cancelar']) }), req.body, res); if (!d) return;
  try { await accion(s, d.accion, 'cliente'); audit(null, 'suscripcion_cliente', `${s.numero} ${d.accion}`); save(); res.json(resumen(s)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
publicSus.put('/gestion', limiteGestion, (req, res) => {
  const s = porToken(req, res); if (!s) return;
  if (s.estado === 'cancelada') return res.status(400).json({ error: 'La suscripción está cancelada.' });
  const d = parse(z.object({ qty: z.coerce.number().int().min(1).max(5), frecuencia: z.enum(Object.keys(FRECUENCIAS)), direccion: z.string().trim().min(5).max(160), comuna: z.string().trim().min(2).max(60), telefono: z.union([z.literal(''), z.string().trim().min(8).max(20).regex(/^[+\d\s()-]+$/)]).optional().default(''), nota: z.string().trim().max(400).optional().default('') }), req.body, res);
  if (!d) return;
  if (!cfg().frecuencias.includes(d.frecuencia)) return res.status(400).json({ error: 'Frecuencia no disponible' });
  Object.assign(s, { qty: d.qty, frecuencia: d.frecuencia, nota: d.nota });
  Object.assign(s.cliente, { direccion: d.direccion, comuna: d.comuna }, d.telefono ? { telefono: d.telefono } : {});
  s.historial.push({ at: new Date().toISOString(), por: 'cliente', txt: `Cambió a ${d.qty} × ${FRECUENCIAS[d.frecuencia].nombre.toLowerCase()}, ${d.comuna}` });
  save();
  res.json(resumen(s));
});
// Cambiar la tarjeta (por ejemplo, si la anterior venció o fue rechazada).
publicSus.post('/gestion/tarjeta', limiteGestion, async (req, res) => {
  const s = porToken(req, res); if (!s) return;
  if (s.estado === 'cancelada') return res.status(400).json({ error: 'La suscripción está cancelada.' });
  try {
    const r = await oc.iniciarInscripcion(s.username, s.cliente.correo, `${publicUrl()}/pago/oneclick/retorno`);
    s.inscripcionToken = r.token;
    s.cambioTarjeta = true;
    s.gestionTemp = String(req.get('X-Gestion'));
    save();
    res.json({ url: r.url, token: r.token });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Retorno desde Transbank (fuera de /api: llega como POST de formulario o GET con TBK_TOKEN).
export async function retornoOneclick(req, res) {
  const token = String(req.body?.TBK_TOKEN || req.query?.TBK_TOKEN || '');
  const s = token ? lista().find((x) => x.inscripcionToken === token) : null;
  if (!s) return res.redirect(303, '/suscripcion/listo#e=desconocido');
  s.inscripcionToken = '';
  let r;
  try { r = await oc.terminarInscripcion(token, req.body?.simular !== 'rechazar'); }
  catch (e) { r = { ok: false, detalle: e.message }; }
  const k = s.gestionTemp;
  if (!r.ok) {
    s.historial.push({ at: new Date().toISOString(), por: 'transbank', txt: `Inscripción de tarjeta no completada (${r.codigo ?? r.detalle ?? 'anulada'})` });
    save();
    return res.redirect(303, `/suscripcion/listo#e=rechazada&n=${s.numero}${s.cambioTarjeta ? `&k=${k}` : ''}`);
  }
  if (s.tbkUser && s.tbkUser !== r.tbkUser) { try { await oc.eliminarInscripcion(s.tbkUser, s.username); } catch { /* la anterior queda sin uso */ } }
  s.tbkUser = r.tbkUser;
  s.tarjeta = { tipo: r.tarjeta, ultimos4: r.ultimos4, inscrita: new Date().toISOString() };
  const eraRechazo = s.estado === 'pago-rechazado';
  if (s.estado === 'pendiente-tarjeta' || eraRechazo) {
    s.estado = 'activa';
    if (fechaCobro(s.proximaEntrega) < hoyCL()) s.proximaEntrega = primeraEntregaPosible();
  }
  s.alerta = '';
  s.cambioTarjeta = false;
  s.gestionTemp = '';
  s.historial.push({ at: new Date().toISOString(), por: 'transbank', txt: `Tarjeta ${r.tarjeta} terminada en ${r.ultimos4} inscrita` });
  audit(null, 'suscripcion_tarjeta', `${s.numero} ${r.tarjeta} ****${r.ultimos4}`);
  save();
  // Si la primera entrega ya está en plazo de cobro, se cobra de inmediato.
  if (fechaCobro(s.proximaEntrega) <= hoyCL()) await procesarCobros({ soloId: s.id, por: 'al inscribir' }).catch(() => {});
  res.redirect(303, `/suscripcion/listo#e=ok&n=${s.numero}&k=${k}`);
}

// Página de inscripción simulada (solo TBK_AMBIENTE=simulado): reemplaza el formulario de Transbank en pruebas locales.
export function paginaSimulada(req, res) {
  if (oc.config().ambiente !== 'simulado') return res.status(404).end();
  const t = String(req.body?.TBK_TOKEN || req.query?.TBK_TOKEN || '').replace(/[^\w-]/g, '');
  res.type('html').send(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Simulación de inscripción</title>
<body><h1>Simulación de Transbank</h1>
<p>Esta página reemplaza el formulario de Transbank solo en pruebas locales. No se ingresa ni se cobra ninguna tarjeta.</p>
<form method="post" action="/pago/oneclick/retorno"><input type="hidden" name="TBK_TOKEN" value="${t}"><button>Aprobar inscripción</button></form><br>
<form method="post" action="/pago/oneclick/retorno"><input type="hidden" name="TBK_TOKEN" value="${t}"><input type="hidden" name="simular" value="rechazar"><button>Rechazar</button></form></body></html>`);
}

// ---------- Administración
adminSus.get('/', requireAuth(), (req, res) => {
  audit(req.user, 'ver_suscripciones');
  save();
  const subs = [...lista()].reverse().map((s) => resumen(s, true));
  const activas = subs.filter((s) => s.estado === 'activa');
  const factor = { semanal: 52 / 12, quincenal: 26 / 12, mensual: 1 };
  res.json({
    pasarela: oc.estadoPasarela(), config: cfg(), hoy: hoyCL(),
    kpis: {
      activas: activas.length, pausadas: subs.filter((s) => s.estado === 'pausada').length, alertas: subs.filter((s) => s.alerta || s.estado === 'pago-rechazado').length,
      mensualEstimado: Math.round(activas.reduce((a, s) => a + s.monto * factor[s.frecuencia], 0)),
      proximos7: activas.filter((s) => s.proximoCobro <= sumarDias(hoyCL(), 7)).reduce((a, s) => a + s.monto, 0),
    },
    suscripciones: subs,
  });
});
adminSus.post('/:id/accion', requireAuth('admin', 'contador'), async (req, res) => {
  const d = parse(z.object({ accion: z.enum(['pausar', 'reanudar', 'saltar', 'cancelar', 'cobrar']) }), req.body, res); if (!d) return;
  const s = lista().find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'No encontrada.' });
  try {
    let r = null;
    if (d.accion === 'cobrar') {
      if (s.estado !== 'activa') throw new Error('Solo se cobra una suscripción activa.');
      r = await procesarCobros({ soloId: s.id, forzar: true, por: req.user.username });
      if (r.ocupado) throw new Error('Hay un proceso de cobro en curso. Intenta en un minuto.');
    } else await accion(s, d.accion, req.user.username);
    audit(req.user, 'suscripcion_admin', `${s.numero} ${d.accion}`);
    save();
    res.json({ ...resumen(s, true), resultado: r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
adminSus.post('/procesar', requireAuth('admin', 'contador'), async (req, res) => {
  const r = await procesarCobros({ por: req.user.username });
  audit(req.user, 'suscripciones_procesar', JSON.stringify(r));
  save();
  res.json(r);
});
adminSus.put('/config', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({
    activo: z.boolean(), cobroAutomatico: z.boolean(), descuentoPct: z.coerce.number().int().min(0).max(40),
    frecuencias: z.array(z.enum(Object.keys(FRECUENCIAS))).min(1), diasEntrega: z.array(z.coerce.number().int().min(0).max(6)).min(1).max(7),
    diasCobroAntes: z.coerce.number().int().min(0).max(6), comunas: z.string().trim().max(400), nota: z.string().trim().max(300),
  }), req.body, res);
  if (!d) return;
  getDb().meta.suscripciones = { ...d, diasEntrega: [...new Set(d.diasEntrega)].sort() };
  audit(req.user, 'config_suscripciones', `desc ${d.descuentoPct}% días ${d.diasEntrega.join(',')}`);
  save();
  res.json(cfg());
});

export function iniciarCobrosAutomaticos() {
  const correr = () => procesarCobros().then((r) => { if (r.revisadas) console.log('Suscripciones:', JSON.stringify(r)); }).catch((e) => console.error('Suscripciones:', e.message));
  setTimeout(correr, 15_000).unref();
  setInterval(correr, 60 * 60_000).unref();
}
