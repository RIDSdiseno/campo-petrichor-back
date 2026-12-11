# Campo Petrichor — Backend (Railway)

API de Campo Petrichor (Node 20+ y Express): usuarios y perfiles, ventas y compras, conexión con el SII vía BaseAPI, cuadratura, tienda, gift cards, suscripciones (Transbank Oneclick), inventario, finanzas, conciliación bancaria y datos personales (Ley 21.719). La base de datos se guarda cifrada (AES-256-GCM) en Postgres (con `DATABASE_URL`) o, en local, en un archivo. El sitio (frontend) se publica aparte en Netlify y reenvía `/api/*` y `/pago/*` a este servicio.

## Publicar en Railway
1. *New Project → Deploy from GitHub repo* y elige este repositorio. Railway lee `railway.json`: instala, inicia con `npm start` y revisa `/api/health`.
2. **Datos en Postgres**: agrega un servicio Postgres al proyecto y en este servicio crea la variable `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`. El backend crea solo las tablas `petrichor_db` (la base completa, cifrada con `DATA_KEY`) y `petrichor_respaldos` (una copia por día, 30 días). `/api/health` muestra `"almacenamiento":"postgres"`. Sin `DATABASE_URL` se usa un archivo: entonces hace falta un volumen en `/data` con `DATA_DIR=/data`, o **los datos se borran en cada despliegue**.
   - Restaurar un respaldo: `UPDATE petrichor_db SET data = (SELECT data FROM petrichor_respaldos WHERE dia = 'AAAA-MM-DD') WHERE id = 1;` y reiniciar el servicio.
3. **Variables** (Service → Variables), guiándote por `.env.example`:
   - `DATA_KEY`: clave de cifrado de la base (64 caracteres hex). Respáldala: sin ella los datos no se pueden leer.
   - `ADMIN_PASSWORD`, `BASEAPI_KEY`
   - `HTTPS=1`, `DEMO_ACCESO=0`, `SEED_DEMO=0`, `TRUST_PROXY=2`. En la nube el servicio **no arranca** con `DEMO_ACCESO=1`, `SEED_DEMO=1`, `TBK_AMBIENTE=simulado` o sin `DATA_KEY`.
   - `NETLIFY_SIGN_SECRET`: secreto largo; el mismo valor va en Netlify como `API_SIGNATURE_TOKEN` (solo acepta peticiones firmadas por Netlify).
   - Correo (cobranza y facturas): `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.
   - `PUBLIC_URL`: dirección pública del **frontend** (Netlify o dominio propio).
   - Transbank cuando corresponda: `TBK_AMBIENTE`, `TBK_COMERCIO`, `TBK_COMERCIO_TIENDA`, `TBK_API_KEY`.
4. *Settings → Networking → Generate Domain*. Esa dirección va en la variable `BACKEND_URL` del frontend en Netlify.

En Railway el servicio entra solo en modo nube (escucha en `0.0.0.0` y confía en los proxies para conocer la IP real del visitante). La descarga diaria del SII (12:00, hora de Chile) y los cobros de suscripciones corren solos mientras el servicio esté encendido.

## Si no puedes entrar con admin
`ADMIN_PASSWORD` solo se usa la primera vez que se crea la base. Para restablecer la clave: en Railway define `ADMIN_PASSWORD` (mín. 10 caracteres, letras y números) y `ADMIN_RESET=1`, redespliega, entra con `admin` y esa clave (pedirá cambiarla) y **luego borra `ADMIN_RESET`**. El registro muestra «ADMIN_RESET: clave del usuario admin restablecida».

## Trabajar en local
```bash
cp .env.example .env
npm install
npm run dev     # API en http://localhost:3890
npm test        # pruebas automáticas (servidor temporal con datos aislados)
```

**Nunca subas `.env` ni la carpeta `data/`** (ya están en `.gitignore`).
Sistema creado por RIDS (rids.cl).
