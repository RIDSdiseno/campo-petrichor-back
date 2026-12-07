// Inventario de la cosecha y recetas de canastas/cajas. El stock se descuenta al recibir un pedido y vuelve si se cancela.
import { Router } from 'express';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse } from '../lib/validate.js';

const r = Router();
const UNIDADES = ['kg', 'g', 'unidad', 'atado', 'botella', 'bandeja'];
const CATS = ['Hortalizas', 'Hojas', 'Frutas', 'Hierbas', 'Vino', 'Otros'];

// Canastas posibles con el stock actual según la receta (null = sin receta, no limita).
export function disponiblesPorReceta(p) {
  if (!p.receta || !p.receta.length) return null;
  const items = getDb().items || [];
  let min = Infinity;
  for (const x of p.receta) {
    const it = items.find((i) => i.id === x.itemId && i.activo !== false);
    if (!it || x.cantidad <= 0) return 0;
    min = Math.min(min, Math.floor((it.disponible + 1e-9) / x.cantidad));
  }
  return min === Infinity ? null : Math.max(0, min);
}

export function contenidoReceta(p) {
  if (!p.receta || !p.receta.length) return [];
  const items = getDb().items || [];
  return p.receta.map((x) => { const it = items.find((i) => i.id === x.itemId); return it ? { nombre: it.nombre, cantidad: x.cantidad, unidad: it.unidad } : null; }).filter(Boolean);
}

// Mueve el stock de un pedido: signo -1 descuenta (pedido), +1 devuelve (cancelación).
export function moverStockPedido(order, signo, por) {
  const db = getDb();
  for (const it of order.items) {
    const p = db.products.find((x) => x.id === it.productId);
    if (!p?.receta?.length) continue;
    for (const x of p.receta) {
      const item = db.items.find((i) => i.id === x.itemId);
      if (!item) continue;
      const cant = x.cantidad * it.qty;
      item.disponible = Math.round((item.disponible + signo * cant) * 1000) / 1000;
      db.stockMovs.push({ id: newId(), itemId: item.id, item: item.nombre, tipo: signo < 0 ? 'pedido' : 'devolucion', cantidad: signo * cant, ref: order.numero, por, at: new Date().toISOString() });
    }
  }
}

export function seedInventario() {
  const db = getDb();
  if (!db.items) db.items = [];
  if (!db.stockMovs) db.stockMovs = [];
  if (db.items.length) return;
  const demo = process.env.SEED_DEMO === '1';
  // Composición de la canasta publicada en el flyer "Tierra & Viña" de @campopetrichor.
  const base = [
    ['Papas nativas', 'Hortalizas', 'kg', 1], ['Manzanas', 'Frutas', 'kg', 0.5], ['Naranjas', 'Frutas', 'kg', 0.5], ['Limones', 'Frutas', 'kg', 0.5],
    ['Kiwi', 'Frutas', 'kg', 0.5], ['Mizuna baby', 'Hojas', 'bandeja', 1], ['Espinaca baby', 'Hojas', 'bandeja', 1], ['Rúcula baby', 'Hojas', 'bandeja', 1],
    ['Betarragas de temporada', 'Hortalizas', 'atado', 1], ['Lechuga', 'Hojas', 'unidad', 1], ['Rabanitos', 'Hortalizas', 'atado', 1], ['Cilantro', 'Hierbas', 'atado', 1],
    ['Cebollín', 'Hortalizas', 'unidad', 4], ['Hierbas frescas (menta y cedrón)', 'Hierbas', 'atado', 1], ['Perejil', 'Hierbas', 'atado', 1],
  ];
  const receta = [];
  for (const [nombre, categoria, unidad, cant] of base) {
    const it = { id: newId(), nombre, categoria, unidad, disponible: demo ? cant * 12 : 0, minimo: cant * 3, activo: true, demo, createdAt: new Date().toISOString() };
    db.items.push(it);
    receta.push({ itemId: it.id, cantidad: cant });
  }
  const v24 = { id: newId(), nombre: 'Cabernet Sauvignon Gran Reserva 2024', categoria: 'Vino', unidad: 'botella', disponible: demo ? 24 : 0, minimo: 6, activo: true, demo, createdAt: new Date().toISOString() };
  const v25 = { ...v24, id: newId(), nombre: 'Cabernet Sauvignon Gran Reserva 2025', disponible: demo ? 48 : 0 };
  db.items.push(v24, v25);
  const set = (slug, rec) => { const p = db.products.find((x) => x.slug === slug); if (p && !p.receta) p.receta = rec; };
  set('canasta-tierra-vina', receta);
  set('canasta-tierra-vina-cabernet', [...receta, { itemId: v25.id, cantidad: 1 }]);
  set('caja-cabernet-6', [{ itemId: v24.id, cantidad: 2 }, { itemId: v25.id, cantidad: 4 }]);
  set('cabernet-gran-reserva-2024', [{ itemId: v24.id, cantidad: 1 }]);
  set('cabernet-gran-reserva-2025', [{ itemId: v25.id, cantidad: 1 }]);
  console.log(`[inicio] Inventario: ${db.items.length} productos de cosecha y vino${demo ? ' con cantidades de ejemplo' : ''}.`);
  save();
}

