// Finanzas (adaptado de los módulos CxC, cobranza y conciliación bancaria de la intranet RIDS):
// cuentas por cobrar y por pagar con vencimientos y abonos, cobranza, banco y flujo de caja.
import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse, zFecha, cleanRut, fmtRut, validRut, DOC_TIPOS, signo, waNumero } from '../lib/validate.js';
import { enviarCorreo, correoActivo, remitente } from '../lib/correo.js';

const r = Router();
r.use(requireAuth('admin', 'contador'));

// Clave de cliente/proveedor: RUT sin puntos ni guion, o los grupos BOLETAS / SIN-RUT.
// Se valida porque se usa como clave de objeto (evita claves como __proto__).
const contactoDe = (rutKey) => { const cf = getDb().contactosFin || {}; return Object.hasOwn(cf, rutKey) ? cf[rutKey] : {}; };
const zRutKey = z.string().regex(/^(\d{7,8}[0-9K]|BOLETAS|SIN-RUT)$/, { error: 'Cliente no válido' });

const hoyISO = () => new Date().toISOString().slice(0, 10);
const addDias = (iso, d) => { const t = new Date(iso + 'T12:00:00'); t.setDate(t.getDate() + d); return t.toISOString().slice(0, 10); };
const diasEntre = (a, b) => Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 86400000);

function cfg() {
  const db = getDb();
  if (!db.meta.finanzas) db.meta.finanzas = { plazoDias: 30, empresa: 'Campo Petrichor' };
  if (!db.contactosFin) db.contactosFin = {};
  if (!db.gestiones) db.gestiones = [];
  if (!db.banco) db.banco = [];
  return db.meta.finanzas;
}

// ---- Cálculos por documento
export const pagado = (m) => (m.abonos || []).reduce((a, x) => a + x.monto, 0);
export function saldo(m) {
  if (m.docTipo === 61) return 0; // notas de crédito se descuentan del total del cliente, no se cobran
  if (m.estadoPago === 'pagado' && !(m.abonos || []).length) return 0;
  return Math.max(0, m.total - pagado(m));
}
export function vence(m) {
  if (m.vence) return m.vence;
  const c = getDb().contactosFin?.[m.rutKey || ''];
  const plazo = m.estadoPago === 'pendiente' ? (c?.plazo ?? cfg().plazoDias) : 0;
  return addDias(m.fecha, plazo);
}
const claveTercero = (m) => (m.rutKey ? m.rutKey : m.tipo === 'venta' ? 'BOLETAS' : 'SIN-RUT');
function tramo(dias) {
  if (dias <= 0) return 'alDia';
  if (dias <= 30) return 'd1_30';
  if (dias <= 60) return 'd31_60';
  if (dias <= 90) return 'd61_90';
  return 'd90';
}
function docOut(m, hoy) {
  const v = vence(m);
  const dias = diasEntre(v, hoy);
  return { id: m.id, tipo: m.tipo, fecha: m.fecha, vence: v, diasVencido: Math.max(0, dias), docTipo: m.docTipo, doc: DOC_TIPOS[m.docTipo], folio: m.folio, rut: m.rut, rutKey: m.rutKey || '', razonSocial: m.razonSocial, detalle: m.detalle, categoria: m.categoria, total: m.total, pagado: m.estadoPago === 'pagado' && !(m.abonos || []).length ? m.total : pagado(m), saldo: saldo(m), abonos: m.abonos || [], estadoPago: m.estadoPago, pedido: m.pedido };
}

// Se llama tras agregar o quitar abonos: el estado sale de los pagos reales (al borrar el último pago vuelve a pendiente).
function actualizarEstado(m) {
  if (m.docTipo === 61) return;
  m.estadoPago = m.total - pagado(m) <= 0 ? 'pagado' : 'pendiente';
}

// ---- Resumen y flujo de caja (lo que entra y lo que sale)
r.get('/resumen', (req, res) => {
  cfg();
  const db = getDb();
  const hoy = hoyISO();
  const anio = /^\d{4}$/.test(req.query.anio || '') ? req.query.anio : hoy.slice(0, 4);
  const aging = (tipo) => {
    const t = { total: 0, alDia: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90: 0, docs: 0 };
    for (const m of db.movs.filter((x) => x.tipo === tipo)) {
      const s = saldo(m);
      if (s <= 0) continue;
      t.total += s; t.docs += 1; t[tramo(diasEntre(vence(m), hoy))] += s;
    }
    return t;
  };
  // Flujo de caja real: cobros y pagos efectivos por mes (abonos con su fecha; documentos pagados sin abonos, a la fecha del documento).
  const meses = Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, entradas: 0, salidas: 0 }));
  const sumar = (fecha, monto, tipo) => {
    if (!fecha?.startsWith(anio)) return;
    const x = meses[Number(fecha.slice(5, 7)) - 1];
    if (tipo === 'venta') x.entradas += monto; else x.salidas += monto;
  };
  for (const m of db.movs) {
    if (m.docTipo === 61) { sumar(m.fecha, -m.total, m.tipo); continue; }
    if ((m.abonos || []).length) m.abonos.forEach((a) => sumar(a.fecha, a.monto, m.tipo));
    else if (m.estadoPago === 'pagado') sumar(m.fecha, m.total, m.tipo);
  }
  // Próximos 30 días: lo que se espera cobrar y pagar según vencimientos.
  const proximos = [];
  for (const m of db.movs) {
    const s = saldo(m);
    if (s <= 0) continue;
    const v = vence(m);
    const d = diasEntre(hoy, v);
    if (d >= 0 && d <= 30) proximos.push({ ...docOut(m, hoy), enDias: d });
  }
  proximos.sort((a, b) => a.vence.localeCompare(b.vence));
  const bancoPend = db.banco.filter((b) => b.estado === 'pendiente').length;
  res.json({ anio, porCobrar: aging('venta'), porPagar: aging('compra'), meses, proximos: proximos.slice(0, 40), bancoPendientes: bancoPend, plazoDias: cfg().plazoDias });
});

// ---- Tablero "Resumen financiero" (como el de la intranet RIDS): tarjetas, antigüedad, documentos por mes de emisión
// (pagado / por vencer / vencido), proyección de cobros y lista de documentos abiertos. Se guarda en caché hasta que
// cambien los datos o se pida recalcular.
const cacheTablero = new Map();
const firmaDatos = () => { const db = getDb(); return `${db.movs.length}|${db.audit.length}|${db.audit[db.audit.length - 1]?.at || ''}|${hoyISO()}`; };
const ymDe = (iso) => iso.slice(0, 7);
function ultimosMeses(n, desdeYm) {
  const [y, m] = desdeYm.split('-').map(Number);
  return Array.from({ length: n }, (_, i) => { const d = new Date(Date.UTC(y, m - 1 - (n - 1 - i), 1)); return d.toISOString().slice(0, 7); });
}
function proximosMeses(n, desdeYm) {
  const [y, m] = desdeYm.split('-').map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 7));
}
// ---- IVA mensual (como el F29): débito fiscal = IVA de las ventas, crédito fiscal = IVA de las compras, ambos con las
// notas de crédito restadas. IVA neto = débito − crédito. Si es negativo queda como remanente y se descuenta en los meses
// siguientes; el IVA por pagar es lo que queda después de usar ese remanente. Se calcula desde el primer mes con datos
// para que el remanente arrastrado sea correcto (sin reajuste por UTM).
function calcularIva(db, mesHoy) {
  const porMes = new Map();
  for (const m of db.movs) {
    if (!m.fecha || !m.iva) continue; // solo documentos afectos: lo exento y lo vendido sin documento no generan IVA
    const ym = ymDe(m.fecha);
    if (!porMes.has(ym)) porMes.set(ym, { netoVentas: 0, netoCompras: 0, debito: 0, credito: 0 });
    const x = porMes.get(ym);
    const sg = signo(m.docTipo);
    if (m.tipo === 'venta') { x.debito += sg * (m.iva || 0); x.netoVentas += sg * (m.neto || 0); }
    else if (m.tipo === 'compra') { x.credito += sg * (m.iva || 0); x.netoCompras += sg * (m.neto || 0); }
  }
  const visibles = ultimosMeses(12, mesHoy);
  const primero = [...porMes.keys(), visibles[0]].sort()[0];
  const todos = [];
  for (let ym = primero; ym <= mesHoy; ) { todos.push(ym); const [y, mo] = ym.split('-').map(Number); ym = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7); }
  let remanente = 0;
  const filas = todos.map((ym) => {
    const x = porMes.get(ym) || { netoVentas: 0, netoCompras: 0, debito: 0, credito: 0 };
    const ivaNeto = x.debito - x.credito;
    const remanenteAnterior = remanente;
    const porPagar = Math.max(0, ivaNeto - remanenteAnterior);
    remanente = Math.max(0, remanenteAnterior - ivaNeto);
    return { mes: ym, ...x, ivaNeto, remanenteAnterior, porPagar, remanente };
  });
  const meses = filas.filter((f) => visibles.includes(f.mes));
  const actual = meses[meses.length - 1];
  const anterior = meses[meses.length - 2];
  return { tasa: 0.19, actual, anterior, meses };
}

