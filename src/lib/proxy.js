// Verificación del proxy de Netlify. Con NETLIFY_SIGN_SECRET definido, Netlify firma cada petición que reenvía
// (cabecera X-Nf-Sign: JWT HS256 con iss "netlify") y el backend rechaza lo que no venga firmado. Así:
//  - nadie puede saltarse los límites de intentos falseando X-Forwarded-For al entrar directo a Railway;
//  - la IP del visitante se toma de X-Nf-Client-Connection-Ip, que solo es confiable si la firma es válida.
// /api/health queda libre para el chequeo de salud de Railway.
import crypto from 'node:crypto';

const b64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function verificarJwt(token, secreto) {
  const partes = String(token || '').split('.');
  if (partes.length !== 3) return null;
  let head, pay;
  try { head = JSON.parse(b64(partes[0]).toString('utf8')); pay = JSON.parse(b64(partes[1]).toString('utf8')); } catch { return null; }
  if (head.alg !== 'HS256') return null;
  const firma = crypto.createHmac('sha256', secreto).update(`${partes[0]}.${partes[1]}`).digest();
  const dada = b64(partes[2]);
  if (dada.length !== firma.length || !crypto.timingSafeEqual(dada, firma)) return null;
  if (pay.iss !== 'netlify') return null;
  if (typeof pay.exp === 'number' && pay.exp * 1000 < Date.now() - 60_000) return null;
  return pay;
}

export function firmaNetlify(req, res, next) {
  const secreto = process.env.NETLIFY_SIGN_SECRET || '';
  if (!secreto) return next();
  if (req.path === '/api/health') return next();
  if (!verificarJwt(req.get('x-nf-sign'), secreto)) return res.status(403).json({ error: 'Acceso directo no permitido.' });
  const ip = String(req.get('x-nf-client-connection-ip') || '').trim();
  if (ip && /^[0-9a-f.:]{3,45}$/i.test(ip)) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
  next();
}
