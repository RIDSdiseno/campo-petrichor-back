import { Router } from 'express';
import { getDb } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { signo } from '../lib/validate.js';

const r = Router();

r.get('/', requireAuth('admin', 'contador'), (req, res) => {
  const anio = /^\d{4}$/.test(req.query.anio || '') ? req.query.anio : String(new Date().getFullYear());
  const db = getDb();
  const meses = Array.from({ length: 12 }, (_, i) => ({ mes: i + 1, ventas: 0, compras: 0, netoVentas: 0, netoCompras: 0, ivaDebito: 0, ivaCredito: 0 }));
  const categorias = Object.create(null);
  let pendCobrar = 0, pendPagar = 0;
  for (const m of db.movs) {
    const s = signo(m.docTipo);
    if (m.estadoPago === 'pendiente') { if (m.tipo === 'venta') pendCobrar += s * m.total; else pendPagar += s * m.total; }
    if (!m.fecha.startsWith(anio)) continue;
    const x = meses[Number(m.fecha.slice(5, 7)) - 1];
    if (m.tipo === 'venta') {
      x.ventas += s * m.total; x.netoVentas += s * (m.neto + m.exento); x.ivaDebito += s * m.iva;
      categorias[m.categoria] = (categorias[m.categoria] || 0) + s * m.total;
    } else {
      x.compras += s * m.total; x.netoCompras += s * (m.neto + m.exento); x.ivaCredito += s * m.iva;
    }
  }
  const anios = [...new Set(db.movs.map((m) => m.fecha.slice(0, 4)))].sort().reverse();
  res.json({
    anio, anios: anios.length ? anios : [anio], meses,
    categorias: Object.entries(categorias).map(([nombre, total]) => ({ nombre, total })).sort((a, b) => b.total - a.total),
    pendCobrar, pendPagar,
    solicitudesNuevas: db.contacts.filter((c) => c.estado === 'nuevo').length,
  });
});

export default r;