function calcularTablero(tipo) {
  cfg();
  const db = getDb();
  const hoy = hoyISO();
  const mesHoy = ymDe(hoy);
  const movs = db.movs.filter((m) => m.tipo === tipo);
  const k = { pagosMes: 0, pagosMesDocs: 0, porVencer: 0, porVencerDocs: 0, vencido: 0, vencidoDocs: 0, total: 0, totalDocs: 0 };
  const tramos = Object.fromEntries(['alDia', 'd1_30', 'd31_60', 'd61_90', 'd90'].map((t) => [t, { monto: 0, docs: 0 }]));
  const serieMeses = ultimosMeses(12, mesHoy);
  const serie = Object.fromEntries(serieMeses.map((ym) => [ym, { mes: ym, pagado: 0, porVencer: 0, vencido: 0 }]));
  const proyMeses = proximosMeses(6, mesHoy);
  const proy = Object.fromEntries(proyMeses.map((ym) => [ym, { mes: ym, monto: 0, docs: 0 }]));
  let vencidoProy = 0;
  const abiertos = [];
  const pagosMesIds = new Set();
  for (const m of movs) {
    // Pagos recibidos este mes: abonos con fecha del mes, o documentos pagados (sin abonos) emitidos este mes.
    if ((m.abonos || []).length) {
      for (const a of m.abonos) if (a.fecha?.startsWith(mesHoy)) { k.pagosMes += a.monto; pagosMesIds.add(m.id); }
    } else if (m.estadoPago === 'pagado' && m.docTipo !== 61 && m.fecha.startsWith(mesHoy)) { k.pagosMes += m.total; pagosMesIds.add(m.id); }
    if (m.docTipo === 61) continue;
    const sal = saldo(m);
    const v = vence(m);
    const dias = diasEntre(v, hoy);
    const bar = serie[ymDe(m.fecha)];
    if (bar) {
      bar.pagado += Math.max(0, m.total - sal);
      if (sal > 0) { if (dias > 0) bar.vencido += sal; else bar.porVencer += sal; }
    }
    if (sal <= 0) continue;
    k.total += sal; k.totalDocs++;
    if (dias > 0) { k.vencido += sal; k.vencidoDocs++; vencidoProy += sal; } else { k.porVencer += sal; k.porVencerDocs++; if (proy[ymDe(v)]) { proy[ymDe(v)].monto += sal; proy[ymDe(v)].docs++; } }
    const t = tramos[tramo(dias)]; t.monto += sal; t.docs++;
    abiertos.push(docOut(m, hoy));
  }
  k.pagosMesDocs = pagosMesIds.size;
  abiertos.sort((a, b) => b.diasVencido - a.diasVencido || a.vence.localeCompare(b.vence));
  const mesesConDatos = new Set(movs.filter((m) => m.fecha.startsWith(mesHoy.slice(0, 4))).map((m) => ymDe(m.fecha))).size;
  return {
    tipo, hoy, kpis: k,
    iva: calcularIva(db, mesHoy),
    tramos: Object.entries(tramos).map(([clave, t]) => ({ clave, ...t, pct: k.total ? Math.round((t.monto / k.total) * 100) : 0 })),
    serie: serieMeses.map((ym) => serie[ym]),
    proyeccion: { vencido: vencidoProy, meses: proyMeses.map((ym) => proy[ym]) },
    documentos: abiertos.slice(0, 500),
    meta: { mesesConDatos, ultimaSyncSii: db.meta.siiDirecto?.ultimaSync || null, gestiones: (db.gestiones || []).length },
  };
}
r.get('/tablero', (req, res) => {
  const tipo = req.query.tipo === 'compra' ? 'compra' : 'venta';
  const firma = firmaDatos();
  const c = cacheTablero.get(tipo);
  if (c && c.firma === firma && req.query.recalcular !== '1') return res.json({ ...c.data, calculado: c.at, cache: true });
  const data = calcularTablero(tipo);
  const at = new Date().toISOString();
  cacheTablero.set(tipo, { firma, at, data });
  res.json({ ...data, calculado: at, cache: false });
});

// ---- Documentos con saldo (por cobrar = ventas, por pagar = compras)
r.get('/documentos', (req, res) => {
  cfg();
  const tipo = req.query.tipo === 'compra' ? 'compra' : 'venta';
  const hoy = hoyISO();
  let list = getDb().movs.filter((m) => m.tipo === tipo).map((m) => docOut(m, hoy));
  if (req.query.estado !== 'todos') list = list.filter((d) => d.saldo > 0);
  if (req.query.estado === 'vencidos') list = list.filter((d) => d.diasVencido > 0);
  if (req.query.rutKey) list = list.filter((d) => (d.rutKey || (tipo === 'venta' ? 'BOLETAS' : 'SIN-RUT')) === req.query.rutKey);
  list.sort((a, b) => a.vence.localeCompare(b.vence));
  res.json(list.slice(0, 1000));
});

// ---- Clientes / proveedores agrupados con su estado de cuenta
r.get('/terceros', (req, res) => {
  cfg();
  const db = getDb();
  const tipo = req.query.tipo === 'compra' ? 'compra' : 'venta';
  const hoy = hoyISO();
  const map = new Map();
  for (const m of db.movs.filter((x) => x.tipo === tipo)) {
    const k = claveTercero(m);
    if (!map.has(k)) map.set(k, { rutKey: k, rut: m.rut || '', nombre: m.razonSocial || (k === 'BOLETAS' ? 'Clientes con boleta' : 'Sin RUT'), docs: 0, total: 0, saldo: 0, vencido: 0, maxDias: 0, ultimaCompra: '' });
    const t = map.get(k);
    const s = saldo(m);
    t.docs += 1; t.total += signo(m.docTipo) * m.total; t.saldo += s;
    if (s > 0) { const d = diasEntre(vence(m), hoy); if (d > 0) { t.vencido += s; t.maxDias = Math.max(t.maxDias, d); } }
    if (m.fecha > t.ultimaCompra) t.ultimaCompra = m.fecha;
    if (m.razonSocial && t.nombre !== m.razonSocial && k !== 'BOLETAS') t.nombre = m.razonSocial;
  }
  const out = [...map.values()].map((t) => {
    const c = contactoDe(t.rutKey);
    const ult = db.gestiones.filter((g) => g.rutKey === t.rutKey).slice(-1)[0];
    return { ...t, contacto: { nombre: c.nombre || '', telefono: c.telefono || '', correo: c.correo || '', plazo: c.plazo ?? null, noRecordar: !!c.noRecordar }, ultimaGestion: ult || null };
  });
  out.sort((a, b) => b.vencido - a.vencido || b.saldo - a.saldo);
  audit(req.user, 'ver_estado_cuenta_terceros', tipo);
  save();
  res.json(out);
});

