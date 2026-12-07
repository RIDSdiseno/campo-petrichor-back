// Conexión directa con el SII (adaptado del proyecto SII-RCV de RIDS) para descargar el Registro de Compras y Ventas.
// Dos formas de entrar: RUT + clave tributaria (lo más simple) o certificado digital (.pfx) por semilla/token.
// BETA: se valida con la primera descarga real.
import forge from 'node-forge';
import crypto from 'node:crypto';
import { fmtRut, cleanRut } from './validate.js';

const URLS = {
  1: { semilla: 'https://palena.sii.cl/DTEWS/CrSeed.jws', token: 'https://palena.sii.cl/DTEWS/GetTokenFromSeed.jws', rcv: 'https://www4.sii.cl/consdcvinternetui/services/data/facadeService', ref: 'https://www4.sii.cl' },
  0: { semilla: 'https://maullin.sii.cl/DTEWS/CrSeed.jws', token: 'https://maullin.sii.cl/DTEWS/GetTokenFromSeed.jws', rcv: 'https://www4c.sii.cl/consdcvinternetui/services/data/facadeService', ref: 'https://www4c.sii.cl' },
};
const TIPOS = [33, 34, 39, 41, 43, 46, 56, 61];
const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const tag = (xml, t) => { const m = unesc(xml).match(new RegExp(`<(?:\\w+:)?${t}>([^<]*)</(?:\\w+:)?${t}>`)); return m ? m[1].trim() : null; };

function cargarPfx(pfxBuffer, clave) {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.createBuffer(pfxBuffer.toString('binary'))), false, clave);
  const key = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0]?.key;
  const cert = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]?.[0]?.cert;
  if (!key || !cert) throw new Error('No se pudo leer la clave privada o el certificado del archivo .pfx.');
  const certB64 = forge.util.encode64(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).bytes());
  const hex = (n) => forge.util.encode64(forge.util.hexToBytes(n.toString(16).length % 2 ? '0' + n.toString(16) : n.toString(16)));
  return { key, cert, certB64, modulus: hex(cert.publicKey.n), exponent: hex(cert.publicKey.e) };
}

export function infoCertificado(pfxBuffer, clave) {
  const { cert } = cargarPfx(pfxBuffer, clave);
  const cn = cert.subject.getField('CN')?.value || '';
  return { titular: cn, vence: cert.validity.notAfter.toISOString().slice(0, 10) };
}

function firmarSemilla(semilla, pfxBuffer, clave) {
  const { key, certB64, modulus, exponent } = cargarPfx(pfxBuffer, clave);
  const doc = `<getToken><item><Semilla>${semilla}</Semilla></item></getToken>`;
  const md = forge.md.sha1.create(); md.update(forge.util.encodeUtf8(doc));
  const digest = forge.util.encode64(md.digest().bytes());
  const signedInfo = '<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#"><CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/><SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"/><Reference URI=""><Transforms><Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/></Transforms><DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"/><DigestValue>' + digest + '</DigestValue></Reference></SignedInfo>';
  const ms = forge.md.sha1.create(); ms.update(forge.util.encodeUtf8(signedInfo));
  const firma = forge.util.encode64(key.sign(ms));
  const xml = '<?xml version="1.0"?><getToken><Semilla>' + semilla + '</Semilla>' + signedInfo + '<SignatureValue>' + firma + '</SignatureValue><Modulus>' + modulus + '</Modulus><Exponent>' + exponent + '</Exponent><X509Certificate>' + certB64 + '</X509Certificate></getToken>';
  const esc = xml.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body><getToken><pszXml xsi:type="xsd:string">' + esc + '</pszXml></getToken></soapenv:Body></soapenv:Envelope>';
}

async function soap(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '' }, body, signal: AbortSignal.timeout(30000) });
  return res.text();
}

