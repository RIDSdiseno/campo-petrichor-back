// Tienda online: catálogo público, pedidos y administración. Los precios y el stock siempre se toman del servidor.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import crypto from 'node:crypto';
import { getDb, save, newId, audit, hashIp } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse, validRut, fmtRut } from '../lib/validate.js';
import { POLITICA_VERSION } from './public.js';
import { disponiblesPorReceta, contenidoReceta, moverStockPedido } from './inventario.js';

export const publicTienda = Router();
export const adminTienda = Router();

const ESTADOS = ['pendiente', 'pagado', 'despachado', 'entregado', 'cancelado'];
const FOTOS = ['h-canasta', 'h-vino', 'h-cata', 'h-huerto', 'h-invernadero', 'h-grupo-cordillera', 'canasta', 'vino', 'invernadero', 'almacigos', 'huerto-musica', 'bodega', 'vinedo', 'guitarra-huerto', 'agricultor', 'hero-cata-m'];
const pubProduct = (p) => {
  const porReceta = disponiblesPorReceta(p);
  const dispo = [p.stock, porReceta].filter((x) => x !== null && x !== undefined);
  const disponibles = dispo.length ? Math.min(...dispo) : null;
  return { id: p.id, slug: p.slug, tipo: p.tipo || 'fisico', nombre: p.nombre, descripcion: p.descripcion, detalle: p.detalle, precio: p.precio, categoria: p.categoria, img: p.img, agotado: disponibles !== null && disponibles <= 0, disponibles, contenido: contenidoReceta(p) };
};

export function seedTienda() {
  const db = getDb();
  if (!db.products) db.products = [];
  if (!db.orders) db.orders = [];
  if (!db.meta.tienda) db.meta.tienda = { banco: '', tipoCuenta: '', numeroCuenta: '', titular: '', rut: '', correo: '', notaDespacho: 'Despachamos en la Región Metropolitana. Coordinamos el día por WhatsApp.' };
  if (!db.meta.orderSeq) db.meta.orderSeq = 0;
  if (!db.giftcards) db.giftcards = [];
  if (!db.products.some((p) => p.tipo === 'giftcard')) {
    // Gift cards digitales con los valores publicados por @campopetrichor (experiencia y canastas).
    const gc = [
      { slug: 'giftcard-cosecha-y-vino-1', nombre: 'Gift card Cosecha y Vino · 1 adulto', precio: 10000, descripcion: 'Regala la experiencia: recorrido por el huerto, cosecha con tus manos y cata de vinos 2024 y 2025 guiada por sommelier.' },
      { slug: 'giftcard-cosecha-y-vino-2', nombre: 'Gift card Cosecha y Vino · 2 adultos', precio: 20000, descripcion: 'La experiencia Cosecha y Vino para dos personas. Una mañana de campo en Paine para compartir.' },
      { slug: 'giftcard-canasta', nombre: 'Gift card Canasta Tierra & Viña', precio: 34000, descripcion: 'Regala la cosecha de la semana de nuestro huerto, con despacho incluido cuando se canjea.' },
      { slug: 'giftcard-canasta-cabernet', nombre: 'Gift card Canasta con Cabernet', precio: 44000, descripcion: 'La canasta de la semana más una botella de nuestro Cabernet Sauvignon Gran Reserva, con despacho incluido al canjearla.' },
    ];
    gc.forEach((p, i) => db.products.push({ id: newId(), ...p, categoria: 'Gift cards', tipo: 'giftcard', img: '/fotos/h-canasta.webp', detalle: 'Digital · la enviamos por WhatsApp o correo', stock: null, activo: true, orden: 50 + i, createdAt: new Date().toISOString() }));
  }
  if (db.products.some((p) => p.tipo !== 'giftcard')) return;
  // Productos y precios publicados por @campopetrichor (flyer "Tierra & Viña").
  const base = [
    { slug: 'canasta-tierra-vina', nombre: 'Canasta Tierra & Viña', categoria: 'Canastas', precio: 34000, img: '/fotos/canasta.webp', detalle: 'Despacho incluido', descripcion: 'La cosecha de la semana de nuestro huerto en Paine: papas nativas, frutas de estación, hojas baby, lechuga, betarragas, rabanitos, cilantro, cebollín y hierbas frescas. El contenido cambia según la temporada.' },
    { slug: 'canasta-tierra-vina-cabernet', nombre: 'Canasta Tierra & Viña con Cabernet', categoria: 'Canastas', precio: 44000, img: '/fotos/vino.webp', detalle: 'Despacho incluido', descripcion: 'La canasta de la semana más una botella de nuestro Cabernet Sauvignon Gran Reserva: del huerto a la viña, en tu mesa.' },
    { slug: 'caja-cabernet-6', nombre: 'Caja Cabernet Sauvignon · 6 botellas', categoria: 'Cajas de vino', precio: 60000, img: '/fotos/bodega.webp', detalle: 'Despacho incluido · 2 de 2024 y 4 de 2025', descripcion: 'Detrás de cada botella una historia. Nuestro 100 % Cabernet Sauvignon, cosechas 2024 y 2025: mismas parras, sabores y aromas distintos, ideal para compartir.' },
    { slug: 'cabernet-gran-reserva-2024', nombre: 'Cabernet Sauvignon Gran Reserva 2024', categoria: 'Vinos', precio: 10000, img: '/fotos/bodega.webp', detalle: 'Botella 750 ml', descripcion: '100 % Cabernet Sauvignon de viña boutique, parras de más de 30 años. Ideal con carnes a la parrilla, quesos artesanales y platos de estación.' },
    { slug: 'cabernet-gran-reserva-2025', nombre: 'Cabernet Sauvignon Gran Reserva 2025', categoria: 'Vinos', precio: 10000, img: '/fotos/vinedo.webp', detalle: 'Botella 750 ml', descripcion: 'Las mismas parras, otra cosecha: sabores y aromas distintos para comparar con la 2024.' },
  ];
  // La tienda parte con canastas y cajas de vino con despacho; las botellas sueltas quedan ocultas (se activan desde el sistema).
  base.forEach((p, i) => db.products.push({ id: newId(), ...p, stock: null, activo: p.categoria !== 'Vinos', orden: i + 1, createdAt: new Date().toISOString() }));
  console.log('[inicio] Tienda: productos cargados (precios del flyer de Instagram).');
}

