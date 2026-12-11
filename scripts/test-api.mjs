// Pruebas automáticas de la API: levanta un servidor temporal con datos aislados y verifica los flujos clave.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}/api`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'petrichor-test-'));
// BaseAPI simulado: responde el RCV como lo hace api.baseapi.cl (detalle + resumen por tipo).
import http from 'node:http';
const MOCK_PORT = 3998;
const llamadasBaseApi = [];
let falla429 = 1;
const mock = http.createServer((rq, rs) => {
  let b = ''; rq.on('data', (c) => { b += c; });
  rq.on('end', () => {
    llamadasBaseApi.push({ url: rq.url, key: rq.headers['x-api-key'], body: JSON.parse(b || '{}') });
    const out = (code, j) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(JSON.stringify(j)); };
    if (rq.headers['x-api-key'] !== 'test-key') return out(401, { message: 'API key inválida' });
    const m = rq.url.match(/^\/api\/v1\/sii\/rcv\/(\d{4}-\d{2})\/(venta|compra)(\/pendientes)?$/);
    if (!m) return out(404, { message: 'no existe' });
    const [, per, tipo, pend] = m;
    if (per === '2026-02' && tipo === 'venta' && falla429 > 0) { falla429--; return out(429, { message: 'Too Many Requests' }); }
    const f = `15/${per.slice(5)}/${per.slice(0, 4)}`;
    if (pend) return out(200, { data: { datos: [{ 'Tipo Doc': 33, 'RUT Proveedor': '76.111.111-6', 'Razon Social': 'Proveedor Pendiente', Folio: 777, 'Fecha Docto': f, 'Monto Exento': 0, 'Monto Neto': 10000, 'Monto IVA': 1900, 'Monto total': 11900 }] } });
    if (tipo === 'venta') return out(200, { data: {
      datos: [{ 'Tipo Doc': 33, 'Rut cliente': '76543210-3', 'Razon Social': 'Cliente BaseAPI', Folio: `5${per.slice(5)}`, 'Fecha Docto': f, 'Monto Exento': 0, 'Monto Neto': 100000, 'Monto IVA': 19000, 'Monto total': 119000 }],
      resumenPorTipo: [
        { tipoDoc: 33, totalDocumentos: 1, montoExento: 0, montoNeto: 100000, montoIva: 19000, montoTotal: 119000 },
        { tipoDocumento: 'Total mes Comprobantes Pago Electrónico (48)', totalDocumentos: 368, montoExento: 0, montoNeto: 2402437, montoIva: 456463, montoTotal: 2858900 },
      ] } });
    return out(200, { data: { datos: [
      { 'Tipo Doc': 33, 'RUT Proveedor': '76.111.111-6', 'Razon Social': 'Proveedor BaseAPI', Folio: 900, 'Fecha Docto': f, 'Monto Exento': 0, 'Monto Neto': 50000, 'Monto IVA': 9500, 'Monto total': 59500 },
      { 'Tipo Doc': 61, 'RUT Proveedor': '76.111.111-6', 'Razon Social': 'Proveedor BaseAPI', Folio: 901, 'Fecha Docto': f, 'Monto Exento': 0, 'Monto Neto': 10000, 'Monto IVA': 1900, 'Monto total': 11900 },
    ] } });
  });
}).listen(MOCK_PORT, '127.0.0.1');

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srv = spawn(process.execPath, [path.join(RAIZ, 'src/index.js')], {
  cwd: RAIZ,
  env: { ...process.env, PORT: String(PORT), BASEAPI_URL: `http://127.0.0.1:${MOCK_PORT}`, BASEAPI_KEY: 'test-key', BASEAPI_PAUSA_MS: '10', SII_PAUSA_MS: '0', DATA_DIR: DATA, ADMIN_PASSWORD: 'Inicial-12345', SEED_DEMO: '1', LAN: '0', DATA_KEY: '', DEMO_ACCESO: '1', TBK_AMBIENTE: 'simulado', SMTP_HOST: 'log', SMTP_FROM: 'Campo Petrichor <cobranza@ejemplo.cl>' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let ok = 0, fail = 0;
const t = (name, cond, extra = '') => { cond ? ok++ : fail++; console.log(`${cond ? '✔' : '✘'} ${name}${!cond && extra ? '  → ' + extra : ''}`); };
let cookie = '';
async function req(p, { method = 'GET', body, csrf = true, raw } = {}) {
  const h = {};
  if (csrf) h['X-Requested-With'] = 'fetch';
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const r = await fetch(BASE + p, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  const sc = r.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  const txt = await r.text();
  let j; try { j = JSON.parse(txt); } catch { j = txt; }
  return { s: r.status, j };
}

try {
  for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/health'); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  t('health 200', (await req('/health')).s === 200);
  t('contacto sin header CSRF → 403', (await req('/public/contact', { method: 'POST', body: {}, csrf: false })).s === 403);
  const base = { nombre: 'Prueba Ficticia', telefono: '+56 9 1111 1111', interes: 'cosecha-y-vino', personas: 2 };
  t('contacto sin consentimiento → 400', (await req('/public/contact', { method: 'POST', body: base })).s === 400);
  t('contacto válido → 201', (await req('/public/contact', { method: 'POST', body: { ...base, consentimiento: true } })).s === 201);
  const rt = await req('/public/rights', { method: 'POST', body: { tipo: 'acceso', nombre: 'Prueba', correo: 'prueba@ejemplo.cl' } });
  t('derechos → 201 con ticket', rt.s === 201 && /^D-/.test(rt.j.ticket));
  t('JSON inválido → 400', (await req('/public/contact', { method: 'POST', raw: '{malo' , body: undefined })).s === 400);
  t('movimientos sin sesión → 401', (await req('/movs')).s === 401);
  t('login clave mala → 401', (await req('/auth/login', { method: 'POST', body: { username: 'admin', password: 'xx' } })).s === 401);
  const lg = await req('/auth/login', { method: 'POST', body: { username: 'admin', password: 'Inicial-12345' } });
  t('login admin → 200 + mustChange', lg.s === 200 && lg.j.user.mustChange === true);
  t('con clave inicial no deja operar → 403', (await req('/movs')).s === 403);
  t('cambio de clave débil → 400', (await req('/auth/password', { method: 'POST', body: { actual: 'Inicial-12345', nueva: 'corta' } })).s === 400);
  t('cambio de clave → 200', (await req('/auth/password', { method: 'POST', body: { actual: 'Inicial-12345', nueva: 'NuevaClave-2026' } })).s === 200);
  const lst = await req('/movs?tipo=venta');
  t('lista ventas demo', lst.s === 200 && lst.j.count > 0);
  t('venta con RUT inválido → 400', (await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-12-01', docTipo: 33, folio: '9001', rut: '76.111.111-0', neto: 1000 } })).s === 400);
  const v = await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-12-01', docTipo: 33, folio: '9001', rut: '76.543.210-3', razonSocial: 'Cliente Ficticio', neto: 100000, extra: 'se descarta' } });
  t('venta factura → 201 con IVA 19%', v.s === 201 && v.j.iva === 19000 && v.j.total === 119000 && v.j.extra === undefined, JSON.stringify(v.j));
  t('documento duplicado → 409', (await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-12-02', docTipo: 33, folio: '9001', rut: '76543210-3', neto: 5 } })).s === 409);
  const b = await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-12-01', docTipo: 39, folio: '77001', total: 11900 } });
  t('boleta → neto 10000 / IVA 1900', b.s === 201 && b.j.neto === 10000 && b.j.iva === 1900);
  // Importación RCV ficticio de ventas
  const csv = 'Nro;Tipo Doc;Tipo Venta;Rut cliente;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Fecha Acuse Recibo;Fecha Reclamo;Monto Exento;Monto Neto;Monto IVA;Monto total\n'
    + '1;33;Del Giro;76543210-3;Cliente Ficticio;9001;01/12/2026;01/12/2026;;;0;100000;19000;119000\n'
    + '2;33;Del Giro;76543210-3;Cliente Ficticio;9002;03/12/2026;03/12/2026;;;0;50000;9500;59500\n';
  const im = await req('/sii/import', { method: 'POST', body: { periodo: '2026-12', csv } });
  t('importar RCV ventas → 201, 2 docs, detecta ventas', im.s === 201 && im.j.filas === 2 && im.j.tipo === 'venta', JSON.stringify(im.j));
  t('RCV inválido → 400', (await req('/sii/import', { method: 'POST', body: { periodo: '2026-12', csv: 'a;b;c\n1;2;3' } })).s === 400);
  const cu = await req('/sii/cuadratura?periodo=2026-12');
  t('cuadratura: 1 coincide, 1 falta en sistema', cu.s === 200 && cu.j.ventas.ok.length === 1 && cu.j.ventas.soloSii.length === 1, JSON.stringify({ ok: cu.j.ventas?.ok.length, soloSii: cu.j.ventas?.soloSii.length }));
  const inc = await req('/sii/incorporar', { method: 'POST', body: { periodo: '2026-12', keys: [cu.j.ventas.soloSii[0].key] } });
  t('incorporar desde SII → 1', inc.s === 201 && inc.j.incorporados === 1);
  const cu2 = await req('/sii/cuadratura?periodo=2026-12');
  t('cuadratura sin faltantes', cu2.j.ventas.soloSii.length === 0 && cu2.j.ventas.ok.length === 2);
  t('resumen (dashboard) 200', (await req('/dashboard?anio=2026')).s === 200);
  t('exportar CSV', (await req('/movs/export?tipo=venta')).s === 200);
  const fx = await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-12-02', docTipo: 0, total: 1000, detalle: '=HYPERLINK("http://x")' } });
  const csvx = await req('/movs/export?tipo=venta&q=hyperlink');
  t('exportar CSV neutraliza fórmulas', typeof csvx.j === 'string' && csvx.j.includes(`"'=HYPERLINK`));
  await req(`/movs/${fx.j.id}`, { method: 'DELETE' });
  const nu = await req('/admin/users', { method: 'POST', body: { username: 'ventas1', name: 'Vendedor Prueba', role: 'vendedor', password: 'Vendedor-2026' } });
  t('crear usuario vendedor → 201', nu.s === 201);
  t('auditoría registra acciones', (await req('/admin/audit')).j.length > 5);
  // Bitácora (admin)
  t('bitácora: fecha inválida → 400', (await req('/bitacora', { method: 'POST', body: { fecha: '2024-02-30', actividades: 'Riego' } })).s === 400);
  const bitAdm = await req('/bitacora', { method: 'POST', body: { fecha: '2024-02-07', encargado: 'Enrique Ahumada', actividades: 'Cosecha y Armado de Canastas (27)' } });
  t('bitácora: admin crea entrada → 201', bitAdm.s === 201 && bitAdm.j.origen === 'manual');
  // Sesión del vendedor
  const adm2 = await req('/admin/users', { method: 'POST', body: { username: 'adm2', name: 'Admin Sin SII', role: 'admin', password: 'Admin2-2026x' } });
  t('bloquear SII a un administrador', (await req(`/admin/users/${adm2.j.id}`, { method: 'PUT', body: { name: 'Admin Sin SII', role: 'admin', active: true, sinSii: true } })).j.sinSii === true);
  t('crear contador → 201', (await req('/admin/users', { method: 'POST', body: { username: 'conta1', name: 'Contador Prueba', role: 'contador', password: 'Contador-2026' } })).s === 201);
  cookie = '';
  await req('/auth/login', { method: 'POST', body: { username: 'conta1', password: 'Contador-2026' } });
  const cpw = await req('/auth/password', { method: 'POST', body: { actual: 'Contador-2026', nueva: 'Contador-2026-b' } });
  t('contador no ve SII → 403 (solo Administrador)', (await req('/sii/periodos')).s === 403 && (await req('/sii/directo')).s === 403, String(cpw.s));
  t('contador sí ve ventas', (await req('/movs?tipo=venta')).s === 200);
  cookie = '';
  await req('/auth/login', { method: 'POST', body: { username: 'adm2', password: 'Admin2-2026x' } });
  await req('/auth/password', { method: 'POST', body: { actual: 'Admin2-2026x', nueva: 'Admin2-2026y' } });
  const sb = await req('/sii/periodos');
  t('administrador bloqueado no ve el SII → 403', sb.s === 403 && /no tiene acceso al SII/.test(sb.j.error) && (await req('/sii/directo/sincronizar', { method: 'POST', body: { desde: '2026-01', hasta: '2026-01' } })).s === 403);
  t('administrador bloqueado no puede quitarse el bloqueo', (await req(`/admin/users/${adm2.j.id}`, { method: 'PUT', body: { name: 'Admin Sin SII', role: 'admin', active: true, sinSii: false } })).s === 400);
  t('administrador bloqueado sí ve usuarios y ventas', (await req('/admin/users')).s === 200 && (await req('/movs?tipo=venta')).s === 200);
  cookie = '';
  await req('/auth/login', { method: 'POST', body: { username: 'ventas1', password: 'Vendedor-2026' } });
  await req('/auth/password', { method: 'POST', body: { actual: 'Vendedor-2026', nueva: 'Vendedor-2027' } });
  t('vendedor no ve SII → 403', (await req('/sii/periodos')).s === 403);
  t('vendedor no registra compras → 403', (await req('/movs', { method: 'POST', body: { tipo: 'compra', fecha: '2026-12-01', docTipo: 0, total: 1000 } })).s === 403);
  t('vendedor registra venta sin documento → 201', (await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-12-01', docTipo: 0, total: 15000, categoria: 'Feria' } })).s === 201);
  t('vendedor no administra usuarios → 403', (await req('/admin/users')).s === 403);
  t('vendedor no ve facturación → 403', (await req('/facturacion')).s === 403 && (await req('/facturacion', { method: 'POST', body: {} })).s === 403);
  t('vendedor no envía cobranza → 403', (await req('/finanzas/cobranza/enviar', { method: 'POST', body: { rutKey: '111111111' } })).s === 403);
  const bitVen = await req('/bitacora', { method: 'POST', body: { fecha: '2025-05-13', encargado: 'Vendedor Prueba', actividades: 'Preparación de almácigos' } });
  t('bitácora: vendedor escribe y edita lo suyo', bitVen.s === 201 && (await req(`/bitacora/${bitVen.j.id}`, { method: 'PUT', body: { fecha: '2025-05-13', actividades: 'Preparación de almácigos, desmalezado zanahorias' } })).s === 200);
  const lsV = await req('/bitacora');
  t('bitácora: vendedor ve todo, pero lo ajeno no es editable', lsV.j.total === 2 && lsV.j.items.find((e) => e.id === bitAdm.j.id)?.editable === false && lsV.j.items.find((e) => e.id === bitVen.j.id)?.editable === true);
  t('bitácora: vendedor no edita ni borra lo ajeno → 403', (await req(`/bitacora/${bitAdm.j.id}`, { method: 'PUT', body: { fecha: '2024-02-07', actividades: 'x cambiado' } })).s === 403 && (await req(`/bitacora/${bitAdm.j.id}`, { method: 'DELETE' })).s === 403);
  t('bitácora: vendedor no importa → 403', (await req('/bitacora/importar', { method: 'POST', body: { filas: [{ fecha: '2024-01-01', actividades: 'x' }] } })).s === 403);
  t('logout', (await req('/auth/logout', { method: 'POST' })).s === 200);
  const dm = await req('/auth/demo');
  t('acceso de prueba visible y funciona', dm.j.activo === true && (await req('/auth/login', { method: 'POST', body: { username: dm.j.usuario, password: dm.j.clave } })).s === 200 && (await req('/movs')).s === 200);
  await req('/auth/logout', { method: 'POST' });
  t('ingreso rápido como el admin real → 400 (solo cuenta demo)', (await req('/auth/demo-login', { method: 'POST', body: { cuenta: 'admin' } })).s === 400);
  const ra = await req('/auth/demo-login', { method: 'POST', body: { cuenta: 'demo' } });
  t('ingreso rápido con la cuenta demo (modo pruebas)', ra.s === 200 && ra.j.user.username === 'demo');
  await req('/auth/logout', { method: 'POST' });
  t('ingreso rápido sin header CSRF → 403', (await req('/auth/demo-login', { method: 'POST', body: { cuenta: 'demo' }, csrf: false })).s === 403);
  // Tienda
  const cat = await req('/public/tienda/products');
  t('tienda: catálogo con canastas y caja de vino', cat.s === 200 && cat.j.productos.some((p) => p.categoria === 'Canastas') && cat.j.productos.some((p) => p.categoria === 'Cajas de vino') && !cat.j.productos.some((p) => p.categoria === 'Vinos'));
  const can = cat.j.productos.find((p) => p.slug === 'canasta-tierra-vina');
  const ped0 = { items: [{ id: can.id, qty: 2 }], nombre: 'Cliente Ficticio', telefono: '+56 9 2222 2222', direccion: 'Calle Falsa 123', comuna: 'Paine', pago: 'transferencia' };
  t('tienda: pedido sin consentimiento → 400', (await req('/public/tienda/orders', { method: 'POST', body: ped0 })).s === 400);
  t('tienda: pedido sin dirección → 400', (await req('/public/tienda/orders', { method: 'POST', body: { ...ped0, direccion: '', consentimiento: true } })).s === 400);
  const ped = await req('/public/tienda/orders', { method: 'POST', body: { ...ped0, consentimiento: true, items: [{ id: can.id, qty: 2, precio: 1 }] } });
  t('tienda: pedido → 201, precio del servidor (2 × $34.000)', ped.s === 201 && ped.j.total === 68000 && /^CP-\d{4}$/.test(ped.j.numero), JSON.stringify(ped.j));
  cookie = '';
  await req('/auth/login', { method: 'POST', body: { username: 'admin', password: 'NuevaClave-2026' } });
  const filasCuaderno = [
    { fecha: '2023-08-08', encargado: 'Enrique Ahumada', actividades: 'Repique tomates variedad tomks', fila: 4 },
    { fecha: '2024-02-07', encargado: '', actividades: 'Cosecha y  armado de canastas (27)', fila: 36 },
    { fecha: '08/0272024', actividades: 'Cosecha y Armado de Canastas (12)', fila: 37 },
  ];
  const im1 = await req('/bitacora/importar', { method: 'POST', body: { filas: filasCuaderno } });
  t('bitácora: importa, salta repetidas y reporta fechas malas', im1.s === 200 && im1.j.nuevas === 1 && im1.j.repetidas === 1 && im1.j.invalidas[0]?.fila === 37, JSON.stringify(im1.j));
  t('bitácora: reimportar no duplica', (await req('/bitacora/importar', { method: 'POST', body: { filas: filasCuaderno } })).j.nuevas === 0);
  const lsA2 = await req('/bitacora?anio=2023&q=tomates');
  t('bitácora: filtra por año y texto', lsA2.j.total === 1 && lsA2.j.items[0].origen === 'cuaderno' && lsA2.j.anios.join() === '2025,2024,2023');
  t('bitácora: admin edita y borra entradas de otros', (await req(`/bitacora/${bitVen.j.id}`, { method: 'PUT', body: { fecha: '2025-05-13', actividades: 'Corregido por admin' } })).j.editadoPor === 'admin' && (await req(`/bitacora/${bitVen.j.id}`, { method: 'DELETE' })).s === 200 && (await req('/bitacora')).j.total === 2);
  const ords = await req('/admin/tienda/orders');
  t('tienda: admin ve el pedido', ords.s === 200 && ords.j[0].numero === ped.j.numero);
  const antes = (await req('/movs?tipo=venta')).j.count;
  const pg = await req(`/admin/tienda/orders/${ords.j[0].id}`, { method: 'PUT', body: { estado: 'pagado', docTipo: 39, folio: '88001' } });
  const despues = (await req('/movs?tipo=venta')).j.count;
  t('tienda: marcar pagado registra la venta (boleta)', pg.s === 200 && despues === antes + 1 && !!pg.j.movId, JSON.stringify(pg.j.aviso));
  t('tienda: despachado no duplica la venta', (await req(`/admin/tienda/orders/${ords.j[0].id}`, { method: 'PUT', body: { estado: 'despachado' } })).s === 200 && (await req('/movs?tipo=venta')).j.count === despues);
  // Facturación (etapa 1) y cobranza por correo
  const cli = { rut: '11.111.111-1', razonSocial: 'Restaurante Ficticio SpA', giro: 'Restaurante', direccion: 'Av. Siempre Viva 742', comuna: 'Paine', correo: 'pagos@ficticio.cl', telefono: '+56 9 3333 3333' };
  t('facturación: factura sin giro → 400', (await req('/facturacion', { method: 'POST', body: { docTipo: 33, fecha: '2026-11-01', cliente: { ...cli, giro: '' }, items: [{ descripcion: 'Caja', cantidad: 1, precio: 1000 }] } })).s === 400);
  t('facturación: RUT inválido → 400', (await req('/facturacion', { method: 'POST', body: { docTipo: 33, fecha: '2026-11-01', cliente: { ...cli, rut: '11.111.111-2' }, items: [{ descripcion: 'Caja', cantidad: 1, precio: 1000 }] } })).s === 400);
  const fb = await req('/facturacion', { method: 'POST', body: { docTipo: 33, fecha: '2026-11-01', formaPago: 'credito', vence: '2026-11-20', cliente: cli, items: [{ descripcion: 'Canasta semanal', cantidad: 2, precio: 10000 }, { descripcion: 'Despacho', cantidad: 1, precio: 5000, exento: true }] } });
  t('facturación: borrador con IVA y exento', fb.s === 201 && fb.j.estado === 'borrador' && fb.j.neto === 20000 && fb.j.iva === 3800 && fb.j.exento === 5000 && fb.j.total === 28800, JSON.stringify(fb.j));
  const bol = await req('/facturacion', { method: 'POST', body: { docTipo: 39, fecha: '2026-11-02', formaPago: 'contado', cliente: {}, items: [{ descripcion: 'Caja de vino', cantidad: 1, precio: 11900 }] } });
  t('facturación: boleta con IVA incluido', bol.s === 201 && bol.j.neto === 10000 && bol.j.iva === 1900 && bol.j.total === 11900);
  t('facturación: editar borrador', (await req(`/facturacion/${bol.j.id}`, { method: 'PUT', body: { docTipo: 39, fecha: '2026-11-02', formaPago: 'contado', cliente: {}, items: [{ descripcion: 'Caja de vino', cantidad: 2, precio: 11900 }] } })).j.total === 23800);
  t('facturación: eliminar borrador', (await req(`/facturacion/${bol.j.id}`, { method: 'DELETE' })).s === 200);
  const em = await req(`/facturacion/${fb.j.id}/emitir`, { method: 'POST', body: { folio: '1001' } });
  t('facturación: emitir registra la venta por cobrar', em.s === 200 && em.j.estado === 'emitida' && em.j.saldo === 28800 && !!em.j.movId, JSON.stringify(em.j));
  const porCobrar = await req('/finanzas/documentos?tipo=venta&rutKey=111111111');
  t('facturación: aparece en Por cobrar con su vencimiento', porCobrar.j.some((d) => d.folio === '1001' && d.saldo === 28800 && d.vence === '2026-11-20'));
  t('facturación: no se edita ni elimina emitida', (await req(`/facturacion/${fb.j.id}`, { method: 'DELETE' })).s === 400 && (await req(`/facturacion/${fb.j.id}/emitir`, { method: 'POST', body: { folio: '1002' } })).s === 400);
  const fb2 = await req('/facturacion', { method: 'POST', body: { docTipo: 33, fecha: '2026-11-03', cliente: cli, items: [{ descripcion: 'Otra', cantidad: 1, precio: 1000 }] } });
  t('facturación: folio repetido → 409', (await req(`/facturacion/${fb2.j.id}/emitir`, { method: 'POST', body: { folio: '1001' } })).s === 409);
  t('facturación: autocompleta el cliente', (await req('/facturacion/clientes?q=ficticio')).j.some((c) => c.rutKey === '111111111' && c.giro === 'Restaurante'));
  t('cobranza: el contacto toma el correo de la factura', (await req('/finanzas/terceros?tipo=venta')).j.find((x) => x.rutKey === '111111111')?.contacto.correo === 'pagos@ficticio.cl');
  t('contactos: clave __proto__ rechazada', (await req('/finanzas/contactos/__proto__', { method: 'PUT', body: { nombre: 'x' } })).s === 400);
  t('facturación: enviar por correo al cliente', (await req(`/facturacion/${fb.j.id}/enviar`, { method: 'POST', body: {} })).j.envios?.length === 1);
  const envio = await req('/finanzas/cobranza/enviar', { method: 'POST', body: { rutKey: '111111111' } });
  t('cobranza: envío manual por correo queda registrado', envio.s === 200 && envio.j.ok === true && (await req('/finanzas/gestiones?rutKey=111111111')).j.some((g) => g.canal === 'correo'), JSON.stringify(envio.j));
  t('cobranza: config automática se guarda', (await req('/finanzas/cobranza/auto', { method: 'PUT', body: { activo: true, hora: 9, diasAntes: 3, escalones: [30, 1, 7, 7] } })).j.escalones.join() === '1,7,30');
  const plan = await req('/finanzas/cobranza/auto/plan');
  const plc = plan.j.find((p) => p.rutKey === '111111111');
  t('cobranza: plan del día detecta la factura vencida (y omite a quien ya recibió correo hoy)', !!plc && plc.etapa.startsWith('v') && plc.omitir === 'Ya se le envió un recordatorio hoy', JSON.stringify(plan.j));
  const fWa = await req('/facturacion/' + fb.j.id);
  t('facturación: mensaje de WhatsApp listo con número chileno', fWa.j.whatsapp?.telefono === '56933333333' && fWa.j.whatsapp.texto.includes('N° 1001'), JSON.stringify(fWa.j.whatsapp));
  t('facturación: registrar envío por WhatsApp', (await req(`/facturacion/${fb.j.id}/whatsapp`, { method: 'POST', body: {} })).j.envios.some((e) => e.canal === 'whatsapp'));
  const cliB = { ...cli, rut: '22.222.222-2', razonSocial: 'Almacén Solo WhatsApp', correo: '' };
  const fbB = await req('/facturacion', { method: 'POST', body: { docTipo: 33, fecha: '2026-11-01', vence: '2026-11-05', cliente: cliB, items: [{ descripcion: 'Caja', cantidad: 1, precio: 10000 }] } });
  await req(`/facturacion/${fbB.j.id}/emitir`, { method: 'POST', body: { folio: '1500' } });
  const planB = (await req('/finanzas/cobranza/auto/plan')).j.find((p) => p.rutKey === '222222222');
  t('cobranza: cliente con teléfono va por WhatsApp con mensaje listo', planB?.canal === 'whatsapp' && !planB.omitir && planB.texto.includes('1500'), JSON.stringify(planB));
  t('cobranza: el envío automático no lo manda por correo', (await req('/finanzas/cobranza/auto/ejecutar', { method: 'POST', body: {} })).j.porWhatsapp >= 1);
  const waB = await req('/finanzas/cobranza/whatsapp', { method: 'POST', body: { rutKey: '222222222' } });
  t('cobranza: WhatsApp registrado y sale de la lista del día', waB.j.canal === 'whatsapp' && !(await req('/finanzas/cobranza/auto/plan')).j.some((p) => p.rutKey === '222222222' && !p.omitir));
  const ej = await req('/finanzas/cobranza/auto/ejecutar', { method: 'POST', body: {} });
  t('cobranza: ejecutar recordatorios', ej.s === 200 && typeof ej.j.enviados === 'number' && ej.j.errores === 0, JSON.stringify(ej.j));
  const fb3 = await req('/facturacion', { method: 'POST', body: { docTipo: 33, fecha: '2026-11-04', cliente: cli, items: [{ descripcion: 'Error de folio', cantidad: 1, precio: 2000 }] } });
  await req(`/facturacion/${fb3.j.id}/emitir`, { method: 'POST', body: { folio: '1003' } });
  t('facturación: reabrir un folio mal ingresado quita la venta', (await req(`/facturacion/${fb3.j.id}/reabrir`, { method: 'POST', body: {} })).j.estado === 'borrador' && !(await req('/finanzas/documentos?tipo=venta&estado=todos&rutKey=111111111')).j.some((d) => d.folio === '1003'));
  t('facturación: anular emitida exige nota de crédito', (await req(`/facturacion/${fb.j.id}/anular`, { method: 'POST', body: { motivo: 'Error en precio' } })).s === 400);
  const an = await req(`/facturacion/${fb.j.id}/anular`, { method: 'POST', body: { motivo: 'Error en precio', folioNC: '501' } });
  t('facturación: anular con NC deja saldo 0', an.s === 200 && an.j.estado === 'anulada' && an.j.saldo === 0 && !(await req('/finanzas/documentos?tipo=venta&rutKey=111111111')).j.some((d) => d.folio === '1001'), JSON.stringify(an.j));
  const gcF = cat.j.productos.find((p) => p.slug === 'giftcard-cosecha-y-vino-2');
  const pedF = await req('/public/tienda/orders', { method: 'POST', body: { items: [{ id: gcF.id, qty: 1 }], nombre: 'Cliente Ficticio', telefono: '+56 9 2222 2222', pago: 'whatsapp', consentimiento: true, gcPara: 'Persona Ficticia', rut: '11.111.111-1' } });
  const oF = (await req('/admin/tienda/orders')).j.find((o) => o.numero === pedF.j.numero);
  const dp = await req('/facturacion/desde-pedido', { method: 'POST', body: { pedidoId: oF.id, docTipo: 39 } });
  t('facturación: boleta desde pedido con el mismo total', dp.s === 201 && dp.j.total === pedF.j.total && dp.j.pedido === pedF.j.numero, JSON.stringify(dp.j));
  t('facturación: no duplica el borrador del pedido', (await req('/facturacion/desde-pedido', { method: 'POST', body: { pedidoId: oF.id, docTipo: 39 } })).s === 409);
  await req(`/facturacion/${dp.j.id}/emitir`, { method: 'POST', body: { folio: '88900', estadoPago: 'pagado' } });
  const nVentas = (await req('/movs?tipo=venta')).j.count;
  t('facturación: al marcar pagado el pedido facturado no duplica la venta', (await req(`/admin/tienda/orders/${oF.id}`, { method: 'PUT', body: { estado: 'pagado' } })).s === 200 && (await req('/movs?tipo=venta')).j.count === nVentas);
  const prods = await req('/admin/tienda/products');
  const caja = prods.j.productos.find((p) => p.slug === 'caja-cabernet-6');
  t('tienda: editar stock de producto', (await req(`/admin/tienda/products/${caja.id}`, { method: 'PUT', body: { ...caja, stock: 1 } })).s === 200);
  const gcp = cat.j.productos.find((p) => p.slug === 'giftcard-cosecha-y-vino-2');
  t('gift card: sin destinatario → 400', (await req('/public/tienda/orders', { method: 'POST', body: { items: [{ id: gcp.id, qty: 1 }], nombre: 'Cliente Ficticio', telefono: '+56 9 2222 2222', pago: 'whatsapp', consentimiento: true } })).s === 400);
  const gco = await req('/public/tienda/orders', { method: 'POST', body: { items: [{ id: gcp.id, qty: 2 }], nombre: 'Cliente Ficticio', telefono: '+56 9 2222 2222', pago: 'whatsapp', consentimiento: true, gcPara: 'Persona Ficticia', gcMensaje: 'Feliz día' } });
  t('gift card: pedido digital sin dirección → 201', gco.s === 201 && gco.j.entrega === 'digital' && gco.j.total === 40000, JSON.stringify(gco.j));
  const o2 = (await req('/admin/tienda/orders')).j.find((o) => o.numero === gco.j.numero);
  const pg2 = await req(`/admin/tienda/orders/${o2.id}`, { method: 'PUT', body: { estado: 'pagado' } });
  t('gift card: al pagar se emiten 2 códigos', pg2.s === 200 && pg2.j.giftcards.length === 2);
  const gv = await req(`/public/tienda/giftcard/${pg2.j.giftcards[0]}`);
  t('gift card: página pública por código', gv.s === 200 && gv.j.para === 'Persona Ficticia' && gv.j.estado === 'activa');
  t('gift card: marcar canjeada', (await req(`/admin/tienda/giftcards/${pg2.j.giftcards[0]}`, { method: 'PUT', body: { estado: 'canjeada' } })).j.estado === 'canjeada');
  t('gift card: código inexistente → 404', (await req('/public/tienda/giftcard/GC-XXXX-0000')).s === 404);
  // Inventario y canastas
  const inv = await req('/inventario');
  const canP = inv.j.productos.find((p) => p.nombre === 'Canasta Tierra & Viña');
  t('inventario: receta del flyer (15 ingredientes); 12 iniciales − 2 vendidas = 10', inv.s === 200 && canP.receta.length === 15 && canP.disponibles === 10, JSON.stringify(canP && { n: canP.receta.length, d: canP.disponibles }));
  const papas = inv.j.items.find((i) => i.nombre === 'Papas nativas');
  const antesP = papas.disponible;
  const catP = (await req('/public/tienda/products')).j.productos.find((p) => p.slug === 'canasta-tierra-vina');
  t('tienda: muestra contenido y canastas disponibles', catP.contenido.length === 15 && typeof catP.disponibles === 'number');
  const pdc = await req('/public/tienda/orders', { method: 'POST', body: { ...ped0, consentimiento: true, items: [{ id: catP.id, qty: 1 }] } });
  const papas2 = (await req('/inventario')).j.items.find((i) => i.nombre === 'Papas nativas');
  t('inventario: el pedido descuenta 1 kg de papas', pdc.s === 201 && papas2.disponible === antesP - 1, `${antesP} → ${papas2.disponible}`);
  t('inventario: salida mayor al stock → 400', (await req('/inventario/movimientos', { method: 'POST', body: { itemId: papas.id, tipo: 'salida', cantidad: 9999 } })).s === 400);
  t('inventario: entrada de cosecha', (await req('/inventario/movimientos', { method: 'POST', body: { itemId: papas.id, tipo: 'entrada', cantidad: 5, nota: 'Cosecha' } })).j.disponible === papas2.disponible + 5);
  t('tienda: pedido que supera la cosecha → 409', (await req('/public/tienda/orders', { method: 'POST', body: { ...ped0, consentimiento: true, items: [{ id: catP.id, qty: 40 }] } })).s === 409);
  // Finanzas
  const fv = await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha: '2026-10-01', docTipo: 33, folio: '9100', rut: '76.543.210-3', razonSocial: 'Cliente Ficticio', neto: 100000, estadoPago: 'pendiente' } });
  const res1 = await req('/finanzas/resumen');
  t('finanzas: resumen con por cobrar vencido', res1.s === 200 && res1.j.porCobrar.total >= 119000 && res1.j.porCobrar.d31_60 + res1.j.porCobrar.d61_90 + res1.j.porCobrar.d1_30 > 0);
  t('finanzas: abono mayor al saldo → 400', (await req('/finanzas/abonos', { method: 'POST', body: { movId: fv.j.id, fecha: '2026-11-01', monto: 999999 } })).s === 400);
  const ab = await req('/finanzas/abonos', { method: 'POST', body: { movId: fv.j.id, fecha: '2026-11-01', monto: 19000 } });
  t('finanzas: abono parcial deja saldo 100.000', ab.s === 201 && ab.j.saldo === 100000 && ab.j.estadoPago === 'pendiente');
  const cart = 'Fecha;Descripción;Cargos;Abonos;Saldo\n05/11/2026;Transferencia de 76543210-3 Cliente Ficticio;;100.000;500.000\n06/11/2026;Pago proveedor;50.000;;450.000\n';
  const ci = await req('/finanzas/banco/import', { method: 'POST', body: { csv: cart } });
  t('banco: importa cartola (2 movimientos)', ci.s === 201 && ci.j.nuevos === 2, JSON.stringify(ci.j));
  t('banco: reimportar no duplica', (await req('/finanzas/banco/import', { method: 'POST', body: { csv: cart } })).j.nuevos === 0);
  const lstB = (await req('/finanzas/banco?estado=pendiente')).j;
  const bk = lstB.movimientos.find((b) => b.monto === 100000);
  t('banco: propuesta PERFECTO por RUT en la glosa y monto exacto', bk.propuesta?.tipo === 'PERFECTO' && bk.propuesta.asignaciones[0]?.movId === fv.j.id, JSON.stringify(bk.propuesta));
  const sug = await req(`/finanzas/banco/${bk.id}/sugerencias`);
  t('banco: sugiere la factura por monto y RUT', sug.j.candidatos[0]?.id === fv.j.id);
  const con = await req(`/finanzas/banco/${bk.id}/conciliar`, { method: 'POST', body: { asignaciones: [{ movId: fv.j.id, monto: 100000 }] } });
  const docF = (await req('/finanzas/documentos?tipo=venta&estado=todos')).j.find((d) => d.id === fv.j.id);
  t('banco: conciliar marca la factura como pagada', con.s === 200 && docF.saldo === 0 && docF.estadoPago === 'pagado');
  // Motor de cruce (portado de la intranet RIDS)
  const mk = async (folio, neto, fecha = '2026-10-10') => (await req('/movs', { method: 'POST', body: { tipo: 'venta', fecha, docTipo: 33, folio, rut: '76.543.210-3', razonSocial: 'Cliente Ficticio', neto, estadoPago: 'pendiente' } })).j;
  const f1 = await mk('9201', 10000), f2 = await mk('9202', 20000), f3 = await mk('9203', 50000);
  const cart2 = 'Fecha;Descripción;Cargos;Abonos\n'
    + '12/11/2026;PAGO F 9203 OTRO NOMBRE;;59.500\n'
    + '13/11/2026;Transf. 76.543.210-3 pago facturas;;35.700\n'
    + '14/11/2026;TRASPASO ENTRE CUENTAS PROPIAS;;1.000.000\n'
    + '15/11/2026;Deposito sin datos;;777.777\n';
  const ci2 = await req('/finanzas/banco/import', { method: 'POST', body: { csv: cart2, archivo: 'cartola-2.csv' } });
  t('banco: importa segunda cartola', ci2.s === 201 && ci2.j.nuevos === 4, JSON.stringify(ci2.j));
  const lst2 = (await req('/finanzas/banco?estado=pendiente')).j;
  const por = (txt) => lst2.movimientos.find((b) => b.descripcion.includes(txt));
  t('banco: folio en la glosa → PERFECTO aunque no venga el RUT', por('PAGO F 9203')?.propuesta.tipo === 'PERFECTO' && por('PAGO F 9203').propuesta.asignaciones[0].movId === f3.id, JSON.stringify(por('PAGO F 9203')?.propuesta));
  t('banco: dos facturas que suman exacto → COMBINADO', por('pago facturas')?.propuesta.tipo === 'COMBINADO' && por('pago facturas').propuesta.asignaciones.length === 2, JSON.stringify(por('pago facturas')?.propuesta));
  t('banco: sin RUT, folio ni monto → SIN_MATCH', por('Deposito sin datos')?.propuesta.tipo === 'SIN_MATCH');
  const cp = await req('/finanzas/banco/confirmar-perfectos', { method: 'POST', body: { ids: lst2.movimientos.map((b) => b.id) } });
  t('banco: confirmar perfectos en bloque', cp.s === 200 && cp.j.confirmados === 1, JSON.stringify(cp.j));
  const comb = por('pago facturas');
  const cc = await req(`/finanzas/banco/${comb.id}/conciliar`, { method: 'POST', body: { asignaciones: comb.propuesta.asignaciones.map((a) => ({ movId: a.movId, monto: a.monto, accion: a.accion })) } });
  const pag = (id) => req('/finanzas/documentos?tipo=venta&estado=todos').then((r) => r.j.find((d) => d.id === id));
  t('banco: combinado paga ambas facturas', cc.s === 200 && (await pag(f1.id)).saldo === 0 && (await pag(f2.id)).saldo === 0);
  const dh = await req(`/finanzas/banco/${comb.id}/deshacer`, { method: 'POST', body: {} });
  t('banco: deshacer devuelve el saldo', dh.s === 200 && dh.j.estado === 'pendiente' && (await pag(f1.id)).saldo === 11900);
  const tr = por('TRASPASO');
  t('banco: descartar con motivo', (await req(`/finanzas/banco/${tr.id}/clasificar`, { method: 'POST', body: { estado: 'ignorado', motivo: 'TRASPASO' } })).j.motivo === 'TRASPASO');
  const ci3 = await req('/finanzas/banco/import', { method: 'POST', body: { csv: 'Fecha;Descripción;Cargos;Abonos\n20/11/2026;TRASPASO ENTRE CUENTAS PROPIAS;;500.000\n14/11/2026;Deposito sin datos;;777.777\n', archivo: 'cartola-3.csv' } });
  t('banco: pagador descartado antes se descarta solo y marca posible duplicado', ci3.j.autoDescartados === 1 && ci3.j.posibles === 0 && ci3.j.nuevos === 2, JSON.stringify(ci3.j));
  const ci4 = await req('/finanzas/banco/import', { method: 'POST', body: { csv: 'Fecha;Descripción;Monto\n15/11/2026;Deposito sin datos;777.777\n', archivo: 'otra-cuenta.csv', cuenta: 'Otra' } });
  t('banco: mismo día, glosa y monto en otro archivo → posible duplicado', ci4.j.posibles === 1, JSON.stringify(ci4.j));
  t('cobranza: mensaje sugerido', (await req('/finanzas/cobranza/mensaje?rutKey=BOLETAS')).s === 200);
  t('cobranza: registrar gestión', (await req('/finanzas/gestiones', { method: 'POST', body: { rutKey: '765432103', canal: 'whatsapp', nota: 'Recordatorio' } })).s === 201);
  t('sii directo: sin conexión configurada → 400', (await req('/sii/directo/sincronizar', { method: 'POST', body: { desde: '2026-01', hasta: '2026-11' } })).s === 400);
  t('sii directo: RUT inválido → 400', (await req('/sii/directo', { method: 'PUT', body: { metodo: 'clave', rutEmpresa: '77.192.802-9', clave: 'x' } })).s === 400);
  t('sii directo: clave vacía → 400', (await req('/sii/directo', { method: 'PUT', body: { metodo: 'clave', rutEmpresa: '77.192.802-1' } })).s === 400);
  t('sii directo: rango de meses al revés → 400', (await req('/sii/directo/sincronizar', { method: 'POST', body: { desde: '2026-11', hasta: '2026-01' } })).s === 400);
  const est = await req('/sii/directo');
  t('sii directo: estado sin claves', est.s === 200 && est.j.configurado === false && !('clave' in est.j));
  // ---- SII vía BaseAPI (simulado)
  const espSync = async () => { for (let i = 0; i < 100; i++) { const e = await req('/sii/directo'); if (e.j.sync?.estado !== 'corriendo') return e.j; await new Promise((r) => setTimeout(r, 100)); } return null; };
  t('baseapi: proveedor activo', est.j.proveedor === 'baseapi');
  t('baseapi: conectar con clave sin entrar a sii.cl → 200', (await req('/sii/directo', { method: 'PUT', body: { metodo: 'clave', rutEmpresa: '77.192.802-1', rutUsuario: '76.543.210-3', clave: 'clave-ficticia', auto: false, pagadosAntiguos: false } })).s === 200);
  const s1 = await req('/sii/directo/sincronizar', { method: 'POST', body: { desde: '2026-01', hasta: '2026-02' } });
  const r1 = await espSync();
  t('baseapi: sincroniza 2 meses (reintenta tras 429)', s1.s === 202 && r1?.sync?.estado === 'listo' && r1.sync.proveedor === 'baseapi' && r1.sync.ventas === 2 && r1.sync.errores.length === 0, JSON.stringify(r1?.sync));
  t('baseapi: envía la API key y las credenciales', llamadasBaseApi.length > 0 && llamadasBaseApi.every((x) => x.key === 'test-key') && llamadasBaseApi[0].body.rut_empresa === '77192802-1' && llamadasBaseApi[0].body.password === 'clave-ficticia');
  t('baseapi: estado no expone la clave', !JSON.stringify(r1).includes('clave-ficticia'));
  const vEne = (await req('/movs?tipo=venta&desde=2026-01-01&hasta=2026-01-31')).j.items;
  const cpe = vEne.filter((m) => m.docTipo === 48);
  t('baseapi: comprobantes de pago (48) como venta agregada pagada', cpe.length === 1 && cpe[0].total === 2858900 && cpe[0].estadoPago === 'pagado' && cpe[0].origen === 'sii-resumen', JSON.stringify(cpe));
  t('baseapi: factura del detalle incorporada', vEne.some((m) => m.docTipo === 33 && m.folio === '501' && m.origen === 'sii'));
  const cEne = (await req('/movs?tipo=compra&desde=2026-01-01&hasta=2026-01-31')).j.items;
  t('baseapi: compras con nota de crédito y pendiente de acuse', cEne.some((m) => m.docTipo === 61) && cEne.some((m) => m.folio === '777'));
  const cuB = await req('/sii/cuadratura?periodo=2026-01');
  t('baseapi: cuadratura muestra el resumen del mes', cuB.j.ventas.resumenes?.[0]?.docTipo === 48 && cuB.j.ventas.resumenes[0].totalSistema === 2858900 && cuB.j.ventas.soloSistema.length === 0, JSON.stringify(cuB.j.ventas.resumenes));
  const nLlamadas = llamadasBaseApi.length;
  await req('/sii/directo/sincronizar', { method: 'POST', body: { desde: '2026-01', hasta: '2026-02' } });
  const r2 = await espSync();
  t('baseapi: caché, no vuelve a pedir meses guardados', r2.sync.omitidos === 4 && llamadasBaseApi.length === nLlamadas, JSON.stringify(r2.sync));
  await req('/sii/directo/sincronizar', { method: 'POST', body: { desde: '2026-01', hasta: '2026-01', forzar: true } });
  const r3 = await espSync();
  const cpe2 = (await req('/movs?tipo=venta&desde=2026-01-01&hasta=2026-01-31')).j.items.filter((m) => m.docTipo === 48);
  t('baseapi: forzar vuelve a pedir sin duplicar', r3.sync.estado === 'listo' && llamadasBaseApi.length > nLlamadas && cpe2.length === 1);
  const tb = await req('/finanzas/tablero?tipo=venta');
  t('tablero: tarjetas, 5 tramos, 12 meses y documentos', tb.s === 200 && tb.j.tramos.length === 5 && tb.j.serie.length === 12 && Array.isArray(tb.j.documentos) && tb.j.kpis.total === tb.j.documentos.reduce((a, x) => a + x.saldo, 0) && tb.j.kpis.total === tb.j.kpis.porVencer + tb.j.kpis.vencido, JSON.stringify(tb.j.kpis));
  t('tablero: el comprobante 48 cuenta como pagado, no por cobrar', !tb.j.documentos.some((x) => x.docTipo === 48) && tb.j.serie.find((x) => x.mes === '2026-01')?.pagado >= 2858900);
  {
    const iv = tb.j.iva;
    const okFilas = iv && iv.meses.length === 12 && iv.meses.every((x, i) => x.ivaNeto === x.debito - x.credito && x.porPagar >= 0 && x.remanente >= 0
      && x.porPagar - x.remanente === x.ivaNeto - x.remanenteAnterior && (i === 0 || x.remanenteAnterior === iv.meses[i - 1].remanente));
    t('tablero: IVA mensual (débito − crédito, remanente arrastrado, por pagar ≥ 0)', okFilas && iv.actual.mes === tb.j.hoy.slice(0, 7), JSON.stringify(iv?.actual));
    const mv = await req(`/movs?desde=${iv.meses[0].mes}-01`);
    const lista = mv.j.items || mv.j;
    const deb = (ym) => lista.filter((m) => m.tipo === 'venta' && m.fecha.startsWith(ym)).reduce((a, m) => a + (m.docTipo === 61 ? -1 : 1) * (m.iva || 0), 0);
    const conVentas = iv.meses.filter((x) => x.debito);
    t('tablero: IVA débito cuadra con los movimientos del mes', Array.isArray(lista) && conVentas.every((x) => x.debito === deb(x.mes)), JSON.stringify(conVentas.map((x) => [x.mes, x.debito, deb(x.mes)])));
  }
  t('tablero: segunda consulta sale de caché', (await req('/finanzas/tablero?tipo=venta')).j.cache === true && (await req('/finanzas/tablero?tipo=venta&recalcular=1')).j.cache === false);
  // Privacidad
  const pb = await req('/admin/privacidad/buscar?q=prueba@ejemplo.cl');
  t('privacidad: busca datos de un titular', pb.s === 200 && pb.j.resumen.derechos === 1);
  t('privacidad: suprimir requiere confirmación', (await req('/admin/privacidad/suprimir', { method: 'POST', body: { q: 'Prueba Ficticia' } })).s === 400);
  const sp = await req('/admin/privacidad/suprimir', { method: 'POST', body: { q: '+56 9 1111 1111', confirmar: true } });
  t('privacidad: supresión elimina la solicitud', sp.s === 200 && sp.j.solicitudesEliminadas === 1, JSON.stringify(sp.j));
  t('tienda: sin stock suficiente → 409', (await req('/public/tienda/orders', { method: 'POST', body: { ...ped0, consentimiento: true, items: [{ id: caja.id, qty: 3 }] } })).s === 409);
  // Suscripciones con cobro automático (Transbank simulado)
  const pl = await req('/public/suscripciones/planes');
  const canSus = pl.j.productos.find((p) => p.nombre === 'Canasta Tierra & Viña');
  t('suscripción: planes con canastas y 3 frecuencias', pl.s === 200 && canSus && pl.j.frecuencias.length === 3 && pl.j.activo);
  t('suscripción: no ofrece gift cards ni botellas sueltas', !pl.j.productos.some((p) => /Gift|Gran Reserva 20/.test(p.nombre)));
  const alta = { productId: canSus.id, qty: 1, frecuencia: 'semanal', primeraEntrega: pl.j.primeraEntrega, nombre: 'Suscriptora Ficticia', telefono: '+56 9 2222 3333', correo: 'sus@ejemplo.cl', direccion: 'Calle Falsa 123', comuna: 'Paine', consentimiento: true, autorizaCobro: true };
  t('suscripción: sin autorizar cobro → 400', (await req('/public/suscripciones', { method: 'POST', body: { ...alta, autorizaCobro: false } })).s === 400);
  t('suscripción: fecha fuera de plazo → 400', (await req('/public/suscripciones', { method: 'POST', body: { ...alta, primeraEntrega: '2020-01-02' } })).s === 400);
  const sa = await req('/public/suscripciones', { method: 'POST', body: alta });
  t('suscripción: alta → 201 con URL de inscripción', sa.s === 201 && sa.j.url && sa.j.token, JSON.stringify(sa.j));
  const ret = await fetch(`http://127.0.0.1:${PORT}/pago/oneclick/retorno`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'TBK_TOKEN=' + sa.j.token });
  const loc = ret.headers.get('location') || '';
  const kG = new URLSearchParams(loc.split('#')[1]).get('k');
  t('suscripción: retorno de Transbank activa y entrega enlace privado', ret.status === 303 && loc.includes('e=ok') && kG?.length > 20, loc);
  const g = async (p, o = {}) => { const r = await fetch(BASE + '/public/suscripciones' + p, { method: o.method || 'GET', headers: { 'X-Requested-With': 'fetch', 'X-Gestion': o.k ?? kG, ...(o.body ? { 'Content-Type': 'application/json' } : {}) }, body: o.body ? JSON.stringify(o.body) : undefined }); return { s: r.status, j: await r.json() }; };
  const gs = await g('/gestion');
  t('suscripción: gestión muestra tarjeta enmascarada sin token', gs.s === 200 && gs.j.estado === 'activa' && /6623$/.test(gs.j.tarjeta) && !JSON.stringify(gs.j).includes('simu_'));
  t('suscripción: enlace inválido → 404', (await g('/gestion', { k: 'x'.repeat(30) })).s === 404);
  const lsA = await req('/admin/suscripciones');
  const subA = lsA.j.suscripciones.find((x) => x.numero === sa.j.numero);
  t('suscripción: panel lista y no expone el token', lsA.s === 200 && subA && !JSON.stringify(lsA.j).includes('simu_') && lsA.j.kpis.activas >= 1);
  const ordenesAntes = (await req('/admin/tienda/orders')).j.length;
  const cb = await req(`/admin/suscripciones/${subA.id}/accion`, { method: 'POST', body: { accion: 'cobrar' } });
  const ordenes = (await req('/admin/tienda/orders')).j;
  const pedSus = ordenes.find((o) => o.suscripcion === sa.j.numero);
  t('suscripción: cobro aprobado crea pedido pagado', cb.s === 200 && cb.j.resultado.aprobados === 1 && ordenes.length === ordenesAntes + 1 && pedSus?.estado === 'pagado', JSON.stringify(cb.j.resultado));
  t('suscripción: el cobro queda en ventas', (await req('/movs?tipo=venta')).j.items.some((m) => m.pedido === pedSus?.numero && m.origen === 'suscripcion' && m.medioPago === 'credito'));
  t('suscripción: avanza a la próxima entrega', cb.j.proximaEntrega > subA.proximaEntrega);
  const sk = await g('/gestion/accion', { method: 'POST', body: { accion: 'saltar' } });
  t('suscripción: la persona puede saltar una entrega', sk.s === 200 && sk.j.proximaEntrega > cb.j.proximaEntrega);
  t('suscripción: pausar', (await g('/gestion/accion', { method: 'POST', body: { accion: 'pausar' } })).j.estado === 'pausada');
  t('suscripción: reanudar', (await g('/gestion/accion', { method: 'POST', body: { accion: 'reanudar' } })).j.estado === 'activa');
  const cn = await g('/gestion/accion', { method: 'POST', body: { accion: 'cancelar' } });
  t('suscripción: cancelar en línea', cn.s === 200 && cn.j.estado === 'cancelada');
  t('suscripción: cancelada no se puede reanudar', (await g('/gestion/accion', { method: 'POST', body: { accion: 'reanudar' } })).s === 400);
  const pbS = await req('/admin/privacidad/buscar?q=sus@ejemplo.cl');
  t('privacidad: incluye suscripciones sin tokens', pbS.j.resumen.suscripciones === 1 && !JSON.stringify(pbS.j).includes('gestionHash'));
  const { verificarJwt } = await import('../src/lib/proxy.js');
  const crypto = await import('node:crypto');
  const jwt = (pay, sec) => { const e = (o) => Buffer.from(JSON.stringify(o)).toString('base64url'); const h = `${e({ alg: 'HS256', typ: 'JWT' })}.${e(pay)}`; return `${h}.${crypto.createHmac('sha256', sec).update(h).digest('base64url')}`; };
  t('proxy: firma de Netlify válida se acepta', !!verificarJwt(jwt({ iss: 'netlify', site_url: 'x' }, 'secreto-1'), 'secreto-1'));
  t('proxy: firma con otro secreto o emisor se rechaza', !verificarJwt(jwt({ iss: 'netlify' }, 'otro'), 'secreto-1') && !verificarJwt(jwt({ iss: 'yo' }, 'secreto-1'), 'secreto-1') && !verificarJwt('a.b.c', 'secreto-1'));
  if (process.env.DATABASE_URL) {
    await new Promise((r) => setTimeout(r, 300)); // deja terminar el último guardado
    const { default: pg } = await import('pg');
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    const fila = (await c.query('SELECT data FROM petrichor_db WHERE id = 1')).rows[0];
    const resp = (await c.query('SELECT count(*)::int AS n FROM petrichor_respaldos')).rows[0].n;
    await c.end();
    t('postgres: base cifrada (sin texto plano) y respaldo del día', !!fila && !fila.data.toString('latin1').includes('Cliente Ficticio') && resp === 1);
  } else t('archivo de datos cifrado (sin texto plano)', !fs.readFileSync(path.join(DATA, 'db.enc')).toString('latin1').includes('Cliente Ficticio'));
} catch (e) {
  fail++; console.error(e);
} finally {
  srv.kill();
  mock.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log(`\n${ok} correctas, ${fail} fallidas`);
  process.exit(fail ? 1 : 0);
}
