// Lector del archivo de detalle del Registro de Compras y Ventas (RCV) que se descarga desde sii.cl.
// Reconoce las columnas por nombre (no por posición), así tolera cambios de orden o columnas extra.
import { fmtRut, cleanRut } from './validate.js';

const norm = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

function num(v) {
  const s = String(v ?? '').trim().replace(/\$/g, '');
  if (!s) return 0;
  const n = s.includes(',') ? Number(s.replace(/\./g, '').replace(',', '.')) : Number(s.replace(/\.(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function fecha(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

function splitLine(line, sep) {
  const out = []; let cur = ''; let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === sep && !q) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

export function parseRcv(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('El archivo no tiene filas de documentos.');
  const sep = (lines[0].match(/;/g) || []).length >= (lines[0].match(/,/g) || []).length ? ';' : ',';
  const head = splitLine(lines[0], sep).map(norm);
  const idx = (...names) => {
    for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; }
    for (const n of names) { const i = head.findIndex((h) => h.startsWith(n)); if (i >= 0) return i; }
    return -1;
  };
  const tipo = head.includes('rutproveedor') ? 'compra' : head.includes('rutcliente') ? 'venta' : null;
  const I = {
    docTipo: idx('tipodoc', 'tipodocumento'),
    rut: idx('rutproveedor', 'rutcliente', 'rut'),
    razon: idx('razonsocial'),
    folio: idx('folio'),
    fecha: idx('fechadocto', 'fechadocumento', 'fechaemision', 'fecha'),
    exento: idx('montoexento'),
    neto: idx('montoneto'),
    iva: idx('montoivarecuperable', 'montoiva'),
    total: idx('montototal'),
  };
  const faltan = ['docTipo', 'rut', 'folio', 'fecha', 'total'].filter((k) => I[k] < 0);
  if (faltan.length) throw new Error(`No se reconocen columnas del RCV: ${faltan.join(', ')}. Usa el archivo "detalle" descargado desde el Registro de Compras y Ventas del SII.`);

  const rows = [];
  for (const line of lines.slice(1)) {
    const c = splitLine(line, sep);
    const folio = String(c[I.folio] || '').replace(/\D/g, '');
    const docTipo = Number(String(c[I.docTipo] || '').replace(/\D/g, ''));
    if (!folio || !docTipo) continue;
    rows.push({
      docTipo,
      folio,
      rut: fmtRut(c[I.rut]),
      rutKey: cleanRut(c[I.rut]),
      razonSocial: I.razon >= 0 ? String(c[I.razon] || '').slice(0, 120) : '',
      fecha: fecha(c[I.fecha]),
      exento: I.exento >= 0 ? num(c[I.exento]) : 0,
      neto: I.neto >= 0 ? num(c[I.neto]) : 0,
      iva: I.iva >= 0 ? num(c[I.iva]) : 0,
      total: num(c[I.total]),
    });
  }
  if (!rows.length) throw new Error('No se encontraron documentos válidos en el archivo.');
  return { tipo, rows };
}

// Llave para cruzar un documento del sistema con uno del SII.
export const docKey = (tipo, docTipo, folio, rut) => `${tipo}|${Number(docTipo)}|${String(folio).replace(/^0+/, '')}|${cleanRut(rut)}`;
