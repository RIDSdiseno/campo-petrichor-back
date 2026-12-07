// Importación del RCV del SII y cuadratura contra lo registrado en el sistema.
import { Router } from 'express';
import { z } from 'zod';
import { getDb, save, newId, audit } from '../lib/store.js';
import { requireAuth } from '../lib/auth.js';
import { parse, zPeriodo, DOC_TIPOS, signo } from '../lib/validate.js';
import { parseRcv, docKey } from '../lib/rcv.js';
import { infoCertificado, descargarRcv, loginClave, abrirSesion } from '../lib/siiDirecto.js';
import { validRut, fmtRut } from '../lib/validate.js';
import { baseApiActiva, rcvBaseApi } from '../lib/baseapi.js';

const r = Router();
r.use(requireAuth('admin')); // datos y conexión del SII: solo perfil Administrador
r.use((req, res, next) => (req.user?.sinSii ? res.status(403).json({ error: 'Tu usuario no tiene acceso al SII.' }) : next()));

r.post('/import', (req, res) => {
  const d = parse(z.object({ periodo: zPeriodo, tipo: z.enum(['venta', 'compra', 'auto']).optional().default('auto'), csv: z.string().min(10).max(4_000_000), archivo: z.string().max(200).optional().default('') }), req.body, res);
  if (!d) return;
  let parsed;
  try { parsed = parseRcv(d.csv); } catch (e) { return res.status(400).json({ error: e.message }); }
  const tipo = d.tipo !== 'auto' ? d.tipo : parsed.tipo;
  if (!tipo) return res.status(400).json({ error: 'No se pudo detectar si el archivo es de compras o ventas. Elige el tipo manualmente.' });
  if (d.tipo !== 'auto' && parsed.tipo && parsed.tipo !== d.tipo) return res.status(400).json({ error: `El archivo parece de ${parsed.tipo}s, pero elegiste ${d.tipo}s.` });
  res.status(201).json(guardarRcv(d.periodo, tipo, parsed.rows, d.archivo, req.user));
});

function guardarRcv(periodo, tipo, rows, archivo, user, resumen = null) {
  const db = getDb();
  if (resumen) {
    db.siiResumen = (db.siiResumen || []).filter((x) => !(x.periodo === periodo && x.tipo === tipo));
    for (const x of resumen) db.siiResumen.push({ periodo, tipo, ...x });
  }
  db.sii = db.sii.filter((x) => !(x.periodo === periodo && x.tipo === tipo));
  for (const row of rows) db.sii.push({ id: newId(), periodo, tipo, ...row });
  db.siiImports = db.siiImports.filter((x) => !(x.periodo === periodo && x.tipo === tipo));
  const total = rows.reduce((a, x) => a + signo(x.docTipo) * x.total, 0);
  db.siiImports.push({ periodo, tipo, filas: rows.length, total, archivo, at: new Date().toISOString(), por: user.username, ...(resumen ? { totalResumen: resumen.filter((x) => !rows.some((r) => r.docTipo === x.docTipo)).reduce((a, x) => a + x.total, 0) } : {}) });
  audit(user, 'importar_rcv', `${tipo}s ${periodo}: ${rows.length} documentos (${archivo})`);
  save();
  return { tipo, periodo, filas: rows.length, total };
}

// ---- Conexión directa con el SII: clave tributaria o certificado digital. Las claves quedan en la base cifrada y nunca se devuelven.
const cfgSii = () => getDb().meta.siiDirecto || null;
const vista = (c) => (c ? {
  configurado: true, metodo: c.metodo || 'certificado', rutEmpresa: c.rutEmpresa, rutUsuario: c.rutUsuario || c.rutCert, titular: c.titular || '', vence: c.vence || '',
  ambiente: c.ambiente ?? 1, auto: c.auto !== false, pagadosAntiguos: c.pagadosAntiguos !== false, ultimaSync: c.ultimaSync || null, cargado: c.cargado,
} : { configurado: false });

const proveedor = () => (baseApiActiva() ? 'baseapi' : 'directo');
r.get('/directo', (req, res) => res.json({ ...vista(cfgSii()), proveedor: proveedor(), sync: job, ...(req.user?.role === 'admin' ? { formaBaseApi: getDb().meta.baseapiForma || null } : {}) }));

