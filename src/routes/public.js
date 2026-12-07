// Formularios del sitio público: reservas/contacto y solicitudes de derechos (Ley 19.628 mod. por Ley 21.719).
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';
import { z } from 'zod';
import { getDb, save, newId, hashIp, audit } from '../lib/store.js';
import { parse } from '../lib/validate.js';

const r = Router();
export const POLITICA_VERSION = '2026-12-05';
const limit = rateLimit({ windowMs: 10 * 60_000, limit: 6, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Demasiados envíos. Intenta más tarde.' } });

const contactoSchema = z.object({
  nombre: z.string().trim().min(2, { error: 'Ingresa tu nombre' }).max(80),
  telefono: z.string().trim().regex(/^[+\d\s()-]{8,20}$/, { error: 'Teléfono inválido' }),
  correo: z.union([z.literal(''), z.email({ error: 'Correo inválido' }).max(120)]).optional().default(''),
  interes: z.enum(['cosecha-y-vino', 'canasta', 'vino', 'colegio', 'otro']),
  personas: z.coerce.number().int().min(0).max(200).optional().default(0),
  fecha: z.union([z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional().default(''),
  mensaje: z.string().trim().max(1000).optional().default(''),
  consentimiento: z.literal(true, { error: 'Debes aceptar la política de privacidad' }),
  marketing: z.boolean().optional().default(false),
  web: z.string().optional().default(''), // campo trampa anti-spam
});

r.post('/contact', limit, (req, res) => {
  const d = parse(contactoSchema, req.body, res);
  if (!d) return;
  if (d.web) return res.status(201).json({ ok: true }); // bot: se responde igual, no se guarda
  const { web, consentimiento, ...datos } = d;
  getDb().contacts.push({
    id: newId(), ...datos, estado: 'nuevo', createdAt: new Date().toISOString(), ipHash: hashIp(req.ip),
    consentimiento: { fecha: new Date().toISOString(), politica: POLITICA_VERSION, marketing: d.marketing },
  });
  save();
  res.status(201).json({ ok: true });
});

const derechosSchema = z.object({
  tipo: z.enum(['acceso', 'rectificacion', 'supresion', 'oposicion', 'portabilidad', 'bloqueo']),
  nombre: z.string().trim().min(2).max(80),
  correo: z.email({ error: 'Correo inválido' }).max(120),
  detalle: z.string().trim().max(1500).optional().default(''),
  web: z.string().optional().default(''),
});

r.post('/rights', limit, (req, res) => {
  const d = parse(derechosSchema, req.body, res);
  if (!d) return;
  if (d.web) return res.status(201).json({ ticket: 'D-' + crypto.randomBytes(3).toString('hex').toUpperCase() });
  const ticket = 'D-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const { web, ...datos } = d;
  getDb().rights.push({ id: newId(), ticket, ...datos, estado: 'recibida', createdAt: new Date().toISOString(), ipHash: hashIp(req.ip) });
  audit(null, 'solicitud_derechos', `${ticket} ${d.tipo}`);
  save();
  res.status(201).json({ ticket });
});

export default r;
