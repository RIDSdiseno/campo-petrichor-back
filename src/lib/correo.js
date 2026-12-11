// Envío de correos por SMTP (recordatorios de cobranza y documentos de facturación).
// Se activa con SMTP_HOST y SMTP_FROM. En pruebas, SMTP_HOST=log no envía: guarda los correos en memoria.
import nodemailer from 'nodemailer';

let transporte = null;
let firmaCfg = '';
const enviadosPrueba = [];

const cfg = () => ({
  host: (process.env.SMTP_HOST || '').trim(),
  port: Number(process.env.SMTP_PORT) || 587,
  secure: process.env.SMTP_SECURE === '1' || Number(process.env.SMTP_PORT) === 465,
  user: (process.env.SMTP_USER || '').trim(),
  pass: process.env.SMTP_PASS || '',
  from: (process.env.SMTP_FROM || '').trim(),
  replyTo: (process.env.SMTP_REPLY_TO || '').trim(),
});

export const correoActivo = () => { const c = cfg(); return Boolean(c.host && c.from); };
export const modoPrueba = () => cfg().host === 'log';
export const remitente = () => cfg().from;
export const correosDePrueba = () => enviadosPrueba;

function getTransporte() {
  const c = cfg();
  const firma = JSON.stringify([c.host, c.port, c.secure, c.user, c.pass]);
  if (transporte && firma === firmaCfg) return transporte;
  firmaCfg = firma;
  transporte = nodemailer.createTransport({
    host: c.host, port: c.port, secure: c.secure,
    auth: c.user ? { user: c.user, pass: c.pass } : undefined,
    requireTLS: !c.secure, // STARTTLS obligatorio en 587: nunca enviar la clave ni los datos en texto plano
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: 20_000, greetingTimeout: 20_000, socketTimeout: 60_000,
  });
  return transporte;
}

// Escapa texto para insertarlo en HTML (los datos vienen de clientes y documentos).
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const sinSaltos = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
const correoValido = (s) => /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(s) && s.length <= 254;

// Envía un correo de texto (y su versión HTML simple). Devuelve { id } o lanza un error legible.
export async function enviarCorreo({ para, asunto, texto, html, cc }) {
  if (!correoActivo()) throw new Error('El correo no está configurado (faltan SMTP_HOST y SMTP_FROM en el servidor).');
  const to = String(para || '').trim();
  if (!correoValido(to)) throw new Error('El correo del destinatario no es válido.');
  const copia = String(cc || '').trim();
  const msg = {
    from: cfg().from, to, subject: sinSaltos(asunto).slice(0, 200), text: texto,
    html: html || `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;white-space:pre-wrap">${esc(texto)}</div>`,
    ...(copia && correoValido(copia) ? { cc: copia } : {}),
    ...(cfg().replyTo && correoValido(cfg().replyTo) ? { replyTo: cfg().replyTo } : {}),
  };
  if (modoPrueba()) { enviadosPrueba.push(msg); return { id: `prueba-${enviadosPrueba.length}` }; }
  try {
    const r = await getTransporte().sendMail(msg);
    return { id: r.messageId };
  } catch (e) {
    // No se devuelve el detalle del servidor SMTP (puede incluir usuario o rutas internas).
    console.error('[correo] Error al enviar:', e.code || '', e.responseCode || '', e.message);
    throw new Error(e.code === 'EAUTH' ? 'El servidor de correo rechazó el usuario o la clave SMTP.' : 'No se pudo enviar el correo. Revisa la configuración SMTP.');
  }
}