r.put('/directo', requireAuth('admin'), async (req, res) => {
  const d = parse(z.object({
    metodo: z.enum(['clave', 'certificado']), rutEmpresa: z.string().trim().max(15), rutUsuario: z.string().trim().max(15).optional().default(''),
    clave: z.string().max(200).optional().default(''), pfxBase64: z.string().max(200_000).optional().default(''),
    ambiente: z.coerce.number().int().min(0).max(1).optional().default(1), auto: z.boolean().optional().default(true), pagadosAntiguos: z.boolean().optional().default(true),
  }), req.body, res);
  if (!d) return;
  const rutUsuario = d.rutUsuario || d.rutEmpresa;
  if (!validRut(d.rutEmpresa) || !validRut(rutUsuario)) return res.status(400).json({ error: 'Revisa los RUT: alguno no es válido.' });
  const db = getDb();
  const prev = db.meta.siiDirecto || {};
  const mismoMetodo = (prev.metodo || 'certificado') === d.metodo;
  const clave = d.clave || (mismoMetodo ? prev.clave : '');
  const base = { metodo: d.metodo, rutEmpresa: fmtRut(d.rutEmpresa), rutUsuario: fmtRut(rutUsuario), ambiente: d.metodo === 'clave' ? 1 : d.ambiente, auto: d.auto, pagadosAntiguos: d.pagadosAntiguos, ultimaSync: prev.ultimaSync || null };
  if (d.metodo === 'clave') {
    if (!clave) return res.status(400).json({ error: 'Escribe la clave tributaria.' });
    // Se prueba una sola vez al guardar, para no arriesgar el bloqueo de la clave con intentos repetidos.
    // Con BaseAPI la clave la usa BaseAPI y se valida en la primera descarga (no se entra a sii.cl desde aquí).
    if (d.clave && !baseApiActiva()) {
      try { await loginClave(rutUsuario, clave); } catch (e) { audit(req.user, 'sii_conexion_fallida', e.message); save(); return res.status(400).json({ error: e.message }); }
    }
    db.meta.siiDirecto = { ...base, clave, cargado: new Date().toISOString() };
  } else {
    const pfx = d.pfxBase64 || (mismoMetodo ? prev.pfx : '');
    if (!pfx || !clave) return res.status(400).json({ error: 'Sube el certificado .pfx y escribe su clave.' });
    let info;
    try { info = infoCertificado(Buffer.from(pfx, 'base64'), clave); } catch { return res.status(400).json({ error: 'No se pudo abrir el certificado: revisa el archivo y la clave.' }); }
    db.meta.siiDirecto = { ...base, rutCert: base.rutUsuario, pfx, clave, ...info, cargado: new Date().toISOString() };
  }
  audit(req.user, 'sii_conexion_configurada', `${d.metodo} · empresa ${base.rutEmpresa} · ingresa ${base.rutUsuario}`);
  save();
  res.json(vista(db.meta.siiDirecto));
});

r.delete('/directo', requireAuth('admin'), (req, res) => {
  delete getDb().meta.siiDirecto;
  audit(req.user, 'sii_conexion_eliminada');
  save();
  res.json({ configurado: false });
});