r.put('/contactos/:rutKey', (req, res) => {
  cfg();
  const k = zRutKey.safeParse(String(req.params.rutKey));
  if (!k.success) return res.status(400).json({ error: 'Cliente no válido.' });
  const d = parse(z.object({ nombre: z.string().trim().max(80).optional().default(''), telefono: z.string().trim().max(20).optional().default(''), correo: z.union([z.literal(''), z.email().max(120)]).optional().default(''), plazo: z.union([z.null(), z.coerce.number().int().min(0).max(365)]).optional().default(null), noRecordar: z.boolean().optional().default(false) }), req.body, res);
  if (!d) return;
  const db = getDb();
  db.contactosFin[k.data] = { ...(Object.hasOwn(db.contactosFin, k.data) ? db.contactosFin[k.data] : {}), ...d };
  audit(req.user, 'contacto_cobranza', k.data);
  save();
  res.json(db.contactosFin[k.data]);
});

// ---- Abonos (pagos parciales o totales)
r.post('/abonos', (req, res) => {
  cfg();
  const d = parse(z.object({ movId: z.string().max(60), fecha: zFecha, monto: z.coerce.number().int().positive().max(1e11), medio: z.enum(['transferencia', 'efectivo', 'debito', 'credito', 'cheque', 'otro']).optional().default('transferencia'), referencia: z.string().trim().max(120).optional().default('') }), req.body, res);
  if (!d) return;
  const m = getDb().movs.find((x) => x.id === d.movId);
  if (!m) return res.status(404).json({ error: 'Documento no encontrado.' });
  const s = saldo(m);
  if (d.monto > s) return res.status(400).json({ error: `El monto supera el saldo pendiente (${s}).` });
  if (m.estadoPago === 'pagado' && !(m.abonos || []).length) return res.status(400).json({ error: 'El documento ya está pagado.' });
  m.abonos = [...(m.abonos || []), { id: newId(), fecha: d.fecha, monto: d.monto, medio: d.medio, referencia: d.referencia, por: req.user.username, at: new Date().toISOString() }];
  actualizarEstado(m);
  audit(req.user, m.tipo === 'venta' ? 'cobro_registrado' : 'pago_registrado', `${DOC_TIPOS[m.docTipo]} ${m.folio} $${d.monto}`);
  save();
  res.status(201).json(docOut(m, hoyISO()));
});

r.delete('/abonos/:movId/:abonoId', (req, res) => {
  const m = getDb().movs.find((x) => x.id === req.params.movId);
  if (!m) return res.status(404).json({ error: 'Documento no encontrado.' });
  const a = (m.abonos || []).find((x) => x.id === req.params.abonoId);
  if (!a) return res.status(404).json({ error: 'Abono no encontrado.' });
  m.abonos = m.abonos.filter((x) => x.id !== a.id);
  for (const b of getDb().banco || []) b.asignaciones = (b.asignaciones || []).filter((x) => x.abonoId !== a.id);
  actualizarEstado(m);
  audit(req.user, 'abono_eliminado', `${m.folio} $${a.monto}`);
  save();
  res.json(docOut(m, hoyISO()));
});

r.put('/vence/:movId', (req, res) => {
  const d = parse(z.object({ vence: zFecha }), req.body, res);
  if (!d) return;
  const m = getDb().movs.find((x) => x.id === req.params.movId);
  if (!m) return res.status(404).json({ error: 'Documento no encontrado.' });
  m.vence = d.vence;
  audit(req.user, 'vencimiento', `${m.folio} → ${d.vence}`);
  save();
  res.json(docOut(m, hoyISO()));
});

// ---- Cobranza: gestiones y mensaje sugerido
r.get('/gestiones', (req, res) => {
  cfg();
  const list = getDb().gestiones.filter((g) => !req.query.rutKey || g.rutKey === req.query.rutKey);
  res.json(list.slice(-300).reverse());
});

r.post('/gestiones', (req, res) => {
  cfg();
  const d = parse(z.object({ rutKey: zRutKey, canal: z.enum(['whatsapp', 'correo', 'llamada', 'presencial', 'otro']), nota: z.string().trim().max(500).optional().default(''), compromiso: z.union([z.literal(''), zFecha]).optional().default('') }), req.body, res);
  if (!d) return;
  const g = { id: newId(), ...d, por: req.user.username, at: new Date().toISOString() };
  getDb().gestiones.push(g);
  audit(req.user, 'gestion_cobranza', `${d.rutKey} ${d.canal}`);
  save();
  res.status(201).json(g);
});

const clp = (n) => '$' + Math.round(n).toLocaleString('es-CL');
const fch = (iso) => iso.split('-').reverse().join('-');
// Mensaje de cobranza de un cliente (lo usan WhatsApp, el correo manual y los recordatorios automáticos).
function mensajeCobranza(rutKey, etapa = '') {
  const db = getDb();
  const hoy = hoyISO();
  const docs = db.movs.filter((m) => m.tipo === 'venta' && claveTercero(m) === rutKey && saldo(m) > 0).map((m) => docOut(m, hoy)).sort((a, b) => a.vence.localeCompare(b.vence));
  const c = contactoDe(rutKey);
  const nombre = c.nombre || docs[0]?.razonSocial || 'Estimado(a)';
  const total = docs.reduce((a, d) => a + d.saldo, 0);
  const lineas = docs.map((d) => `• ${d.doc} N° ${d.folio || 's/n'} del ${fch(d.fecha)}: ${clp(d.saldo)}${d.diasVencido ? ` (vencida hace ${d.diasVencido} días)` : ` (vence el ${fch(d.vence)})`}`);
  const t = db.meta.tienda || {};
  const pago = t.numeroCuenta ? `\n\nDatos para transferir: ${t.banco}, ${t.tipoCuenta} N° ${t.numeroCuenta}, a nombre de ${t.titular}, RUT ${t.rut}${t.correo ? `, comprobante a ${t.correo}` : ''}.` : '';
  const intro = etapa === 'antes'
    ? 'te recordamos que se acerca el vencimiento de los siguientes documentos'
    : 'según nuestros registros, tienes los siguientes documentos pendientes de pago';
  const texto = `Hola ${nombre}, te escribimos de Campo Petrichor: ${intro}:\n\n${lineas.join('\n')}\n\nTotal pendiente: ${clp(total)}.${pago}\n\nSi ya realizaste el pago, por favor envíanos el comprobante para registrarlo. ¡Muchas gracias!`;
  const asunto = `${etapa === 'antes' ? 'Recordatorio de vencimiento' : 'Documentos pendientes de pago'} · Campo Petrichor · ${clp(total)}`;
  return { texto, asunto, telefono: c.telefono || '', correo: c.correo || '', total, docs: docs.length, documentos: docs };
}