export async function autenticar(pfxBuffer, clave, ambiente = 1) {
  const u = URLS[ambiente];
  const semXml = await soap(u.semilla, '<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><getSeed/></soapenv:Body></soapenv:Envelope>');
  const semilla = tag(semXml, 'SEMILLA');
  if (!semilla) throw new Error('El SII no entregó la semilla de autenticación.');
  const tokXml = await soap(u.token, firmarSemilla(semilla, pfxBuffer, clave));
  const estado = tag(tokXml, 'ESTADO');
  const token = tag(tokXml, 'TOKEN');
  if (estado !== '00' || !token) throw new Error(`El SII rechazó la autenticación (estado ${estado || '?'}: ${tag(tokXml, 'GLOSA') || 'sin detalle'}).`);
  return token;
}

// Inicio de sesión con RUT y clave tributaria (mismo formulario de sii.cl). Devuelve el TOKEN de la sesión y sus cookies.
export async function loginClave(rutUsuario, clave) {
  const [cuerpo, dv] = fmtRut(rutUsuario).replace(/\./g, '').split('-');
  const body = new URLSearchParams({ rut: cuerpo, dv, referencia: 'https://www4.sii.cl/consdcvinternetui/', 411: '', rutcntr: fmtRut(rutUsuario), clave });
  let res;
  try {
    res = await fetch('https://zeusr.sii.cl/cgi_AUT2000/CAutInicio.cgi', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://zeusr.sii.cl/AUT2000/InicioAutenticacion/IngresoRutClave.html', 'User-Agent': 'Mozilla/5.0 (Macintosh) CampoPetrichor/1.0' }, body, signal: AbortSignal.timeout(30000) });
  } catch { throw new Error('No se pudo conectar con el SII. Revisa la conexión a internet.'); }
  const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter((c) => /=./.test(c));
  const token = cookies.find((c) => c.startsWith('TOKEN='))?.slice(6);
  if (!token) {
    const html = await res.text().catch(() => '');
    if (/bloquead/i.test(html)) throw new Error('El SII indica que la clave está bloqueada. Desbloquéala en sii.cl antes de reintentar.');
    throw new Error('El SII no aceptó el RUT o la clave tributaria. Revísalos (después de varios intentos fallidos el SII bloquea la clave).');
  }
  return { token, cookie: cookies.join('; '), rutUsuario: fmtRut(rutUsuario) };
}

// Sesión para consultar el RCV con cualquiera de las dos formas de entrar.
export async function abrirSesion(c) {
  if (c.metodo === 'clave') return loginClave(c.rutUsuario, c.clave);
  const token = await autenticar(Buffer.from(c.pfx, 'base64'), c.clave, c.ambiente ?? 1);
  return { token, cookie: '', rutUsuario: c.rutCert };
}

async function llamarRcv({ token, cookieSesion, rutCert, rutEmpresa, periodo, operacion, endpoint, tipoDoc, ambiente }) {
  const u = URLS[ambiente];
  const [rc, dc] = fmtRut(rutCert).replace(/\./g, '').split('-');
  const [re, de] = fmtRut(rutEmpresa).replace(/\./g, '').split('-');
  const cookie = cookieSesion ? `${cookieSesion}; RUT_NS=${rc}; DV_NS=${dc}` : `TOKEN=${token}; RUT_NS=${rc}; DV_NS=${dc}; CSESSIONID=${token}`;
  const body = { metaData: { conversationId: token, transactionId: crypto.randomUUID(), namespace: `cl.sii.sdi.lob.diii.consdcv.data.api.interfaces.FacadeService/${endpoint}`, page: null }, data: { rutEmisor: re, dvEmisor: de, ptributario: periodo, operacion, estadoContab: 'REGISTRO', busquedaInicial: true, ...(tipoDoc ? { codTipoDoc: tipoDoc } : {}) } };
  const res = await fetch(`${u.rcv}/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json;charset=utf-8', Accept: 'application/json, text/plain, */*', Cookie: cookie, Referer: `${u.ref}/consdcvinternetui/`, Origin: u.ref }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
  if (res.status === 429) throw new Error('el SII está limitando las consultas (429): espera unas horas y trae menos meses por vez');
  if (!res.ok) throw new Error(`SII respondió ${res.status} en ${endpoint}`);
  return res.json();
}

const pick = (o, ...ks) => { for (const k of ks) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return ''; };
const fecha = (v) => { const s = String(v || ''); const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/); if (m) return `${m[3]}-${m[2]}-${m[1]}`; const n = s.match(/^(\d{4})-(\d{2})-(\d{2})/); return n ? n[0] : ''; };

// Descarga el detalle de compras o ventas de un período (AAAA-MM) y lo devuelve en el mismo formato que la importación CSV.
export async function descargarRcv({ sesion, rutEmpresa, periodo, operacion, ambiente = 1 }) {
  const { token, cookie: cookieSesion, rutUsuario: rutCert } = sesion;
  let errores = 0, ultimoError = '';
  const per = periodo.replace('-', '');
  const endpoint = operacion === 'COMPRA' ? 'getDetalleCompra' : 'getDetalleVenta';
  const rows = [];
  const pausa = Number(process.env.SII_PAUSA_TIPO_MS ?? 400);
  for (const tipoDoc of TIPOS) {
    if (pausa > 0 && tipoDoc !== TIPOS[0]) await new Promise((ok) => setTimeout(ok, pausa));
    let data;
    try { data = await llamarRcv({ token, cookieSesion, rutCert, rutEmpresa, periodo: per, operacion, endpoint, tipoDoc, ambiente }); } catch (e) { errores++; ultimoError = e.message; continue; }
    // Un mes sin documentos es normal; solo cuenta como error si el SII rechaza la sesión o el permiso.
    const msg = String(data?.respEstado?.msgeRespuesta || '');
    if (!(data?.data || []).length && /sesi|token|autoriz|permiso|perfil|acceso/i.test(msg)) { errores++; ultimoError = msg; }
    for (const d of data?.data || []) {
      const rut = `${pick(d, 'detRutDoc', 'rutDoc')}-${pick(d, 'detDvDoc', 'dvDoc')}`;
      const folio = String(pick(d, 'detNroDoc', 'folio')).replace(/\D/g, '');
      if (!folio) continue;
      rows.push({
        docTipo: Number(pick(d, 'detTipoDoc', 'tipoDoc')) || tipoDoc, folio,
        rut: rut.length > 3 ? fmtRut(rut) : '', rutKey: rut.length > 3 ? cleanRut(rut) : '',
        razonSocial: String(pick(d, 'detRznSoc', 'razonSocial')).slice(0, 120), fecha: fecha(pick(d, 'detFchDoc', 'fechaDoc')),
        exento: Number(pick(d, 'detMntExe', 'montoExento')) || 0, neto: Number(pick(d, 'detMntNeto', 'montoNeto')) || 0,
        iva: Number(pick(d, 'detMntIVA', 'detMntIva', 'montoIva')) || 0, total: Number(pick(d, 'detMntTotal', 'montoTotal')) || 0,
      });
    }
  }
  // Si fallaron todas las consultas, no es un mes vacío: es un problema de acceso.
  if (errores === TIPOS.length) throw new Error(/429|limitando/.test(ultimoError) ? `El SII está limitando las consultas (429). No se cambió nada; reintenta en unas horas con menos meses.` : `El SII no entregó el registro (${ultimoError}). Revisa que el RUT que ingresa sea representante de la empresa.`);
  // Si fallaron solo algunos tipos, no se guarda el mes a medias (se conserva lo que ya había).
  if (errores > 0) throw new Error(`descarga incompleta (${errores} de ${TIPOS.length} consultas fallaron: ${ultimoError}); se conservó lo anterior`);
  return rows;
}
