import { Router } from 'express';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth, hashPassword, publicUser, passwordIssue, destroyUserSessions } from '../lib/auth.js';
import { parse } from '../lib/validate.js';
import { limpiarDemo } from '../seed.js';

const r = Router();
const ROLES = ['admin', 'contador', 'vendedor'];

// ---- Usuarios (solo admin)
r.get('/users', requireAuth('admin'), (_req, res) => {
  res.json(getDb().users.map((u) => ({ ...publicUser(u), active: u.active !== false, lastLogin: u.lastLogin || null })));
});

r.post('/users', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({ username: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,30}$/, { error: 'Usuario: 3 a 30 caracteres (letras, números, punto, guion)' }), name: z.string().trim().min(2).max(80), role: z.enum(ROLES), password: z.string().max(200) }), req.body, res);
  if (!d) return;
  const issue = passwordIssue(d.password);
  if (issue) return res.status(400).json({ error: issue });
  const db = getDb();
  if (db.users.some((u) => u.username === d.username)) return res.status(409).json({ error: 'Ese usuario ya existe.' });
  const u = { id: newId(), username: d.username, name: d.name, role: d.role, pass: hashPassword(d.password), mustChange: true, active: true, createdAt: new Date().toISOString() };
  db.users.push(u);
  audit(req.user, 'crear_usuario', `${d.username} (${d.role})`);
  save();
  res.status(201).json(publicUser(u));
});

r.put('/users/:id', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({ name: z.string().trim().min(2).max(80), role: z.enum(ROLES), active: z.boolean(), sinSii: z.boolean().optional(), password: z.string().max(200).optional().default('') }), req.body, res);
  if (!d) return;
  const u = getDb().users.find((x) => x.id === req.params.id);
  if (!u) return res.status(404).json({ error: 'No encontrado.' });
  if (u.id === req.user.id && (!d.active || d.role !== 'admin')) return res.status(400).json({ error: 'No puedes quitarte el rol de administrador ni desactivarte.' });
  if (d.password) {
    const issue = passwordIssue(d.password);
    if (issue) return res.status(400).json({ error: issue });
    u.pass = hashPassword(d.password); u.mustChange = true;
  }
  // Un usuario bloqueado para el SII no puede quitarse el bloqueo a sí mismo.
  if (u.id === req.user.id && u.sinSii && d.sinSii === false) return res.status(400).json({ error: 'No puedes quitarte el bloqueo del SII: pídeselo a otro administrador.' });
  Object.assign(u, { name: d.name, role: d.role, active: d.active, ...(d.sinSii !== undefined ? { sinSii: d.sinSii } : {}) });
  if (!d.active || d.password) destroyUserSessions(u.id);
  audit(req.user, 'editar_usuario', `${u.username} rol=${d.role} activo=${d.active}${d.sinSii !== undefined ? ` sii=${d.sinSii ? 'bloqueado' : 'permitido'}` : ''}${d.password ? ' clave_restablecida' : ''}`);
  save();
  res.json(publicUser(u));
});

r.get('/audit', requireAuth('admin'), (_req, res) => {
  res.json(getDb().audit.slice(-400).reverse());
});

// ---- Solicitudes del sitio (reservas / contacto)
r.get('/contacts', requireAuth(), (req, res) => {
  audit(req.user, 'ver_solicitudes');
  save();
  res.json([...getDb().contacts].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ ipHash, ...c }) => c));
});

r.put('/contacts/:id', requireAuth(), (req, res) => {
  const d = parse(z.object({ estado: z.enum(['nuevo', 'contactado', 'reservado', 'cerrado']) }), req.body, res);
  if (!d) return;
  const c = getDb().contacts.find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'No encontrado.' });
  c.estado = d.estado;
  audit(req.user, 'estado_solicitud', `${c.nombre} → ${d.estado}`);
  save();
  res.json({ ok: true });
});

r.delete('/contacts/:id', requireAuth('admin'), (req, res) => {
  const db = getDb();
  const i = db.contacts.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'No encontrado.' });
  db.contacts.splice(i, 1);
  audit(req.user, 'eliminar_solicitud');
  save();
  res.json({ ok: true });
});