r.get('/cobranza/mensaje', (req, res) => {
  cfg();
  const m = mensajeCobranza(String(req.query.rutKey || ''));
  res.json({ texto: m.texto, asunto: m.asunto, telefono: m.telefono, correo: m.correo, total: m.total, docs: m.docs });
});

// ---- Cobranza automática por correo
// Cada documento por cobrar recibe como máximo un recordatorio por etapa: unos días antes de vencer y luego
// al cumplir cada escalón de días vencido (por defecto 1, 7, 15 y 30). A cada cliente le llega un solo correo
// por día con todos sus documentos pendientes. No se envía si el cliente no tiene correo, si se marcó
// "no enviar recordatorios" o si tiene un compromiso de pago vigente.
// canal: 'whatsapp' = por WhatsApp a quien tenga teléfono (botón con el mensaje listo) y por correo al resto;
//        'correo'   = por correo a quien tenga correo y por WhatsApp al resto.
const AUTO_DEF = { activo: false, hora: 9, diasAntes: 3, escalones: [1, 7, 15, 30], copia: '', canal: 'whatsapp' };
function cfgAuto() {
  const db = getDb();
  cfg();
  db.meta.cobranzaAuto = { ...AUTO_DEF, ...(db.meta.cobranzaAuto || {}) };
  if (!db.cobranzaEnvios) db.cobranzaEnvios = [];
  return db.meta.cobranzaAuto;
}
const hoyCL = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
const horaCL = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Santiago', hour: '2-digit', hour12: false }).format(new Date()));

// Qué etapa le toca hoy a un documento (o null). Si el servidor estuvo apagado, toma el último escalón alcanzado.
function etapaDoc(m, c, hoy) {
  const ya = new Set((m.recordatorios || []).map((x) => x.etapa));
  const v = vence(m);
  const vencido = diasEntre(v, hoy);
  if (vencido > 0) {
    const alcanzados = c.escalones.filter((e) => vencido >= e);
    if (!alcanzados.length) return null;
    const e = `v${Math.max(...alcanzados)}`;
    return ya.has(e) ? null : e;
  }
  const faltan = -vencido;
  if (c.diasAntes > 0 && faltan > 0 && faltan <= c.diasAntes && !ya.has('antes')) return 'antes';
  return null;
}

// Clientes a los que corresponde enviar hoy (sin enviar nada).
function planCobranza() {
  const c = cfgAuto();
  const db = getDb();
  const hoy = hoyISO();
  const porCliente = new Map();
  for (const m of db.movs) {
    if (m.tipo !== 'venta' || !m.rutKey || saldo(m) <= 0) continue;
    const etapa = etapaDoc(m, c, hoy);
    if (!etapa) continue;
    if (!porCliente.has(m.rutKey)) porCliente.set(m.rutKey, []);
    porCliente.get(m.rutKey).push({ m, etapa });
  }
  const plan = [];
  for (const [rutKey, items] of porCliente) {
    const contacto = contactoDe(rutKey);
    const ultGestion = db.gestiones.filter((g) => g.rutKey === rutKey).slice(-1)[0];
    const enviadoHoy = db.cobranzaEnvios.some((e) => e.rutKey === rutKey && e.ok && e.at.slice(0, 10) === new Date().toISOString().slice(0, 10));
    const telefono = waNumero(contacto.telefono);
    const canal = c.canal === 'correo' ? (contacto.correo ? 'correo' : telefono ? 'whatsapp' : '') : (telefono ? 'whatsapp' : contacto.correo ? 'correo' : '');
    let omitir = '';
    if (!canal) omitir = 'Sin teléfono ni correo de contacto';
    else if (contacto.noRecordar) omitir = 'Marcado para no enviar recordatorios';
    else if (ultGestion?.compromiso && ultGestion.compromiso >= hoy) omitir = `Compromiso de pago hasta ${fch(ultGestion.compromiso)}`;
    else if (enviadoHoy) omitir = 'Ya se le envió un recordatorio hoy';
    const etapa = items.some((x) => x.etapa !== 'antes') ? items.find((x) => x.etapa !== 'antes').etapa : 'antes';
    plan.push({ rutKey, nombre: contacto.nombre || items[0].m.razonSocial || rutKey, correo: contacto.correo || '', telefono, canal, etapa, texto: canal === 'whatsapp' && !omitir ? mensajeCobranza(rutKey, etapa).texto : '', docs: items.map((x) => ({ id: x.m.id, folio: x.m.folio, etapa: x.etapa, saldo: saldo(x.m) })), omitir });
  }
  return plan.sort((a, b) => a.nombre.localeCompare(b.nombre));
}

function registrarEnvio({ rutKey, correo, asunto, etapa, total, docs, ok, error, por, canal = 'correo' }) {
  const db = getDb();
  cfgAuto();
  const e = { id: newId(), at: new Date().toISOString(), canal, rutKey, correo, asunto, etapa, total, docs, ok, error: error || '', por };
  db.cobranzaEnvios.push(e);
  if (db.cobranzaEnvios.length > 3000) db.cobranzaEnvios.splice(0, db.cobranzaEnvios.length - 3000);
  const nota = canal === 'whatsapp' ? 'Recordatorio por WhatsApp' : por === 'automático' ? 'Recordatorio automático' : 'Correo enviado desde el sistema';
  if (ok) db.gestiones.push({ id: newId(), rutKey, canal, nota: `${nota}: ${asunto}`.slice(0, 500), compromiso: '', por, at: e.at });
  return e;
}

let corriendo = false;
export async function ejecutarCobranzaAuto({ usuario = 'automático', forzar = false } = {}) {
  const c = cfgAuto();
  if (corriendo) return { error: 'Ya hay un envío en curso.' };
  if (!forzar && !c.activo) return { enviados: 0, omitidos: 0, errores: 0 };
  if (!correoActivo()) return { error: 'El correo no está configurado en el servidor (SMTP).' };
  corriendo = true;
  const out = { enviados: 0, omitidos: 0, errores: 0, porWhatsapp: 0, detalle: [] };
  try {
    const db = getDb();
    for (const p of planCobranza()) {
      if (p.omitir) { out.omitidos++; out.detalle.push({ nombre: p.nombre, resultado: p.omitir }); continue; }
      if (p.canal === 'whatsapp') { out.porWhatsapp++; out.detalle.push({ nombre: p.nombre, resultado: 'Pendiente por WhatsApp' }); continue; }
      const msg = mensajeCobranza(p.rutKey, p.etapa);
      const docs = msg.documentos.map((d) => d.folio || 's/n');
      try {
        await enviarCorreo({ para: p.correo, asunto: msg.asunto, texto: msg.texto, cc: c.copia });
        const ahora = new Date().toISOString();
        for (const d of p.docs) { const m = db.movs.find((x) => x.id === d.id); if (m) m.recordatorios = [...(m.recordatorios || []), { etapa: d.etapa, at: ahora }]; }
        registrarEnvio({ rutKey: p.rutKey, correo: p.correo, asunto: msg.asunto, etapa: p.etapa, total: msg.total, docs, ok: true, por: usuario });
        out.enviados++; out.detalle.push({ nombre: p.nombre, resultado: 'Enviado' });
      } catch (e) {
        registrarEnvio({ rutKey: p.rutKey, correo: p.correo, asunto: msg.asunto, etapa: p.etapa, total: msg.total, docs, ok: false, error: e.message, por: usuario });
        out.errores++; out.detalle.push({ nombre: p.nombre, resultado: e.message });
      }
    }
    c.ultimaEjecucion = { at: new Date().toISOString(), dia: hoyCL(), por: usuario, enviados: out.enviados, omitidos: out.omitidos, errores: out.errores, porWhatsapp: out.porWhatsapp };
    audit({ username: usuario }, 'cobranza_automatica', `enviados ${out.enviados}, omitidos ${out.omitidos}, errores ${out.errores}`);
    save();
  } finally { corriendo = false; }
  return out;
}

