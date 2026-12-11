// Base de datos: un JSON cifrado con AES-256-GCM. Se guarda en Postgres si existe DATABASE_URL (Railway)
// o, si no, en el archivo data/db.enc (trabajo en local). En ambos casos Postgres o el disco solo ven datos cifrados.
//
// Postgres: tabla petrichor_db (una fila con la base cifrada) y petrichor_respaldos (una copia por día, 30 días).
// Al desplegar una versión nueva hay unos segundos en que corren dos instancias: la nueva "toma posesión" de la
// base al iniciar y la anterior, si intenta guardar después, lo detecta y se detiene sin pisar los datos.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let DATA_DIR, FILE, KEY, db, pool = null;
const INSTANCIA = crypto.randomUUID();
const RESPALDO_DIAS = 30;

const empty = () => ({
  users: [], movs: [], sii: [], siiImports: [], siiResumen: [], contacts: [], rights: [], audit: [], bitacora: [],
  meta: { ipSalt: crypto.randomBytes(16).toString('hex'), created: new Date().toISOString() },
});

function loadKey() {
  const env = process.env.DATA_KEY || '';
  if (/^[0-9a-f]{64}$/i.test(env)) return Buffer.from(env, 'hex');
  const kf = path.join(DATA_DIR, '.key');
  const nube = process.env.NUBE === '1' || Boolean(process.env.RAILWAY_ENVIRONMENT);
  if (nube && !fs.existsSync(kf)) {
    console.error('✘ Falta DATA_KEY (64 caracteres hex) en las variables. En la nube la clave de cifrado no se guarda junto a los datos.');
    process.exit(1);
  }
  if (nube) console.warn('[datos] ATENCIÓN: se usa data/.key guardada en el mismo volumen que la base. Copia su contenido a la variable DATA_KEY y borra el archivo.');
  if (!fs.existsSync(kf)) {
    fs.writeFileSync(kf, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    console.warn('[datos] Se generó una clave de cifrado en data/.key. Respáldala o define DATA_KEY en .env.');
  }
  return Buffer.from(fs.readFileSync(kf, 'utf8').trim(), 'hex');
}

const cifrar = () => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(db), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
};
function descifrar(buf) {
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  try {
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    console.error('✘ No se pudo descifrar la base: DATA_KEY no corresponde a estos datos.');
    process.exit(1);
  }
}

// SSL: la red privada de Railway (*.railway.internal) no lo necesita; una dirección pública sí.
// Los datos ya viajan cifrados con AES-256-GCM, por eso no se exige validar el certificado del proxy de Railway.
function sslDe(url) {
  if (process.env.PGSSL === '0') return false;
  let host = '';
  try { host = new URL(url).hostname; } catch { /* se valida al conectar */ }
  if (process.env.PGSSL !== '1' && (/\.railway\.internal$/.test(host) || ['localhost', '127.0.0.1', '::1'].includes(host))) return false;
  return { rejectUnauthorized: false };
}

