// Ventas y compras (movimientos). Roles: admin y contador todo; vendedor solo ve y registra ventas.
import { Router } from 'express';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse, zFecha, DOC_TIPOS, calcMontos, validRut, fmtRut, cleanRut, signo } from '../lib/validate.js';
import { docKey } from '../lib/rcv.js';

const r = Router();
const CON_RUT = [33, 34, 46, 56, 61];
const MEDIOS = ['efectivo', 'transferencia', 'debito', 'credito', 'otro'];

const movSchema = z.object({
  tipo: z.enum(['venta', 'compra']),
  fecha: zFecha,
  docTipo: z.coerce.number().int().refine((v) => DOC_TIPOS[v] !== undefined, { error: 'Tipo de documento no válido' }),
  folio: z.string().trim().max(20).optional().default(''),
  rut: z.string().trim().max(15).optional().default(''),
  razonSocial: z.string().trim().max(120).optional().default(''),
  categoria: z.string().trim().min(1).max(40).optional().default('General'),
  detalle: z.string().trim().max(500).optional().default(''),
  neto: z.coerce.number().int().min(0).max(1e11).optional().default(0),
  exento: z.coerce.number().int().min(0).max(1e11).optional().default(0),
  total: z.coerce.number().int().min(0).max(1e11).optional().default(0),
  medioPago: z.enum(MEDIOS).optional().default('transferencia'),
  estadoPago: z.enum(['pagado', 'pendiente']).optional().default('pagado'),
});

function filtrar(q, user) {
  let list = getDb().movs;
  const tipo = user.role === 'vendedor' ? 'venta' : q.tipo;
  if (tipo === 'venta' || tipo === 'compra') list = list.filter((m) => m.tipo === tipo);
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.desde || '')) list = list.filter((m) => m.fecha >= q.desde);
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.hasta || '')) list = list.filter((m) => m.fecha <= q.hasta);
  if (q.q) {
    const s = String(q.q).toLowerCase().slice(0, 60);
    list = list.filter((m) => [m.folio, m.rut, m.razonSocial, m.categoria, m.detalle].join(' ').toLowerCase().includes(s));
  }
  return [...list].sort((a, b) => (b.fecha + b.createdAt).localeCompare(a.fecha + a.createdAt));
}

function preparar(d, res, excludeId) {
  if (d.docTipo !== 0 && !/^\d{1,20}$/.test(d.folio)) { res.status(400).json({ error: 'folio: indica el número de folio del documento' }); return null; }
  if (d.rut) {
    if (!validRut(d.rut)) { res.status(400).json({ error: 'rut: RUT inválido' }); return null; }
    d.rut = fmtRut(d.rut);
  } else if (CON_RUT.includes(d.docTipo)) { res.status(400).json({ error: 'rut: este documento requiere RUT' }); return null; }
  Object.assign(d, calcMontos(d.docTipo, d));
  if (d.total <= 0) { res.status(400).json({ error: 'total: el monto debe ser mayor a 0' }); return null; }
  if (d.docTipo !== 0) {
    const k = docKey(d.tipo, d.docTipo, d.folio, d.rut);
    const dup = getDb().movs.find((m) => m.id !== excludeId && m.docTipo !== 0 && docKey(m.tipo, m.docTipo, m.folio, m.rut) === k);
    if (dup) { res.status(409).json({ error: 'Ese documento (tipo, folio y RUT) ya está registrado.' }); return null; }
  }
  return d;
}

r.get('/', requireAuth(), (req, res) => {
  const list = filtrar(req.query, req.user);
  const tot = list.reduce((a, m) => ({ neto: a.neto + signo(m.docTipo) * m.neto, iva: a.iva + signo(m.docTipo) * m.iva, total: a.total + signo(m.docTipo) * m.total }), { neto: 0, iva: 0, total: 0 });
  res.json({ items: list.slice(0, 2000), totales: tot, count: list.length });
});

r.get('/export', requireAuth('admin', 'contador'), (req, res) => {
  const list = filtrar(req.query, req.user);
  // Texto que empieza con = + - @ se antepone con ' para que Excel no lo ejecute como fórmula (los números van tal cual).
  const esc = (v) => { let s = String(v ?? ''); if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const head = ['Tipo', 'Fecha', 'Documento', 'Folio', 'RUT', 'Razón social', 'Categoría', 'Detalle', 'Neto', 'Exento', 'IVA', 'Total', 'Medio de pago', 'Estado', 'Origen'];
  const rows = list.map((m) => [m.tipo, m.fecha, DOC_TIPOS[m.docTipo], m.folio, m.rut, m.razonSocial, m.categoria, m.detalle, m.neto * signo(m.docTipo), m.exento * signo(m.docTipo), m.iva * signo(m.docTipo), m.total * signo(m.docTipo), m.medioPago, m.estadoPago, m.origen].map(esc).join(';'));
  audit(req.user, 'exportar_csv', `${list.length} movimientos ${req.query.tipo || 'todos'}`);
  save();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="movimientos.csv"');
  res.send('﻿' + [head.map(esc).join(';'), ...rows].join('\r\n'));
});

r.post('/', requireAuth(), (req, res) => {
  const d0 = parse(movSchema, req.body, res);
  if (!d0) return;
  if (req.user.role === 'vendedor' && d0.tipo !== 'venta') return res.status(403).json({ error: 'Tu perfil solo puede registrar ventas.' });
  const d = preparar(d0, res);
  if (!d) return;
  const mov = { id: newId(), ...d, rutKey: cleanRut(d.rut), origen: 'manual', createdBy: req.user.username, createdAt: new Date().toISOString() };
  getDb().movs.push(mov);
  audit(req.user, `crear_${d.tipo}`, `${DOC_TIPOS[d.docTipo]} ${d.folio} $${d.total}`);
  save();
  res.status(201).json(mov);
});

r.put('/:id', requireAuth('admin', 'contador'), (req, res) => {
  const mov = getDb().movs.find((m) => m.id === req.params.id);
  if (!mov) return res.status(404).json({ error: 'No encontrado.' });
  const d0 = parse(movSchema, req.body, res);
  if (!d0) return;
  const d = preparar(d0, res, mov.id);
  if (!d) return;
  Object.assign(mov, d, { rutKey: cleanRut(d.rut), updatedBy: req.user.username, updatedAt: new Date().toISOString(), demo: false });
  audit(req.user, `editar_${d.tipo}`, `${DOC_TIPOS[d.docTipo]} ${d.folio}`);
  save();
  res.json(mov);
});

r.delete('/:id', requireAuth('admin', 'contador'), (req, res) => {
  const db = getDb();
  const i = db.movs.findIndex((m) => m.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'No encontrado.' });
  const [m] = db.movs.splice(i, 1);
  audit(req.user, `eliminar_${m.tipo}`, `${DOC_TIPOS[m.docTipo]} ${m.folio} $${m.total}`);
  save();
  res.json({ ok: true });
});

export default r;