// ---------- Administración
r.use(requireAuth('admin', 'contador'));

r.get('/', (_req, res) => {
  const db = getDb();
  res.json({
    items: [...db.items].sort((a, b) => a.categoria.localeCompare(b.categoria) || a.nombre.localeCompare(b.nombre)),
    productos: db.products.filter((p) => p.tipo !== 'giftcard').map((p) => ({ id: p.id, nombre: p.nombre, activo: p.activo, receta: p.receta || [], disponibles: disponiblesPorReceta(p) })),
    unidades: UNIDADES, categorias: CATS,
  });
});

const itemSchema = z.object({
  nombre: z.string().trim().min(2).max(80), categoria: z.enum(CATS), unidad: z.enum(UNIDADES),
  minimo: z.coerce.number().min(0).max(1e6), activo: z.boolean().optional().default(true),
  disponible: z.coerce.number().min(0).max(1e6).optional(),
});

r.post('/items', (req, res) => {
  const d = parse(itemSchema, req.body, res);
  if (!d) return;
  const it = { id: newId(), ...d, disponible: d.disponible || 0, createdAt: new Date().toISOString() };
  getDb().items.push(it);
  if (it.disponible) getDb().stockMovs.push({ id: newId(), itemId: it.id, item: it.nombre, tipo: 'entrada', cantidad: it.disponible, ref: 'Stock inicial', por: req.user.username, at: new Date().toISOString() });
  audit(req.user, 'crear_item_stock', it.nombre);
  save();
  res.status(201).json(it);
});

r.put('/items/:id', (req, res) => {
  const it = getDb().items.find((x) => x.id === req.params.id);
  if (!it) return res.status(404).json({ error: 'No encontrado.' });
  const d = parse(itemSchema.omit({ disponible: true }), req.body, res);
  if (!d) return;
  Object.assign(it, d, { demo: false });
  audit(req.user, 'editar_item_stock', it.nombre);
  save();
  res.json(it);
});

r.post('/movimientos', (req, res) => {
  const d = parse(z.object({ itemId: z.string().max(60), tipo: z.enum(['entrada', 'salida', 'merma', 'ajuste']), cantidad: z.coerce.number().min(0).max(1e6), nota: z.string().trim().max(200).optional().default('') }), req.body, res);
  if (!d) return;
  const it = getDb().items.find((x) => x.id === d.itemId);
  if (!it) return res.status(404).json({ error: 'Producto de stock no encontrado.' });
  let delta = d.tipo === 'entrada' ? d.cantidad : d.tipo === 'ajuste' ? d.cantidad - it.disponible : -d.cantidad;
  if (it.disponible + delta < 0) return res.status(400).json({ error: `Solo hay ${it.disponible} ${it.unidad} disponibles.` });
  it.disponible = Math.round((it.disponible + delta) * 1000) / 1000;
  it.demo = false;
  getDb().stockMovs.push({ id: newId(), itemId: it.id, item: it.nombre, tipo: d.tipo, cantidad: Math.round(delta * 1000) / 1000, ref: d.nota, por: req.user.username, at: new Date().toISOString() });
  audit(req.user, `stock_${d.tipo}`, `${it.nombre} ${delta}`);
  save();
  res.status(201).json(it);
});

r.get('/movimientos', (_req, res) => res.json(getDb().stockMovs.slice(-500).reverse()));

r.put('/recetas/:productId', (req, res) => {
  const p = getDb().products.find((x) => x.id === req.params.productId);
  if (!p) return res.status(404).json({ error: 'Producto no encontrado.' });
  const d = parse(z.object({ receta: z.array(z.object({ itemId: z.string().max(60), cantidad: z.coerce.number().positive().max(1000) })).max(40) }), req.body, res);
  if (!d) return;
  const ids = new Set(getDb().items.map((i) => i.id));
  if (d.receta.some((x) => !ids.has(x.itemId))) return res.status(400).json({ error: 'La receta incluye un producto de stock que no existe.' });
  p.receta = d.receta;
  audit(req.user, 'editar_receta', `${p.nombre}: ${d.receta.length} ingredientes`);
  save();
  res.json({ id: p.id, receta: p.receta, disponibles: disponiblesPorReceta(p) });
});

export default r;
