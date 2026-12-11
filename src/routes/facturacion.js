// Facturación (etapa 1: interna). Se preparan facturas y boletas en el sistema (borrador), se emiten en sii.cl
// y aquí se registra el folio que entregó el SII. Al emitir se crea la venta en el control de ventas, que pasa a
// "Por cobrar" y a la cobranza automática. La etapa 2 conectará un proveedor de DTE para emitir desde aquí.
import { Router } from 'express';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse, zFecha, cleanRut, fmtRut, validRut, DOC_TIPOS, waNumero } from '../lib/validate.js';
import { docKey } from '../lib/rcv.js';
import { enviarCorreo, correoActivo, esc } from '../lib/correo.js';

const r = Router();
r.use(requireAuth('admin', 'contador'));

const TIPOS = [33, 34, 39, 41];
const EXENTOS = [34, 41];
const CON_RECEPTOR = [33, 34]; // facturas: el SII exige RUT, razón social, giro y dirección del receptor
const hoyISO = () => new Date().toISOString().slice(0, 10);
const addDias = (iso, d) => { const t = new Date(iso + 'T12:00:00'); t.setDate(t.getDate() + d); return t.toISOString().slice(0, 10); };
const clp = (n) => '$' + Math.round(n).toLocaleString('es-CL');
const fch = (iso) => (iso || '').split('-').reverse().join('-');

function init() {
  const db = getDb();
  if (!db.facturas) db.facturas = [];
  if (!db.clientesFact) db.clientesFact = {};
  if (!db.contactosFin) db.contactosFin = {};
  if (!db.meta.facturaSeq) db.meta.facturaSeq = 0;
  if (!db.meta.emisor) db.meta.emisor = { razonSocial: 'Campo Petrichor', rut: '', giro: '', direccion: '', comuna: '', telefono: '', correo: '' };
  return db;
}
const propio = (obj, k) => (Object.hasOwn(obj, k) ? obj[k] : undefined);

// Montos: en facturas el precio es neto (sin IVA); en boletas el precio incluye IVA. Los ítems exentos no llevan IVA.
export function calcular(docTipo, items) {
  let afecto = 0, exento = 0;
  for (const it of items) {
    const monto = Math.round(it.cantidad * it.precio * (1 - (it.descuento || 0) / 100));
    if (EXENTOS.includes(docTipo) || it.exento) exento += monto; else afecto += monto;
  }
  if (docTipo === 33) { const iva = Math.round(afecto * 0.19); return { neto: afecto, exento, iva, total: afecto + iva + exento }; }
  if (docTipo === 39) { const neto = Math.round(afecto / 1.19); return { neto, exento, iva: afecto - neto, total: afecto + exento }; }
  return { neto: 0, exento, iva: 0, total: exento };
}

const zItem = z.object({
  descripcion: z.string().trim().min(1).max(200),
  cantidad: z.coerce.number().positive().max(1e6),
  precio: z.coerce.number().min(0).max(1e10).refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, { error: 'Precio con máximo 2 decimales' }),
  descuento: z.coerce.number().min(0).max(100).optional().default(0),
  exento: z.boolean().optional().default(false),
});
const zCliente = z.object({
  rut: z.string().trim().max(15).optional().default(''),
  razonSocial: z.string().trim().max(100).optional().default(''),
  giro: z.string().trim().max(80).optional().default(''),
  direccion: z.string().trim().max(120).optional().default(''),
  comuna: z.string().trim().max(40).optional().default(''),
  correo: z.union([z.literal(''), z.email().max(120)]).optional().default(''),
  telefono: z.string().trim().max(20).optional().default(''),
});
const facturaSchema = z.object({
  docTipo: z.coerce.number().int().refine((v) => TIPOS.includes(v), { error: 'Tipo de documento no válido' }),
  fecha: zFecha,
  formaPago: z.enum(['contado', 'credito']).optional().default('credito'),
  vence: z.union([z.literal(''), zFecha]).optional().default(''),
  cliente: zCliente,
  items: z.array(zItem).min(1, { error: 'Agrega al menos un ítem' }).max(60),
  nota: z.string().trim().max(500).optional().default(''),
  categoria: z.string().trim().max(40).optional().default('Facturación'),
});