// ---------- Público
publicTienda.get('/products', (_req, res) => {
  res.json({
    productos: getDb().products.filter((p) => p.activo).sort((a, b) => a.orden - b.orden).map(pubProduct),
    notaDespacho: getDb().meta.tienda.notaDespacho,
  });
});

const gcLimit = rateLimit({ windowMs: 10 * 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
publicTienda.get('/giftcard/:codigo', gcLimit, (req, res) => {
  const g = getDb().giftcards.find((x) => x.codigo === String(req.params.codigo).toUpperCase());
  if (!g) return res.status(404).json({ error: 'Gift card no encontrada.' });
  const { codigo, producto, valor, para, de, mensaje, estado } = g;
  res.json({ codigo, producto, valor, para, de, mensaje, estado });
});

const orderLimit = rateLimit({ windowMs: 10 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Demasiados pedidos seguidos. Intenta en unos minutos o escríbenos por WhatsApp.' } });

const orderSchema = z.object({
  items: z.array(z.object({ id: z.string().max(60), qty: z.coerce.number().int().min(1).max(50) })).min(1).max(20),
  nombre: z.string().trim().min(2, { error: 'Ingresa tu nombre' }).max(80),
  telefono: z.string().trim().regex(/^[+\d\s()-]{8,20}$/, { error: 'Teléfono inválido' }),
  correo: z.union([z.literal(''), z.email({ error: 'Correo inválido' }).max(120)]).optional().default(''),
  rut: z.string().trim().max(15).optional().default(''),
  entrega: z.literal('despacho').optional().default('despacho'),
  fechaEntrega: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional().default(''),
  direccion: z.string().trim().max(160).optional().default(''),
  gcPara: z.string().trim().max(60).optional().default(''),
  gcDe: z.string().trim().max(60).optional().default(''),
  gcMensaje: z.string().trim().max(240).optional().default(''),
  comuna: z.string().trim().max(60).optional().default(''),
  pago: z.enum(['transferencia', 'whatsapp']),
  nota: z.string().trim().max(500).optional().default(''),
  consentimiento: z.literal(true, { error: 'Debes aceptar la política de privacidad' }),
  marketing: z.boolean().optional().default(false),
  web: z.string().optional().default(''),
});

publicTienda.post('/orders', orderLimit, (req, res) => {
  const d = parse(orderSchema, req.body, res);
  if (!d) return;
  if (d.web) return res.status(201).json({ numero: 'CP-0000', total: 0 });
  if (d.rut && !validRut(d.rut)) return res.status(400).json({ error: 'RUT inválido' });
  const db = getDb();
  const items = [];
  for (const it of d.items) {
    const p = db.products.find((x) => x.id === it.id && x.activo);
    if (!p) return res.status(400).json({ error: 'Un producto del carro ya no está disponible. Actualiza la página.' });
    if (p.stock !== null && p.stock < it.qty) return res.status(409).json({ error: `Solo quedan ${Math.max(0, p.stock)} de ${p.nombre}` });
    const ya = items.find((x) => x.productId === p.id);
    if (ya) { ya.qty += it.qty; ya.subtotal = ya.qty * ya.precio; } else items.push({ productId: p.id, nombre: p.nombre, categoria: p.categoria, tipo: p.tipo || 'fisico', precio: p.precio, qty: it.qty, subtotal: p.precio * it.qty });
  }
  // Verifica que la cosecha y el vino alcancen para todo el pedido (sumando recetas).
  const necesita = {};
  for (const it of items) {
    const p = db.products.find((x) => x.id === it.productId);
    for (const x of p.receta || []) necesita[x.itemId] = (necesita[x.itemId] || 0) + x.cantidad * it.qty;
  }
  for (const [itemId, cant] of Object.entries(necesita)) {
    const item = (db.items || []).find((i) => i.id === itemId);
    if (!item || item.disponible + 1e-9 < cant) return res.status(409).json({ error: `No nos alcanza ${item ? item.nombre.toLowerCase() : 'un producto'} para este pedido esta semana. Prueba con menos unidades o escríbenos.` });
  }
  const conDespacho = items.some((x) => x.tipo !== 'giftcard');
  const conGift = items.some((x) => x.tipo === 'giftcard');
  if (conDespacho && (d.direccion.length < 5 || d.comuna.length < 2)) return res.status(400).json({ error: 'Indica dirección y comuna para el despacho' });
  if (conGift && d.gcPara.length < 2) return res.status(400).json({ error: 'Indica para quién es la gift card' });
  for (const it of items) { const p = db.products.find((x) => x.id === it.productId); if (p.stock !== null) p.stock -= it.qty; }
  db.meta.orderSeq += 1;
  const numero = 'CP-' + String(db.meta.orderSeq).padStart(4, '0');
  const total = items.reduce((a, x) => a + x.subtotal, 0);
  const order = {
    id: newId(), numero, items, total, estado: 'pendiente', createdAt: new Date().toISOString(),
    cliente: { nombre: d.nombre, telefono: d.telefono, correo: d.correo, rut: d.rut ? fmtRut(d.rut) : '', direccion: conDespacho ? d.direccion : '', comuna: conDespacho ? d.comuna : '' },
    giftcard: conGift ? { para: d.gcPara, de: d.gcDe || d.nombre, mensaje: d.gcMensaje } : null, giftcards: [],
    entrega: conDespacho ? 'despacho' : 'digital', fechaEntrega: conDespacho ? d.fechaEntrega : '', pago: d.pago, nota: d.nota, ipHash: hashIp(req.ip),
    consentimiento: { fecha: new Date().toISOString(), politica: POLITICA_VERSION, marketing: d.marketing },
    historial: [{ estado: 'pendiente', at: new Date().toISOString(), por: 'cliente' }],
  };
  db.orders.push(order);
  moverStockPedido(order, -1, 'tienda');
  audit(null, 'pedido_tienda', `${numero} $${total}`);
  save();
  const t = db.meta.tienda;
  res.status(201).json({ numero, total, items: items.map(({ nombre, qty, subtotal }) => ({ nombre, qty, subtotal })), entrega: conDespacho ? 'despacho' : 'digital', conGift, fechaEntrega: conDespacho ? d.fechaEntrega : '', pago: d.pago, transferencia: d.pago === 'transferencia' ? { banco: t.banco, tipoCuenta: t.tipoCuenta, numeroCuenta: t.numeroCuenta, titular: t.titular, rut: t.rut, correo: t.correo } : null });
});

// ---------- Administración
adminTienda.get('/products', requireAuth('admin', 'contador'), (_req, res) => {
  res.json({ productos: [...getDb().products].sort((a, b) => a.orden - b.orden).map((p) => ({ ...p, disponiblesReceta: disponiblesPorReceta(p) })), fotos: FOTOS.map((f) => `/fotos/${f}.webp`) });
});

const productSchema = z.object({
  nombre: z.string().trim().min(2).max(80),
  descripcion: z.string().trim().max(600).optional().default(''),
  detalle: z.string().trim().max(80).optional().default(''),
  categoria: z.string().trim().min(2).max(40),
  precio: z.coerce.number().int().min(0).max(10_000_000),
  img: z.string().refine((v) => FOTOS.some((f) => v === `/fotos/${f}.webp`), { error: 'Foto no válida' }),
  stock: z.union([z.null(), z.coerce.number().int().min(0).max(100000)]),
  activo: z.boolean(),
  orden: z.coerce.number().int().min(0).max(999).optional().default(99),
  tipo: z.enum(['fisico', 'giftcard']).optional().default('fisico'),
});
const slugify = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

adminTienda.post('/products', requireAuth('admin', 'contador'), (req, res) => {
  const d = parse(productSchema, req.body, res);
  if (!d) return;
  const p = { id: newId(), slug: slugify(d.nombre), ...d, createdAt: new Date().toISOString() };
  getDb().products.push(p);
  audit(req.user, 'crear_producto', `${d.nombre} $${d.precio}`);
  save();
  res.status(201).json(p);
});

adminTienda.put('/products/:id', requireAuth('admin', 'contador'), (req, res) => {
  const p = getDb().products.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'No encontrado.' });
  const d = parse(productSchema, req.body, res);
  if (!d) return;
  Object.assign(p, d, { slug: slugify(d.nombre), updatedAt: new Date().toISOString() });
  audit(req.user, 'editar_producto', `${d.nombre} $${d.precio} stock=${d.stock ?? 'sin control'} activo=${d.activo}`);
  save();
  res.json(p);
});

adminTienda.get('/orders', requireAuth(), (req, res) => {
  audit(req.user, 'ver_pedidos');
  save();
  res.json([...getDb().orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ ipHash, ...o }) => o));
});

