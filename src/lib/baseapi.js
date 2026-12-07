// Cliente de BaseAPI (api.baseapi.cl), el mismo proveedor que usa la intranet de RIDS para leer el
// Registro de Compras y Ventas del SII. Se activa definiendo BASEAPI_KEY en .env.
// BaseAPI inicia sesión en el SII con el RUT y la clave tributaria guardados en la conexión.
import { fmtRut, cleanRut } from './validate.js';

const base = () => (process.env.BASEAPI_URL || 'https://api.baseapi.cl').replace(/\/+$/, '');
export const baseApiActiva = () => Boolean((process.env.BASEAPI_KEY || '').trim());
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const rutApi = (rut) => fmtRut(rut).replace(/\./g, '');

// POST con reintentos: ante 429 (demasiadas consultas) o errores 5xx espera y reintenta.
async function post(ruta, body, { intentos = 4, pausaBase = Number(process.env.BASEAPI_PAUSA_MS ?? 5000) } = {}) {
  let ultimo = '';
  for (let i = 0; i < intentos; i++) {
    let res;
    try {
      res = await fetch(base() + ruta, {
        method: 'POST',
        headers: { 'x-api-key': process.env.BASEAPI_KEY.trim(), 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
      });
    } catch (e) {
      ultimo = `no se pudo conectar con BaseAPI (${e.name === 'TimeoutError' ? 'tiempo agotado' : e.message})`;
      await espera(pausaBase * 2 ** i);
      continue;
    }
    const texto = await res.text();
    let json = null;
    try { json = JSON.parse(texto); } catch { /* respuesta no JSON */ }
    if (res.ok) return json ?? {};
    const msg = json?.message || json?.error || json?.detail || texto.slice(0, 200) || res.statusText;
    if (res.status === 429 || res.status >= 500) {
      ultimo = res.status === 429 ? 'el SII o BaseAPI está limitando las consultas (429)' : `BaseAPI respondió ${res.status}: ${msg}`;
      const ra = Number(res.headers.get('retry-after'));
      await espera(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) * 1000 : pausaBase * 2 ** i);
      continue;
    }
    if (res.status === 401 || res.status === 403) throw new Error(`BaseAPI rechazó la API key o el acceso (${res.status}): ${msg}`);
    throw new Error(`BaseAPI respondió ${res.status}: ${msg}`);
  }
  throw new Error(`${ultimo || 'BaseAPI no respondió'}. Se reintentó ${intentos} veces; prueba de nuevo más tarde.`);
}

// ---- Normalización (los nombres de campo varían; se aceptan los mismos alias que la intranet de RIDS).
const val = (o, keys) => { for (const k of keys) { const v = o?.[k]; if (v !== undefined && v !== null && String(v).trim() !== '') return v; } return ''; };
export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : 0;
  const s = String(v ?? '').trim();
  if (!s) return 0;
  const n = Number(s.replace(/\$/g, '').replace(/\./g, '').replace(/,/g, '.').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}
function fecha(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}
const payload = (json) => json?.data ?? json ?? {};

function listaDocs(json, tipo) {
  const p = payload(json);
  if (Array.isArray(p)) return p;
  for (const k of ['datos', 'documentos', tipo === 'venta' ? 'detalleVentas' : 'detalleCompras', tipo === 'venta' ? 'ventas' : 'compras', 'detalle', 'data']) if (Array.isArray(p?.[k])) return p[k];
  return [];
}

const K = {
  tipo: ['Tipo Doc', 'Tipo DTE', 'tipoDoc', 'tipoDTE', 'tipoDte', 'detTipoDoc'],
  folio: ['Folio', 'folio', 'detNroDoc'],
  rutVenta: ['Rut cliente', 'RUT Cliente', 'Rut Cliente', 'Rut Receptor', 'RUT Receptor', 'rutCliente', 'rutReceptor'],
  rutCompra: ['RUT Proveedor', 'Rut Proveedor', 'Rut proveedor', 'rutProveedor', 'rutEmisor'],
  razon: ['Razon Social', 'Razón Social', 'Razon Social Receptor', 'Razon Social Proveedor', 'razonSocial', 'razonSocialReceptor', 'razonSocialProveedor', 'detRznSoc'],
  fecha: ['Fecha Docto', 'Fecha Documento', 'Fecha Emision', 'Fecha Emisión', 'fechaDocto', 'fechaEmision', 'fechaDoc', 'detFchDoc'],
  exento: ['Monto Exento', 'Monto exento', 'montoExento', 'detMntExe'],
  neto: ['Monto Neto', 'Monto neto', 'montoNeto', 'detMntNeto'],
  iva: ['Monto IVA', 'Monto Iva', 'Monto IVA Recuperable', 'montoIva', 'montoIVA', 'detMntIVA'],
  total: ['Monto total', 'Monto Total', 'montoTotal', 'detMntTotal'],
};