export function iniciarCobranzaAutomatica() {
  const revisar = () => {
    const c = cfgAuto();
    if (!c.activo || !correoActivo() || corriendo) return;
    if (horaCL() < c.hora || c.ultimaEjecucion?.dia === hoyCL()) return;
    ejecutarCobranzaAuto().then((r) => { if (r.enviados || r.errores) console.log('[cobranza] Recordatorios:', JSON.stringify({ enviados: r.enviados, omitidos: r.omitidos, errores: r.errores })); }).catch((e) => console.error('[cobranza]', e.message));
  };
  setTimeout(revisar, 90_000).unref();
  setInterval(revisar, 10 * 60_000).unref();
}

r.get('/cobranza/auto', (_req, res) => {
  const c = cfgAuto();
  res.json({ ...c, correoActivo: correoActivo(), remitente: remitente() });
});

r.put('/cobranza/auto', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({
    activo: z.boolean(),
    hora: z.coerce.number().int().min(6).max(21),
    diasAntes: z.coerce.number().int().min(0).max(30),
    escalones: z.array(z.coerce.number().int().min(1).max(365)).min(1).max(8),
    canal: z.enum(['whatsapp', 'correo']).optional().default('whatsapp'),
    copia: z.union([z.literal(''), z.email().max(120)]).optional().default(''),
  }), req.body, res);
  if (!d) return;
  d.escalones = [...new Set(d.escalones)].sort((a, b) => a - b);
  Object.assign(cfgAuto(), d);
  audit(req.user, 'config_cobranza_auto', `canal=${d.canal} activo=${d.activo} hora=${d.hora} antes=${d.diasAntes} escalones=${d.escalones.join(',')}`);
  save();
  res.json({ ...cfgAuto(), correoActivo: correoActivo(), remitente: remitente() });
});

// Vista previa: a quién le llegaría el recordatorio hoy y por qué se omite a otros.
r.get('/cobranza/auto/plan', (_req, res) => res.json(planCobranza()));

r.post('/cobranza/auto/ejecutar', requireAuth('admin'), async (req, res, next) => {
  try {
    const r2 = await ejecutarCobranzaAuto({ usuario: req.user.username, forzar: true });
    if (r2.error) return res.status(400).json(r2);
    res.json(r2);
  } catch (e) { next(e); }
});

// Envío inmediato del estado de cuenta a un cliente (desde su ficha).
r.post('/cobranza/enviar', async (req, res, next) => {
  try {
    const d = parse(z.object({ rutKey: zRutKey }), req.body, res);
    if (!d) return;
    if (!correoActivo()) return res.status(400).json({ error: 'El correo no está configurado en el servidor (SMTP).' });
    const msg = mensajeCobranza(d.rutKey);
    if (!msg.docs) return res.status(400).json({ error: 'El cliente no tiene documentos pendientes.' });
    if (!msg.correo) return res.status(400).json({ error: 'Agrega el correo del contacto antes de enviar.' });
    const docs = msg.documentos.map((x) => x.folio || 's/n');
    try {
      await enviarCorreo({ para: msg.correo, asunto: msg.asunto, texto: msg.texto, cc: cfgAuto().copia });
    } catch (e) {
      registrarEnvio({ rutKey: d.rutKey, correo: msg.correo, asunto: msg.asunto, etapa: 'manual', total: msg.total, docs, ok: false, error: e.message, por: req.user.username });
      save();
      return res.status(502).json({ error: e.message });
    }
    const env = registrarEnvio({ rutKey: d.rutKey, correo: msg.correo, asunto: msg.asunto, etapa: 'manual', total: msg.total, docs, ok: true, por: req.user.username });
    audit(req.user, 'cobranza_correo', d.rutKey);
    save();
    res.json(env);
  } catch (e) { next(e); }
});

// WhatsApp (botón con el mensaje listo): se registra al abrirlo y los documentos quedan marcados en su etapa,
// para que no vuelvan a aparecer en la lista del día.
r.post('/cobranza/whatsapp', (req, res) => {
  const d = parse(z.object({ rutKey: zRutKey }), req.body, res);
  if (!d) return;
  const db = getDb();
  const p = planCobranza().find((x) => x.rutKey === d.rutKey);
  const msg = mensajeCobranza(d.rutKey, p?.etapa || '');
  if (!msg.docs) return res.status(400).json({ error: 'El cliente no tiene documentos pendientes.' });
  const ahora = new Date().toISOString();
  if (p && !p.omitir) for (const x of p.docs) { const m = db.movs.find((y) => y.id === x.id); if (m) m.recordatorios = [...(m.recordatorios || []), { etapa: x.etapa, at: ahora, canal: 'whatsapp' }]; }
  const env = registrarEnvio({ rutKey: d.rutKey, correo: waNumero(msg.telefono), asunto: msg.asunto, etapa: p?.etapa || 'manual', total: msg.total, docs: msg.documentos.map((x) => x.folio || 's/n'), ok: true, por: req.user.username, canal: 'whatsapp' });
  audit(req.user, 'cobranza_whatsapp', d.rutKey);
  save();
  res.json(env);
});

r.get('/cobranza/envios', (req, res) => {
  cfgAuto();
  const list = getDb().cobranzaEnvios.filter((e) => !req.query.rutKey || e.rutKey === req.query.rutKey);
  res.json(list.slice(-300).reverse());
});

r.post('/cobranza/correo-prueba', requireAuth('admin'), async (req, res, next) => {
  try {
    const d = parse(z.object({ para: z.email().max(120) }), req.body, res);
    if (!d) return;
    await enviarCorreo({ para: d.para, asunto: 'Prueba de correo · Campo Petrichor', texto: 'Este es un correo de prueba del sistema de Campo Petrichor. Si lo recibiste, los recordatorios de cobranza pueden enviarse.' });
    audit(req.user, 'correo_prueba', d.para);
    save();
    res.json({ ok: true });
  } catch (e) {
    if (e.message?.startsWith('El correo') || e.message?.startsWith('No se pudo') || e.message?.startsWith('El servidor')) return res.status(400).json({ error: e.message });
    next(e);
  }
});

// ---- Banco: cartola y conciliación
function parseNum(v) {
  const s = String(v ?? '').replace(/\$/g, '').replace(/\s/g, '').trim();
  if (!s) return 0;
  const neg = /^-|\(.*\)$/.test(s);
  const t = s.replace(/[()-]/g, '');
  const n = t.includes(',') ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t.replace(/\.(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) ? (neg ? -1 : 1) * Math.round(n) : 0;
}
function parseFecha(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}
const normH = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
function splitCsv(line, sep) {
  const out = []; let cur = ''; let q = false;
  for (const ch of line) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur); cur = ''; } else cur += ch; }
  out.push(cur); return out.map((x) => x.trim());
}