adminTienda.put('/orders/:id', requireAuth(), (req, res) => {
  const d = parse(z.object({
    estado: z.enum(ESTADOS),
    docTipo: z.coerce.number().int().refine((v) => [0, 39, 33].includes(v)).optional().default(0),
    folio: z.string().trim().regex(/^\d{0,20}$/).optional().default(''),
  }), req.body, res);
  if (!d) return;
  const db = getDb();
  const o = db.orders.find((x) => x.id === req.params.id);
  if (!o) return res.status(404).json({ error: 'No encontrado.' });
  if (o.estado === 'cancelado') return res.status(400).json({ error: 'El pedido está cancelado.' });
  if (d.estado === o.estado) return res.json(o);
  // Al cancelar se devuelve el stock reservado.
  if (d.estado === 'cancelado') {
    for (const it of o.items) { const p = db.products.find((x) => x.id === it.productId); if (p && p.stock !== null) p.stock += it.qty; }
    for (const g of db.giftcards.filter((x) => x.pedido === o.numero && x.estado === 'activa')) g.estado = 'anulada';
    moverStockPedido(o, 1, req.user.username);
  }
  // Al marcar pagado se registra automáticamente la venta en el control (una sola vez).
  let aviso = '';
  if (['pagado', 'despachado', 'entregado'].includes(d.estado) && !o.movId) {
    if (d.docTipo !== 0 && !d.folio) return res.status(400).json({ error: 'Indica el folio de la boleta o factura' });
    if (d.docTipo === 33 && !o.cliente.rut) return res.status(400).json({ error: 'Para factura el pedido necesita el RUT del cliente' });
    registrarVentaPedido(o, Number(d.docTipo), d.folio, req.user.username);
    aviso = 'Venta registrada en el control de ventas.';
    const gcs = emitirGiftcards(o);
    if (gcs) aviso += ` ${gcs} gift card(s) emitidas: compártelas desde la pestaña Gift cards.`;
  }
  if (d.estado === 'cancelado' && o.movId) aviso = 'Este pedido ya tenía una venta registrada: revísala en Ventas.';
  o.estado = d.estado;
  o.historial.push({ estado: d.estado, at: new Date().toISOString(), por: req.user.username });
  audit(req.user, 'estado_pedido', `${o.numero} → ${d.estado}`);
  save();
  const { ipHash, ...rest } = o;
  res.json({ ...rest, aviso });
});