// Revisa los datos que el SII exige y normaliza el RUT. Devuelve un mensaje de error o null.
function revisar(d) {
  const c = d.cliente;
  if (c.rut) {
    if (!validRut(c.rut)) return 'cliente.rut: RUT inválido';
    c.rut = fmtRut(c.rut);
  }
  if (CON_RECEPTOR.includes(d.docTipo)) {
    const falta = [['rut', 'RUT'], ['razonSocial', 'razón social'], ['giro', 'giro'], ['direccion', 'dirección'], ['comuna', 'comuna']].filter(([k]) => !c[k]).map(([, l]) => l);
    if (falta.length) return `Para factura falta: ${falta.join(', ')} del cliente`;
  }
  if (d.vence && d.vence < d.fecha) return 'vence: el vencimiento no puede ser anterior a la fecha';
  return null;
}

function plazoCliente(rutKey) {
  const db = getDb();
  const c = rutKey ? propio(db.contactosFin || {}, rutKey) : undefined;
  return c?.plazo ?? db.meta.finanzas?.plazoDias ?? 30;
}

function armar(d, base = {}) {
  const montos = calcular(d.docTipo, d.items);
  const rutKey = cleanRut(d.cliente.rut);
  const vence = d.formaPago === 'contado' ? d.fecha : (d.vence || addDias(d.fecha, plazoCliente(rutKey)));
  return { ...base, ...d, cliente: { ...d.cliente, rutKey }, vence, ...montos };
}

const out = (f) => {
  const m = f.movId ? getDb().movs.find((x) => x.id === f.movId) : null;
  const pagado = m ? (m.abonos || []).reduce((a, x) => a + x.monto, 0) + (m.estadoPago === 'pagado' && !(m.abonos || []).length ? m.total : 0) : 0;
  return { ...f, doc: DOC_TIPOS[f.docTipo], pagado, saldo: m ? Math.max(0, m.total - pagado) : 0, estadoPago: m?.estadoPago || '' };
};

// ---- Datos del emisor (aparecen en el documento impreso y en el correo)
r.get('/emisor', (_req, res) => res.json(init().meta.emisor));
r.put('/emisor', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({
    razonSocial: z.string().trim().min(2).max(100), rut: z.string().trim().max(15), giro: z.string().trim().max(80),
    direccion: z.string().trim().max(120), comuna: z.string().trim().max(40), telefono: z.string().trim().max(20),
    correo: z.union([z.literal(''), z.email().max(120)]),
  }), req.body, res);
  if (!d) return;
  if (d.rut && !validRut(d.rut)) return res.status(400).json({ error: 'RUT del emisor inválido' });
  if (d.rut) d.rut = fmtRut(d.rut);
  init().meta.emisor = d;
  audit(req.user, 'datos_emisor');
  save();
  res.json(d);
});

// ---- Clientes conocidos (para autocompletar): los de facturas anteriores y los de ventas registradas
r.get('/clientes', (req, res) => {
  const db = init();
  const q = String(req.query.q || '').toLowerCase().slice(0, 60);
  const map = new Map();
  for (const m of db.movs) if (m.tipo === 'venta' && m.rutKey && /^\d{7,8}[0-9K]$/.test(m.rutKey)) map.set(m.rutKey, { rut: m.rut, razonSocial: m.razonSocial });
  for (const [k, c] of Object.entries(db.clientesFact)) map.set(k, { ...(map.get(k) || {}), ...c });
  const lista = [...map.entries()].map(([rutKey, c]) => {
    const ct = propio(db.contactosFin, rutKey) || {};
    return { rutKey, rut: c.rut || fmtRut(rutKey), razonSocial: c.razonSocial || '', giro: c.giro || '', direccion: c.direccion || '', comuna: c.comuna || '', correo: c.correo || ct.correo || '', telefono: c.telefono || ct.telefono || '' };
  }).filter((c) => !q || `${c.rut} ${c.rutKey} ${c.razonSocial}`.toLowerCase().includes(q));
  res.json(lista.sort((a, b) => a.razonSocial.localeCompare(b.razonSocial)).slice(0, 50));
});

// ---- Listado y detalle
r.get('/', (req, res) => {
  const db = init();
  let list = db.facturas;
  if (['borrador', 'emitida', 'anulada'].includes(req.query.estado)) list = list.filter((f) => f.estado === req.query.estado);
  if (req.query.q) {
    const s = String(req.query.q).toLowerCase().slice(0, 60);
    list = list.filter((f) => [f.numero, f.folio, f.cliente.rut, f.cliente.razonSocial, f.pedido].join(' ').toLowerCase().includes(s));
  }
  res.json([...list].sort((a, b) => b.numero - a.numero).slice(0, 500).map(out));
});