// Lee cartolas CSV de los bancos chilenos: detecta columnas fecha, descripción/glosa, cargos/abonos o monto, RUT y documento.
export function parseCartola(texto) {
  const lines = String(texto || '').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const sep = [';', ',', '\t'].sort((a, b) => (lines[0].split(b).length - lines[0].split(a).length))[0];
  let hIdx = lines.findIndex((l) => /fecha/i.test(l) && /(monto|abono|cargo|deposito|giro)/i.test(normH(l)));
  if (hIdx < 0) throw new Error('No se encontró la fila de encabezados (debe tener "Fecha" y "Monto" o "Cargos/Abonos").');
  const head = splitCsv(lines[hIdx], sep).map(normH);
  const find = (...ks) => head.findIndex((h) => ks.some((k) => h.startsWith(k)));
  const I = { fecha: find('fecha'), desc: find('descripcion', 'glosa', 'detalle', 'referencia', 'movimiento'), cargo: find('cargo', 'giro', 'egreso', 'debito'), abono: find('abono', 'deposito', 'ingreso', 'credito'), monto: find('monto', 'importe'), rut: head.findIndex((h) => h.includes('rut')), doc: find('ndocumento', 'documento', 'nrooperacion', 'operacion'), nombre: head.findIndex((h) => h.includes('nombre')) };
  if (I.fecha < 0 || (I.monto < 0 && I.cargo < 0 && I.abono < 0)) throw new Error('Faltan columnas de fecha o montos en la cartola.');
  const movs = [];
  for (const line of lines.slice(hIdx + 1)) {
    const c = splitCsv(line, sep);
    const fecha = parseFecha(c[I.fecha]);
    if (!fecha) continue;
    let monto = 0;
    if (I.abono >= 0 || I.cargo >= 0) monto = (I.abono >= 0 ? Math.abs(parseNum(c[I.abono])) : 0) - (I.cargo >= 0 ? Math.abs(parseNum(c[I.cargo])) : 0);
    else monto = parseNum(c[I.monto]);
    if (!monto) continue;
    const rutRaw = I.rut >= 0 ? cleanRut(c[I.rut]) : '';
    movs.push({ fecha, descripcion: [I.desc >= 0 ? c[I.desc] : '', I.nombre >= 0 ? c[I.nombre] : ''].filter(Boolean).join(' · ').slice(0, 160), monto, rutKey: rutRaw && validRut(rutRaw) ? rutRaw : '', documento: I.doc >= 0 ? String(c[I.doc] || '').slice(0, 40) : '' });
  }
  if (!movs.length) throw new Error('La cartola no tiene movimientos legibles.');
  return movs;
}