// ---- Solicitudes de derechos ARCO+ (solo admin)
r.get('/rights', requireAuth('admin'), (_req, res) => {
  res.json([...getDb().rights].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ ipHash, ...x }) => x));
});
r.put('/rights/:id', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({ estado: z.enum(['recibida', 'en_proceso', 'respondida', 'cerrado']) }), req.body, res);
  if (!d) return;
  const x = getDb().rights.find((y) => y.id === req.params.id);
  if (!x) return res.status(404).json({ error: 'No encontrado.' });
  x.estado = d.estado;
  audit(req.user, 'estado_derechos', `${x.ticket} → ${d.estado}`);
  save();
  res.json({ ok: true });
});

// ---- Borrar datos de ejemplo
r.post('/demo/clear', requireAuth('admin'), (req, res) => {
  const r = limpiarDemo(req.user.username);
  res.json({ borrados: r.movimientos, ...r });
});

// ---- Derechos de los titulares (Ley 19.628 mod. por Ley 21.719): buscar, exportar y suprimir datos de una persona
const norm = (v) => String(v || '').toLowerCase().replace(/[\s.()+-]/g, '');
function buscarTitular(q) {
  const db = getDb();
  const n = norm(q);
  const hit = (...vals) => vals.some((v) => v && norm(v).includes(n));
  const solicitudes = db.contacts.filter((c) => hit(c.nombre, c.telefono, c.correo));
  const pedidos = (db.orders || []).filter((o) => hit(o.cliente.nombre, o.cliente.telefono, o.cliente.correo, o.cliente.rut));
  const contactosCobranza = Object.entries(db.contactosFin || {}).filter(([k, c]) => hit(k, c.nombre, c.telefono, c.correo)).map(([rutKey, c]) => ({ rutKey, ...c }));
  const clientesFacturacion = Object.entries(db.clientesFact || {}).filter(([k, c]) => hit(k, c.razonSocial, c.telefono, c.correo, c.rut)).map(([rutKey, c]) => ({ rutKey, ...c }));
  const keys = new Set([...contactosCobranza.map((c) => c.rutKey), ...clientesFacturacion.map((c) => c.rutKey)]);
  const correosCobranza = (db.cobranzaEnvios || []).filter((e) => keys.has(e.rutKey) || hit(e.correo));
  const documentosFacturacion = (db.facturas || []).filter((x) => keys.has(x.cliente.rutKey) || hit(x.cliente.razonSocial, x.cliente.correo, x.cliente.telefono, x.cliente.rut))
    .map((x) => ({ id: x.id, numero: x.numero, estado: x.estado, documento: x.docTipo, folio: x.folio, fecha: x.fecha, total: x.total, cliente: x.cliente }));
  const gestiones = (db.gestiones || []).filter((g) => keys.has(g.rutKey));
  const derechos = db.rights.filter((x) => hit(x.nombre, x.correo));
  const ventas = db.movs.filter((m) => m.rutKey && (keys.has(m.rutKey) || hit(m.rut))).map((m) => ({ fecha: m.fecha, documento: m.docTipo, folio: m.folio, total: m.total }));
  // Suscripciones: nunca se exporta el token de la tarjeta ni el del enlace de gestión.
  const suscripciones = (db.suscripciones || []).filter((x) => hit(x.cliente.nombre, x.cliente.telefono, x.cliente.correo, x.cliente.rut))
    .map(({ tbkUser, gestionHash, gestionTemp, inscripcionToken, username, ipHash, ...x }) => x);
  return { solicitudes, pedidos, contactosCobranza, gestiones, derechos, ventas, suscripciones, clientesFacturacion, correosCobranza, documentosFacturacion };
}

r.get('/privacidad/buscar', requireAuth('admin'), (req, res) => {
  const q = String(req.query.q || '').trim();
  if (norm(q).length < 4) return res.status(400).json({ error: 'Escribe al menos 4 caracteres (correo, teléfono, nombre o RUT).' });
  const f = buscarTitular(q);
  audit(req.user, 'privacidad_busqueda', `${Object.values(f).reduce((a, x) => a + x.length, 0)} registros`);
  save();
  res.json({ q, resumen: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.length])), datos: f });
});

