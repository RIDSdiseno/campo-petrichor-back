import { z } from 'zod';

export const cleanRut = (rut) => String(rut || '').replace(/[.\-\s]/g, '').toUpperCase();

export function rutDv(body) {
  let s = 0, m = 2;
  for (let i = body.length - 1; i >= 0; i--) { s += Number(body[i]) * m; m = m === 7 ? 2 : m + 1; }
  const r = 11 - (s % 11);
  return r === 11 ? '0' : r === 10 ? 'K' : String(r);
}

export function validRut(rut) {
  const c = cleanRut(rut);
  if (!/^\d{7,8}[0-9K]$/.test(c)) return false;
  return rutDv(c.slice(0, -1)) === c.slice(-1);
}

export function fmtRut(rut) {
  const c = cleanRut(rut);
  if (c.length < 2 || c.length > 12) return c.slice(0, 20);
  return c.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + '-' + c.slice(-1);
}

// Número para WhatsApp (formato internacional sin +). Celulares chilenos: 9 dígitos → 56 9XXXXXXXX.
export function waNumero(tel) {
  const d = String(tel || '').replace(/\D/g, '').slice(0, 15);
  if (/^569\d{8}$/.test(d)) return d;
  if (/^9\d{8}$/.test(d)) return '56' + d;
  if (/^\d{8}$/.test(d)) return '569' + d;
  return d.length >= 10 ? d : '';
}

export const zFecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { error: 'Fecha inválida (AAAA-MM-DD)' });
export const zPeriodo = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, { error: 'Período inválido (AAAA-MM)' });

// Valida con zod; los campos no declarados se descartan. Responde 400 si falla.
export function parse(schema, data, res) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    res.status(400).json({ error: r.error.issues.map((i) => `${i.path.join('.') || 'dato'}: ${i.message}`).join(' · ') });
    return null;
  }
  return r.data;
}

// Tipos de documento tributario (códigos SII) + 0 para ventas/compras sin documento.
export const DOC_TIPOS = {
  0: 'Sin documento',
  33: 'Factura electrónica',
  34: 'Factura exenta',
  35: 'Boleta',
  38: 'Boleta exenta',
  39: 'Boleta electrónica',
  41: 'Boleta exenta',
  43: 'Liquidación factura',
  46: 'Factura de compra',
  48: 'Comprobante de pago electrónico',
  56: 'Nota de débito',
  61: 'Nota de crédito',
};
export const signo = (docTipo) => (Number(docTipo) === 61 ? -1 : 1);

// Cálculo de montos según el tipo de documento (IVA 19 %).
export function calcMontos(docTipo, { neto = 0, exento = 0, total = 0 }) {
  const t = Number(docTipo);
  if ([33, 46, 56, 61].includes(t)) {
    const iva = Math.round(neto * 0.19);
    return { neto, exento, iva, total: neto + iva + exento };
  }
  if ([34, 38, 41].includes(t)) return { neto: 0, exento: exento || total, iva: 0, total: exento || total };
  if ([35, 39, 48].includes(t)) {
    const n = Math.round(total / 1.19);
    return { neto: n, exento: 0, iva: total - n, total };
  }
  return { neto: total, exento: 0, iva: 0, total }; // sin documento
}