r.get('/:id', (req, res) => {
  const f = init().facturas.find((x) => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'No encontrada.' });
  const emisor = getDb().meta.emisor;
  res.json({ ...out(f), emisor, whatsapp: f.estado === 'emitida' ? { telefono: waNumero(f.cliente.telefono), texto: correoDocumento(f, emisor).texto } : null });
});

// ---- Crear y editar borradores
r.post('/', (req, res) => {
  const d = parse(facturaSchema, req.body, res);
  if (!d) return;
  const err = revisar(d);
  if (err) return res.status(400).json({ error: err });
  const db = init();
  db.meta.facturaSeq += 1;
  const f = armar(d, { id: newId(), numero: db.meta.facturaSeq, estado: 'borrador', origen: 'manual', creadoPor: req.user.username, creadoAt: new Date().toISOString(), envios: [] });
  db.facturas.push(f);
  audit(req.user, 'factura_borrador', `#${f.numero} ${DOC_TIPOS[f.docTipo]} ${clp(f.total)}`);
  save();
  res.status(201).json(out(f));
});

r.put('/:id', (req, res) => {
  const db = init();
  const f = db.facturas.find((x) => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'No encontrada.' });
  if (f.estado !== 'borrador') return res.status(400).json({ error: 'Solo se pueden editar borradores.' });
  const d = parse(facturaSchema, req.body, res);
  if (!d) return;
  const err = revisar(d);
  if (err) return res.status(400).json({ error: err });
  Object.assign(f, armar(d), { editadoPor: req.user.username, editadoAt: new Date().toISOString() });
  audit(req.user, 'factura_editar', `#${f.numero}`);
  save();
  res.json(out(f));
});

r.delete('/:id', (req, res) => {
  const db = init();
  const i = db.facturas.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'No encontrada.' });
  if (db.facturas[i].estado !== 'borrador') return res.status(400).json({ error: 'Solo se pueden eliminar borradores. Un documento emitido se anula con nota de crédito.' });
  const [f] = db.facturas.splice(i, 1);
  audit(req.user, 'factura_eliminar_borrador', `#${f.numero}`);
  save();
  res.json({ ok: true });
});

// ---- Borrador a partir de un pedido de la tienda (precios con IVA incluido)
r.post('/desde-pedido', (req, res) => {
  const d = parse(z.object({ pedidoId: z.string().max(60), docTipo: z.coerce.number().int().refine((v) => TIPOS.includes(v)) }), req.body, res);
  if (!d) return;
  const db = init();
  const o = (db.orders || []).find((x) => x.id === d.pedidoId);
  if (!o) return res.status(404).json({ error: 'Pedido no encontrado.' });
  if (o.estado === 'cancelado') return res.status(400).json({ error: 'El pedido está cancelado.' });
  if (o.movId) return res.status(409).json({ error: 'Este pedido ya tiene una venta registrada en el control de ventas.' });
  const ya = db.facturas.find((x) => x.pedido === o.numero && x.estado !== 'anulada');
  if (ya) return res.status(409).json({ error: `El pedido ya tiene el documento #${ya.numero} (${ya.estado}).` });
  const factura = d.docTipo === 33;
  const items = o.items.map((it) => ({ descripcion: it.nombre, cantidad: it.qty, precio: factura ? Math.round((it.precio / 1.19) * 100) / 100 : it.precio, descuento: 0, exento: false }));
  const rutKey = cleanRut(o.cliente.rut);
  const prev = rutKey ? propio(db.clientesFact, rutKey) || {} : {};
  const base = {
    docTipo: d.docTipo, fecha: hoyISO(), formaPago: 'contado', vence: '', nota: `Pedido ${o.numero}`, categoria: 'Tienda online', items,
    cliente: { rut: o.cliente.rut || '', razonSocial: prev.razonSocial || o.cliente.nombre || '', giro: prev.giro || '', direccion: prev.direccion || o.cliente.direccion || '', comuna: prev.comuna || o.cliente.comuna || '', correo: o.cliente.correo || '', telefono: o.cliente.telefono || '' },
  };
  db.meta.facturaSeq += 1;
  const f = armar(base, { id: newId(), numero: db.meta.facturaSeq, estado: 'borrador', origen: o.suscripcion ? 'suscripcion' : 'pedido', pedido: o.numero, pedidoId: o.id, creadoPor: req.user.username, creadoAt: new Date().toISOString(), envios: [] });
  db.facturas.push(f);
  audit(req.user, 'factura_desde_pedido', `#${f.numero} ← ${o.numero}`);
  save();
  res.status(201).json({ ...out(f), aviso: factura ? 'Revisa los datos tributarios del cliente (giro y dirección) antes de emitir.' : '' });
});