// Sincronización: trae ventas y compras de varios meses de una vez (en segundo plano, con avance).
let job = null;
const meses = (desde, hasta) => { const out = []; let [y, m] = desde.split('-').map(Number); const [hy, hm] = hasta.split('-').map(Number); while (y < hy || (y === hy && m <= hm)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } } return out; };
const mesCL = (delta = 0) => { const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit' }).format(new Date()).split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + delta, 1)); return d.toISOString().slice(0, 7); };

function incorporarPeriodo(periodo, tipo, user, pagadosAntiguos) {
  const db = getDb();
  const existentes = new Set(db.movs.filter((m) => m.docTipo !== 0).map((m) => docKey(m.tipo, m.docTipo, m.folio, m.rut)));
  const limite = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  let n = 0;
  for (const x of db.sii.filter((y) => y.periodo === periodo && y.tipo === tipo)) {
    const k = docKey(x.tipo, x.docTipo, x.folio, x.rut);
    if (existentes.has(k)) continue;
    const fecha = x.fecha || `${periodo}-01`;
    db.movs.push({
      id: newId(), tipo: x.tipo, fecha, docTipo: x.docTipo, folio: x.folio, rut: x.rut, rutKey: x.rutKey, razonSocial: x.razonSocial,
      categoria: 'Sin clasificar', detalle: `Traído del SII (RCV ${periodo})`, periodoSii: periodo, neto: x.neto, exento: x.exento, iva: x.iva, total: x.total,
      medioPago: 'transferencia', estadoPago: pagadosAntiguos && fecha < limite ? 'pagado' : 'pendiente', origen: 'sii', createdBy: user.username, createdAt: new Date().toISOString(),
    });
    existentes.add(k); n++;
  }
  return n;
}

// Tipos que el SII informa solo como total del mes (sin detalle): se registran como una venta agregada y pagada.
const CATEGORIA_RESUMEN = { 48: 'Ventas con tarjeta', 35: 'Boletas', 38: 'Boletas', 39: 'Boletas', 41: 'Boletas' };
const MEDIO_RESUMEN = { 48: 'credito' };
function finMes(periodo) { const [y, m] = periodo.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); }
function incorporarResumen(periodo, user) {
  const db = getDb();
  const detalle = new Set(db.sii.filter((x) => x.periodo === periodo && x.tipo === 'venta').map((x) => x.docTipo));
  const lineas = (db.siiResumen || []).filter((x) => x.periodo === periodo && x.tipo === 'venta' && CATEGORIA_RESUMEN[x.docTipo] && !detalle.has(x.docTipo));
  let n = 0;
  for (const x of lineas) {
    const previo = db.movs.find((m) => m.origen === 'sii-resumen' && m.periodoSii === periodo && m.docTipo === x.docTipo);
    const datos = { neto: x.neto, exento: x.exento, iva: x.iva, total: x.total, detalle: `Resumen SII ${periodo}: ${x.cantidad} ${DOC_TIPOS[x.docTipo] ? DOC_TIPOS[x.docTipo].toLowerCase() : 'documentos'}` };
    if (previo) { Object.assign(previo, datos, { updatedAt: new Date().toISOString() }); continue; }
    db.movs.push({
      id: newId(), tipo: 'venta', fecha: finMes(periodo), docTipo: x.docTipo, folio: '', rut: '', rutKey: '', razonSocial: 'Resumen del mes (SII)',
      categoria: CATEGORIA_RESUMEN[x.docTipo], ...datos, medioPago: MEDIO_RESUMEN[x.docTipo] || 'efectivo', estadoPago: 'pagado',
      origen: 'sii-resumen', periodoSii: periodo, createdBy: user.username, createdAt: new Date().toISOString(),
    });
    n++;
  }
  return n;
}

export async function sincronizarSii({ desde, hasta, user, forzar = false }) {
  const c = cfgSii();
  if (!c) throw new Error('Primero conecta el sistema con el SII.');
  if (job?.estado === 'corriendo') throw new Error('Ya hay una sincronización en curso.');
  const usarBaseApi = baseApiActiva() && c.metodo === 'clave';
  // Caché: los meses ya traídos no se vuelven a pedir (salvo el actual y el anterior, que aún cambian, o si se fuerza).
  const vigentes = new Set([mesCL(0), mesCL(-1)]);
  const yaTraido = (periodo, tipo) => getDb().siiImports.some((x) => x.periodo === periodo && x.tipo === tipo && /SII|BaseAPI/.test(x.archivo || ''));
  const tareas = [];
  let omitidos = 0;
  for (const periodo of meses(desde, hasta)) for (const tipo of ['venta', 'compra']) {
    if (!forzar && !vigentes.has(periodo) && yaTraido(periodo, tipo)) omitidos++;
    else tareas.push({ periodo, tipo });
  }
  job = { estado: 'corriendo', desde, hasta, proveedor: usarBaseApi ? 'baseapi' : 'directo', total: tareas.length, hechos: 0, omitidos, ventas: 0, compras: 0, incorporados: 0, resumenes: 0, errores: [], avisos: [], inicio: new Date().toISOString(), por: user.username };
  (async () => {
    let sesion = null;
    if (!usarBaseApi && tareas.length) {
      try { sesion = await abrirSesion(c); } catch (e) { Object.assign(job, { estado: 'error', errores: [e.message], fin: new Date().toISOString() }); audit(user, 'sii_sincronizacion_fallida', e.message); save(); return; }
    }
    const pausa = Number(process.env.SII_PAUSA_MS ?? 1500);
    for (const { periodo, tipo } of tareas) {
      job.actual = `${tipo}s ${periodo}`;
      try {
        let rows, resumen = null;
        if (usarBaseApi) {
          const r = await rcvBaseApi({ rutUsuario: c.rutUsuario, clave: c.clave, rutEmpresa: c.rutEmpresa, periodo, tipo });
          ({ rows, resumen } = r);
          getDb().meta.baseapiForma = { ...(getDb().meta.baseapiForma || {}), [tipo]: r.forma };
          if (r.avisoPendientes) job.avisos.push(`compras pendientes ${periodo}: ${r.avisoPendientes}`);
        } else {
          rows = await descargarRcv({ sesion, rutEmpresa: c.rutEmpresa, periodo, operacion: tipo === 'compra' ? 'COMPRA' : 'VENTA', ambiente: c.ambiente ?? 1 });
        }
        guardarRcv(periodo, tipo, rows, usarBaseApi ? 'BaseAPI (SII)' : 'Conexión directa SII', user, resumen);
        job[tipo === 'venta' ? 'ventas' : 'compras'] += rows.length;
        job.incorporados += incorporarPeriodo(periodo, tipo, user, c.pagadosAntiguos !== false);
        if (tipo === 'venta' && resumen) job.resumenes += incorporarResumen(periodo, user);
      } catch (e) {
        job.errores.push(`${tipo}s ${periodo}: ${e.message}`);
        if (/RUT o la clave|bloquead|rechazó la autenticación|API key|limitando/i.test(e.message)) break;
      }
      job.hechos++;
      if (!usarBaseApi && pausa > 0) await new Promise((ok) => setTimeout(ok, pausa));
    }
    Object.assign(job, { estado: job.errores.length && !job.ventas && !job.compras && !job.omitidos ? 'error' : 'listo', actual: '', fin: new Date().toISOString() });
    if (getDb().meta.siiDirecto) getDb().meta.siiDirecto.ultimaSync = job.fin;
    audit(user, 'sii_sincronizacion', `${desde} a ${hasta} vía ${job.proveedor}: ${job.ventas} ventas, ${job.compras} compras, ${job.incorporados} nuevos, ${job.resumenes} resúmenes, ${job.omitidos} ya guardados, ${job.errores.length} errores`);
    save();
  })();
  return job;
}

