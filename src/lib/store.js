// Base de datos en un archivo JSON cifrado con AES-256-GCM (data/db.enc).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let DATA_DIR, FILE, KEY, db;

const empty = () => ({
  users: [], movs: [], sii: [], siiImports: [], siiResumen: [], contacts: [], rights: [], audit: [], bitacora: [],
  meta: { ipSalt: crypto.randomBytes(16).toString('hex'), created: new Date().toISOString() },
});

function loadKey() {
  const env = process.env.DATA_KEY || '';
  if (/^[0-9a-f]{64}$/i.test(env)) return Buffer.from(env, 'hex');
  const kf = path.join(DATA_DIR, '.key');
  if (!fs.existsSync(kf)) {
    fs.writeFileSync(kf, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    console.warn('[datos] Se generó una clave de cifrado en data/.key. Respáldala o define DATA_KEY en .env.');
  }
  return Buffer.from(fs.readFileSync(kf, 'utf8').trim(), 'hex');
}

export function initStore() {
  DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '../../data'));
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  FILE = path.join(DATA_DIR, 'db.enc');
  KEY = loadKey();
  if (fs.existsSync(FILE)) {
    const buf = fs.readFileSync(FILE);
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
    db = { ...empty(), ...data };
  } else {
    db = empty();
    save();
  }
  return db;
}

export const getDb = () => db;
export const dataDir = () => DATA_DIR;

export function save() {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(db), 'utf8'), c.final()]);
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, Buffer.concat([iv, c.getAuthTag(), ct]), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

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