// ---- Emitir: registra el folio que asignó el SII y crea la venta en el control
r.post('/:id/emitir', (req, res) => {
  const d = parse(z.object({
    folio: z.string().trim().regex(/^\d{1,10}$/, { error: 'Folio: solo números' }),
    estadoPago: z.enum(['pendiente', 'pagado']).optional().default('pendiente'),
    medioPago: z.enum(['efectivo', 'transferencia', 'debito', 'credito', 'otro']).optional().default('transferencia'),
  }), req.body, res);
  if (!d) return;
  const db = init();
  const f = db.facturas.find((x) => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'No encontrada.' });
  if (f.estado !== 'borrador') return res.status(400).json({ error: 'El documento ya fue emitido o anulado.' });
  const err = revisar(f);
  if (err) return res.status(400).json({ error: err });
  if (f.total <= 0) return res.status(400).json({ error: 'El total debe ser mayor a 0.' });
  const k = docKey('venta', f.docTipo, d.folio, f.cliente.rut);
  if (db.movs.some((m) => m.docTipo !== 0 && docKey(m.tipo, m.docTipo, m.folio, m.rut) === k)) return res.status(409).json({ error: 'Ese folio ya está registrado en ventas para este tipo de documento.' });
  let o = null;
  if (f.pedidoId) {
    o = (db.orders || []).find((x) => x.id === f.pedidoId);
    if (o?.movId) return res.status(409).json({ error: 'El pedido ya tiene una venta registrada: no se puede registrar dos veces.' });
  }
  const ahora = new Date().toISOString();
  const mov = {
    id: newId(), tipo: 'venta', fecha: f.fecha, docTipo: f.docTipo, folio: d.folio, rut: f.cliente.rut, rutKey: f.cliente.rutKey,
    razonSocial: f.cliente.razonSocial, categoria: f.categoria || 'Facturación',
    detalle: `${DOC_TIPOS[f.docTipo]} #${f.numero}${f.pedido ? ` (pedido ${f.pedido})` : ''}: ${f.items.map((x) => `${x.cantidad} × ${x.descripcion}`).join(', ')}`.slice(0, 500),
    neto: f.neto, exento: f.exento, iva: f.iva, total: f.total, medioPago: d.medioPago, estadoPago: d.estadoPago, vence: f.vence,
    origen: 'facturacion', facturaId: f.id, pedido: f.pedido || undefined, createdBy: req.user.username, createdAt: ahora,
  };
  db.movs.push(mov);
  if (o) o.movId = mov.id;
  Object.assign(f, { estado: 'emitida', folio: d.folio, movId: mov.id, emitidaPor: req.user.username, emitidaAt: ahora });
  // Datos del cliente para la próxima factura y para la cobranza.
  if (f.cliente.rutKey) {
    const c = f.cliente;
    db.clientesFact[c.rutKey] = { rut: c.rut, razonSocial: c.razonSocial, giro: c.giro, direccion: c.direccion, comuna: c.comuna, correo: c.correo, telefono: c.telefono };
    const ct = propio(db.contactosFin, c.rutKey) || {};
    db.contactosFin[c.rutKey] = { ...ct, nombre: ct.nombre || c.razonSocial, correo: ct.correo || c.correo, telefono: ct.telefono || c.telefono, plazo: ct.plazo ?? null };
  }
  audit(req.user, 'factura_emitir', `#${f.numero} ${DOC_TIPOS[f.docTipo]} folio ${d.folio} ${clp(f.total)}`);
  save();
  res.json(out(f));
});