async function initPostgres() {
  const { default: pg } = await import('pg');
  const url = process.env.DATABASE_URL;
  pool = new pg.Pool({ connectionString: url, ssl: sslDe(url), max: 3, connectionTimeoutMillis: 15_000 });
  pool.on('error', (e) => console.error('[datos] Postgres:', e.message));
  let intento = 0;
  for (;;) {
    try { await pool.query('SELECT 1'); break; } catch (e) {
      if (++intento >= 10) { console.error('✘ No se pudo conectar a Postgres:', e.message); process.exit(1); }
      console.warn(`[datos] Esperando Postgres (${e.message})…`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS petrichor_db (id int PRIMARY KEY, data bytea NOT NULL, instancia text NOT NULL, actualizado timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS petrichor_respaldos (dia date PRIMARY KEY, data bytea NOT NULL, creado timestamptz NOT NULL DEFAULT now())`);
  // Toma posesión y lee la base en una sola operación (la instancia anterior ya no podrá escribir).
  const r = await pool.query('UPDATE petrichor_db SET instancia = $1 WHERE id = 1 RETURNING data', [INSTANCIA]);
  if (r.rowCount) { db = { ...empty(), ...descifrar(r.rows[0].data) }; console.log('[datos] Base cargada desde Postgres.'); return; }
  // Primera vez: si hay una base en archivo (data/db.enc), se traslada a Postgres.
  if (fs.existsSync(FILE)) { db = { ...empty(), ...descifrar(fs.readFileSync(FILE)) }; console.log('[datos] Base trasladada del archivo data/db.enc a Postgres.'); }
  else db = empty();
  await pool.query('INSERT INTO petrichor_db (id, data, instancia) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING', [cifrar(), INSTANCIA]);
}

export async function initStore() {
  DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '../../data'));
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  FILE = path.join(DATA_DIR, 'db.enc');
  KEY = loadKey();
  if (process.env.DATABASE_URL) { await initPostgres(); return db; }
  if (fs.existsSync(FILE)) db = { ...empty(), ...descifrar(fs.readFileSync(FILE)) };
  else { db = empty(); save(); }
  return db;
}

export const getDb = () => db;
export const dataDir = () => DATA_DIR;
export const almacenamiento = () => (pool ? 'postgres' : 'archivo');

// Guardado en Postgres: las llamadas a save() se agrupan y se escriben en orden, una a la vez.
let pendiente = false, escribiendo = null, ultimoRespaldo = '', errorEscritura = null;
const diaCL = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
async function escribir() {
  while (pendiente) {
    pendiente = false;
    const data = cifrar();
    try {
      const r = await pool.query('UPDATE petrichor_db SET data = $1, actualizado = now() WHERE id = 1 AND instancia = $2', [data, INSTANCIA]);
      if (!r.rowCount) {
        console.error('[datos] Otra instancia (versión nueva) tomó la base: esta se detiene sin guardar.');
        process.exit(0);
      }
      errorEscritura = null;
      const hoy = diaCL();
      if (ultimoRespaldo !== hoy) {
        await pool.query('INSERT INTO petrichor_respaldos (dia, data) VALUES ($1, $2) ON CONFLICT (dia) DO UPDATE SET data = EXCLUDED.data, creado = now()', [hoy, data]);
        await pool.query(`DELETE FROM petrichor_respaldos WHERE dia < (CURRENT_DATE - INTERVAL '${RESPALDO_DIAS} days')`);
        ultimoRespaldo = hoy;
      }
    } catch (e) {
      errorEscritura = e.message;
      console.error('[datos] Error al guardar en Postgres (se reintenta):', e.message);
      pendiente = true;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  escribiendo = null;
}

export function save() {
  if (pool) {
    pendiente = true;
    if (!escribiendo) escribiendo = new Promise((r) => setImmediate(r)).then(escribir);
    return;
  }
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, cifrar(), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

// Espera a que lo pendiente quede escrito (al apagar el servidor y en el chequeo de salud).
export async function flush() { while (escribiendo) await escribiendo; }
export async function estadoAlmacen() {
  if (!pool) return { almacenamiento: 'archivo', ok: true };
  try { await pool.query('SELECT 1'); return { almacenamiento: 'postgres', ok: !errorEscritura, ...(errorEscritura ? { error: 'escritura pendiente' } : {}) }; }
  catch { return { almacenamiento: 'postgres', ok: false, error: 'sin conexión' }; }
}
export async function cerrarAlmacen() { await flush(); if (pool) await pool.end(); }

export const newId = () => crypto.randomUUID();

export function audit(user, action, detail = '') {
  db.audit.push({ id: newId(), at: new Date().toISOString(), user: user?.username || '-', action, detail: String(detail).slice(0, 300) });
  if (db.audit.length > 5000) db.audit.splice(0, db.audit.length - 5000);
}

export function hashIp(ip = '') {
  return crypto.createHash('sha256').update(db.meta.ipSalt + ip).digest('hex').slice(0, 24);
}

// Purga solicitudes públicas más antiguas que el plazo de conservación.
export function purgeOld() {
  const meses = Number(process.env.RETENCION_MESES) || 12;
  const limite = new Date();
  limite.setMonth(limite.getMonth() - meses);
  const iso = limite.toISOString();
  const antes = db.contacts.length + db.rights.length;
  db.contacts = db.contacts.filter((c) => c.createdAt >= iso);
  db.rights = db.rights.filter((r) => r.createdAt >= iso || r.estado !== 'cerrado');
  const borrados = antes - (db.contacts.length + db.rights.length);
  if (borrados > 0) { audit(null, 'purga', `${borrados} registros eliminados por plazo de conservación`); save(); }
}
