// Datos iniciales: usuario admin y (opcional) movimientos de EJEMPLO ficticios marcados demo:true.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb, save, newId, dataDir, audit } from './lib/store.js';
import { hashPassword, passwordIssue } from './lib/auth.js';
import { rutDv, fmtRut, calcMontos, cleanRut } from './lib/validate.js';

const rut = (n) => fmtRut(String(n) + rutDv(String(n)));

export const DEMO = { usuario: 'demo', clave: 'Demo-Petrichor-2026' };

export function seed() {
  const db = getDb();
  // Recuperación: con ADMIN_RESET=1 la clave del usuario "admin" pasa a ser ADMIN_PASSWORD (y se reactiva).
  // Uso: definir ADMIN_RESET=1 en Railway, redesplegar, entrar, y luego BORRAR ADMIN_RESET.
  if (process.env.ADMIN_RESET === '1') {
    const adm = db.users.find((u) => u.username === 'admin');
    const pw = process.env.ADMIN_PASSWORD || '';
    const issue = passwordIssue(pw);
    if (!adm) console.log('[inicio] ADMIN_RESET: no existe el usuario admin (se creará con ADMIN_PASSWORD).');
    else if (issue) console.log(`[inicio] ADMIN_RESET ignorado: ADMIN_PASSWORD no sirve (${issue})`);
    else if (db.meta.adminResetHuella === crypto.createHash('sha256').update(db.meta.ipSalt + pw).digest('hex')) {
      console.warn('[inicio] ADMIN_RESET sigue definido pero esa clave ya se aplicó: no se vuelve a restablecer. Quita ADMIN_RESET de las variables.');
    } else {
      Object.assign(adm, { pass: hashPassword(pw), mustChange: true, active: true });
      db.meta.adminResetHuella = crypto.createHash('sha256').update(db.meta.ipSalt + pw).digest('hex');
      audit({ username: 'sistema' }, 'admin_clave_restablecida', 'ADMIN_RESET=1 al iniciar');
      console.log('[inicio] ADMIN_RESET: clave del usuario admin restablecida a ADMIN_PASSWORD. Quita ADMIN_RESET de las variables.');
    }
  }
  // Usuario de prueba: existe y está activo solo con DEMO_ACCESO=1; si se apaga, queda desactivado.
  const demo = db.users.find((u) => u.username === DEMO.usuario);
  if (process.env.DEMO_ACCESO === '1') {
    if (!demo) db.users.push({ id: newId(), username: DEMO.usuario, name: 'Usuario de prueba', role: 'admin', pass: hashPassword(DEMO.clave), mustChange: false, active: true, demo: true, createdAt: new Date().toISOString() });
    else Object.assign(demo, { active: true, mustChange: false, pass: hashPassword(DEMO.clave) });
    console.log(`[inicio] Acceso de prueba ACTIVO: usuario ${DEMO.usuario} (apágalo con DEMO_ACCESO=0 antes de publicar).`);
  } else if (demo && demo.active) {
    demo.active = false;
    console.log('[inicio] Acceso de prueba desactivado.');
  }
  if (!db.users.some((u) => !u.demo)) {
    const pass = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url') + '7a';
    db.users.push({ id: newId(), username: 'admin', name: 'Administración', role: 'admin', pass: hashPassword(pass), mustChange: true, active: true, createdAt: new Date().toISOString() });
    if (!process.env.ADMIN_PASSWORD) {
      const f = path.join(dataDir(), 'ADMIN_INICIAL.txt');
      try { fs.writeFileSync(f, `usuario: admin\nclave: ${pass}\n(se pide cambiarla al entrar; borra este archivo después)\n`, { mode: 0o600 }); } catch { /* sin acceso */ }
      console.log(`[inicio] Usuario admin creado. Clave inicial guardada en ${f} (bórralo tras el primer ingreso).`);
    } else console.log('[inicio] Usuario admin creado con la clave de ADMIN_PASSWORD (.env).');
  }
  if (process.env.SEED_DEMO === '1' && !db.meta.demoSeeded) {
    let s = 7;
    const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
    const clientes = [[76111111, 'Restaurante Demo SpA'], [77222222, 'Almacén Ejemplo Ltda.'], [76333333, 'Colegio Demo']];
    const proveedores = [[76444444, 'Semillas Ejemplo SpA', 'Semillas y plantines'], [77555555, 'Insumos Orgánicos Demo', 'Compost e insumos'], [76666666, 'Envases Ejemplo Ltda.', 'Botellas y corchos'], [77777777, 'Riego Demo SpA', 'Riego']];
    const hoy = new Date();
    let folioV = 1000, folioB = 5000, folioC = 300;
    const add = (m) => db.movs.push({ id: newId(), ...m, ...calcMontos(m.docTipo, m), rutKey: cleanRut(m.rut), origen: 'manual', demo: true, createdBy: 'demo', createdAt: new Date().toISOString() });
    for (let k = 5; k >= 0; k--) {
      const base = new Date(hoy.getFullYear(), hoy.getMonth() - k, 1);
      const ym = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}`;
      const dia = () => `${ym}-${String(1 + Math.floor(rnd() * (k === 0 ? Math.max(1, hoy.getDate() - 1) : 27))).padStart(2, '0')}`;
      for (let i = 0; i < 6; i++) add({ tipo: 'venta', fecha: dia(), docTipo: 39, folio: String(folioB++), rut: '', razonSocial: '', categoria: 'Canastas de hortalizas', detalle: 'Canasta semanal (ejemplo)', total: 18000 + Math.round(rnd() * 6) * 1000, medioPago: 'transferencia', estadoPago: 'pagado' });
      for (let i = 0; i < 2; i++) add({ tipo: 'venta', fecha: dia(), docTipo: 39, folio: String(folioB++), rut: '', razonSocial: '', categoria: 'Vino', detalle: 'Caja 6 botellas Cabernet Sauvignon (ejemplo)', total: 90000, medioPago: 'debito', estadoPago: 'pagado' });
      const c = clientes[Math.floor(rnd() * 2)];
      add({ tipo: 'venta', fecha: dia(), docTipo: 33, folio: String(folioV++), rut: rut(c[0]), razonSocial: c[1], categoria: 'Hortalizas', detalle: 'Venta mayorista (ejemplo)', neto: 120000 + Math.round(rnd() * 10) * 10000, medioPago: 'transferencia', estadoPago: k === 0 ? 'pendiente' : 'pagado' });
      add({ tipo: 'venta', fecha: dia(), docTipo: 39, folio: String(folioB++), rut: '', razonSocial: '', categoria: 'Experiencias', detalle: 'Cosecha y Vino (ejemplo)', total: 35000 * (4 + Math.floor(rnd() * 8)), medioPago: 'transferencia', estadoPago: 'pagado' });
      add({ tipo: 'venta', fecha: dia(), docTipo: 0, folio: '', rut: '', razonSocial: '', categoria: 'Feria', detalle: 'Venta en feria sin boleta (ejemplo)', total: 25000 + Math.round(rnd() * 20) * 1000, medioPago: 'efectivo', estadoPago: 'pagado' });
      for (const p of proveedores) if (rnd() > 0.25) add({ tipo: 'compra', fecha: dia(), docTipo: 33, folio: String(folioC++), rut: rut(p[0]), razonSocial: p[1], categoria: p[2], detalle: `${p[2]} (ejemplo)`, neto: 40000 + Math.round(rnd() * 20) * 5000, medioPago: 'transferencia', estadoPago: k === 0 && rnd() > 0.5 ? 'pendiente' : 'pagado' });
    }
    db.meta.demoSeeded = true;
    console.log('[inicio] Movimientos de ejemplo cargados (ficticios). Bórralos desde Usuarios → Datos de ejemplo.');
  }
  save();
}

// Quita todo lo que se cargó de ejemplo: movimientos ficticios (y sus abonos, contactos y gestiones de cobranza)
// y las cantidades de ejemplo del inventario (quedan en 0 hasta que se ingrese el conteo real).
export function limpiarDemo(por = 'sistema') {
  const db = getDb();
  const demos = new Set((db.movs || []).filter((m) => m.demo).map((m) => m.id));
  const ruts = new Set((db.movs || []).filter((m) => m.demo && m.rutKey).map((m) => m.rutKey));
  for (const m of db.movs || []) if (!m.demo && m.rutKey) ruts.delete(m.rutKey);
  db.movs = (db.movs || []).filter((m) => !m.demo);
  const abonos = (db.abonos || []).length;
  if (db.abonos) db.abonos = db.abonos.filter((a) => !demos.has(a.movId));
  if (db.contactosFin) for (const k of ruts) delete db.contactosFin[k];
  if (db.gestiones) db.gestiones = db.gestiones.filter((g) => !ruts.has(g.rutKey));
  let items = 0;
  for (const it of db.items || []) {
    if (!it.demo) continue;
    if (it.disponible) db.stockMovs.push({ id: newId(), itemId: it.id, item: it.nombre, tipo: 'ajuste', cantidad: -it.disponible, ref: 'Se quitó la cantidad de ejemplo', por, at: new Date().toISOString() });
    it.disponible = 0;
    it.demo = false;
    items++;
  }
  // Movimientos de stock de ejemplo (sin pedidos reales asociados) dejan de mostrarse
  db.meta.demoSeeded = true;
  db.meta.demoLimpio = true;
  const r = { movimientos: demos.size, abonos: abonos - (db.abonos || []).length, contactos: ruts.size, inventario: items };
  if (demos.size || items) audit(null, 'borrar_demo', JSON.stringify(r));
  save();
  return r;
}
