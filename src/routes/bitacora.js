// Bitácora diaria del campo: qué se hizo cada día y quién estaba a cargo.
// Todo el equipo puede leer y escribir; editar o borrar lo ajeno es solo para administración y contabilidad.
// Se puede importar la hoja "BITACORA" del Cuaderno de Campo (el navegador lee el .xlsx y envía solo las filas).
import { Router } from 'express';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse } from '../lib/validate.js';

const r = Router();
r.use(requireAuth());

const lista = () => { const db = getDb(); if (!db.bitacora) db.bitacora = []; return db.bitacora; };
const fechaValida = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const clave = (e) => `${e.fecha}|${e.actividades.toLowerCase().replace(/\s+/g, ' ').trim()}`;
const puedeEditar = (user, e) => user.role === 'admin' || user.role === 'contador' || e.por === user.username;

const entrada = z.object({
  fecha: z.string().trim().refine(fechaValida, 'Fecha no válida (usa AAAA-MM-DD).'),
  encargado: z.string().trim().max(80).optional().default(''),
  actividades: z.string().trim().min(2, 'Escribe qué se hizo.').max(4000),
});

r.get('/', (req, res) => {
  const anio = /^\d{4}$/.test(req.query.anio || '') ? req.query.anio : '';
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  let items = lista();
  if (anio) items = items.filter((e) => e.fecha.startsWith(anio));
  if (q) items = items.filter((e) => `${e.encargado} ${e.actividades}`.toLowerCase().includes(q));
  items = [...items].sort((a, b) => b.fecha.localeCompare(a.fecha) || (b.createdAt || '').localeCompare(a.createdAt || ''));
  const anios = [...new Set(lista().map((e) => e.fecha.slice(0, 4)))].sort().reverse();
  const encargados = [...new Set(lista().map((e) => e.encargado).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es'));
  res.json({ items: items.slice(0, 3000).map((e) => ({ ...e, editable: puedeEditar(req.user, e) })), total: items.length, anios, encargados });
});

r.post('/', (req, res) => {
  const d = parse(entrada, req.body, res);
  if (!d) return;
  const e = { id: newId(), ...d, origen: 'manual', por: req.user.username, createdAt: new Date().toISOString() };
  lista().push(e);
  audit(req.user, 'bitacora_crear', e.fecha);
  save();
  res.status(201).json(e);
});

r.put('/:id', (req, res) => {
  const e = lista().find((x) => x.id === req.params.id);
  if (!e) return res.status(404).json({ error: 'Entrada no encontrada.' });
  if (!puedeEditar(req.user, e)) return res.status(403).json({ error: 'Solo puedes editar tus propias entradas.' });
  const d = parse(entrada, req.body, res);
  if (!d) return;
  Object.assign(e, d, { editadoPor: req.user.username, updatedAt: new Date().toISOString() });
  audit(req.user, 'bitacora_editar', e.fecha);
  save();
  res.json(e);
});

r.delete('/:id', (req, res) => {
  const l = lista();
  const i = l.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Entrada no encontrada.' });
  if (!puedeEditar(req.user, l[i])) return res.status(403).json({ error: 'Solo puedes borrar tus propias entradas.' });
  const [e] = l.splice(i, 1);
  audit(req.user, 'bitacora_borrar', `${e.fecha}: ${e.actividades.slice(0, 80)}`);
  save();
  res.json({ ok: true });
});

// Importación del cuaderno: filas ya leídas en el navegador. Las repetidas (misma fecha y mismo texto) se saltan,
// así que importar el mismo archivo dos veces no duplica nada.
r.post('/importar', requireAuth('admin', 'contador'), (req, res) => {
  const d = parse(z.object({ filas: z.array(z.object({ fecha: z.string(), encargado: z.string().optional(), actividades: z.string(), fila: z.number().int().optional() })).min(1).max(5000) }), req.body, res);
  if (!d) return;
  const l = lista();
  const vistas = new Set(l.map(clave));
  const ahora = new Date().toISOString();
  let nuevas = 0, repetidas = 0;
  const invalidas = [];
  for (const f of d.filas) {
    const ok = entrada.safeParse(f);
    if (!ok.success) { invalidas.push({ fila: f.fila ?? null, motivo: ok.error.issues[0]?.message || 'Fila no válida' }); continue; }
    const e = { id: newId(), ...ok.data, origen: 'cuaderno', por: req.user.username, createdAt: ahora };
    const k = clave(e);
    if (vistas.has(k)) { repetidas++; continue; }
    vistas.add(k);
    l.push(e);
    nuevas++;
  }
  audit(req.user, 'bitacora_importar', `${nuevas} nuevas, ${repetidas} repetidas, ${invalidas.length} no válidas`);
  save();
  res.json({ nuevas, repetidas, invalidas: invalidas.slice(0, 50) });
});

export default r;