// ---- Corregir un folio mal ingresado: vuelve a borrador y quita la venta (solo sin pagos registrados)
r.post('/:id/reabrir', requireAuth('admin'), (req, res) => {
  const db = init();
  const f = db.facturas.find((x) => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'No encontrada.' });
  if (f.estado !== 'emitida') return res.status(400).json({ error: 'Solo se puede reabrir un documento emitido.' });
  const i = db.movs.findIndex((m) => m.id === f.movId);
  const m = db.movs[i];
  if (m && ((m.abonos || []).length || (db.banco || []).some((b) => (b.asignaciones || []).some((a) => a.movId === m.id)))) return res.status(400).json({ error: 'El documento tiene pagos o conciliaciones registradas: anúlalo con nota de crédito.' });
  if (i >= 0) db.movs.splice(i, 1);
  const o = f.pedidoId ? (db.orders || []).find((x) => x.id === f.pedidoId) : null;
  if (o && o.movId === f.movId) delete o.movId;
  audit(req.user, 'factura_reabrir', `#${f.numero} folio ${f.folio}`);
  Object.assign(f, { estado: 'borrador', folio: '', movId: null, reabiertaPor: req.user.username, reabiertaAt: new Date().toISOString() });
  save();
  res.json(out(f));
});

// ---- Anular: un borrador se anula sin más; un documento emitido requiere la nota de crédito emitida en el SII
r.post('/:id/anular', (req, res) => {
  const d = parse(z.object({ motivo: z.string().trim().min(3).max(200), folioNC: z.string().trim().regex(/^\d{1,10}$/).optional() }), req.body, res);
  if (!d) return;
  const db = init();
  const f = db.facturas.find((x) => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'No encontrada.' });
  if (f.estado === 'anulada') return res.status(400).json({ error: 'Ya está anulada.' });
  const ahora = new Date().toISOString();
  if (f.estado === 'emitida') {
    if (!d.folioNC) return res.status(400).json({ error: 'Indica el folio de la nota de crédito emitida en el SII.' });
    const m = db.movs.find((x) => x.id === f.movId);
    if (m && (m.abonos || []).reduce((a, x) => a + x.monto, 0) > 0) return res.status(400).json({ error: 'El documento tiene pagos registrados: elimina los pagos o emite una nota de crédito parcial desde Ventas.' });
    const k = docKey('venta', 61, d.folioNC, f.cliente.rut);
    if (db.movs.some((x) => x.docTipo === 61 && docKey(x.tipo, x.docTipo, x.folio, x.rut) === k)) return res.status(409).json({ error: 'Esa nota de crédito ya está registrada.' });
    const nc = {
      id: newId(), tipo: 'venta', fecha: hoyISO(), docTipo: 61, folio: d.folioNC, rut: f.cliente.rut, rutKey: f.cliente.rutKey, razonSocial: f.cliente.razonSocial,
      categoria: f.categoria || 'Facturación', detalle: `Anula ${DOC_TIPOS[f.docTipo]} folio ${f.folio}: ${d.motivo}`.slice(0, 500),
      neto: f.neto, exento: f.exento, iva: f.iva, total: f.total, medioPago: 'otro', estadoPago: 'pagado', origen: 'facturacion', facturaId: f.id, createdBy: req.user.username, createdAt: ahora,
    };
    db.movs.push(nc);
    // El documento original queda saldado por la nota de crédito (no se cobra ni entra a la cobranza).
    if (m) { m.abonos = [{ id: newId(), fecha: nc.fecha, monto: m.total, medio: 'nota de crédito', referencia: `NC ${d.folioNC}`, por: req.user.username, at: ahora }]; m.estadoPago = 'pagado'; }
    f.ncMovId = nc.id; f.folioNC = d.folioNC;
  }
  Object.assign(f, { estado: 'anulada', motivoAnulacion: d.motivo, anuladaPor: req.user.username, anuladaAt: ahora });
  audit(req.user, 'factura_anular', `#${f.numero}${f.folio ? ` folio ${f.folio}` : ''}${d.folioNC ? ` NC ${d.folioNC}` : ''}`);
  save();
  res.json(out(f));
});

