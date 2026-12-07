import crypto from 'node:crypto';
import { getDb } from './store.js';

const sessions = new Map(); // sid -> { userId, last }
const fails = new Map();    // usuario -> { n, until }
const idleMs = () => (Number(process.env.SESSION_IDLE_MIN) || 30) * 60_000;

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}

export function verifyPassword(pw, stored) {
  const [alg, s, h] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !s || !h) return false;
  const calc = crypto.scryptSync(String(pw), Buffer.from(s, 'hex'), 64);
  const hb = Buffer.from(h, 'hex');
  return hb.length === calc.length && crypto.timingSafeEqual(hb, calc);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(value, maxAge) {
  return `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${process.env.HTTPS === '1' ? '; Secure' : ''}`;
}

export function sessionMiddleware(req, _res, next) {
  const sid = parseCookies(req.headers.cookie).sid;
  const s = sid && sessions.get(sid);
  if (s) {
    if (Date.now() - s.last > idleMs()) sessions.delete(sid);
    else {
      const u = getDb().users.find((x) => x.id === s.userId && x.active !== false);
      if (u) { s.last = Date.now(); req.user = u; req.sid = sid; req.rapido = !!s.rapido && process.env.DEMO_ACCESO === '1'; } else sessions.delete(sid);
    }
  }
  next();
}

export function createSession(res, user, rapido = false) {
  const sid = crypto.randomBytes(32).toString('base64url');
  sessions.set(sid, { userId: user.id, last: Date.now(), rapido });
  res.setHeader('Set-Cookie', cookie(sid, 12 * 3600));
}

export function destroySession(req, res) {
  if (req.sid) sessions.delete(req.sid);
  res.setHeader('Set-Cookie', cookie('', 0));
}

export function destroyUserSessions(userId, exceptSid) {
  for (const [sid, s] of sessions) if (s.userId === userId && sid !== exceptSid) sessions.delete(sid);
}

// Anti-CSRF: toda petición que modifica datos debe traer este header (un formulario externo no puede ponerlo).
export function csrfGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.get('X-Requested-With') !== 'fetch') return res.status(403).json({ error: 'Solicitud rechazada (CSRF).' });
  next();
}

export const requireAuth = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Sesión no válida o expirada.' });
  if (req.user.mustChange && !req.rapido) return res.status(403).json({ error: 'Debes cambiar tu clave antes de continuar.', mustChange: true });
  if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: 'No tienes permiso para esta acción.' });
  next();
};

export function isLocked(username) {
  const f = fails.get(username);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0;
}
export function registerFail(username) {
  const f = fails.get(username) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 5) { f.until = Date.now() + 15 * 60_000; f.n = 0; }
  fails.set(username, f);
}
export const clearFails = (username) => fails.delete(username);

export const publicUser = (u, rapido = false) => ({ id: u.id, username: u.username, name: u.name, role: u.role, sinSii: !!u.sinSii, mustChange: !!u.mustChange && !rapido });

export function passwordIssue(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'La clave debe tener al menos 10 caracteres.';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'La clave debe combinar letras y números.';
  return null;
}
