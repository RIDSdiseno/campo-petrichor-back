# Campo Petrichor — Backend (Railway)

API de Campo Petrichor (Node 20+ y Express): usuarios y perfiles, ventas y compras, conexión con el SII vía BaseAPI, cuadratura, tienda, gift cards, suscripciones (Transbank Oneclick), inventario, finanzas, conciliación bancaria y datos personales (Ley 21.719). La base de datos es un archivo cifrado (AES-256-GCM). El sitio (frontend) se publica aparte en Netlify y reenvía `/api/*` y `/pago/*` a este servicio.

## Publicar en Railway
1. *New Project → Deploy from GitHub repo* y elige este repositorio. Railway lee `railway.json`: instala, inicia con `npm start` y revisa `/api/health`.
2. **Volumen**: *Add Volume* montado en `/data` y variable `DATA_DIR=/data`. **Sin volumen los datos se borran en cada despliegue.**
3. **Variables** (Service → Variables), guiándote por `.env.example`:
   - `DATA_KEY`: clave de cifrado de la base (64 caracteres hex). Respáldala: sin ella los datos no se pueden leer.
   - `ADMIN_PASSWORD`, `BASEAPI_KEY`
   - `HTTPS=1`, `DEMO_ACCESO=0`, `SEED_DEMO=0`, `TRUST_PROXY=2`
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
