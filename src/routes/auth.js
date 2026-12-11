import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { getDb, save, audit } from '../lib/store.js';
import { HASH_SENUELO, verifyPassword, hashPassword, createSession, destroySession, destroyUserSessions, isLocked, registerFail, clearFails, publicUser, passwordIssue } from '../lib/auth.js';
import { parse } from '../lib/validate.js';
import { DEMO } from '../seed.js';

const r = Router();
const loginLimit = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Demasiados intentos. Espera unos minutos.' } });

r.post('/login', loginLimit, (req, res) => {
  const d = parse(z.object({ username: z.string().trim().toLowerCase().min(1).max(40), password: z.string().min(1).max(200) }), req.body, res);
  if (!d) return;
  const mins = isLocked(d.username, req.ip);
  if (mins) return res.status(429).json({ error: `Usuario bloqueado temporalmente. Intenta en ${mins} min.` });
  const u = getDb().users.find((x) => x.username === d.username && x.active !== false);
  const claveOk = verifyPassword(d.password, u ? u.pass : HASH_SENUELO);
  if (!u || !claveOk) {
    registerFail(d.username, req.ip);
    audit({ username: d.username }, 'login_fallido');
    save();
    return res.status(401).json({ error: 'Usuario o clave incorrectos.' });
  }
  clearFails(d.username, req.ip);
  createSession(res, u, false, req.sid);
  u.lastLogin = new Date().toISOString();
  audit(u, 'login');
  save();
  res.json({ user: publicUser(u) });
});

// Ingreso rápido sin clave (solo con DEMO_ACCESO=1 y desde este equipo o la red local).
const ipLocal = (ip = '') => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\.)/.test(ip);
r.post('/demo-login', loginLimit, (req, res) => {
  if (process.env.DEMO_ACCESO !== '1') return res.status(404).json({ error: 'No disponible.' });
  if (!ipLocal(req.socket.remoteAddress)) return res.status(403).json({ error: 'El ingreso rápido solo funciona desde la red local.' });
  const d = parse(z.object({ cuenta: z.literal('demo') }), req.body, res);
  if (!d) return;
  const u = getDb().users.find((x) => x.username === d.cuenta && x.active !== false);
  if (!u) return res.status(404).json({ error: 'Usuario no encontrado.' });
  createSession(res, u, true, req.sid);
  u.lastLogin = new Date().toISOString();
  audit(u, 'login_rapido_pruebas');
  save();
  res.json({ user: publicUser(u, true) });
});

// Datos del acceso de prueba (solo si DEMO_ACCESO=1).
r.get('/demo', (_req, res) => {
  res.json(process.env.DEMO_ACCESO === '1' ? { activo: true, ...DEMO } : { activo: false });
});

r.post('/logout', (req, res) => {
  if (req.user) { audit(req.user, 'logout'); save(); }
  destroySession(req, res);
  res.json({ ok: true });
});

r.get('/me', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Sin sesión.' });
  res.json({ user: publicUser(req.user, req.rapido) });
});

const claveLimit = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Demasiados intentos. Espera unos minutos.' } });
r.post('/password', claveLimit, (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Sin sesión.' });
  const d = parse(z.object({ actual: z.string().min(1).max(200), nueva: z.string().max(200) }), req.body, res);
  if (!d) return;
  if (!verifyPassword(d.actual, req.user.pass)) return res.status(400).json({ error: 'La clave actual no es correcta.' });
  const issue = passwordIssue(d.nueva);
  if (issue) return res.status(400).json({ error: issue });
  if (d.nueva === d.actual) return res.status(400).json({ error: 'La nueva clave debe ser distinta.' });
  req.user.pass = hashPassword(d.nueva);
  req.user.mustChange = false;
  destroyUserSessions(req.user.id, req.sid);
  audit(req.user, 'cambio_clave');
  save();
  res.json({ user: publicUser(req.user) });
});

export default r;