// Registra la venta de un pedido pagado en el control de ventas (una sola vez).
export function registrarVentaPedido(o, t, folio, usuario, medio) {
  const db = getDb();
  if (o.movId) return null;
  const cats = [...new Set(o.items.map((x) => x.categoria))];
  const total = o.total;
  const neto = t === 33 || t === 39 ? Math.round(total / 1.19) : total;
  const mov = {
    id: newId(), tipo: 'venta', fecha: new Date().toISOString().slice(0, 10), docTipo: t, folio: t ? folio : '', rut: t === 33 ? o.cliente.rut : '', rutKey: t === 33 ? o.cliente.rut.replace(/[.-]/g, '') : '',
    razonSocial: t === 33 ? o.cliente.nombre : '', categoria: cats.length === 1 ? cats[0] : 'Tienda online',
    detalle: `${o.suscripcion ? 'Suscripción' : 'Pedido tienda'} ${o.numero}: ${o.items.map((x) => `${x.qty} × ${x.nombre}`).join(', ')}`.slice(0, 500),
    neto, exento: 0, iva: t ? total - neto : 0, total, medioPago: medio || (o.pago === 'transferencia' ? 'transferencia' : 'otro'), estadoPago: 'pagado',
    origen: o.suscripcion ? 'suscripcion' : 'tienda', pedido: o.numero, createdBy: usuario, createdAt: new Date().toISOString(),
  };
  db.movs.push(mov);
  o.movId = mov.id;
  return mov;
}