// ---- Enviar el detalle del documento al cliente por correo
function correoDocumento(f, emisor) {
  const doc = `${DOC_TIPOS[f.docTipo]} N° ${f.folio}`;
  const filas = f.items.map((it) => `${it.cantidad} × ${it.descripcion}: ${clp(it.cantidad * it.precio * (1 - (it.descuento || 0) / 100))}`);
  const texto = [
    `Hola ${f.cliente.razonSocial || ''},`.trim(), '',
    `Te enviamos el detalle de la ${doc} de ${emisor.razonSocial || 'Campo Petrichor'}, emitida el ${fch(f.fecha)}.`, '',
    ...filas, '',
    ...(f.docTipo === 33 ? [`Neto: ${clp(f.neto)}`, `IVA (19%): ${clp(f.iva)}`] : []),
    ...(f.exento ? [`Exento: ${clp(f.exento)}`] : []),
    `Total: ${clp(f.total)}`,
    f.formaPago === 'credito' ? `Vencimiento: ${fch(f.vence)}` : 'Forma de pago: contado', '',
    'El documento tributario electrónico oficial está disponible en el SII (sii.cl) con el folio indicado.',
    '', '¡Gracias por tu compra!', emisor.razonSocial || 'Campo Petrichor',
  ].join('\n');
  const td = 'padding:6px 8px;border-bottom:1px solid #e5e0d8';
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#2d2a26;max-width:600px">
<p>Hola ${esc(f.cliente.razonSocial)},</p>
<p>Te enviamos el detalle de la <strong>${esc(doc)}</strong> de ${esc(emisor.razonSocial || 'Campo Petrichor')}, emitida el ${esc(fch(f.fecha))}.</p>
<table style="border-collapse:collapse;width:100%">${f.items.map((it) => `<tr><td style="${td}">${esc(it.cantidad)} × ${esc(it.descripcion)}</td><td style="${td};text-align:right">${esc(clp(it.cantidad * it.precio * (1 - (it.descuento || 0) / 100)))}</td></tr>`).join('')}
${f.docTipo === 33 ? `<tr><td style="${td}">Neto</td><td style="${td};text-align:right">${esc(clp(f.neto))}</td></tr><tr><td style="${td}">IVA (19%)</td><td style="${td};text-align:right">${esc(clp(f.iva))}</td></tr>` : ''}
${f.exento ? `<tr><td style="${td}">Exento</td><td style="${td};text-align:right">${esc(clp(f.exento))}</td></tr>` : ''}
<tr><td style="padding:8px"><strong>Total</strong></td><td style="padding:8px;text-align:right"><strong>${esc(clp(f.total))}</strong></td></tr></table>
<p>${f.formaPago === 'credito' ? `Vencimiento: <strong>${esc(fch(f.vence))}</strong>` : 'Forma de pago: contado'}</p>
<p style="color:#6b655c;font-size:12px">El documento tributario electrónico oficial está disponible en el SII (sii.cl) con el folio indicado.</p>
<p>¡Gracias por tu compra!<br>${esc(emisor.razonSocial || 'Campo Petrichor')}</p></div>`;
  return { asunto: `${doc} · ${emisor.razonSocial || 'Campo Petrichor'} · ${clp(f.total)}`, texto, html };
}

r.post('/:id/enviar', async (req, res, next) => {
  try {
    const d = parse(z.object({ para: z.union([z.literal(''), z.email().max(120)]).optional().default('') }), req.body, res);
    if (!d) return;
    const db = init();
    const f = db.facturas.find((x) => x.id === req.params.id);
    if (!f) return res.status(404).json({ error: 'No encontrada.' });
    if (f.estado !== 'emitida') return res.status(400).json({ error: 'Solo se envían documentos emitidos.' });
    if (!correoActivo()) return res.status(400).json({ error: 'El correo no está configurado en el servidor (SMTP).' });
    const para = d.para || f.cliente.correo;
    if (!para) return res.status(400).json({ error: 'El cliente no tiene correo: indícalo para enviar.' });
    const msg = correoDocumento(f, db.meta.emisor);
    try { await enviarCorreo({ para, ...msg }); } catch (e) { return res.status(502).json({ error: e.message }); }
    f.envios = [...(f.envios || []), { para, at: new Date().toISOString(), por: req.user.username }].slice(-20);
    audit(req.user, 'factura_enviar', `#${f.numero} → ${para}`);
    save();
    res.json(out(f));
  } catch (e) { next(e); }
});

// WhatsApp: el documento se comparte con el botón (mensaje listo); aquí se registra el envío.
r.post('/:id/whatsapp', (req, res) => {
  const d = parse(z.object({ telefono: z.string().trim().max(20).optional().default('') }), req.body, res);
  if (!d) return;
  const f = init().facturas.find((x) => x.id === req.params.id);
  if (!f) return res.status(404).json({ error: 'No encontrada.' });
  if (f.estado !== 'emitida') return res.status(400).json({ error: 'Solo se envían documentos emitidos.' });
  const para = waNumero(d.telefono || f.cliente.telefono);
  f.envios = [...(f.envios || []), { para: para ? `WhatsApp +${para}` : 'WhatsApp', canal: 'whatsapp', at: new Date().toISOString(), por: req.user.username }].slice(-20);
  audit(req.user, 'factura_whatsapp', `#${f.numero}`);
  save();
  res.json(out(f));
});

export default r;