export function normalizarDocs(json, tipo, estadoRcv = 'REGISTRO') {
  const vistos = new Set();
  const out = [];
  for (const d of listaDocs(json, tipo)) {
    const docTipo = num(val(d, K.tipo));
    const folio = String(val(d, K.folio)).replace(/\D/g, '');
    if (!docTipo || !folio) continue;
    const rutRaw = String(val(d, tipo === 'venta' ? K.rutVenta : K.rutCompra));
    const rutKey = cleanRut(rutRaw);
    const k = `${docTipo}|${folio}|${rutKey}`;
    if (vistos.has(k)) continue;
    vistos.add(k);
    out.push({
      docTipo, folio, rut: rutKey.length > 3 ? fmtRut(rutKey) : '', rutKey: rutKey.length > 3 ? rutKey : '',
      razonSocial: String(val(d, K.razon)).slice(0, 120), fecha: fecha(val(d, K.fecha)),
      exento: num(val(d, K.exento)), neto: num(val(d, K.neto)), iva: num(val(d, K.iva)), total: num(val(d, K.total)),
      estadoRcv,
    });
  }
  return out;
}

// Resumen por tipo de documento: trae los tipos que el SII informa solo como total del mes
// (comprobantes de pago electrónico 48, boletas 39/41/35/38).
export function normalizarResumen(json) {
  const p = payload(json);
  const lista = Array.isArray(p?.resumenPorTipo) ? p.resumenPorTipo : Array.isArray(p?.resumen) ? p.resumen : [];
  const out = [];
  for (const x of lista) {
    let t = num(val(x, ['codigoTipoDoc', 'tipoDoc', 'tipoDocumento', 'Tipo Doc', 'Tipo Documento', 'tipoDte', 'tipoDTE', 'codTipoDoc', 'rsmnTipoDocInteger', 'tipo']));
    if (!t) { const m = String(val(x, ['tipoDocumento', 'Tipo Documento', 'descripcion', 'nombre', 'glosa'])).match(/\((\d{2,3})\)/); t = m ? Number(m[1]) : 0; }
    if (!t) continue;
    out.push({
      docTipo: t,
      cantidad: num(val(x, ['totalDocumentos', 'Total Documentos', 'cantidad', 'cantidadDocumentos', 'rsmnTotDoc', 'total_documentos'])),
      exento: num(val(x, ['montoExento', 'Monto Exento', 'rsmnMntExe'])),
      neto: num(val(x, ['montoNeto', 'Monto Neto', 'rsmnMntNeto'])),
      iva: num(val(x, ['montoIva', 'montoIVA', 'Monto IVA', 'Monto Iva', 'rsmnMntIVA', 'rsmnMntIVARecup'])),
      total: num(val(x, ['montoTotal', 'Monto Total', 'Monto total', 'rsmnMntTotal'])),
    });
  }
  return out;
}

// Forma de la respuesta (solo nombres de campos, sin valores) para ajustar el lector si BaseAPI cambia.
export function formaRespuesta(json, tipo) {
  const p = payload(json);
  const docs = listaDocs(json, tipo);
  return {
    claves: Object.keys(p || {}).slice(0, 30),
    camposDocumento: docs[0] ? Object.keys(docs[0]).slice(0, 40) : [],
    camposResumen: Array.isArray(p?.resumenPorTipo) && p.resumenPorTipo[0] ? Object.keys(p.resumenPorTipo[0]).slice(0, 30) : [],
    tiposResumen: Array.isArray(p?.resumenPorTipo) ? p.resumenPorTipo.map((x) => ({ codigo: x.codigoTipoDoc ?? null, nombre: String(x.tipoDocumento ?? '').slice(0, 60), docs: x.totalDocumentos ?? null })) : [],
    documentos: docs.length,
  };
}

// Descarga un período (AAAA-MM). Para compras suma la pestaña "Pendientes" (sin acuse) si BaseAPI la entrega.
export async function rcvBaseApi({ rutUsuario, clave, rutEmpresa, periodo, tipo }) {
  const body = { rut: rutApi(rutUsuario), password: clave, rut_empresa: rutApi(rutEmpresa) };
  const json = await post(`/api/v1/sii/rcv/${periodo}/${tipo}`, body);
  const rows = normalizarDocs(json, tipo);
  const resumen = normalizarResumen(json);
  let pendientes = [];
  let avisoPendientes = '';
  if (tipo === 'compra') {
    try {
      const jp = await post(`/api/v1/sii/rcv/${periodo}/compra/pendientes`, body, { intentos: 2 });
      const claves = new Set(rows.map((r) => `${r.docTipo}|${r.folio}|${r.rutKey}`));
      pendientes = normalizarDocs(jp, 'compra', 'PENDIENTE').filter((r) => !claves.has(`${r.docTipo}|${r.folio}|${r.rutKey}`));
    } catch (e) { avisoPendientes = e.message; }
  }
  return { rows: [...rows, ...pendientes], resumen, pendientes: pendientes.length, avisoPendientes, forma: formaRespuesta(json, tipo) };
}
