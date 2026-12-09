import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Variables: en local desde backend/.env; en Railway desde las variables del servicio.
dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });

const { default: express } = await import('express');
const { default: helmet } = await import('helmet');
const { default: rateLimit } = await import('express-rate-limit');
const { initStore, purgeOld } = await import('./lib/store.js');
const { csrfGuard, sessionMiddleware } = await import('./lib/auth.js');
const { seed, limpiarDemo } = await import('./seed.js');
const { seedTienda, publicTienda, adminTienda } = await import('./routes/tienda.js');
const { seedInventario } = await import('./routes/inventario.js');

initStore();
seed();
seedTienda();
seedInventario();
// Sin SEED_DEMO=1 se borra cualquier dato de ejemplo que haya quedado de versiones anteriores.
if (process.env.SEED_DEMO !== '1') { const r = limpiarDemo(); if (r.movimientos || r.inventario) console.log('[inicio] Datos de ejemplo eliminados:', JSON.stringify(r)); }
purgeOld();
setInterval(purgeOld, 24 * 3600_000).unref();

const app = express();
const LAN = process.env.LAN === '1';
// Nube (Railway): escucha conexiones externas y confía en los proxies de delante (Netlify y el borde de Railway)
// para conocer la IP real de cada visitante (límite de intentos, bloqueo y rate limit).
const NUBE = process.env.NUBE === '1' || Boolean(process.env.RAILWAY_ENVIRONMENT);
app.disable('x-powered-by');
if (NUBE) app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 2));

// En modo LAN solo se aceptan IPs locales/privadas.
if (LAN) {
  const privada = (ip = '') => /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:(127|10|192\.168|172\.(1[6-9]|2\d|3[01]))\.|f[cd]|fe80)/i.test(ip);
  app.use((req, res, next) => (privada(req.socket.remoteAddress) ? next() : res.status(403).end()));
}

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      'default-src': ["'self'"], 'script-src': ["'self'"], 'style-src': ["'self'"], 'img-src': ["'self'", 'data:'],
      'font-src': ["'self'"], 'connect-src': ["'self'"], 'frame-ancestors': ["'none'"], 'form-action': ["'self'", 'https://webpay3gint.transbank.cl', 'https://webpay3g.transbank.cl'],
      'upgrade-insecure-requests': process.env.HTTPS === '1' ? [] : null,
    },
  },
  strictTransportSecurity: process.env.HTTPS === '1',
}));

// Retorno de Transbank Oneclick (formulario POST desde su sitio, sin header anti-CSRF; se valida por token).
const sus = await import('./routes/suscripciones.js');
const pagoLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
app.all('/pago/oneclick/retorno', pagoLimit, express.urlencoded({ extended: false, limit: '10kb' }), (req, res, next) => sus.retornoOneclick(req, res).catch(next));
app.all('/pago/simulado', pagoLimit, express.urlencoded({ extended: false, limit: '10kb' }), sus.paginaSimulada);
app.use('/api', rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false }));
app.use('/api/sii/import', express.json({ limit: '5mb' }));
app.use('/api/bitacora/importar', express.json({ limit: '5mb' }));
app.use('/api', express.json({ limit: '1mb' }));
app.use('/api', csrfGuard, sessionMiddleware);
app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

app.get('/api/health', (_req, res) => res.json({ ok: true, servicio: 'campo-petrichor', hora: new Date().toISOString() }));
app.use('/api/auth', (await import('./routes/auth.js')).default);
app.use('/api/public', (await import('./routes/public.js')).default);
app.use('/api/public/tienda', publicTienda);
app.use('/api/admin/tienda', adminTienda);
app.use('/api/public/suscripciones', sus.publicSus);
app.use('/api/admin/suscripciones', sus.adminSus);
app.use('/api/inventario', (await import('./routes/inventario.js')).default);
app.use('/api/finanzas', (await import('./routes/finanzas.js')).default);
app.use('/api/movs', (await import('./routes/movs.js')).default);
const siiMod = await import('./routes/sii.js');
siiMod.iniciarSyncAutomatica();
app.use('/api/sii', siiMod.default);
app.use('/api/bitacora', (await import('./routes/bitacora.js')).default);
app.use('/api/dashboard', (await import('./routes/dashboard.js')).default);
app.use('/api/admin', (await import('./routes/admin.js')).default);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Ruta no encontrada.' }));

// Errores (JSON mal formado, cuerpo muy grande, etc.)
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'El contenido es demasiado grande.' });
  console.error(err);
  res.status(500).json({ error: 'Error interno.' });
});

const PORT = Number(process.env.PORT) || 3890;
const HOST = NUBE || LAN ? '0.0.0.0' : '127.0.0.1';
sus.iniciarCobrosAutomaticos();
app.listen(PORT, HOST, () => {
  console.log(`API de Campo Petrichor lista en http://${NUBE ? '0.0.0.0' : 'localhost'}:${PORT}${NUBE ? '  (modo nube)' : LAN ? '  (abierto a la red local)' : ''}`);
});