r.post('/directo/sincronizar', async (req, res) => {
  const d = parse(z.object({ desde: zPeriodo, hasta: zPeriodo, forzar: z.boolean().optional().default(false) }), req.body, res);
  if (!d) return;
  if (d.desde > d.hasta) return res.status(400).json({ error: 'El mes inicial es posterior al final.' });
  if (meses(d.desde, d.hasta).length > 36) return res.status(400).json({ error: 'Trae como máximo 36 meses por vez.' });
  try { res.status(202).json(await sincronizarSii({ ...d, user: req.user })); } catch (e) { res.status(400).json({ error: e.message }); }
});

// Actualización automática diaria (mes actual y anterior) si está activada.
// Descarga automática: una vez al día desde las 12:00 (hora de Chile), mes actual y anterior. Ajustable con SII_HORA_AUTO.
const HORA_AUTO = Number(process.env.SII_HORA_AUTO ?? 12);
export function iniciarSyncAutomatica() {
  const revisar = () => {
    const c = cfgSii();
    if (!c || c.auto === false || job?.estado === 'corriendo') return;
    const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
    const hora = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Santiago', hour: '2-digit', hour12: false }).format(new Date()));
    if (hora < HORA_AUTO || (c.ultimaSync && new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date(c.ultimaSync)) === hoy)) return;
    if (job?.estado === 'error' && Date.now() - Date.parse(job.fin) < 20 * 3600_000) return; // tras un error, no reintenta el mismo día (protege la clave)
    sincronizarSii({ desde: mesCL(-1), hasta: mesCL(0), user: { username: 'automático' } }).catch(() => {});
  };
  setTimeout(revisar, 60_000).unref();
  setInterval(revisar, 5 * 60_000).unref();
}

r.get('/periodos', (_req, res) => {
  const db = getDb();
  // Suma las líneas que el SII informa solo como resumen (comprobantes 48, boletas) para mostrar el mismo total que sii.cl.
  const lista = db.siiImports.map((x) => {
    const detalle = new Set(db.sii.filter((y) => y.periodo === x.periodo && y.tipo === x.tipo).map((y) => y.docTipo));
    const res = (db.siiResumen || []).filter((y) => y.periodo === x.periodo && y.tipo === x.tipo && !detalle.has(y.docTipo));
    const totalResumen = res.reduce((a, y) => a + y.total, 0);
    return { ...x, docsResumen: res.reduce((a, y) => a + y.cantidad, 0), totalResumen, totalSii: x.total + totalResumen };
  });
  res.json(lista.sort((a, b) => b.periodo.localeCompare(a.periodo) || a.tipo.localeCompare(b.tipo)));
});