r.get('/privacidad/exportar', requireAuth('admin'), (req, res) => {
  const q = String(req.query.q || '').trim();
  if (norm(q).length < 4) return res.status(400).json({ error: 'Búsqueda demasiado corta.' });
  const f = buscarTitular(q);
  const limpio = { ...f, solicitudes: f.solicitudes.map(({ ipHash, ...x }) => x), pedidos: f.pedidos.map(({ ipHash, ...x }) => x), derechos: f.derechos.map(({ ipHash, ...x }) => x) };
  audit(req.user, 'privacidad_exportacion', q.slice(0, 3) + '…');
  save();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="datos-titular.json"');
  res.send(JSON.stringify({ responsable: 'Campo Petrichor', generado: new Date().toISOString(), datos: limpio }, null, 2));
});

// Supresión: borra lo que no tiene obligación legal de conservarse y anonimiza el contacto en pedidos ya facturados.
r.post('/privacidad/suprimir', requireAuth('admin'), (req, res) => {
  const d = parse(z.object({ q: z.string().trim().min(4).max(120), confirmar: z.literal(true) }), req.body, res);
  if (!d) return;
  const db = getDb();
  const f = buscarTitular(d.q);
  const ids = new Set(f.solicitudes.map((x) => x.id));
  db.contacts = db.contacts.filter((c) => !ids.has(c.id));
  for (const c of f.contactosCobranza) delete db.contactosFin[c.rutKey];
  for (const c of f.clientesFacturacion) delete db.clientesFact[c.rutKey];
  const eIds = new Set(f.correosCobranza.map((e) => e.id));
  db.cobranzaEnvios = (db.cobranzaEnvios || []).filter((e) => !eIds.has(e.id));
  // Facturación: los borradores se eliminan; en los emitidos o anulados se conservan los datos tributarios
  // (RUT, razón social, giro, dirección) por obligación legal y se borran el correo y el teléfono.
  const fIds = new Set(f.documentosFacturacion.map((x) => x.id));
  db.facturas = (db.facturas || []).filter((x) => !(fIds.has(x.id) && x.estado === 'borrador'));
  for (const x of db.facturas || []) if (fIds.has(x.id)) { x.cliente.correo = ''; x.cliente.telefono = ''; }
  const gIds = new Set(f.gestiones.map((g) => g.id));
  db.gestiones = (db.gestiones || []).filter((g) => !gIds.has(g.id));
  let anonimizados = 0, conservados = 0;
  for (const o of f.pedidos) {
    o.consentimiento = { ...o.consentimiento, marketing: false };
    if (o.giftcard) o.giftcard.mensaje = '';
    if (['entregado', 'cancelado'].includes(o.estado)) {
      const rut = o.movId ? o.cliente.rut : '';
      o.cliente = { nombre: 'Titular suprimido', telefono: '', correo: '', rut, direccion: '', comuna: o.cliente.comuna };
      anonimizados++;
    } else conservados++;
  }
  let susAnon = 0, susActivas = 0;
  for (const x of f.suscripciones) {
    const real = db.suscripciones.find((y) => y.id === x.id);
    if (real.estado === 'cancelada' || real.estado === 'pendiente-tarjeta') {
      real.estado = 'cancelada'; real.tbkUser = ''; real.gestionHash = ''; real.gestionTemp = ''; real.nota = '';
      real.cliente = { nombre: 'Titular suprimido', telefono: '', correo: '', rut: '', direccion: '', comuna: real.cliente.comuna };
      susAnon++;
    } else susActivas++;
  }
  audit(req.user, 'privacidad_supresion', `suscripciones anonimizadas ${susAnon}, activas ${susActivas}, solicitudes ${ids.size}, contactos ${f.contactosCobranza.length}, gestiones ${gIds.size}, pedidos anonimizados ${anonimizados}, en curso ${conservados}`);
  save();
  res.json({ solicitudesEliminadas: ids.size, contactosEliminados: f.contactosCobranza.length, gestionesEliminadas: gIds.size, pedidosAnonimizados: anonimizados, pedidosEnCurso: conservados, suscripcionesAnonimizadas: susAnon, suscripcionesActivas: susActivas, nota: susActivas ? 'Hay suscripciones activas o pausadas: cancélalas primero (se elimina la tarjeta en Transbank) y vuelve a suprimir. ' + 'Los documentos tributarios se conservan por obligación legal.' : 'Los documentos tributarios (ventas registradas) se conservan por obligación legal; el RUT asociado a facturas no se elimina.' });
});

export default r;