function emitirGiftcards(o) {
  const db = getDb();
  if (!o.giftcard || (o.giftcards && o.giftcards.length)) return 0;
  o.giftcards = [];
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const cod = () => Array.from(crypto.randomBytes(8), (b) => abc[b % abc.length]).join('').replace(/(.{4})(.{4})/, '$1-$2');
  for (const it of o.items.filter((x) => x.tipo === 'giftcard')) {
    for (let k = 0; k < it.qty; k++) {
      let c; do { c = 'GC-' + cod(); } while (db.giftcards.some((g) => g.codigo === c));
      db.giftcards.push({ codigo: c, pedido: o.numero, producto: it.nombre.replace(/^Gift card /, ''), valor: it.precio, para: o.giftcard.para, de: o.giftcard.de, mensaje: o.giftcard.mensaje, estado: 'activa', emitida: new Date().toISOString() });
      o.giftcards.push(c);
    }
  }
  return o.giftcards.length;
}

// Gift cards emitidas (se ven y canjean desde el sistema; la tarjeta se comparte con su enlace)
adminTienda.get('/giftcards', requireAuth(), (_req, res) => res.json([...getDb().giftcards].reverse()));
adminTienda.put('/giftcards/:codigo', requireAuth(), (req, res) => {
  const d = parse(z.object({ estado: z.enum(['activa', 'canjeada', 'anulada']) }), req.body, res);
  if (!d) return;
  const g = getDb().giftcards.find((x) => x.codigo === req.params.codigo);
  if (!g) return res.status(404).json({ error: 'No encontrada.' });
  if (d.estado === 'activa' && g.estado !== 'activa' && req.user.role !== 'admin') return res.status(403).json({ error: 'Solo un administrador puede reactivar una gift card canjeada o anulada.' });
  g.estado = d.estado;
  if (d.estado === 'canjeada') { g.canjeada = new Date().toISOString(); g.canjeadaPor = req.user.username; }
  audit(req.user, 'giftcard', `${g.codigo} → ${d.estado}`);
  save();
  res.json(g);
});

adminTienda.get('/settings', requireAuth('admin', 'contador'), (_req, res) => res.json(getDb().meta.tienda));
adminTienda.put('/settings', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({
    banco: z.string().trim().max(60), tipoCuenta: z.string().trim().max(40), numeroCuenta: z.string().trim().max(40),
    titular: z.string().trim().max(80), rut: z.string().trim().max(15), correo: z.union([z.literal(''), z.email().max(120)]),
    notaDespacho: z.string().trim().max(300),
  }), req.body, res);
  if (!d) return;
  if (d.rut && !validRut(d.rut)) return res.status(400).json({ error: 'RUT inválido' });
  if (d.rut) d.rut = fmtRut(d.rut);
  getDb().meta.tienda = d;
  audit(req.user, 'datos_pago_tienda');
  save();
  res.json(d);
});