function cuadrar(periodo, tipo) {
  const db = getDb();
  // El SII agrupa por período de registro: una factura de enero recibida en febrero está en el RCV de febrero.
  const periodoDe = (m) => m.periodoSii || (m.detalle || '').match(/RCV (?:SII )?(\d{4}-\d{2})/)?.[1] || m.fecha.slice(0, 7);
  const todos = db.movs.filter((m) => m.tipo === tipo && periodoDe(m) === periodo);
  const sis = todos.filter((m) => m.origen !== 'sii-resumen');
  const enSistemaResumen = todos.filter((m) => m.origen === 'sii-resumen');
  const resumenSii = (db.siiResumen || []).filter((x) => x.tipo === tipo && x.periodo === periodo);
  const conDoc = sis.filter((m) => m.docTipo !== 0);
  const sinDoc = sis.filter((m) => m.docTipo === 0);
  const sii = db.sii.filter((x) => x.tipo === tipo && x.periodo === periodo);
  // El detalle del RCV de ventas normalmente no trae boletas una a una (se informan en resumen):
  // si el archivo no trae boletas, las del sistema se informan aparte y no se marcan como faltantes.
  const BOL = [39, 41];
  const boletasAparte = tipo === 'venta' && !sii.some((x) => BOL.includes(x.docTipo));
  const boletas = boletasAparte ? conDoc.filter((m) => BOL.includes(m.docTipo)) : [];
  if (boletasAparte) conDoc.splice(0, conDoc.length, ...conDoc.filter((m) => !BOL.includes(m.docTipo)));
  const mapSii = new Map(sii.map((x) => [docKey(tipo, x.docTipo, x.folio, x.rut), x]));
  const usados = new Set();
  const ok = [], diferencia = [], soloSistema = [];
  for (const m of conDoc) {
    const k = docKey(tipo, m.docTipo, m.folio, m.rut);
    const s = mapSii.get(k);
    if (!s) soloSistema.push(m);
    else { usados.add(k); (s.total === m.total ? ok : diferencia).push({ key: k, sistema: m, sii: s }); }
  }
  const soloSii = sii.filter((x) => !usados.has(docKey(tipo, x.docTipo, x.folio, x.rut))).map((x) => ({ key: docKey(tipo, x.docTipo, x.folio, x.rut), ...x }));
  const suma = (arr) => arr.reduce((a, x) => a + signo(x.docTipo) * x.total, 0);
  return {
    importado: db.siiImports.some((x) => x.periodo === periodo && x.tipo === tipo),
    totalSistema: suma(conDoc), totalSii: suma(sii), totalSinDocumento: suma(sinDoc), totalBoletas: suma(boletas), boletas,
    ok, diferencia, soloSistema, soloSii, sinDocumento: sinDoc,
    resumenes: resumenSii.filter((x) => !sii.some((y) => y.docTipo === x.docTipo)).map((x) => ({ ...x, totalSistema: enSistemaResumen.filter((m) => m.docTipo === x.docTipo).reduce((a, m) => a + m.total, 0) })),
  };
}

r.get('/cuadratura', (req, res) => {
  const p = parse(z.object({ periodo: zPeriodo }), req.query, res);
  if (!p) return;
  audit(req.user, 'ver_cuadratura', p.periodo);
  res.json({ periodo: p.periodo, ventas: cuadrar(p.periodo, 'venta'), compras: cuadrar(p.periodo, 'compra') });
});

r.post('/incorporar', (req, res) => {
  const d = parse(z.object({ periodo: zPeriodo, keys: z.array(z.string().max(80)).min(1).max(1000), categoria: z.string().trim().min(1).max(40).optional().default('Sin clasificar') }), req.body, res);
  if (!d) return;
  const db = getDb();
  const existentes = new Set(db.movs.filter((m) => m.docTipo !== 0).map((m) => docKey(m.tipo, m.docTipo, m.folio, m.rut)));
  const wanted = new Set(d.keys);
  let n = 0;
  for (const x of db.sii.filter((s) => s.periodo === d.periodo)) {
    const k = docKey(x.tipo, x.docTipo, x.folio, x.rut);
    if (!wanted.has(k) || existentes.has(k)) continue;
    db.movs.push({
      id: newId(), tipo: x.tipo, fecha: x.fecha || `${d.periodo}-01`, docTipo: x.docTipo, folio: x.folio, rut: x.rut, rutKey: x.rutKey,
      razonSocial: x.razonSocial, categoria: d.categoria, detalle: `Incorporado desde RCV SII ${d.periodo}`, periodoSii: d.periodo,
      neto: x.neto, exento: x.exento, iva: x.iva, total: x.total, medioPago: 'transferencia', estadoPago: 'pendiente',
      origen: 'sii', createdBy: req.user.username, createdAt: new Date().toISOString(),
    });
    existentes.add(k); n++;
  }
  audit(req.user, 'incorporar_desde_sii', `${n} documentos ${d.periodo}`);
  save();
  res.status(201).json({ incorporados: n });
});

export { DOC_TIPOS };
export default r;