// ---- Motor de cruce (portado de la conciliación bancaria de la intranet RIDS, «equivalente a Duematch»)
// Para cada movimiento pendiente propone: PERFECTO (folio en la glosa + monto exacto, o RUT + monto exacto con una sola
// opción), COMBINADO (varios documentos que suman exacto), YA_PAGADA (el documento ya figura pagado: solo se vincula),
// SUGERIDO (abono parcial o reparto por antigüedad) o SIN_MATCH. Siempre lo confirma una persona.
export const MOTIVOS_DESCARTE = { TRASPASO: 'Traspaso entre cuentas', PASARELA: 'Pasarela de pago (Transbank, Flow…)', NO_ES_CLIENTE: 'No es cliente / proveedor', DUPLICADO: 'Duplicado', OTRO: 'Otro' };
const TIPOS_CRUCE = new Set([33, 34, 46, 56]);
const normT = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
export function foliosEnReferencia(ref) {
  const texto = normT(ref);
  if (!texto) return [];
  const folios = new Set();
  const etiqueta = /(?:^|[^A-Z0-9])(?:FACTURAS?|FACTS?|FACS?|FX|FE|FA|F|NRO|N[°º]|#)\s*[.:°º#-]?\s*(\d{1,7}(?:\s*(?:,|Y|\/|&|-)\s*\d{1,7})*)/g;
  for (const m of texto.matchAll(etiqueta)) for (const n of (m[1] || '').split(/\s*(?:,|Y|\/|&|-)\s*/)) { const f = String(Number(n)); if (f !== '0' && f !== 'NaN') folios.add(f); }
  return [...folios];
}
export function rutsEnReferencia(ref) {
  const ruts = new Set();
  for (const m of normT(ref).matchAll(/(?:^|\D)(\d{1,2})[.\s]?(\d{3})[.\s]?(\d{3})\s*-?\s*([\dK])(?=\W|$)/g)) { const r = `${m[1]}${m[2]}${m[3]}${m[4]}`; if (validRut(r)) ruts.add(r); }
  return [...ruts];
}
function combinacionExacta(docs, monto) {
  const lista = docs.slice(0, 12); // 2^12 combinaciones como máximo por movimiento
  let mejor = null;
  for (let mask = 1; mask < 1 << lista.length; mask++) {
    let suma = 0; const el = [];
    for (let i = 0; i < lista.length; i++) if (mask & (1 << i)) { suma += lista[i].saldo; el.push(lista[i]); }
    if (suma === monto && el.length > 1 && (!mejor || el.length < mejor.length)) mejor = el;
  }
  return mejor;
}
const diasAbs = (a, b) => Math.abs(diasEntre(a, b));
function contextoCruce() {
  const db = getDb();
  const vinculadas = new Set();
  const aprendidos = new Map();
  for (const b of db.banco) for (const a of b.asignaciones || []) {
    vinculadas.add(a.movId);
    const m = db.movs.find((x) => x.id === a.movId);
    if (b.rutKey && m?.rutKey) { if (!aprendidos.has(b.rutKey)) aprendidos.set(b.rutKey, new Set()); aprendidos.get(b.rutKey).add(m.rutKey); }
  }
  return { vinculadas, aprendidos };
}
function docCruce(m) {
  const sal = saldo(m);
  const ultAbono = (m.abonos || []).map((a) => a.fecha).sort().pop();
  return { m, movId: m.id, docTipo: m.docTipo, folio: String(m.folio || '').replace(/^0+/, ''), rutKey: m.rutKey || '', razonSocial: m.razonSocial || '', fecha: m.fecha, saldo: sal, total: m.total, abierta: sal > 0, pagadoAt: sal > 0 ? null : (ultAbono || null) };
}
const asig = (d, monto) => ({ movId: d.movId, doc: `${DOC_TIPOS[d.docTipo]} ${d.folio}`, docTipo: d.docTipo, folio: d.folio, rut: d.rutKey ? fmtRut(d.rutKey) : '', razonSocial: d.razonSocial, fecha: d.fecha, saldo: d.saldo, monto, accion: d.abierta ? 'abono' : 'vinculo' });
export function proponerCruce(b, ctx = contextoCruce()) {
  const tipo = b.monto > 0 ? 'venta' : 'compra';
  const monto = Math.abs(b.monto);
  const ref = `${b.descripcion || ''} ${b.documento || ''}`;
  const docs = getDb().movs.filter((m) => m.tipo === tipo && TIPOS_CRUCE.has(Number(m.docTipo)) && m.origen !== 'sii-resumen').map(docCruce);
  const rutsRef = rutsEnReferencia(ref);
  const candidatos = new Set([b.rutKey, ...rutsRef, ...(ctx.aprendidos.get(b.rutKey) || [])].filter(Boolean));
  const delTercero = (d) => candidatos.has(d.rutKey);
  const pagadaLibre = (d) => !d.abierta && !ctx.vinculadas.has(d.movId);
  const porAntiguedad = (a, z) => a.fecha.localeCompare(z.fecha) || Number(a.folio) - Number(z.folio);
  const quien = tipo === 'venta' ? 'cliente' : 'proveedor';
  // 1. Folio(s) en la glosa
  const folios = foliosEnReferencia(ref);
  if (folios.length) {
    const porFolio = docs.filter((d) => folios.includes(d.folio));
    const delFolio = porFolio.some(delTercero) ? porFolio.filter(delTercero) : porFolio;
    const abiertas = delFolio.filter((d) => d.abierta);
    const exacta = abiertas.find((d) => d.saldo === monto);
    if (exacta) return { tipo: 'PERFECTO', motivo: `Folio ${exacta.folio} en la glosa y monto exacto.`, asignaciones: [asig(exacta, monto)] };
    if (abiertas.length > 1 && abiertas.reduce((a, d) => a + d.saldo, 0) === monto) return { tipo: 'COMBINADO', motivo: `Folios ${abiertas.map((d) => d.folio).join(', ')} en la glosa; la suma calza exacto.`, asignaciones: abiertas.map((d) => asig(d, d.saldo)) };
    const pagada = delFolio.find((d) => pagadaLibre(d) && d.total === monto);
    if (pagada) return { tipo: 'YA_PAGADA', motivo: `Folio ${pagada.folio} en la glosa; el documento ya figura pagado.`, asignaciones: [asig(pagada, monto)] };
    const mayor = abiertas.find((d) => d.saldo > monto);
    if (mayor) return { tipo: 'SUGERIDO', motivo: `Folio ${mayor.folio} en la glosa; el monto es menor al saldo (abono parcial).`, asignaciones: [asig(mayor, monto)] };
  }
  // 2. RUT (del movimiento, escrito en la glosa o aprendido) + monto
  const abiertasT = docs.filter((d) => d.abierta && delTercero(d)).sort(porAntiguedad);
  const exactas = abiertasT.filter((d) => d.saldo === monto);
  if (exactas.length === 1) return { tipo: 'PERFECTO', motivo: b.rutKey && exactas[0].rutKey === b.rutKey ? 'RUT del movimiento y monto exacto.' : `RUT escrito en la glosa (o ${quien} conocido) y monto exacto.`, asignaciones: [asig(exactas[0], monto)] };
  if (exactas.length > 1) return { tipo: 'SUGERIDO', motivo: `Hay ${exactas.length} documentos abiertos del mismo monto: se propone el más antiguo.`, asignaciones: [asig(exactas[0], monto)] };
  const comb = combinacionExacta(abiertasT, monto);
  if (comb) return { tipo: 'COMBINADO', motivo: `${comb.length} documentos del ${quien} suman exacto el monto.`, asignaciones: comb.map((d) => asig(d, d.saldo)) };
  // 3. Documento ya pagado del mismo tercero y monto, pagado cerca de esa fecha (o emitido hace menos de 60 días si no hay fecha de pago)
  const pagadas = docs.filter((d) => pagadaLibre(d) && delTercero(d) && d.total === monto && (d.pagadoAt ? diasAbs(d.pagadoAt, b.fecha) <= 15 : diasEntre(d.fecha, b.fecha) >= 0 && diasEntre(d.fecha, b.fecha) <= 60))
    .sort((a, z) => diasAbs(a.pagadoAt || a.fecha, b.fecha) - diasAbs(z.pagadoAt || z.fecha, b.fecha));
  if (pagadas[0]) return { tipo: 'YA_PAGADA', motivo: `El documento del mismo ${quien} y monto ya figura pagado: solo se vincula.`, asignaciones: [asig(pagadas[0], monto)] };
  // 4. Sugerido: documentos abiertos del tercero, del más antiguo al más nuevo
  if (abiertasT.length) {
    let resto = monto; const as = [];
    for (const d of abiertasT) { if (resto <= 0) break; const x = Math.min(resto, d.saldo); as.push(asig(d, x)); resto -= x; }
    return { tipo: 'SUGERIDO', motivo: resto > 0 ? `El movimiento supera la deuda abierta del ${quien} en ${clpTxt(resto)}: revisa antes de confirmar.` : `No calza exacto: se reparte entre los documentos abiertos más antiguos del ${quien}.`, asignaciones: as };
  }
  // 5. Solo por monto: un único documento abierto con ese saldo exacto (sin RUT ni folio), reciente
  const soloMonto = docs.filter((d) => d.abierta && d.saldo === monto && diasEntre(d.fecha, b.fecha) >= 0 && diasEntre(d.fecha, b.fecha) <= 120);
  if (soloMonto.length === 1) return { tipo: 'SUGERIDO', motivo: 'Único documento abierto con ese monto exacto (sin RUT ni folio en la glosa): revisa antes de confirmar.', asignaciones: [asig(soloMonto[0], monto)] };
  return { tipo: 'SIN_MATCH', motivo: 'No hay documentos que calcen con el RUT, la glosa o el monto.', asignaciones: [] };
}
const clpTxt = (n) => '$' + Math.round(n).toLocaleString('es-CL');

function aplicarConciliacion(b, asignaciones, user) {
  const db = getDb();
  const tipo = b.monto > 0 ? 'venta' : 'compra';
  const total = asignaciones.filter((a) => a.accion !== 'vinculo').reduce((x, a) => x + a.monto, 0);
  if (total > Math.abs(b.monto)) throw new Error('Lo asignado supera el monto del movimiento.');
  for (const a of asignaciones) {
    const m = db.movs.find((x) => x.id === a.movId);
    if (!m || m.tipo !== tipo) throw new Error('Documento inválido para este movimiento.');
    if (a.accion === 'vinculo') { if (saldo(m) > 0) throw new Error(`El documento ${m.folio} tiene saldo: concílialo como pago, no como vínculo.`); }
    else if (a.monto > saldo(m)) throw new Error(`El monto asignado supera el saldo del documento ${m.folio}.`);
  }
  for (const a of asignaciones) {
    const m = db.movs.find((x) => x.id === a.movId);
    if (a.accion === 'vinculo') { b.asignaciones.push({ movId: m.id, monto: a.monto, vinculo: true, doc: `${DOC_TIPOS[m.docTipo]} ${m.folio}` }); continue; }
    const ab = { id: newId(), fecha: b.fecha, monto: a.monto, medio: 'transferencia', referencia: `Banco: ${b.descripcion}`.slice(0, 120), bancoId: b.id, por: user.username, at: new Date().toISOString() };
    m.abonos = [...(m.abonos || []), ab];
    actualizarEstado(m);
    b.asignaciones.push({ movId: m.id, monto: a.monto, abonoId: ab.id, doc: `${DOC_TIPOS[m.docTipo]} ${m.folio}` });
  }
  b.estado = 'conciliado';
  b.conciliadoPor = user.username; b.conciliadoAt = new Date().toISOString();
}

r.post('/banco/import', (req, res) => {
  cfg();
  const d = parse(z.object({ csv: z.string().min(10).max(4_000_000), cuenta: z.string().trim().max(60).optional().default('Cuenta principal'), archivo: z.string().max(200).optional().default('') }), req.body, res);
  if (!d) return;
  let movs;
  try { movs = parseCartola(d.csv); } catch (e) { return res.status(400).json({ error: e.message }); }
  const db = getDb();
  const existentes = new Set(db.banco.map((b) => b.hash));
  const claveTol = (m) => `${m.fecha}|${m.rutKey || normT(m.descripcion).slice(0, 40)}|${m.monto}`;
  const tolerantes = new Map(db.banco.map((b) => [claveTol(b), b]));
  // Pagadores descartados antes como traspaso o «no es cliente»: se descartan solos.
  const descartados = new Map();
  for (const b of db.banco) if (b.estado === 'ignorado' && ['TRASPASO', 'NO_ES_CLIENTE'].includes(b.motivo)) descartados.set(b.rutKey || normT(b.descripcion).slice(0, 40), b.motivo);
  let nuevos = 0, repetidos = 0, posibles = 0, autoDescartados = 0;
  const vistos = {};
  for (const m of movs) {
    const base = `${d.cuenta}|${m.fecha}|${m.monto}|${m.descripcion}|${m.documento}`;
    vistos[base] = (vistos[base] || 0) + 1;
    const hash = crypto.createHash('sha1').update(base + '#' + vistos[base]).digest('hex');
    if (existentes.has(hash)) { repetidos++; continue; }
    const nuevo = { id: newId(), hash, cuenta: d.cuenta, ...m, estado: 'pendiente', asignaciones: [], importado: new Date().toISOString(), archivo: d.archivo };
    const previo = tolerantes.get(claveTol(m));
    if (previo) { nuevo.posibleDuplicado = `mismo día, pagador y monto que otro movimiento (${previo.archivo || 'importado antes'})`; posibles++; }
    const motivo = descartados.get(m.rutKey || normT(m.descripcion).slice(0, 40));
    if (motivo) { nuevo.estado = 'ignorado'; nuevo.motivo = motivo; nuevo.categoria = MOTIVOS_DESCARTE[motivo]; nuevo.observacion = 'Descartado automáticamente al importar (pagador descartado antes).'; autoDescartados++; }
    db.banco.push(nuevo);
    tolerantes.set(claveTol(m), nuevo);
    nuevos++;
  }
  audit(req.user, 'cartola_importada', `${nuevos} nuevos, ${repetidos} repetidos, ${posibles} posibles duplicados, ${autoDescartados} descartados solos`);
  save();
  res.status(201).json({ nuevos, repetidos, posibles, autoDescartados });
});

r.get('/banco', (req, res) => {
  cfg();
  let list = getDb().banco;
  if (['pendiente', 'conciliado', 'ignorado'].includes(req.query.estado)) list = list.filter((b) => b.estado === req.query.estado);
  audit(req.user, 'ver_cartola_banco');
  save();
  const ctx = contextoCruce();
  const out = [...list].sort((a, b) => b.fecha.localeCompare(a.fecha)).slice(0, 1000).map(({ hash, ...b }) => (b.estado === 'pendiente' ? { ...b, propuesta: proponerCruce(b, ctx) } : b));
  const conteo = {};
  for (const b of out) if (b.propuesta) conteo[b.propuesta.tipo] = (conteo[b.propuesta.tipo] || 0) + 1;
  res.json({ movimientos: out, conteo, motivos: MOTIVOS_DESCARTE });
});

// Sugerencias: documentos con saldo igual al monto (o del mismo RUT) en la dirección correcta.
r.get('/banco/:id/sugerencias', (req, res) => {
  cfg();
  const db = getDb();
  const b = db.banco.find((x) => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Movimiento no encontrado.' });
  const tipo = b.monto > 0 ? 'venta' : 'compra';
  const monto = Math.abs(b.monto);
  const hoy = hoyISO();
  const cand = db.movs.filter((m) => m.tipo === tipo && saldo(m) > 0).map((m) => {
    const d = docOut(m, hoy);
    let puntaje = 0;
    if (d.saldo === monto) puntaje += 60;
    if (b.rutKey && m.rutKey === b.rutKey) puntaje += 30;
    if (m.folio && b.descripcion.includes(m.folio)) puntaje += 20;
    puntaje -= Math.min(10, Math.abs(diasEntre(m.fecha, b.fecha)) / 10);
    return { ...d, puntaje };
  }).filter((d) => d.puntaje > 0 || (b.rutKey && d.rutKey === b.rutKey)).sort((a, z2) => z2.puntaje - a.puntaje);
  res.json({ movimiento: b, tipo, candidatos: cand.slice(0, 15) });
});

r.post('/banco/:id/conciliar', (req, res) => {
  cfg();
  const d = parse(z.object({ asignaciones: z.array(z.object({ movId: z.string().max(60), monto: z.coerce.number().int().positive(), accion: z.enum(['abono', 'vinculo']).optional().default('abono') })).min(1).max(30) }), req.body, res);
  if (!d) return;
  const db = getDb();
  const b = db.banco.find((x) => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Movimiento no encontrado.' });
  if (b.estado !== 'pendiente') return res.status(400).json({ error: 'El movimiento ya fue conciliado o ignorado.' });
  try { aplicarConciliacion(b, d.asignaciones, req.user); } catch (e) { return res.status(400).json({ error: e.message }); }
  audit(req.user, 'conciliacion_banco', `${b.fecha} $${b.monto} → ${d.asignaciones.length} documento(s)`);
  save();
  res.json(b);
});

// Confirma en bloque los movimientos cuya propuesta es PERFECTO (se recalcula al momento de confirmar).
r.post('/banco/confirmar-perfectos', (req, res) => {
  cfg();
  const d = parse(z.object({ ids: z.array(z.string().max(60)).min(1).max(500) }), req.body, res);
  if (!d) return;
  const db = getDb();
  let confirmados = 0; const omitidos = [];
  for (const id of d.ids) {
    const b = db.banco.find((x) => x.id === id && x.estado === 'pendiente');
    if (!b) continue;
    const p = proponerCruce(b);
    if (p.tipo !== 'PERFECTO' || b.posibleDuplicado) { omitidos.push(id); continue; }
    try { aplicarConciliacion(b, p.asignaciones, req.user); confirmados++; } catch { omitidos.push(id); }
  }
  audit(req.user, 'conciliacion_banco_perfectos', `${confirmados} confirmados, ${omitidos.length} omitidos`);
  save();
  res.json({ confirmados, omitidos: omitidos.length });
});

// Deshace una conciliación: borra los abonos que creó y deja el movimiento pendiente.
r.post('/banco/:id/deshacer', (req, res) => {
  const db = getDb();
  const b = db.banco.find((x) => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Movimiento no encontrado.' });
  if (b.estado !== 'conciliado') return res.status(400).json({ error: 'El movimiento no está conciliado.' });
  for (const a of b.asignaciones) {
    const m = db.movs.find((x) => x.id === a.movId);
    if (!m || !a.abonoId) continue;
    m.abonos = (m.abonos || []).filter((x) => x.id !== a.abonoId);
    actualizarEstado(m);
  }
  b.asignaciones = []; b.estado = 'pendiente'; delete b.conciliadoPor; delete b.conciliadoAt;
  audit(req.user, 'conciliacion_banco_deshecha', `${b.fecha} $${b.monto}`);
  save();
  res.json(b);
});

r.post('/banco/:id/clasificar', (req, res) => {
  const d = parse(z.object({ estado: z.enum(['ignorado', 'pendiente']), motivo: z.enum(Object.keys(MOTIVOS_DESCARTE)).optional(), categoria: z.string().trim().max(60).optional().default(''), observacion: z.string().trim().max(200).optional().default('') }), req.body, res);
  if (!d) return;
  const b = getDb().banco.find((x) => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Movimiento no encontrado.' });
  if (b.estado === 'conciliado') return res.status(400).json({ error: 'Primero deshaz la conciliación eliminando los abonos.' });
  b.estado = d.estado;
  if (d.estado === 'pendiente') { delete b.motivo; delete b.observacion; b.categoria = ''; }
  else { b.motivo = d.motivo || 'OTRO'; b.categoria = d.categoria || MOTIVOS_DESCARTE[b.motivo]; b.observacion = d.observacion; }
  audit(req.user, 'banco_clasificado', `${b.fecha} $${b.monto} ${d.categoria}`);
  save();
  res.json(b);
});

r.get('/config', (_req, res) => res.json(cfg()));
r.put('/config', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({ plazoDias: z.coerce.number().int().min(0).max(365) }), req.body, res);
  if (!d) return;
  Object.assign(cfg(), d);
  audit(req.user, 'config_finanzas', `plazo ${d.plazoDias}`);
  save();
  res.json(cfg());
});

export { fmtRut };
export default r;
