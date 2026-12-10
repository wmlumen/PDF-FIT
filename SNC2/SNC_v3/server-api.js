import express from 'express';
import compression from 'compression';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { PLANS, resolvePlan, canCreateProject, canCreateExpediente, canExport } from './js/plans.js';
import { evaluarAccesoCatastro } from './js/catastroAccess.js';
import { crearRouterAltaPago } from './js/onboardingPayments.v2.js';
import { bootstrapAdminConfigurado } from './js/adminBootstrap.v2.js';
import { calcularCatalogoCompleto } from './js/vepMetrics.js';
import { evaluarRestriccionesAmbientales } from './js/ambientalEngine.js';
import { evaluarCompatibilidadUso } from './js/poutEngine.js';
import * as turf from '@turf/turf';
import { ENV } from './config.env.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Backend de base de datos determinista (A1-3): DB_BACKEND=sqlite|firestore (default: sqlite)
const DB_BACKEND = process.env.DB_BACKEND || 'sqlite';
let dbModule;
if (DB_BACKEND === 'firestore') {
  try {
    dbModule = require('./js/firestore-db.cjs');
    logger.debug('[DB] Usando backend Firestore');
  } catch (err) {
    logger.error('[DB FATAL] Error cargando backend Firestore solicitado:', err.message);
    process.exit(1);
  }
} else {
  dbModule = require('./db.cjs');
  logger.debug('[DB] Usando backend SQLite');
}
const { dbAPI, migrateFromJson, runJsonMigration } = dbModule;
// Módulo 9 — mesa de entrada. Estaba implementado en db.cjs pero sin ningún endpoint
// que lo expusiera, así que el circuito de estados era inalcanzable desde la app.
const WORKFLOW_EXPEDIENTE = dbModule.WORKFLOW_EXPEDIENTE || {};
const transicionarExpediente = dbModule.transicionarExpediente || null;
const exigeHomologacion = dbModule.exigeHomologacion || (() => false);
const expediente_historial = dbModule.expediente_historial || null;
// Fase 11 (auditoria estrategica de modelo de datos, 2026-10-23): solo existe
// en el backend SQLite por ahora (db.cjs); con DB_BACKEND=firestore se omite
// en vez de romper el arranque — ver docs/AUDITORIA_ESTRATEGICA_MODELO_DATOS_2026-10-23.md.
const syncParcelasFromGeojson = dbModule.syncParcelasFromGeojson || (async () => []);

import { sendRecoveryEmail, sendWelcomeEmail, sendAdminAlert } from './js/mailer.js';
import redticketPkg from './redticketRuntime.v2.cjs';
import { verifyWebhook } from './js/redticket-payments.js';
import { logger } from './js/logger.js';
import * as oficial from './oficialCatastro.js';
import * as dnit from './dnitServicio.js';
import * as morosidad from './morosidadServicio.js';
import * as identidad from './identidadServicio.js';
import * as edificios from './edificiosServicio.js';
import * as parcelario from './parcelarioLocal.js';
import * as asentamientos from './asentamientosServicio.js';
import * as municipio from './municipioServicio.js';
import * as plataforma from './plataformaServicio.js';
import * as invitacionesFunc from './invitacionesFuncionarioServicio.js';
import { crearMunicipioFuncionariosDemoRouter } from './municipioFuncionariosDemoApi.v2.js';
import * as lotesVinculados from './lotesVinculadosServicio.js';
import * as gestion from './gestionMunicipalServicio.js';
import * as ciudadano from './ciudadanoServicio.js';
import * as patentesMunicipal from './municipalPatentesServicio.js';
import * as notificacionesCiudadano from './ciudadanoNotificacionesServicio.js';
import { colorearTerrarium } from './hipsometria.js';
import * as curvas from './curvasServicio.js';
import * as poutAma from './poutAmaServicio.js';
import * as clima from './climaServicio.js';
import { tileABbox } from './js/pmtilesGenerador.js';
import { DEPARTAMENTOS_PY_DATA, DEPARTAMENTOS_NOMBRES } from './js/deptos-data.js';
import * as escorrentia from './escorrentiaServicio.js';
const { hasRedTicketConfig, createCharge, getCharge, getCheckoutByToken } = redticketPkg;
// PM-16: módulos raster (GDAL, TiTiler, COG)
const { execFile } = await import('node:child_process');
const { promisify } = await import('node:util');
const execFileAsync = promisify(execFile);
const { promisifyGet, promisifyRun, promisifyQuery } = await import('./db.cjs');

const PORT = ENV.PORT;
const __dirname = join(process.cwd());
const JWT_SECRET = ENV.JWT_SECRET;
const JWT_EXPIRES = ENV.JWT_EXPIRES;

const app = express();

// Perf (auditoria rendimiento 2026-10-23, P-05): sin compresion, las respuestas
// JSON con GeoJSON/state_json y los estaticos .geojson viajaban sin gzip/brotli.
app.use(compression());

// Publicar únicamente recursos que el navegador necesita. Nunca servir la raíz
// del repositorio: contiene SQLite, hashes, configuración y código backend.
const STATIC_OPTIONS = { dotfiles: 'deny', fallthrough: true, index: false, maxAge: ENV.NODE_ENV === 'production' ? '1h' : 0 };
app.use('/css', express.static(join(__dirname, 'css'), STATIC_OPTIONS));
app.use('/js', express.static(join(__dirname, 'js'), STATIC_OPTIONS));
app.use('/img', express.static(join(__dirname, 'img'), STATIC_OPTIONS));
app.use('/Pout', express.static(join(__dirname, 'Pout'), STATIC_OPTIONS));
app.use('/Cambio_climatico', express.static(join(__dirname, 'Cambio_climatico'), STATIC_OPTIONS));
// Capas POUT municipales descargadas de visores públicos (scripts/arcgis-capas.py), sin datos personales.
// Índice de las carpetas de capas municipales: la raíz de cada carpeta muestra su capas.json.
app.get(['/data/pout_filadelfia/', '/data/pout_municipal/:muni/'], (req, res) => {
  const dir = req.params.muni ? join(__dirname, 'data', 'pout_municipal', String(req.params.muni).replace(/[^\w-]/g, '')) : join(__dirname, 'data', 'pout_filadelfia');
  const f = join(dir, 'capas.json');
  if (!existsSync(f)) return res.status(404).json({ error: 'Sin capas' });
  const m = JSON.parse(readFileSync(f, 'utf8'));
  res.json({ ...m, capas: m.capas.map(c => ({ ...c, url: `${req.baseUrl}${req.path}${c.archivo}` })) });
});
app.use('/data/pout_filadelfia', express.static(join(__dirname, 'data', 'pout_filadelfia'), STATIC_OPTIONS));
app.use('/data/pout_municipal', express.static(join(__dirname, 'data', 'pout_municipal'), STATIC_OPTIONS));
// Fix P3-4 (2026-10-19): index.html referencia /favicon.svg pero no existía y
// no había ruta que lo sirviera (404). Se publica como recurso estático.
app.get('/favicon.svg', (req, res) => res.sendFile(join(__dirname, 'favicon.svg')));
app.get('/apple-touch-icon.png', (req, res) => res.sendFile(join(__dirname, 'apple-touch-icon.png')));

const PUBLIC_HTML_FILES = new Map([
  ['/index.html', 'index.html'],
  ['/panel.html', 'Cambio_climatico/panel.html'],
  ['/lumen.html', 'lumen.html'],
  ['/lumen', 'lumen.html'],
  ['/login-directo.html', 'login-directo.html'],
  ['/login-safe.html', 'login-safe.html'],
  ['/register.html', 'planes.html'],
  ['/planes.html', 'planes.html'],
  ['/recover.html', 'recover.html'],
  ['/terms.html', 'terms.html'],
  ['/privacy.html', 'privacy.html'],
  // Panel de herramientas y catálogo (registro de uso). Mismo espíritu que visor-3d:
  // solo se publica el HTML, nunca la raíz del repositorio.
  ['/panel-herramientas.html', 'panel-herramientas.html'],
  ['/panel-herramientas', 'panel-herramientas.html'],
  ['/herramientas.html', 'herramientas.html'],
  ['/herramientas', 'herramientas.html'],
  // Administración de la cuenta: dependencias y usuarios del organismo.
  ['/cuenta.html', 'cuenta.html'],
  ['/cuenta', 'cuenta.html'],
  ['/terrain-profile-viewer.html', 'terrain-profile-viewer.html'],
  ['/terrain-profile-viewer', 'terrain-profile-viewer.html'],
  ['/integrado.html', 'integrado.html'],
  ['/integrado', 'integrado.html'],
  ['/integrate.js', 'integrate.js'],
  ['/report_test.html', 'report_test.html']
]);

for (const [route, file] of PUBLIC_HTML_FILES) {
  app.get(route, (req, res) => res.sendFile(join(__dirname, file)));
}

// Municipal app (presentación oficial Ley 3966/2010)
// Informe municipal de un lote según su actividad (diseño basado en docs/disenos/dictamen-maqueta.html).
app.get('/municipal/informe-lote.html', (req, res) => res.sendFile(join(__dirname, 'municipal', 'informe-lote.html')));
app.get('/municipal/uso-inspector.html', (req, res) => res.sendFile(join(__dirname, 'municipal', 'uso-inspector.html')));
app.get('/municipal/admin.html', (req, res) => res.sendFile(join(__dirname, 'municipal', 'admin.html')));
app.get('/municipal/registro-funcionario.html', (req, res) => res.sendFile(join(__dirname, 'municipal', 'registro-funcionario.html')));
app.get('/admin/plataforma.html', (req, res) => res.sendFile(join(__dirname, 'admin', 'plataforma.html')));
app.get('/admin/capas.html', (req, res) => res.sendFile(join(__dirname, 'admin', 'capas.html')));
app.get(['/municipal', '/municipal/', '/municipal/index.html', '/index-municipal.html'], (req, res) => {
  res.sendFile(join(__dirname, 'municipal', 'index.html'));
});

// Portal Ciudadano (consulta pública de parcelas catastrales SNC 551/2023)
app.get(['/ciudadano', '/ciudadano/', '/ciudadano/index.html', '/index-ciudadano.html'], (req, res) => {
  res.sendFile(join(__dirname, 'ciudadano', 'index.html'));
});

// Portal Notarial (Escribanías Públicas & Seguridad Inmobiliaria)
app.get(['/notarial', '/notarial/', '/notarial/index.html', '/Notarial', '/Notarial/', '/Notarial/index.html', '/index-notarial.html'], (req, res) => {
  res.sendFile(join(__dirname, 'notarial', 'index.html'));
});

// Portal Administrador / Super Administrador
app.get(['/admin', '/admin/', '/admin/index.html', '/superadmin', '/superadmin/', '/superadmin/index.html'], (req, res) => {
  res.sendFile(join(__dirname, 'admin', 'index.html'));
});

// Módulo de Cambio Climático y Decision Intelligence (SNC-CC / MHC-PY)
app.get(['/panel', '/panel.html', '/Cambio_climatico', '/Cambio_climatico/', '/Cambio_climatico/panel.html', '/panel-clima.html'], (req, res) => {
  res.sendFile(join(__dirname, 'Cambio_climatico', 'panel.html'));
});

// Único dataset local requerido por la validación geográfica del frontend.
app.get('/data/DISTRITOS_PY_CNPV2022.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'DISTRITOS_PY_CNPV2022.geojson'));
});
// Capa de referencia nacional (grupo "Paraguay" del panel): versiones ligeras,
// aptas para cargarse enteras en el navegador (no el corpus crudo de 1.Paraguay/).
app.get('/data/deptos_py_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'deptos_py_light.geojson'));
});
app.get('/data/distritos_py_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'distritos_py_light.geojson'));
});
app.get('/data/barrios_asuncion_central_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'barrios_asuncion_central_light.geojson'));
});
app.get('/data/manzanas_asuncion_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'manzanas_asuncion_light.geojson'));
});
app.get('/data/residencial_py_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'residencial_py_light.geojson'));
});
app.get('/data/barrios_py_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'barrios_py_light.geojson'));
});
app.get('/data/casco_urbano_snc.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'casco_urbano_snc.geojson'));
});
// Hidrografia oficial nacional, solo rios/arroyos/canales/lagunas/embalses CON nombre y geometria
// simplificada para el navegador (ver scripts/hidrografia-oficial.mjs); la version completa (incluye
// cauces sin nombre) se sirve bbox-filtrada por /api/v3/hidrografia, no entera por esta ruta.
app.get('/data/hidrografia_py_light.geojson', (req, res) => {
  res.sendFile(join(__dirname, 'data', 'hidrografia_py_light.geojson'));
});
// Datos municipales (capas por municipio, ej: piribebuy) — única carpeta de datos municipales.
// Carpeta canónica numerada (ver AGENTS.md §3.1): data/2.Municipal/<muniId>/...
app.use('/data/municipal', express.static(join(__dirname, 'data', '2.Municipal'), STATIC_OPTIONS));
app.use('/data/edificios', express.static(join(__dirname, 'data', 'edificios'), STATIC_OPTIONS));
// Alias retrocompatible: /data/piribebuy → /data/municipal/piribebuy.
app.use('/data/piribebuy', express.static(join(__dirname, 'data', '2.Municipal', 'piribebuy'), STATIC_OPTIONS));
app.use('/data/snc_estadisticas', express.static(join(__dirname, 'data', 'snc_estadisticas'), STATIC_OPTIONS));
// Referencias comerciales OSM (negocios/puntos de comercio del mapa) para uso-inspector.
// Generado por scripts/descargar_comercios_osm.mjs. Solo lectura, datos abiertos OSM.
app.use('/data/comercios_osm', express.static(join(__dirname, 'data', 'comercios_osm'), STATIC_OPTIONS));

// Dependencias del frontend servidas localmente (sin depender de CDNs).
// Whitelist explícita: nunca se sirve node_modules/ completo.
const VENDOR_FILES = new Map([
  ['/vendor/leaflet.js', 'node_modules/leaflet/dist/leaflet.js'],
  ['/vendor/leaflet.css', 'node_modules/leaflet/dist/leaflet.css'],
  ['/vendor/turf.min.js', 'node_modules/@turf/turf/turf.min.js'],
  ['/vendor/proj4.js', 'node_modules/proj4/dist/proj4.js'],
  ['/vendor/xlsx.full.min.js', 'node_modules/xlsx/dist/xlsx.full.min.js'],
  ['/vendor/xlsx.mjs', 'node_modules/xlsx/xlsx.mjs'],
  ['/vendor/jszip.min.js', 'node_modules/jszip/dist/jszip.min.js'],
  ['/vendor/jspdf.umd.min.js', 'node_modules/jspdf/dist/jspdf.umd.min.js'],
  ['/vendor/jspdf.plugin.autotable.min.js', 'node_modules/jspdf-autotable/dist/jspdf.plugin.autotable.min.js'],
  ['/vendor/shpwrite.js', 'node_modules/shp-write/shpwrite.js'],
  ['/vendor/dxf-parser.js', 'node_modules/dxf-parser/dist/dxf-parser.js'],
  ['/vendor/dom-to-image.min.js', 'node_modules/dom-to-image/dist/dom-to-image.min.js'],
  ['/vendor/docx.mjs', 'node_modules/docx/dist/index.mjs']
]);
for (const [route, rel] of VENDOR_FILES) {
  app.get(route, (req, res) => res.sendFile(join(__dirname, rel)));
}

// Font Awesome (CSS + webfonts): se sirve el paquete completo (solo CSS/fuentes).
app.use('/vendor/fontawesome', express.static(join(__dirname, 'node_modules', '@fortawesome', 'fontawesome-free')));
app.use('/vendor/maplibre', express.static(join(__dirname, 'vendor', 'maplibre'), STATIC_OPTIONS));
// Lectura de GeoTIFF en el navegador. Se sirve el dist completo y no el bundle suelto
// porque georaster carga sus web workers como archivos hermanos.
app.use('/vendor/georaster', express.static(join(__dirname, 'node_modules', 'georaster', 'dist')));
app.use('/vendor/georaster-layer', express.static(join(__dirname, 'node_modules', 'georaster-layer-for-leaflet', 'dist')));

// Los webhooks necesitan el cuerpo binario original para verificar HMAC antes de parsear JSON.
app.use('/api/payments/redticket/webhook', express.raw({ type: 'application/json', limit: '64kb' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

if (process.argv.includes('--migrate')) {
  runJsonMigration().then(() => bootstrapAdminConfigurado({ users: dbAPI.users, email: process.env.SNC_INITIAL_ADMIN_EMAIL, logger })).then(() => {
    logger.debug('[MIGRATE] Migración completada');
    // keep process alive for server start if needed after script finishes
  }).catch(err => {
    logger.error('[MIGRATE] Error:', err);
  });
} else {
  setImmediate(() => {
    bootstrapAdminConfigurado({ users: dbAPI.users, email: process.env.SNC_INITIAL_ADMIN_EMAIL, logger }).then(() => {
      logger.debug('[BOOT] Inicialización de usuarios completada');
    }).catch(err => logger.error('[BOOT] Error inicializando usuarios:', err));
  });
}

function getTodayKey() { return new Date().toISOString().slice(0, 10); }
async function countExportsToday(userId) {
  const today = getTodayKey();
  const value = await dbAPI.usage.get(`exports:${userId}:${today}`);
  return Number(value) || 0;
}
async function incrementExportsToday(userId) {
  const today = getTodayKey();
  await dbAPI.usage.increment(`exports:${userId}:${today}`);
}

let firebaseAdminAuth = null;
try {
  const admin = require('firebase-admin');
  if (admin.apps.length) firebaseAdminAuth = admin.auth();
} catch {}

async function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const [, token] = header.split(' ');
  if (!token) return res.status(401).json({ error: 'Token requerido' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch (e) {}
  if (firebaseAdminAuth) {
    try {
      const decoded = await firebaseAdminAuth.verifyIdToken(token);
      req.user = { userId: decoded.sub, email: decoded.email, role: decoded.role || 'member', provider: 'firebase' };
      return next();
    } catch (e) {}
  }
  return res.status(401).json({ error: 'Token inválido o expirado' });
}

async function adminMiddleware(req, res, next) {
  try {
    let user = await dbAPI.users.findById(req.user.userId);
    if ((!user || !user.id) && req.user.provider === 'firebase' && req.user.email) {
      user = await dbAPI.users.findByEmail(req.user.email);
    }
    // soporte_plataforma agregado a pedido explícito del usuario (2026-10-30): zona congelada
    // por la auditoría hasta Fase 0 (AGENTS.md §5); solo se tocó esta línea, sin más cambios.
    if (!user || user.status !== 'active' || (!['superadmin', 'admin', 'admin_municipal', 'admin_notarial', 'soporte_plataforma'].includes(user.role))) {
      return res.status(403).json({ error: 'Se requiere rol administrador' });
    }
    req.member = user;
    next();
  } catch (error) {
    logger.error('admin authorization error', error);
    res.status(500).json({ error: 'Error verificando permisos' });
  }
}

function hashPasswordBcrypt(password) {
  return bcrypt.hash(password, 12);
}

async function verifyPassword(hash, plaintext) {
  if (!hash || !plaintext) return false;
  try {
    return await bcrypt.compare(plaintext, hash);
  } catch {
    return false;
  }
}

const rateMap = new Map();
const sensitiveRateMap = new Map();
function getClientIdentifier(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  // Fix seguridad: NO usar User-Agent (fácil de evadir). Usar solo IP + token prefix
  const authHeader = req.headers.authorization || '';
  const tokenPart = authHeader.split(' ')[1];
  const tokenPrefix = tokenPart ? String(tokenPart).slice(0, 16) : '';
  if (req.user?.userId) return `u:${req.user.userId}`;
  return `${ip}|${tokenPrefix}`;
}
function rateLimit(req, res, next) {
  // Los mosaicos del visor 3D tienen su propio límite (ver /api/v3/teselas): un mapa pide cientos por vista.
  if (req.path.startsWith('/api/v3/teselas/')) return next();
  const key = getClientIdentifier(req);
  const now = Date.now();
  const window = ENV.RATE_LIMIT_WINDOW_MS;
  const limit = ENV.RATE_LIMIT_MAX;
  const entry = rateMap.get(key) || { count: 0, resetAt: now + window };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + window;
  }
  entry.count += 1;
  rateMap.set(key, entry);
  if (entry.count > limit) {
    return res.status(429).json({ error: 'Demasiadas solicitudes', retryAfter: Math.ceil((entry.resetAt - now) / 1000) });
  }
  next();
}
function sensitiveRateLimit(req, res, next) {
  const isSensitive = req.path.startsWith('/api/auth/') || req.path.startsWith('/api/admin/');
  if (!isSensitive) return next();
  const key = getClientIdentifier(req);
  const now = Date.now();
  const window = Math.max(ENV.RATE_LIMIT_WINDOW_MS, 60_000);
  const limit = Math.min(ENV.RATE_LIMIT_MAX, 60);
  const entry = sensitiveRateMap.get(key) || { count: 0, resetAt: now + window };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + window;
  }
  entry.count += 1;
  sensitiveRateMap.set(key, entry);
  if (entry.count > limit) {
    return res.status(429).json({ error: 'Demasiadas solicitudes en endpoint sensible', retryAfter: Math.ceil((entry.resetAt - now) / 1000) });
  }
  next();
}

app.use(rateLimit);
app.use(sensitiveRateLimit);

function safeJsonParse(str, fallback = null) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function sanitizeClientState(state) {
  if (!state || typeof state !== 'object') return state;
  const out = { ...state };
  if (typeof out.geojson === 'string') {
    try { out.geojson = JSON.parse(out.geojson); } catch { delete out.geojson; }
  }
  if (typeof out.excelData === 'string') {
    try { out.excelData = JSON.parse(out.excelData); } catch { delete out.excelData; }
  }
  return out;
}

function sanitizeFilesArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 200).map((item, index) => ({
    id: String(item?.id || `file-${index}-${Date.now()}`),
    name: String(item?.name || '').slice(0, 120),
    size: Number(item?.size) || 0,
    type: String(item?.type || '').slice(0, 80),
    url: String(item?.url || '').slice(0, 500),
    created_at: new Date().toISOString()
  }));
}

function sanitizeBuyer(input) {
  const buyer = input && typeof input === 'object' ? input : {};
  return {
    name: String(buyer.name || '').trim().slice(0, 120),
    email: String(buyer.email || '').trim().slice(0, 160),
    document: String(buyer.document || '').trim().slice(0, 40),
    phone: String(buyer.phone || '').trim().slice(0, 40)
  };
}

app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  const allowed = ENV.CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean);
  if (origin && allowed.length && !allowed.includes(origin)) return res.status(403).json({ error: 'Origin no permitido' });
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  // El visor 3D aplica estilos en línea (paneles, marcadores y MapLibre);
  // se permite 'unsafe-inline' solo para esa página. El resto del sitio mantiene la CSP estricta.
  const cspBase = "default-src 'none'; script-src 'self' https://cdn.tailwindcss.com https://unpkg.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; style-src 'self' https://unpkg.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; img-src 'self' data: https:; font-src 'self' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; connect-src 'self' https://www.catastro.gov.py https://firestore.googleapis.com https://secure.retarget.com https://api.redticket.com.py; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://secure.retarget.com https://api.redticket.com.py;";
  const csp = cspBase.replace("style-src 'self'", `style-src 'self' ${/^\/visor-3d\.html/.test(req.path) ? "'unsafe-inline' " : ""}`);
  res.setHeader('Content-Security-Policy', csp);
  if (ENV.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/api/health', async (req, res) => {
  try {
    const probe = await dbAPI.health();
    const dbOk = !!(probe && probe.ok);
    if (!dbOk) return res.status(503).json({ status: 'degraded', ts: new Date().toISOString(), db: false, error: probe?.error || 'DB no disponible' });
    return res.json({ status: 'ok', ts: new Date().toISOString(), db: true });
  } catch {
    return res.status(503).json({ status: 'degraded', ts: new Date().toISOString(), db: false });
  }
});

// Pilar 2: Endpoint soberano de teselas vectoriales (R-Tree, SQLite, offline-capable)
// GET /api/v3/catastro/vector-view?minX=&minY=&maxX=&maxY=
// Devuelve FeatureCollection de parcelas colindantes con el bbox visible del mapa.
app.get('/api/v3/catastro/vector-view', async (req, res) => {
  try {
    let { minX, minY, maxX, maxY } = req.query;
    minX = Number(minX);
    minY = Number(minY);
    maxX = Number(maxX);
    maxY = Number(maxY);
    if (Number.isNaN(minX) || Number.isNaN(minY) || Number.isNaN(maxX) || Number.isNaN(maxY)) {
      return res.status(400).json({ error: 'Faltan o son inválidos los parámetros minX, minY, maxX, maxY' });
    }
    // Uso del índice R-Tree para búsqueda ultra-rápida (< 3ms)
    const { db } = await import('/c/Users/HP 250 G10/Documents/GITHUT/SNC2/SNC_v3/cacheDb.js');
    const rows = await new Promise((resolve, reject) => {
      db.all(
        `SELECT id, padron, distrito, zona, mz, lote, geojson,
                (maxX - minX) AS widthM, (maxY - minY) AS heightM
         FROM idx_parcelas_geometria
         WHERE minX <= ? AND maxX >= ? AND minY <= ? AND maxY >= ?
         LIMIT 3000`,
        [maxX, minX, maxY, minY],
        (err, rows) => err ? reject(err) : resolve(rows)
      );
    });
    const features = rows.map(r => ({
      type: 'Feature',
      id: r.id,
      properties: {
        id: r.id,
        padron: r.padron,
        distrito: r.distrito,
        zona: r.zona,
        mz: r.mz,
        lote: r.lote,
        widthM: r.widthM,
        heightM: r.heightM
      },
      geometry: JSON.parse(r.geojson).geometry
    }));
    return res.json({ type: 'FeatureCollection', features, count: features.length });
  } catch (e) {
    logger.error('vector-view error', e);
    return res.status(500).json({ error: 'Error consultando teselas', detail: e.message });
  }
});

// Capa hidrográfica nacional: hidrografía oficial (data/1.Paraguay/02.Hidrografia, ver convertir.cmd ahí
// mismo y scripts/hidrografia-oficial.mjs) + OSM (scripts/osm-hidrografia.mjs), que la complementa con
// cuerpos de agua y cauces menores que la capa oficial no cubre. Ver docs/TURNOS_IA.md 2026-10-31.
// GET /api/v3/hidrografia?minX=&minY=&maxX=&maxY=&capa=lineas|areas (sin "capa": ambas)
// Filtra en memoria (cacheada tras la primera lectura) por el recuadro visible, para no servir los
// ~52 MB completos de OSM a un source:geojson del visor. Tope de 12000 features por respuesta
// (la oficial tiene prioridad: se trunca primero lo que agrega OSM).
let hidroCache = null;
function cajaDeGeometria(g) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const rec = v => { if (typeof v[0] === 'number') { if (v[0] < minX) minX = v[0]; if (v[0] > maxX) maxX = v[0]; if (v[1] < minY) minY = v[1]; if (v[1] > maxY) maxY = v[1]; } else v.forEach(rec); };
  rec(g.coordinates);
  return [minX, minY, maxX, maxY];
}
function cargarHidro() {
  if (hidroCache) return hidroCache;
  const prep = (base, archivo) => JSON.parse(readFileSync(join(__dirname, base, archivo), 'utf8')).features.map(f => ({ f, c: cajaDeGeometria(f.geometry) }));
  const osmLineas = prep('data/osm/hidrografia', 'hidrografia_lineas.geojson');
  const osmAreas = prep('data/osm/hidrografia', 'hidrografia_areas.geojson');
  osmLineas.forEach(x => { x.f.properties.fuente = 'osm'; });
  osmAreas.forEach(x => { x.f.properties.fuente = 'osm'; });
  let oficialLineas = [], oficialAreas = [];
  try {
    oficialLineas = prep('data/1.Paraguay/02.Hidrografia/hidrografia_oficial', 'lineas.geojson');
    oficialAreas = prep('data/1.Paraguay/02.Hidrografia/hidrografia_oficial', 'areas.geojson');
  } catch { /* capa oficial opcional: si no está generada (convertir.cmd + hidrografia-oficial.mjs), sigue sirviendo solo OSM */ }
  hidroCache = { lineas: [...oficialLineas, ...osmLineas], areas: [...oficialAreas, ...osmAreas] };
  return hidroCache;
}
app.get('/api/v3/hidrografia', (req, res) => {
  try {
    let { minX, minY, maxX, maxY, capa } = req.query;
    minX = Number(minX); minY = Number(minY); maxX = Number(maxX); maxY = Number(maxY);
    if ([minX, minY, maxX, maxY].some(Number.isNaN)) {
      return res.status(400).json({ error: 'Faltan o son inválidos los parámetros minX, minY, maxX, maxY' });
    }
    const { lineas, areas } = cargarHidro();
    const dentro = ({ c }) => c[0] <= maxX && c[2] >= minX && c[1] <= maxY && c[3] >= minY;
    const TOPE = 12000;
    let elegidos = [];
    if (capa !== 'areas') elegidos = elegidos.concat(lineas.filter(dentro));
    if (capa !== 'lineas') elegidos = elegidos.concat(areas.filter(dentro));
    const truncado = elegidos.length > TOPE;
    if (truncado) elegidos = elegidos.slice(0, TOPE);
    const features = elegidos.map(({ f }) => ({ type: 'Feature', geometry: f.geometry, properties: f.properties }));
    return res.json({ type: 'FeatureCollection', features, count: features.length, truncado });
  } catch (e) {
    logger.error('hidrografia error', e);
    return res.status(500).json({ error: 'Error consultando hidrografía OSM', detail: e.message });
  }
});

// ==========================================
// ENDPOINT CAMBIO CLIMÁTICO Y DECISION INTELLIGENCE (SNC-CC, Tarea CC-01)
// GET /api/v3/clima/tiempo?lat=-25.46&lng=-57.04
// ==========================================
// PM-02: indica si la instancia corre en modo demostración (datos de ejemplo)
// PM-34: Informe del lugar (usa los módulos de zona fronteriza, GNSS y clima)
app.get('/api/v3/lugar/informe', async (req, res) => {
  try {
    const { lat, lng, dptoCd, distrito } = req.query;
    const out = { dptoCd: dptoCd || 'ALL', distrito: distrito || null };
    if (lat !== undefined && lng !== undefined) {
      const zf = (await import('./js/zonaFronteriza.js')).evaluarZonaFronteriza([Number(lng), Number(lat)]);
      out.zonaFronteriza = zf;
    }
    if (dptoCd) {
      const dep = DEPARTAMENTOS_PY_DATA[dptoCd];
      if (dep) out.departamento = { nombre: dep.nombre, cota: dep.cota, cuenca: dep.cuenca, iriNivel: dep.iriNivel, iriVal: dep.iriVal, pob: dep.pob };
    }
    if (lat !== undefined && lng !== undefined) {
      try {
        const clima = await (await import('./climaServicio.js')).obtenerTiempoActual(Number(lat), Number(lng));
        out.clima = { actual: clima.actual, fuente: clima.fuente };
      } catch {}
    }
    res.json({ status: 'ok', informe: out });
  } catch (e) {
    logger.error('informe lugar error', e);
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/v3/config/demo', (req, res) => {
  res.json({
    demo: true,
    motivo: 'Instancia de demostración: los datos catastrales y climáticos son de ejemplo.',
    oficial: 'https://www.catastro.gov.py/',
    aclaracion: 'Herramienta de apoyo técnico. La validación oficial corresponde a la autoridad competente.'
  });
});

app.get('/api/v3/clima/tiempo', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Parámetros requeridos: lat y lng' });
    }
    const data = await clima.obtenerTiempoActual(lat, lng);
    return res.json(data);
  } catch (e) {
    logger.error('clima tiempo error', e);
    return res.status(400).json({ error: e.message });
  }
});

// ==========================================
// ENDPOINT NASA FIRMS & HISTÓRICO DE INCENDIOS (SNC-CC, Tarea CC-02)
// GET /api/v3/clima/incendios?minX=&minY=&maxX=&maxY=&tipo=&anio=&distrito=&minFRP=
// ==========================================
app.get('/api/v3/clima/incendios', async (req, res) => {
  try {
    const { minX, minY, maxX, maxY, tipo, anio, distrito, minFRP } = req.query;
    const data = await clima.obtenerFocosIncendios({ minX, minY, maxX, maxY, tipo, anio, distrito, minFRP });
    return res.json(data);
  } catch (e) {
    logger.error('clima incendios error', e);
    return res.status(400).json({ error: e.message });
  }
});

// ==========================================
// ENDPOINT LLUVIA HISTÓRICA / ERA5 (SNC-CC, Tarea CC-04)
// GET /api/v3/clima/lluvia-historica?lat=&lng=&desde=&hasta=
// ==========================================
app.get('/api/v3/clima/lluvia-historica', async (req, res) => {
  try {
    const { lat, lng, desde, hasta } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Parámetros requeridos: lat y lng' });
    }
    const data = await clima.obtenerLluviaHistorica({ lat, lng, desde, hasta });
    return res.json(data);
  } catch (e) {
    logger.error('clima lluvia historica error', e);
    return res.status(400).json({ error: e.message });
  }
});

// ==========================================
// FUENTES HIDROLÓGICAS — CUENCA DEL PLATA (GRD)
// GET /api/v3/clima/fuentes-hidrologicas
// ==========================================
app.get('/api/v3/clima/fuentes-hidrologicas', (req, res) => {
  try {
    return res.json({ status: 'ok', ...clima.fuentesHidrologicas() });
  } catch (e) {
    logger.error('clima fuentes hidrologicas error', e);
    return res.status(400).json({ error: e.message });
  }
});

// ==========================================
// LLUVIA POR REGIÓN — ERA5-LAND / CUENCA DEL PLATA (GRD)
// GET /api/v3/clima/lluvia-region?lat=&lng=
// ==========================================
app.get('/api/v3/clima/lluvia-region', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Parámetros requeridos: lat y lng' });
    }
    const data = await clima.obtenerLluviaRegion({ lat, lng });
    return res.json(data);
  } catch (e) {
    logger.error('clima lluvia region error', e);
    return res.status(400).json({ error: e.message });
  }
});

// ==========================================
// DATOS HIDROLÓGICOS DEL RÍO PARAGUAY (DMH / MADES)
// GET /api/v3/clima/hidrologia-py  (o ?solo=estaciones)
// ==========================================
app.get('/api/v3/clima/hidrologia-py', (req, res) => {
  try {
    const ruta = join(__dirname, 'data', 'clima', 'hidrologia_py.json');
    if (!existsSync(ruta)) {
      return res.status(404).json({ error: 'Datos hidrológicos no disponibles. Ejecutá scripts/recopilar-hidrologia.py' });
    }
    const data = JSON.parse(readFileSync(ruta, 'utf8'));
    res.setHeader('Cache-Control', 'public, max-age=1800');
    return res.json(data);
  } catch (e) {
    logger.error('hidrologia py error', e);
    return res.status(500).json({ error: e.message });
  }
});

// ==========================================
// FUENTES HIDROLÓGICAS — CUENCA DEL PLATA (GRD)
// GET /api/v3/clima/fuentes-hidrologicas
// ==========================================
// GET /api/v3/clima/escorrentia?lat=&lng=
// ==========================================
app.get('/api/v3/clima/escorrentia', (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Parámetros requeridos: lat y lng' });
    }
    const data = escorrentia.estimarCoeficiente({ lat, lng });
    return res.json({ status: 'ok', ...data });
  } catch (e) {
    logger.error('clima escorrentia error', e);
    return res.status(400).json({ error: e.message });
  }
});

// ==========================================
// ENDPOINT COBERTURA FORESTAL E INFONA (MHC-PY, Paso A)
// GET /api/v3/clima/bosques
// ==========================================
let cacheBosques = null;
app.get('/api/v3/clima/bosques', async (req, res) => {
  try {
    if (!cacheBosques) {
      const ruta = join(__dirname, 'data', 'analisis', 'cobertura_forestal_historica.json');
      if (existsSync(ruta)) {
        cacheBosques = JSON.parse(readFileSync(ruta, 'utf8'));
      } else {
        return res.status(404).json({ error: 'Datos forestales no disponibles' });
      }
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.json(cacheBosques);
  } catch (e) {
    logger.error('clima bosques error', e);
    return res.status(500).json({ error: e.message });
  }
});

// ==========================================
// ENDPOINT INFRAESTRUCTURA DE SALUD (MHC-PY, Paso C)
// GET /api/v3/infraestructura/salud
// ==========================================
let cacheSalud = null;
app.get('/api/v3/infraestructura/salud', async (req, res) => {
  try {
    if (!cacheSalud) {
      const ruta = join(__dirname, 'data', 'infraestructura_salud.geojson');
      if (existsSync(ruta)) {
        cacheSalud = JSON.parse(readFileSync(ruta, 'utf8'));
      } else {
        return res.status(404).json({ error: 'Datos de salud no disponibles' });
      }
    }
    const { minX, minY, maxX, maxY } = req.query;
    if (minX && minY && maxX && maxY) {
      const x1 = parseFloat(minX), y1 = parseFloat(minY), x2 = parseFloat(maxX), y2 = parseFloat(maxY);
      const filtradas = cacheSalud.features.filter(f => {
        const [cLng, cLat] = f.geometry.coordinates;
        return cLng >= x1 && cLng <= x2 && cLat >= y1 && cLat <= y2;
      });
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.json({ type: 'FeatureCollection', metadata: cacheSalud.metadata, features: filtradas });
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json(cacheSalud);
  } catch (e) {
    logger.error('infraestructura salud error', e);
    return res.status(500).json({ error: e.message });
  }
});

// ==========================================
// ENDPOINT INFRAESTRUCTURA EDUCATIVA (MHC-PY, Paso C2)
// GET /api/v3/infraestructura/educacion
// ==========================================
let cacheEducacion = null;
app.get('/api/v3/infraestructura/educacion', async (req, res) => {
  try {
    if (!cacheEducacion) {
      const ruta = join(__dirname, 'data', 'infraestructura_educacion.geojson');
      if (existsSync(ruta)) {
        cacheEducacion = JSON.parse(readFileSync(ruta, 'utf8'));
      } else {
        return res.status(404).json({ error: 'Datos de educación no disponibles' });
      }
    }
    const { minX, minY, maxX, maxY, distrito } = req.query;
    let filtradas = cacheEducacion.features;

    if (distrito) {
      const distNorm = String(distrito).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      filtradas = filtradas.filter(f => {
        const d = (f.properties.distrito || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        return d.includes(distNorm) || distNorm.includes(d);
      });
    }

    if (minX && minY && maxX && maxY) {
      const x1 = parseFloat(minX), y1 = parseFloat(minY), x2 = parseFloat(maxX), y2 = parseFloat(maxY);
      filtradas = filtradas.filter(f => {
        const [cLng, cLat] = f.geometry.coordinates;
        return cLng >= x1 && cLng <= x2 && cLat >= y1 && cLat <= y2;
      });
    }

    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json({
      type: 'FeatureCollection',
      metadata: { ...cacheEducacion.metadata, filtrados: filtradas.length },
      features: filtradas
    });
  } catch (e) {
    logger.error('infraestructura educacion error', e);
    return res.status(500).json({ error: e.message });
  }
});

// ==========================================
// ENDPOINT ZONAS INDUSTRIALES Y POUT (MHC-PY, Opción 3)
// GET /api/v3/pout/industria
// ==========================================
let cacheIndustriaPout = null;
app.get('/api/v3/pout/industria', async (req, res) => {
  try {
    if (!cacheIndustriaPout) {
      const ruta = join(__dirname, 'data', 'industria_logistica_py.geojson');
      if (existsSync(ruta)) {
        cacheIndustriaPout = JSON.parse(readFileSync(ruta, 'utf8'));
      } else {
        return res.status(404).json({ error: 'Datos de zonas industriales no disponibles' });
      }
    }
    const { minX, minY, maxX, maxY, distrito, sector } = req.query;
    let filtradas = cacheIndustriaPout.features;

    if (distrito) {
      const distNorm = String(distrito).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      filtradas = filtradas.filter(f => {
        const d = (f.properties.distrito || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        return d.includes(distNorm) || distNorm.includes(d);
      });
    }

    if (sector) {
      filtradas = filtradas.filter(f => f.properties.sector === sector);
    }

    if (minX && minY && maxX && maxY) {
      const x1 = parseFloat(minX), y1 = parseFloat(minY), x2 = parseFloat(maxX), y2 = parseFloat(maxY);
      filtradas = filtradas.filter(f => {
        if (f.geometry.type === 'Point') {
          const [cLng, cLat] = f.geometry.coordinates;
          return cLng >= x1 && cLng <= x2 && cLat >= y1 && cLat <= y2;
        }
        return true; // Polígonos de zonas POUT se incluyen en la vista
      });
    }

    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json({
      type: 'FeatureCollection',
      metadata: { ...cacheIndustriaPout.metadata, filtrados: filtradas.length },
      features: filtradas
    });
  } catch (e) {
    logger.error('pout industria error', e);
    return res.status(500).json({ error: e.message });
  }
});

// ==========================================
// PUENTE AL MICROSERVICIO CIENTÍFICO PYTHON (MHC-PY, Paso D / Carril C)
// GET /api/v3/clima/ciencia/status
// ==========================================
app.get('/api/v3/clima/ciencia/status', async (req, res) => {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 800);
    const resp = await fetch('http://127.0.0.1:5557/api/v1/salud', { signal: controller.signal });
    clearTimeout(timeout);
    if (resp.ok) {
      const data = await resp.json();
      return res.json({ microservicio_python: 'online', puerto: 5557, ...data });
    }
  } catch (err) {
    // Microservicio offline o no iniciado
  }
  return res.json({
    microservicio_python: 'offline',
    puerto_asignado: 5557,
    comando_inicio: 'python Cambio_climatico/servicio_py/iniciar.py',
    modo: 'resiliencia_activa (Node.js nativo)'
  });
});

// ==========================================
// ENDPOINTS MAG PARAGUAY - Capas Agropecuarias y Trazabilidad (Ciclo 15 días)
// ==========================================
let magManagerInstance = null;
async function getMagManager() {
  if (!magManagerInstance) {
    const { db } = await import('./cacheDb.js');
    const { MagSyncManager } = await import('./magSync.js');
    magManagerInstance = new MagSyncManager(db);
  }
  return magManagerInstance;
}

app.get('/api/v3/mag/catalog', async (req, res) => {
  try {
    const manager = await getMagManager();
    const catalog = await manager.getCatalog();
    res.json(catalog);
  } catch (e) {
    logger.error('Error obteniendo catálogo MAG:', e);
    res.status(500).json({ error: 'Error obteniendo catálogo MAG', detail: e.message });
  }
});

app.post('/api/v3/mag/sync', async (req, res) => {
  try {
    const manager = await getMagManager();
    const results = await manager.syncAll(true);
    res.json({ ok: true, cycleDays: 15, updated: results.length, layers: results });
  } catch (e) {
    logger.error('Error sincronizando capas MAG:', e);
    res.status(500).json({ error: 'Error sincronizando capas MAG', detail: e.message });
  }
});

for (const plan of Object.values(PLANS)) {
  dbAPI.plans.upsert(plan).catch(error => logger.error('plan seed error', error));
}

// ==================== ENDPOINTS MUNICIPALES (PORTAL CIUDADANO / PUBLICACIÓN) ====================
app.get('/api/municipal/:muniId/info', (req, res) => {
  const muniId = String(req.params.muniId || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(muniId)) {
    return res.status(400).json({ ok: false, error: 'Identificador municipal inválido' });
  }
  const infoPath = join(__dirname, 'data', '2.Municipal', muniId, 'info.json');
  if (!existsSync(infoPath)) {
    return res.status(404).json({ ok: false, error: 'Municipalidad no encontrada o sin datos publicados' });
  }
  try {
    const raw = readFileSync(infoPath, 'utf8');
    const info = JSON.parse(raw);
    return res.json({ ok: true, data: info });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Error al leer metadatos municipales' });
  }
});

app.get('/api/municipal/:muniId/parcelas', (req, res) => {
  const muniId = String(req.params.muniId || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(muniId)) {
    return res.status(400).json({ ok: false, error: 'Identificador municipal inválido' });
  }
  const parcelasPath = join(__dirname, 'data', '2.Municipal', muniId, 'parcelas.geojson');
  if (!existsSync(parcelasPath)) {
    return res.status(404).json({ ok: false, error: 'Parcelas no disponibles para esta municipalidad' });
  }
  res.setHeader('Content-Type', 'application/json');
  return res.sendFile(parcelasPath);
});

app.post('/api/municipal/:muniId/publicar', authMiddleware, (req, res) => {
  const muniId = String(req.params.muniId || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(muniId)) {
    return res.status(400).json({ ok: false, error: 'Identificador municipal inválido' });
  }
  const geojson = req.body;
  if (!geojson || geojson.type !== 'FeatureCollection' || !Array.isArray(geojson.features)) {
    return res.status(400).json({ ok: false, error: 'El cuerpo debe ser un FeatureCollection GeoJSON válido' });
  }
  const muniDir = join(__dirname, 'data', '2.Municipal', muniId);
  if (!existsSync(muniDir)) {
    mkdirSync(muniDir, { recursive: true });
  }
  const parcelasPath = join(muniDir, 'parcelas.geojson');
  writeFileSync(parcelasPath, JSON.stringify(geojson, null, 2), 'utf8');

  // Actualizar o crear info.json
  const infoPath = join(muniDir, 'info.json');
  let info = {
    id: muniId,
    nombre: `Municipalidad de ${muniId.charAt(0).toUpperCase() + muniId.slice(1)}`,
    actualizado: new Date().toISOString().slice(0, 10),
    fuente: 'Dirección de Catastro Municipal'
  };
  if (existsSync(infoPath)) {
    try {
      info = JSON.parse(readFileSync(infoPath, 'utf8'));
      info.actualizado = new Date().toISOString().slice(0, 10);
    } catch {}
  }
  writeFileSync(infoPath, JSON.stringify(info, null, 2), 'utf8');

  return res.json({
    ok: true,
    message: 'Datos catastrales municipales publicados exitosamente',
    featuresCount: geojson.features.length,
    actualizado: info.actualizado
  });
});

app.get('/api/auth/me', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findById(req.user.userId);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const { password_hash, password_hash_v2: _ph2, ...safeUser } = user;
    res.json({ user: { ...safeUser, plan: safeUser.plan || 'free' } });
  } catch (e) {
    logger.error('me error', e);
    res.status(500).json({ error: 'Error obteniendo sesión' });
  }
});

app.get('/api/auth/catastro-access', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findById(req.user.userId);
    if (!user || user.status !== 'active') {
      return res.status(403).json({ code: 'ACCOUNT_INACTIVE', error: 'La cuenta no está activa.' });
    }
    const payments = await dbAPI.payments.list();
    const acceso = evaluarAccesoCatastro({ usuario: user, pagos: payments });
    if (!acceso.permitido) {
      return res.status(403).json({ code: 'PAYMENT_REQUIRED', error: 'Catastro requiere un pago activo. El período mensual o anual debe estar vigente.', acceso });
    }
    return res.json({ acceso });
  } catch (error) {
    logger.error('[AUTH] catastro access check failed:', error);
    return res.status(503).json({ code: 'ACCESS_CHECK_UNAVAILABLE', error: 'No se pudo verificar el acceso.' });
  }
});

// ── PM-11/PM-13/PM-14: Notificaciones persistentes ──
app.get('/api/v3/notificaciones', authMiddleware, (req, res) => {
  try {
    const { soloNoLeidas, limite } = req.query;
    const lista = dbAPI.notifications.listar(req.user.userId, {
      soloNoLeidas: soloNoLeidas === '1' || soloNoLeidas === 'true',
      limite: Number(limite) || 50
    });
    res.json({ notificaciones: lista, noLeidas: dbAPI.notifications.contarNoLeidas(req.user.userId) });
  } catch (e) {
    logger.error('notificaciones listar error', e);
    res.status(500).json({ error: 'No se pudieron obtener las notificaciones' });
  }
});

app.post('/api/v3/notificaciones', authMiddleware, (req, res) => {
  try {
    const { tipo = 'general', titulo, mensaje, expediente_id = null } = req.body || {};
    if (!titulo || !mensaje) return res.status(400).json({ error: 'Título y mensaje son requeridos' });
    const n = dbAPI.notifications.crear({
      user_id: req.user.userId,
      tipo: String(tipo).slice(0, 40),
      titulo: String(titulo).slice(0, 200),
      mensaje: String(mensaje).slice(0, 2000),
      expediente_id
    });
    res.status(201).json({ notificacion: n });
  } catch (e) {
    logger.error('notificaciones crear error', e);
    res.status(500).json({ error: 'No se pudo crear la notificación' });
  }
});

app.patch('/api/v3/notificaciones/:id/leida', authMiddleware, (req, res) => {
  try {
    const n = dbAPI.notifications.marcarLeida(req.params.id, req.user.userId);
    if (!n) return res.status(404).json({ error: 'Notificación no encontrada' });
    res.json({ notificacion: n });
  } catch (e) {
    logger.error('notificaciones marcar error', e);
    res.status(500).json({ error: 'No se pudo marcar la notificación' });
  }
});

app.post('/api/v3/notificaciones/leidas', authMiddleware, (req, res) => {
  try {
    res.json(dbAPI.notifications.marcarTodasLeidas(req.user.userId));
  } catch (e) {
    logger.error('notificaciones marcar todas error', e);
    res.status(500).json({ error: 'No se pudieron marcar las notificaciones' });
  }
});

app.delete('/api/v3/notificaciones/:id', authMiddleware, (req, res) => {
  try {
    res.json(dbAPI.notifications.borrar(req.params.id, req.user.userId));
  } catch (e) {
    logger.error('notificaciones borrar error', e);
    res.status(500).json({ error: 'No se pudo borrar la notificación' });
  }
});

// ── PM-10/PM-12: Jerarquía de cuentas ──
app.get('/api/v3/cuenta/subcuentas', authMiddleware, (req, res) => {
  try {
    res.json({ subcuentas: dbAPI.accountHierarchy.subcuentas(req.user.userId) });
  } catch (e) {
    logger.error('subcuentas error', e);
    res.status(500).json({ error: 'No se pudieron obtener las subcuentas' });
  }
});

app.get('/api/v3/cuenta/padre', authMiddleware, (req, res) => {
  try {
    res.json({ padre: dbAPI.accountHierarchy.padre(req.user.userId) });
  } catch (e) {
    logger.error('padre error', e);
    res.status(500).json({ error: 'No se pudo obtener la cuenta padre' });
  }
});

app.post('/api/v3/cuenta/subcuentas', authMiddleware, (req, res) => {
  try {
    const { child_id, relation = 'subcuenta' } = req.body || {};
    if (!child_id) return res.status(400).json({ error: 'child_id es requerido' });
    const h = dbAPI.accountHierarchy.vincular(req.user.userId, child_id, String(relation).slice(0, 40));
    res.status(201).json({ vinculo: h });
  } catch (e) {
    logger.error('vincular error', e);
    res.status(500).json({ error: 'No se pudo vincular la cuenta' });
  }
});

app.delete('/api/v3/cuenta/subcuentas/:id', authMiddleware, (req, res) => {
  try {
    res.json(dbAPI.accountHierarchy.desvincular(req.params.id));
  } catch (e) {
    logger.error('desvincular error', e);
    res.status(500).json({ error: 'No se pudo desvincular la cuenta' });
  }
});

// ── PM-15: Preferencias de aviso por correo ──
app.get('/api/v3/cuenta/preferencias', authMiddleware, (req, res) => {
  try {
    res.json({ preferencias: dbAPI.notificationPrefs.obtener(req.user.userId) });
  } catch (e) {
    logger.error('preferencias error', e);
    res.status(500).json({ error: 'No se pudieron obtener las preferencias' });
  }
});

app.patch('/api/v3/cuenta/preferencias', authMiddleware, (req, res) => {
  try {
    const campos = {};
    if (req.body?.email_vencimiento !== undefined) campos.email_vencimiento = req.body.email_vencimiento ? 1 : 0;
    if (req.body?.email_cambio_estado !== undefined) campos.email_cambio_estado = req.body.email_cambio_estado ? 1 : 0;
    if (req.body?.email_novedades !== undefined) campos.email_novedades = req.body.email_novedades ? 1 : 0;
    res.json({ preferencias: dbAPI.notificationPrefs.actualizar(req.user.userId, campos) });
  } catch (e) {
    logger.error('preferencias actualizar error', e);
    res.status(500).json({ error: 'No se pudieron actualizar las preferencias' });
  }
});

app.patch('/api/auth/me', authMiddleware, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 120);
    if (!name) return res.status(400).json({ error: 'Nombre requerido' });
    const cambios = { name };
    // La matrícula es opcional, pero si viene se guarda: el anexo 551 la pide en REG_PROF.
    if (req.body?.matricula !== undefined) {
      cambios.matricula = String(req.body.matricula || '').trim().slice(0, 60);
    }
    await dbAPI.users.updateMembership(req.user.userId, cambios);
    const user = await dbAPI.users.findById(req.user.userId);
    const { password_hash, password_hash_v2, ...safeUser } = user || {};
    res.json({ user: safeUser });
  } catch (error) {
    logger.error('profile update error', error);
    res.status(500).json({ error: 'No se pudo actualizar el perfil' });
  }
});

app.post('/api/map/snc-toggle', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findById(req.user.userId);
    const planType = resolvePlan(user?.plan || 'free').type;
    if (planType !== 'paid' && planType !== 'enterprise') {
      return res.status(403).json({ error: 'La capa SNC está disponible solo en planes pagos.' });
    }
    const { visible } = req.body || {};
    res.json({ allowed: true, visible: Boolean(visible), plan: user?.plan || 'free' });
  } catch (e) {
    logger.error('snc-toggle error', e);
    res.status(500).json({ error: 'Error validando acceso a capa SNC' });
  }
});

// Flujo v2 de alta y cobro: requiere plan pagado y no emite sesión antes del pago.
// También toma el webhook y la URL de retorno antes de los handlers heredados.
app.use(crearRouterAltaPago({
  express,
  dbAPI,
  plans: PLANS,
  resolvePlan,
  hasRedTicketConfig,
  createCharge,
  getCharge,
  verifyWebhook,
  authMiddleware,
  adminMiddleware,
  getRedTicketConfig: redticketPkg.status,
  setRedTicketApiBaseUrl: redticketPkg.setApiBaseUrl,
  simulatorEnabled: () => ENV.NODE_ENV !== 'production' && process.env.SNC_REDTICKET_SIMULATOR === 'true',
  hashPasswordBcrypt,
  verifyPassword,
  enforcePasswordPolicy,
  jwtSecret: JWT_SECRET,
  logger
}));

app.get('/api/plans', async (req, res) => {
  try { res.json(await dbAPI.plans.list(true)); }
  catch (error) {
    logger.error('plans list error; usando catálogo local:', error);
    res.json(Object.values(PLANS).filter(plan => plan.active !== false));
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name, usage, uso, client_type } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email y password requeridos' });
    const normalizedEmail = String(email).trim().toLowerCase();
    const passwordCheck = enforcePasswordPolicy(password);
    if (!/^\S+@\S+\.\S+$/.test(normalizedEmail) || !passwordCheck.ok) return res.status(400).json({ error: 'Email inválido o ' + passwordCheck.reason });
    const existing = await dbAPI.users.findByEmail(normalizedEmail);
    if (existing) return res.status(409).json({ error: 'Email ya registrado' });
    const isFirstUser = (await dbAPI.users.count()) === 0;
    const password_hash_v2 = await hashPasswordBcrypt(password);
    const userUsage = String(usage || uso || client_type || '').trim().slice(0, 100);
    const newUser = { id: crypto.randomUUID(), email: normalizedEmail, password_hash: null, password_hash_v2, name: String(name || '').trim().slice(0, 120), plan: 'free', role: isFirstUser ? 'admin' : 'member', status: 'active', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    await dbAPI.users.insert(newUser);
    if (userUsage && dbAPI.users.updateStats) {
      await dbAPI.users.updateStats(newUser.id, { uso_previsto: userUsage }).catch(() => {});
    }
    const token = jwt.sign({ userId: newUser.id, email: newUser.email }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
    res.status(201).json({ token, user: { id: newUser.id, email: newUser.email, name: newUser.name, plan: newUser.plan, role: newUser.role, status: newUser.status, uso: userUsage } });
  } catch (e) {
    logger.error('register error', e);
    res.status(500).json({ error: 'Error registrando usuario' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const user = await dbAPI.users.findByEmail(String(email || '').trim().toLowerCase());
    if (!user) return res.status(401).json({ error: 'Credenciales inválidas' });
    if (user.status !== 'active') return res.status(403).json({ error: 'Usuario suspendido o inactivo' });

    // Fix P0-7 (2026-10-19): soportar hash legacy SHA-256 (A-03) antes de bcrypt.
    // El legacy es sha256(password) sin sal; tras validar, se migra a bcrypt v2.
    let valid = await verifyPassword(user.password_hash_v2, password);
    if (!valid && user.password_hash && !user.password_hash_v2) {
      const legacyHash = crypto.createHash('sha256').update(String(password)).digest('hex');
      valid = legacyHash === user.password_hash;
    }
    if (!valid) return res.status(401).json({ error: 'Credenciales inválidas' });

    const pagos = await dbAPI.payments.list();
    const accesoCatastro = evaluarAccesoCatastro({ usuario: user, pagos });
    if (!accesoCatastro.permitido) {
      return res.status(403).json({
        code: 'PAYMENT_REQUIRED',
        error: 'Usuario y contraseña válidos, pero Catastro requiere un pago activo dentro de su período mensual o anual.'
      });
    }

    // Migración a bcrypt v2 en segundo plano (si el usuario era legacy).
    if (!user.password_hash_v2) {
      const password_hash_v2 = await hashPasswordBcrypt(password);
      const now = new Date().toISOString();
      dbAPI.users.updateHashV2(user.id, password_hash_v2, now).then(() => dbAPI.users.clearLegacyHash(user.id, now)).catch(err => logger.error('rehash/clear legacy error', err));
    }

    const ip = req.ip || req.connection?.remoteAddress || req.socket?.remoteAddress || null;
    const isSameIp = await dbAPI.users.findByIp(ip || '');
    dbAPI.users.updateLoginIp(user.id, ip).catch(err => logger.error('login ip error', err));
    dbAPI.users.insertIpEvent({ ip, user_id: user.id, event: 'login' }).catch(err => logger.error('ip event error', err));
    const stats = (await dbAPI.users.getStats(user.id)) || {};
    const sameIpUsers = isSameIp || [];

    const token = jwt.sign({ userId: user.id, email: user.email }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, plan: user.plan, role: user.role, status: user.status, department: user.department || '', last_login_ip: ip }, stats, sameIpUsers });
  } catch (e) {
    logger.error('login error', e);
    res.status(500).json({ error: 'Error iniciando sesión' });
  }
});

app.post('/api/auth/recover', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email requerido' });
    const normalizedEmail = String(email).trim().toLowerCase();
    const user = await dbAPI.users.findByEmail(normalizedEmail);
    if (!user) {
      // Return success even if not found to prevent email enumeration
      return res.json({ success: true, message: 'Si el correo existe, se ha enviado un enlace de recuperación.' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 3600000).toISOString(); // 1 hour expiration
    
    await dbAPI.recovery.deleteByEmail(normalizedEmail); // Delete previous tokens
    await dbAPI.recovery.insert({ token, email: normalizedEmail, expires_at: expiresAt });

    const recoveryLink = `${req.protocol === 'https' || req.get('X-Forwarded-Proto') === 'https' ? 'https' : 'http'}://${req.get('host')}/recover.html?token=${token}`;
    try {
      await sendRecoveryEmail({ to: normalizedEmail, name: user?.name, recoveryLink });
    } catch (mailErr) {
      logger.error('[MAIL] recovery email error', mailErr);
    }

    res.json({ success: true, message: 'Enlace de recuperación generado.' });
  } catch (e) {
    logger.error('recover error', e);
    res.status(500).json({ error: 'Error al procesar recuperación' });
  }
});

// soporte_plataforma: staff de SNC que atiende a los clientes de la plataforma (no es dueño
// de ningún cliente). Tiene acceso al panel admin (adminMiddleware) y a la administración de
// clientes/dependencias/pagos (soloGeneral) a pedido explícito del usuario (2026-10-30), aunque
// esas líneas están en la zona congelada por la auditoría hasta Fase 0 (AGENTS.md §5).
const USER_ROLES = new Set(['superadmin', 'admin', 'admin_municipal', 'admin_notarial', 'manager', 'professional', 'notary', 'technician', 'member', 'viewer', 'soporte_plataforma']);
const USER_STATUSES = new Set(['active', 'suspended', 'inactive']);
const PLAN_TYPES = new Set(['free', 'paid', 'enterprise']);
const PLAN_ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;
const MIN_PASSWORD_LENGTH = 8;
const PASSWORD_REQUIREMENTS = `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres, 1 mayúscula, 1 minúscula, 1 número y 1 símbolo.`;

app.post('/api/auth/reset', async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!token || !password || String(password).length < 8) {
      return res.status(400).json({ error: 'Token inválido o ' + PASSWORD_REQUIREMENTS });
    }

    const recoveryRecord = await dbAPI.recovery.findByToken(token);
    if (!recoveryRecord) {
      return res.status(400).json({ error: 'Token inválido o expirado' });
    }

    if (new Date() > new Date(recoveryRecord.expires_at)) {
      await dbAPI.recovery.deleteByToken(token);
      return res.status(400).json({ error: 'El token ha expirado' });
    }

    // Hashear nueva contraseña
    const password_hash_v2 = await hashPasswordBcrypt(password);
    const now = new Date().toISOString();
    const user = await dbAPI.users.findByEmail(recoveryRecord.email);
    const userId = user?.id || recoveryRecord.email;
    await dbAPI.users.updateHashV2(userId, password_hash_v2, now).catch(() => {});
    
    // Borrar token
    await dbAPI.recovery.deleteByToken(token);

    res.json({ success: true, message: 'Contraseña actualizada correctamente.' });
  } catch (e) {
    logger.error('reset password error', e);
    res.status(500).json({ error: 'Error al actualizar contraseña' });
  }
});

// NUEVOS: Check y Logout de sesión
app.get('/api/auth/check', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findById(req.user.userId);
    if (!user || user.status !== 'active') {
      return res.json({ authenticated: false, user: null });
    }
    res.json({ authenticated: true, user: { id: user.id, email: user.email, name: user.name, role: user.role, plan: user.plan } });
  } catch (e) {
    logger.error('check auth error', e);
    res.status(500).json({ authenticated: false, error: 'Error verificando sesión' });
  }
});

app.post('/api/auth/logout', authMiddleware, async (req, res) => {
  try {
    // En un entorno con httpOnly cookies, aquí se invalidaría la sesión
    // Por ahora,limpiar el token local
    res.json({ success: true, message: 'Cierre de sesión exitoso' });
  } catch (e) {
    logger.error('logout error', e);
    res.status(500).json({ error: 'Error al cerrar sesión' });
  }
});

function enforcePasswordPolicy(password) {
  const reason = [];
  if (String(password).length < MIN_PASSWORD_LENGTH) reason.push('longitud mínima 8');
  if (!/[A-Z]/.test(password)) reason.push('una mayúscula');
  if (!/[a-z]/.test(password)) reason.push('una minúscula');
  if (!/[0-9]/.test(password)) reason.push('un número');
  if (!/[^A-Za-z0-9]/.test(password)) reason.push('un símbolo');
  if (reason.length) return { ok: false, reason: `Contraseña insegura: faltan ${reason.join(', ')}.` };
  return { ok: true };
}

// Almacenamiento efímero para proyectos temporales en memoria.
// Se pierde al cerrar el servidor; no cumple límites de plan.
const tempProjects = new Map();

app.get('/api/admin/members', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const users = await dbAPI.users.list();
    const planCache = new Map();
    const out = [];
    for (const u of users) {
      const { password_hash, password_hash_v2: _ph2, ...safeUser } = u;
      const plan = planCache.get(u.plan) || await dbAPI.plans.findById(u.plan);
      planCache.set(u.plan, plan);
      const projectRows = await dbAPI.projects.findByUser(u.id);
      out.push({
        id: safeUser.id,
        email: safeUser.email,
        name: safeUser.name,
        role: safeUser.role,
        status: safeUser.status,
        plan: safeUser.plan,
        plan_name: plan?.name || u.plan,
        plan_type: plan?.type || 'free',
        plan_currency: plan?.currency || 'GS',
        plan_price: plan?.price || 0,
        project_count: projectRows.length,
        project_limit: plan?.limits?.projects || 0,
        project_free: Math.max(0, (plan?.limits?.projects || 0) - projectRows.length),
        limits: plan?.limits || {},
        created_at: u.created_at,
        updated_at: u.updated_at
      });
    }
    res.json(out);
  } catch (error) { logger.error('members list error', error); res.status(500).json({ error: 'Error listando miembros' }); }
});

app.post('/api/admin/members', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { name, email, password, role, plan, status } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email y password requeridos' });
    const normalizedEmail = String(email).trim().toLowerCase();
    const passwordCheck = enforcePasswordPolicy(password);
    if (!/^\S+@\S+\.\S+$/.test(normalizedEmail) || !passwordCheck.ok) return res.status(400).json({ error: 'Email inválido o ' + passwordCheck.reason });
    
    if (role && !USER_ROLES.has(role)) return res.status(400).json({ error: 'Tipo de usuario inválido' });
    if (status && !USER_STATUSES.has(status)) return res.status(400).json({ error: 'Estado de usuario inválido' });
    
    if (plan) {
      const planObj = await dbAPI.plans.findById(plan);
      if (!planObj || !planObj.active) return res.status(400).json({ error: 'Plan inválido o inactivo' });
    }
    
    const existing = await dbAPI.users.findByEmail(normalizedEmail);
    if (existing) return res.status(409).json({ error: 'Email ya registrado' });

    const password_hash_v2 = await hashPasswordBcrypt(password);
    const newUser = { 
      id: crypto.randomUUID(), 
      email: normalizedEmail, 
      password_hash: null, 
      password_hash_v2, 
      name: String(name || '').trim().slice(0, 120), 
      plan: plan || 'free', 
      role: role || 'member', 
      status: status || 'active', 
      created_at: new Date().toISOString(), 
      updated_at: new Date().toISOString() 
    };
    await dbAPI.users.insert(newUser);
    const { password_hash, password_hash_v2: p2, ...safeUser } = newUser;
    try {
      await sendWelcomeEmail({ to: newUser.email, name: newUser.name, role: newUser.role });
    } catch (mailErr) {
      logger.error('[MAIL] welcome email error', mailErr);
    }
    res.status(201).json(safeUser);
  } catch (error) {
    logger.error('member create error', error);
    res.status(500).json({ error: 'Error creando miembro' });
  }
});

app.patch('/api/admin/members/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const target = await dbAPI.users.findById(req.params.id);
    if (!target) return res.status(404).json({ error: 'Miembro no encontrado' });
    const fields = {};
    if (req.body.name !== undefined) fields.name = String(req.body.name).trim().slice(0, 120);
    if (req.body.role !== undefined) {
      if (!USER_ROLES.has(req.body.role)) return res.status(400).json({ error: 'Tipo de usuario inválido' });
      fields.role = req.body.role;
    }
    if (req.body.status !== undefined) {
      if (!USER_STATUSES.has(req.body.status)) return res.status(400).json({ error: 'Estado de usuario inválido' });
      fields.status = req.body.status;
    }
    if (req.body.plan !== undefined) {
      const plan = await dbAPI.plans.findById(req.body.plan);
      if (!plan || !plan.active) return res.status(400).json({ error: 'Plan inválido o inactivo' });
      fields.plan = plan.id;
    }
    if (target.id === req.user.userId && ((fields.role && fields.role !== 'admin') || (fields.status && fields.status !== 'active'))) return res.status(409).json({ error: 'No puede retirar su propio acceso administrativo' });
    await dbAPI.users.updateMembership(target.id, fields);
    const updated = await dbAPI.users.findById(target.id);
    const { password_hash, password_hash_v2, ...safeUser } = updated;
    res.json(safeUser);
  } catch (error) { logger.error('member update error', error); res.status(500).json({ error: 'Error actualizando miembro' }); }
});

app.get('/api/admin/plans', authMiddleware, adminMiddleware, async (req, res) => {
  try { 
    const plans = await dbAPI.plans.list(false);
    const stats = await dbAPI.plans.getStats();
    const merged = plans.map(p => {
      const pStat = stats.find(s => s.plan_id === p.id) || { consultados: 0, concretados: 0, active_users: 0 };
      return { ...p, stats: pStat };
    });
    res.json(merged);
  }
  catch (error) { logger.error('admin plans list error', error); res.status(500).json({ error: 'Error listando planes' }); }
});

app.put('/api/admin/plans/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const id = String(req.params.id || '').toLowerCase();
    const { name, type, price, currency = 'USD', limits = {}, features = [], watermark = true, active = true } = req.body || {};
    if (!PLAN_ID_PATTERN.test(id) || !String(name || '').trim() || !PLAN_TYPES.has(type)) return res.status(400).json({ error: 'Identificador, nombre o tipo de plan inválido' });
    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice < 0 || (type === 'free' && numericPrice !== 0)) return res.status(400).json({ error: 'Precio inválido; un plan gratuito debe valer 0' });
    if (!limits || typeof limits !== 'object' || Array.isArray(limits) || !Array.isArray(features)) return res.status(400).json({ error: 'Límites o funcionalidades inválidos' });
    const sanitizedLimits = {};
    for (const [key, value] of Object.entries(limits)) {
      const number = Number(value);
      if (!/^[A-Za-z][A-Za-z0-9]{1,40}$/.test(key) || !Number.isInteger(number) || number < 0) return res.status(400).json({ error: `Límite inválido: ${key}` });
      sanitizedLimits[key] = number;
    }
    await dbAPI.plans.upsert({ id, name: String(name).trim().slice(0, 80), type, price: numericPrice, currency: String(currency).toUpperCase().slice(0, 3), limits: sanitizedLimits, features: features.map(item => String(item).trim().slice(0, 160)).filter(Boolean).slice(0, 30), watermark: Boolean(watermark), active: Boolean(active) });
    res.json(await dbAPI.plans.findById(id));
  } catch (error) { logger.error('plan upsert error', error); res.status(500).json({ error: 'Error guardando plan' }); }
});

app.get('/api/admin/members/:id/stats', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const stats = await dbAPI.users.getStats(req.params.id);
    const sameIpUsers = await dbAPI.users.listByIp(req.params.id).catch(() => []);
    res.json({ stats: stats || {}, sameIpUsers });
  } catch (error) { logger.error('admin member stats error', error); res.status(500).json({ error: 'Error obteniendo estadísticas' }); }
});

app.post('/api/admin/members/:id/stats', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const stats = req.body && typeof req.body === 'object' ? req.body : {};
    await dbAPI.users.updateStats(req.params.id, stats);
    res.json({ ok: true, stats });
  } catch (error) { logger.error('admin member stats update error', error); res.status(500).json({ error: 'Error actualizando estadísticas' }); }
});

app.post('/api/admin/members/:id/block', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { reason, blocked_until } = req.body || {};
    const user = await dbAPI.users.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const currentBlocked = user.blocked_until ? new Date(user.blocked_until) > new Date() : false;
    const nextStatus = currentBlocked ? 'active' : 'suspended';
    const nextBlockedUntil = currentBlocked ? null : (blocked_until || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString());
    const nextReason = currentBlocked ? null : (String(reason || 'Bloqueo administrativo').slice(0, 160));
    await dbAPI.users.setBlocked(req.params.id, nextReason, nextBlockedUntil);
    await dbAPI.users.updateMembership(req.params.id, { status: nextStatus });
    res.json({ ok: true, status: nextStatus, blocked_until: nextBlockedUntil });
  } catch (error) { logger.error('admin member block error', error); res.status(500).json({ error: 'Error cambiando estado de bloqueo' }); }
});

app.get('/api/admin/ips/:ip/users', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const users = await dbAPI.users.listByIp(req.params.ip);
    res.json(users);
  } catch (error) { logger.error('admin ip users error', error); res.status(500).json({ error: 'Error consultando usuarios por IP' }); }
});

// Fix P0-8 (2026-10-19): la PK de projects es TEXT (uuid) según el contrato
// db-contract. La DB heredada conserva filas con id INTEGER, por eso
// POST /api/projects devolvía {"id":19864}. Normaliza a uuid para que
// proyectos/expedientes/temp_projects compartan identificador.
function normalizeProjectId(id) {
  const value = String(id ?? '').trim();
  if (!value) return crypto.randomUUID();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return value;
  return crypto.randomUUID();
}

app.get('/api/projects', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findByEmail(req.user.email);
    const projects = await dbAPI.projects.findByUser(req.user.userId);
    const plan = await dbAPI.plans.getById(user?.plan || 'free');
    const limits = plan ? safeJsonParse(plan.limits_json, {}) : {};
    const maxProjects = Number(limits.projects || 1);
    const withCounts = await Promise.all(projects.map(async project => {
      const projectId = normalizeProjectId(project.id);
      let expedientes = [];
      try {
        const rows = await dbAPI.expedientes.findByProject(projectId);
        expedientes = Array.isArray(rows) ? rows : [];
      } catch (error) {
        logger.warn('no se pudieron contar expedientes del proyecto', error?.message);
      }
      return { ...project, id: projectId, expedientes: expedientes.length, expedienteLimit: Number(limits.expedientesPerProject || 2) };
    }));
    res.json({ projects: withCounts, limit: maxProjects, usage: projects.length, maxExpedientes: Number(limits.expedientesPerProject || 2), planLimits: limits });
  } catch (err) {
    logger.error('list projects error', err);
    res.status(500).json({ error: 'Error listando proyectos' });
  }
});

app.post('/api/projects', authMiddleware, async (req, res) => {
  try {
    const rows = await dbAPI.projects.findByUser(req.user.userId);
    const projectsCount = rows.length;
    const user = await dbAPI.users.findByEmail(req.user.email);
    const esAdminSinLimite = user?.role === 'admin' || user?.role === 'superadmin';
    if (!esAdminSinLimite && !canCreateProject(user?.plan, projectsCount)) {
      return res.status(403).json({ error: 'Límite de proyectos alcanzado para tu plan', code: 'PLAN_LIMIT' });
    }
    const { name } = req.body || {};
    // Fix P0-8 (2026-10-19): el proyecto ya se crea con uuid; el nombre se
    // limpia sin depender de un helper inexistente.
    const projectName = String(name ?? '').trim().slice(0, 120) || 'Proyecto sin nombre';
    // Fix P0-8 (2026-10-19): promisifyRun resuelve {changes,lastID}; lastID no
    // existe en sqlite3, por eso el id devuelto era undefined/numérico.
    const project = { id: crypto.randomUUID(), user_id: req.user.userId, name: projectName, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    await dbAPI.projects.insert(project);
    res.status(201).json(project);
  } catch (err) {
    logger.error('create project error', err);
    res.status(500).json({ error: 'Error creando proyecto' });
  }
});

app.delete('/api/projects/:id', authMiddleware, (req, res) => {
  const projectId = normalizeProjectId(req.params.id);
  dbAPI.projects.findById(projectId).then(project => {
    if (!project) return res.status(404).json({ error: 'Proyecto no encontrado' });
    return dbAPI.expedientes.deleteByProject(projectId).then(() => dbAPI.projects.deleteById(projectId));
  }).then(() => {
    res.json({ ok: true });
  }).catch(err => {
    logger.error('delete project error', err);
    res.status(500).json({ error: 'Error eliminando proyecto' });
  });
});

app.post('/api/projects/temp', authMiddleware, (req, res) => {
  try {
    const state = req.body?.state_json || req.body?.state || null;
    const name = req.body?.name || 'Proyecto temporal';
    const projectId = crypto.randomUUID();
    const expedienteId = crypto.randomUUID();
    const tempProject = {
      id: projectId,
      user_id: req.user.userId,
      name: String(name).trim().slice(0, 120) || 'Proyecto temporal',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      expedientes: [
        {
          id: expedienteId,
          project_id: projectId,
          name: 'Expediente temporal',
          state_json: state ? JSON.stringify(state) : null,
          validation_results: null,
          files_json: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }
      ]
    };
    tempProjects.set(projectId, tempProject);
    res.status(201).json({
      id: projectId,
      expediente_id: expedienteId,
      name: tempProject.name,
      temp: true,
      created_at: tempProject.created_at
    });
  } catch (err) {
    logger.error('create temp project error', err);
    res.status(500).json({ error: 'Error creando proyecto temporal' });
  }
});

app.get('/api/projects/temp', authMiddleware, (req, res) => {
  try {
    const userTemps = Array.from(tempProjects.values()).filter(p => p.user_id === req.user.userId);
    const list = userTemps.map(({ user_id, expedientes, ...rest }) => ({
      ...rest,
      expedientes: expedientes.map(({ project_id, ...e }) => e)
    }));
    res.json(list);
  } catch (err) {
    logger.error('list temp projects error', err);
    res.status(500).json({ error: 'Error listando proyectos temporales' });
  }
});

app.get('/api/projects/temp/:id', authMiddleware, (req, res) => {
  const project = tempProjects.get(req.params.id);
  if (!project || project.user_id !== req.user.userId) {
    return res.status(404).json({ error: 'Proyecto temporal no encontrado' });
  }
  const { user_id, expedientes, ...rest } = project;
  res.json({
    ...rest,
    expedientes: expedientes.map(({ project_id, ...e }) => e),
    temp: true
  });
});

app.post('/api/projects/temp/:id', authMiddleware, (req, res) => {
  const project = tempProjects.get(req.params.id);
  if (!project || project.user_id !== req.user.userId) {
    return res.status(404).json({ error: 'Proyecto temporal no encontrado' });
  }
  const state = req.body?.state_json || req.body?.state || null;
  const expediente = project.expedientes && project.expedientes[0];
  if (expediente) {
    expediente.state_json = state ? JSON.stringify(state) : null;
    expediente.updated_at = new Date().toISOString();
  }
  project.updated_at = new Date().toISOString();
  res.json({ ok: true, id: project.id, expediente_id: expediente ? expediente.id : null, temp: true });
});

app.get('/api/projects/:projectId/expedientes', authMiddleware, (req, res) => {
  const projectId = normalizeProjectId(req.params.projectId);
  dbAPI.projects.findById(projectId).then(project => {
    if (!project) return res.status(404).json({ error: 'Proyecto no encontrado' });
    return dbAPI.expedientes.findByProject(projectId);
  }).then(rows => {
    // Fix P0-8 (2026-10-19): rows.map lanzaba "rows.map is not a function" si
    // findByProject devolvía algo que no era un array (DB heredada con ids
    // enteros). Se normaliza a array antes de mapear.
    const list = Array.isArray(rows) ? rows : [];
    res.json(list.map(({ project_id, ...rest }) => rest));
  }).catch(err => {
    logger.error('expedientes list error', err);
    res.status(500).json({ error: 'Error listando expedientes' });
  });
});

app.post('/api/projects/:projectId/expedientes', authMiddleware, async (req, res) => {
  try {
    const project = await dbAPI.projects.findById(req.params.projectId);
    if (!project) return res.status(404).json({ error: 'Proyecto no encontrado' });
    const rows = await dbAPI.expedientes.findByProject(req.params.projectId);
    const expedientesCount = rows.length;
    const user = await dbAPI.users.findByEmail(req.user.email);
    const esAdminSinLimite = user?.role === 'admin' || user?.role === 'superadmin';
    if (!esAdminSinLimite && !canCreateExpediente(user?.plan, expedientesCount)) {
      return res.status(403).json({ error: 'Límite de expedientes alcanzado para tu plan', code: 'PLAN_LIMIT' });
    }
    const { name, state_json } = req.body || {};
    const sanitizedState = state_json ? sanitizeClientState(state_json) : null;
    const sanitizedStateJson = sanitizedState ? JSON.stringify(sanitizedState) : null;
    // Fix P0-8 (2026-10-19): project_id normalizado a uuid + id del expediente
    // tomado del objeto insertado (result.lastID no existe en sqlite3).
    const expedienteName = String(name ?? '').trim().slice(0, 120) || 'Expediente';
    const projectId = normalizeProjectId(req.params.projectId);
    const expediente = { id: crypto.randomUUID(), project_id: projectId, name: expedienteName, state_json: sanitizedStateJson, validation_results: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    await dbAPI.expedientes.insert(expediente);
    // Fase 11: parcela como entidad direccionable (ver docs/AUDITORIA_ESTRATEGICA_MODELO_DATOS_2026-10-23.md).
    // Se sincroniza con el objeto ya sanitizado, no releido de la columna, para
    // no depender de como quede codificado state_json en la fila. Un error aca
    // no debe tumbar la creación del expediente (ya persistido): se loguea y sigue.
    if (sanitizedState?.geojson) {
      try { await syncParcelasFromGeojson(expediente.id, sanitizedState.geojson); }
      catch (syncErr) { logger.error('sync parcelas (create) error', syncErr); }
    }
    res.status(201).json(expediente);
  } catch (err) {
    logger.error('create expediente error', err);
    res.status(500).json({ error: 'Error creando expediente' });
  }
});

// ─── Circuito de estados del expediente (Módulo 9) ───────────────────────────
// Quien puede llevar el expediente a cada estado. La homologación municipal la
// resuelve el municipio, no el profesional que la solicita.
const ROLES_MUNICIPALES = new Set(['admin_municipal', 'admin', 'superadmin']);
const ESTADOS_SOLO_MUNICIPIO = new Set(['MESA_ENTRADA', 'RECHAZADO']);

async function expedienteDelUsuario(id, userId) {
  const expediente = await dbAPI.expedientes.findById(id);
  if (!expediente) return { error: 404 };
  const project = await dbAPI.projects.findById(expediente.project_id);
  if (!project) return { error: 404 };
  return { expediente, project, esPropio: project.user_id === userId };
}

app.get('/api/expedientes/:id/estado', authMiddleware, async (req, res) => {
  try {
    const { expediente, esPropio, error } = await expedienteDelUsuario(req.params.id, req.user.userId);
    if (error) return res.status(error).json({ error: 'Expediente no encontrado' });
    const user = await dbAPI.users.findById(req.user.userId);
    if (!esPropio && !ROLES_MUNICIPALES.has(user?.role)) return res.status(403).json({ error: 'Sin acceso a este expediente' });

    const estado = expediente.estado || 'BORRADOR';
    const historial = expediente_historial ? await expediente_historial.list(req.params.id) : [];
    res.json({
      estado,
      siguientes: WORKFLOW_EXPEDIENTE[estado]?.siguiente || [],
      requiereHomologacion: exigeHomologacion(expediente.name),
      historial: (historial || []).map(h => ({
        seq: h.seq, accion: h.accion, desde: h.estado_desde, hacia: h.estado_hacia,
        actor: h.actor_email, fecha: h.created_at
      }))
    });
  } catch (error) {
    logger.error('estado expediente error', error);
    res.status(500).json({ error: 'No se pudo leer el estado del expediente' });
  }
});

app.post('/api/expedientes/:id/transicion', authMiddleware, async (req, res) => {
  try {
    if (!transicionarExpediente) return res.status(501).json({ error: 'Circuito de estados no disponible en este backend' });
    const hacia = String(req.body?.hacia || '').toUpperCase();
    if (!WORKFLOW_EXPEDIENTE[hacia]) return res.status(400).json({ error: `Estado desconocido: ${hacia}` });

    const { expediente, esPropio, error } = await expedienteDelUsuario(req.params.id, req.user.userId);
    if (error) return res.status(error).json({ error: 'Expediente no encontrado' });
    const user = await dbAPI.users.findById(req.user.userId);
    const esMunicipal = ROLES_MUNICIPALES.has(user?.role);
    if (!esPropio && !esMunicipal) return res.status(403).json({ error: 'Sin acceso a este expediente' });

    // Aprobar o rechazar la homologación es potestad del municipio: el profesional
    // puede pedirla, no resolverla.
    const resolviendoHomologacion = (expediente.estado === 'HOMOLOGACION_MUNICIPAL') && ESTADOS_SOLO_MUNICIPIO.has(hacia);
    if (resolviendoHomologacion && !esMunicipal) {
      return res.status(403).json({ error: 'Solo el municipio puede aprobar o rechazar la homologación' });
    }

    const resultado = await transicionarExpediente(req.params.id, hacia, { id: user?.id, email: user?.email }, {
      accion: req.body?.accion || undefined,
      diff: req.body?.observacion ? { observacion: String(req.body.observacion).slice(0, 500) } : undefined
    });
    res.json({ ok: true, estado: hacia, resultado });
  } catch (error) {
    if (error.code === 'TRANSICION_INVALIDA') {
      return res.status(409).json({ error: error.message, desde: error.desde, hacia: error.hacia });
    }
    if (error.code === 'NOT_FOUND') return res.status(404).json({ error: 'Expediente no encontrado' });
    logger.error('transicion expediente error', error);
    res.status(500).json({ error: 'No se pudo cambiar el estado del expediente' });
  }
});

app.get('/api/expedientes/:id', authMiddleware, async (req, res) => {
  try {
    const expediente = await dbAPI.expedientes.findById(req.params.id);
    const project = expediente ? await dbAPI.projects.findById(expediente.project_id) : null;
    if (!expediente || !project) return res.status(404).json({ error: 'Expediente no encontrado' });
    let state = null;
    if (expediente.state_json) {
      try { state = JSON.parse(expediente.state_json); }
      catch { return res.status(500).json({ error: 'JSON inválido en state_json' }); }
    }
    let validation_results = null;
    if (expediente.validation_results) {
      try { validation_results = JSON.parse(expediente.validation_results); }
      catch { return res.status(500).json({ error: 'JSON inválido en validation_results' }); }
    }
    res.json({
      id: expediente.id,
      project_id: expediente.project_id,
      name: expediente.name,
      state,
      validation_results,
      created_at: expediente.created_at,
      updated_at: expediente.updated_at
    });
  } catch (err) {
    logger.error('get expediente error', err);
    res.status(500).json({ error: 'Error obteniendo expediente' });
  }
});

app.put('/api/expedientes/:id', authMiddleware, async (req, res) => {
  try {
    const expediente = await dbAPI.expedientes.findById(req.params.id);
    const project = expediente ? await dbAPI.projects.findById(expediente.project_id) : null;
    if (!expediente || !project || project.user_id !== req.user.userId) {
      return res.status(404).json({ error: 'Expediente no encontrado' });
    }
    const { state_json, validation_results, name } = req.body || {};
    const sanitizedState = state_json ? sanitizeClientState(state_json) : null;
    await dbAPI.expedientes.update(req.params.id, {
      name,
      state_json: sanitizedState ? JSON.stringify(sanitizedState) : null,
      validation_results: validation_results ? JSON.stringify(validation_results) : null
    });
    // Fase 11: ver nota equivalente en POST /api/projects/:projectId/expedientes.
    if (sanitizedState?.geojson) {
      try { await syncParcelasFromGeojson(req.params.id, sanitizedState.geojson); }
      catch (syncErr) { logger.error('sync parcelas (update) error', syncErr); }
    }
    res.json({ ok: true, updated_at: new Date().toISOString() });
  } catch (err) {
    logger.error('update expediente error', err);
    res.status(500).json({ error: 'Error actualizando expediente' });
  }
});

app.delete('/api/expedientes/:id', authMiddleware, (req, res) => {
  dbAPI.expedientes.findById(req.params.id).then(expediente => {
    const project = expediente ? dbAPI.projects.findById(expediente.project_id) : null;
    if (!expediente || !project) return res.status(404).json({ error: 'Expediente no encontrado' });
    return dbAPI.expedientes.deleteById(req.params.id);
  }).then(() => res.json({ ok: true })).catch(err => {
    logger.error('delete expediente error', err);
    res.status(500).json({ error: 'Error eliminando expediente' });
  });
});

// ═══════════════════════════════════════════════════════════════════
// Fase 11 (auditoria estrategica de modelo de datos, 2026-10-23): parcela
// como entidad direccionable (CCC, matricula, propietario, linaje).
// Ver docs/AUDITORIA_ESTRATEGICA_MODELO_DATOS_2026-10-23.md.
// Cada endpoint verifica ownership expediente -> proyecto -> usuario (igual
// que PUT /api/expedientes/:id) para no agregar una IDOR nueva mientras C-04
// sigue abierto en el resto del archivo.
// ═══════════════════════════════════════════════════════════════════

async function loadOwnedExpediente(expedienteId, userId) {
  const expediente = await dbAPI.expedientes.findById(expedienteId);
  if (!expediente) return null;
  const project = await dbAPI.projects.findById(expediente.project_id);
  if (!project || project.user_id !== userId) return null;
  return { expediente, project };
}

async function loadOwnedParcela(parcelaId, userId) {
  const parcela = await dbAPI.parcelas.findById(parcelaId);
  if (!parcela) return null;
  const owned = await loadOwnedExpediente(parcela.expediente_id, userId);
  if (!owned) return null;
  return { parcela, ...owned };
}

app.get('/api/expedientes/:id/parcelas', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedExpediente(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Expediente no encontrado' });
    const parcelas = await dbAPI.parcelas.listByExpediente(req.params.id);
    const detalle = await Promise.all(parcelas.map(async (parcela) => ({
      ...parcela,
      cuenta_catastral: await dbAPI.cuentaCatastral.findByParcela(parcela.id),
      matricula: await dbAPI.matriculas.findByParcela(parcela.id),
      propietarios: await dbAPI.parcelaPropietario.listByParcela(parcela.id)
    })));
    res.json(detalle);
  } catch (err) {
    logger.error('list parcelas error', err);
    res.status(500).json({ error: 'Error listando parcelas' });
  }
});

app.get('/api/parcelas/:id', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedParcela(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Parcela no encontrada' });
    const { parcela } = owned;
    res.json({
      ...parcela,
      cuenta_catastral: await dbAPI.cuentaCatastral.findByParcela(parcela.id),
      matricula: await dbAPI.matriculas.findByParcela(parcela.id),
      propietarios: await dbAPI.parcelaPropietario.listByParcela(parcela.id)
    });
  } catch (err) {
    logger.error('get parcela error', err);
    res.status(500).json({ error: 'Error obteniendo parcela' });
  }
});

const TIPOS_RELACION_PARCELA = ['PROPIETARIO', 'COPROPIETARIO', 'POSEEDOR', 'USUFRUCTUARIO', 'ARRENDATARIO', 'HEREDERO'];

app.post('/api/parcelas/:id/propietarios', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedParcela(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Parcela no encontrada' });
    const { cedula, nombre, apellido, fecha_nacimiento, telefono, correo, tipo_relacion, porcentaje, fecha_desde, fecha_hasta } = req.body || {};
    const cedulaLimpia = String(cedula || '').trim();
    if (!cedulaLimpia) return res.status(400).json({ error: 'cedula requerida' });
    const tipo = TIPOS_RELACION_PARCELA.includes(tipo_relacion) ? tipo_relacion : 'PROPIETARIO';
    const persona = await dbAPI.personas.findOrCreateByCedula({
      cedula: cedulaLimpia,
      nombre: String(nombre || '').trim().slice(0, 120) || null,
      apellido: String(apellido || '').trim().slice(0, 120) || null,
      fecha_nacimiento: fecha_nacimiento || null,
      telefono: String(telefono || '').trim().slice(0, 40) || null,
      correo: String(correo || '').trim().slice(0, 160) || null
    });
    const pct = porcentaje === undefined || porcentaje === null || porcentaje === '' ? null : Number(porcentaje);
    const propietarios = await dbAPI.parcelaPropietario.upsert({
      parcela_id: req.params.id,
      persona_id: persona.id,
      tipo_relacion: tipo,
      porcentaje: Number.isFinite(pct) ? pct : null,
      fecha_desde: fecha_desde || null,
      fecha_hasta: fecha_hasta || null
    });
    res.status(201).json({ persona, propietarios });
  } catch (err) {
    logger.error('upsert propietario error', err);
    res.status(500).json({ error: 'Error registrando propietario' });
  }
});

app.get('/api/expedientes/:id/lineage', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedExpediente(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Expediente no encontrado' });
    res.json(await dbAPI.parcelLineage.listByExpediente(req.params.id));
  } catch (err) {
    logger.error('list lineage error', err);
    res.status(500).json({ error: 'Error listando linaje parcelario' });
  }
});

app.post('/api/expedientes/:id/lineage', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedExpediente(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Expediente no encontrado' });
    const { codigo_origen, codigo_destino, tipo_evento, fecha, meta } = req.body || {};
    if (!tipo_evento) return res.status(400).json({ error: 'tipo_evento requerido' });
    const entry = await dbAPI.parcelLineage.append({
      expediente_id: req.params.id,
      codigo_origen: codigo_origen ? String(codigo_origen).slice(0, 80) : null,
      codigo_destino: codigo_destino ? String(codigo_destino).slice(0, 80) : null,
      tipo_evento: String(tipo_evento).slice(0, 40),
      fecha: fecha || null,
      meta: meta && typeof meta === 'object' ? meta : null
    });
    res.status(201).json(entry);
  } catch (err) {
    logger.error('append lineage error', err);
    res.status(500).json({ error: 'Error registrando evento de linaje' });
  }
});

// Fase 11, M-1 (ambiental — ver docs/PLAN_FASE11_BACKLOG.md y js/ambientalEngine.js).
// Lectura de las restricciones activas: cualquier usuario autenticado (son
// capas institucionales, no datos privados de nadie). Alta/baja: solo admin,
// ver el bloque junto a GET /api/admin/metrics/vep.
app.get('/api/ambiental/restricciones', authMiddleware, async (req, res) => {
  try {
    res.json(await dbAPI.restriccionesAmbientales.listActivas());
  } catch (err) {
    logger.error('list restricciones ambientales error', err);
    res.status(500).json({ error: 'Error listando restricciones ambientales' });
  }
});

// Evalúa una geometría propuesta (fraccionamiento/mensura) contra las
// restricciones ambientales activas. No persiste nada: es una consulta.
// La geometría se recibe en el body (lo que el usuario está por guardar), no
// se relee de `parcelas` porque esa tabla no guarda geometría (ver
// AUDITORIA_RENDIMIENTO_ARQUITECTURA_2026-10-23.md y el comentario de
// js/vepMetrics.js sobre por qué las funciones espaciales reciben la
// geometría por parámetro).
app.post('/api/parcelas/:id/evaluar-ambiental', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedParcela(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Parcela no encontrada' });
    const { geometria } = req.body || {};
    if (!geometria) return res.status(400).json({ error: 'geometría requerida (Feature o Geometry GeoJSON)' });
    const restricciones = await dbAPI.restriccionesAmbientales.listActivas();
    const resultado = evaluarRestriccionesAmbientales(geometria, restricciones, turf);
    res.json(resultado);
  } catch (err) {
    logger.error('evaluar ambiental error', err);
    res.status(500).json({ error: 'Error evaluando restricciones ambientales' });
  }
});

// Fase 11, M-2 (POUT — ver docs/PLAN_FASE11_BACKLOG.md, js/poutEngine.js y
// scripts/import-pout-zonas.mjs). `usos_suelo` es el catálogo normativo (13
// zonas AMA); `zonas_pout` son polígonos reales por municipio.
app.get('/api/pout/usos-suelo', authMiddleware, async (req, res) => {
  try {
    const catalogo = await dbAPI.usosSuelo.listAll();
    res.json(catalogo.map(u => ({
      ...u,
      uso_permitido: JSON.parse(u.uso_permitido || '[]'),
      uso_condicionado: JSON.parse(u.uso_condicionado || '[]'),
      usos_no_permitidos: JSON.parse(u.usos_no_permitidos || '[]')
    })));
  } catch (err) {
    logger.error('list usos_suelo error', err);
    res.status(500).json({ error: 'Error listando el catálogo de usos de suelo' });
  }
});

app.get('/api/pout/zonas/cobertura', authMiddleware, async (req, res) => {
  try {
    res.json(await dbAPI.zonasPout.countByMunicipio());
  } catch (err) {
    logger.error('pout cobertura error', err);
    res.status(500).json({ error: 'Error listando cobertura POUT por municipio' });
  }
});

// Evalúa una geometría propuesta + un uso de suelo contra la zonificacion
// real del municipio. No persiste nada; misma logica de ownership y de
// recibir la geometría en el body que /evaluar-ambiental.
app.post('/api/parcelas/:id/evaluar-pout', authMiddleware, async (req, res) => {
  try {
    const owned = await loadOwnedParcela(req.params.id, req.user.userId);
    if (!owned) return res.status(404).json({ error: 'Parcela no encontrada' });
    const { geometria, uso_propuesto, municipio } = req.body || {};
    if (!geometria) return res.status(400).json({ error: 'geometría requerida (Feature o Geometry GeoJSON)' });
    if (!uso_propuesto) return res.status(400).json({ error: 'uso_propuesto requerido (texto, p. ej. "Vivienda unifamiliar")' });
    // No se infiere de parcela.departamento: departamento (p. ej. "Central") no
    // es lo mismo que municipio (p. ej. "Capiatá") — inferirlo mal daria una
    // evaluacion silenciosamente incorrecta. Se exige explicito.
    if (!municipio) return res.status(400).json({ error: 'municipio requerido (p. ej. "capiata")' });
    const [zonas, usosSuelo] = await Promise.all([
      dbAPI.zonasPout.listByMunicipio(String(municipio).toLowerCase()),
      dbAPI.usosSuelo.listAll()
    ]);
    const resultado = evaluarCompatibilidadUso(geometria, zonas, usosSuelo, uso_propuesto, turf);
    res.json(resultado);
  } catch (err) {
    logger.error('evaluar pout error', err);
    res.status(500).json({ error: 'Error evaluando compatibilidad POUT' });
  }
});

app.get('/api/expedientes/:id/files', authMiddleware, (req, res) => {
  dbAPI.expedientes.findById(req.params.id).then(expediente => {
    if (!expediente) return res.status(404).json({ error: 'Expediente no encontrado' });
    let files = [];
    if (expediente.files_json) {
      try { files = JSON.parse(expediente.files_json); }
      catch { return res.status(500).json({ error: 'JSON inválido en files_json' }); }
    }
    res.json(files);
  }).catch(err => {
    logger.error('list files error', err);
    res.status(500).json({ error: 'Error listando archivos' });
  });
});

app.post('/api/expedientes/:id/files', authMiddleware, (req, res) => {
  dbAPI.expedientes.findById(req.params.id).then(expediente => {
    if (!expediente) return res.status(404).json({ error: 'Expediente no encontrado' });
    const files = sanitizeFilesArray(req.body?.files || (req.body ? [req.body] : []));
    return dbAPI.expedientes.update(req.params.id, { files_json: JSON.stringify(files) });
  }).then(() => res.status(201).json({ ok: true })).catch(err => {
    logger.error('add file error', err);
    res.status(500).json({ error: 'Error agregando archivo' });
  });
});

app.delete('/api/expedientes/:id/files/:fileId', authMiddleware, (req, res) => {
  dbAPI.expedientes.findById(req.params.id).then(expediente => {
    if (!expediente) return res.status(404).json({ error: 'Expediente no encontrado' });
    let files = [];
    if (expediente.files_json) {
      try { files = JSON.parse(expediente.files_json); }
      catch { return res.status(500).json({ error: 'JSON inválido en files_json' }); }
    }
    const next = files.filter(f => f.id !== req.params.fileId);
    return dbAPI.expedientes.update(req.params.id, { files_json: JSON.stringify(next) });
  }).then(() => res.json({ ok: true })).catch(err => {
    logger.error('delete file error', err);
    res.status(500).json({ error: 'Error eliminando archivo' });
  });
});

app.post('/api/reports', authMiddleware, async (req, res) => {
  try {
    let { html_content } = req.body || {};
    if (!html_content) return res.status(400).json({ error: 'Falta html_content' });
    // Fix seguridad: Sanitizar html_content para prevenir XSS almacenado
    // Eliminar scripts, event handlers y javascript: URLs
    html_content = html_content
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/ on\w+\s*=\s*"[^"]*"/gi, '')
      .replace(/ on\w+\s*=\s*'[^']*'/gi, '')
      .replace(/javascript\s*:/gi, '')
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
      .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
      .replace(/<embed\b[^>]*>/gi, '')
      .replace(/<link\b[^>]*>/gi, '');
    const reportId = crypto.randomUUID();
    await dbAPI.public_reports.insert({
      id: reportId,
      user_id: req.user.userId,
      html_content
    });
    res.status(201).json({ id: reportId, url: `${req.protocol}://${req.get('host')}/report/${reportId}` });
  } catch (err) {
    logger.error('create report error', err);
    res.status(500).json({ error: 'Error creando reporte público' });
  }
});

app.get('/report/:id', authMiddleware, async (req, res) => {
  try {
    const report = await dbAPI.public_reports.findById(req.params.id);
    if (!report) return res.status(404).send('<h1>Reporte no encontrado</h1>');
    if (report.user_id !== req.user.userId) return res.status(403).send('<h1>No autorizado</h1>');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(report.html_content);
  } catch (err) {
    logger.error('get report error', err);
    res.status(500).send('<h1>Error cargando reporte</h1>');
  }
});

app.post('/api/autocompletar', authMiddleware, async (req, res) => {
  try {
    const points = req.body || [];
    const out = [];
    for (const pt of (Array.isArray(points) ? points : [])) {
      try {
        // Fix seguridad: Validar que lat/lng sean números finitos antes de SQLite
        const lat = Number(pt.lat);
        const lng = Number(pt.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          out.push({ id: pt.id, properties: { NOTA: 'Coordenadas inválidas' } });
          continue;
        }
        const feature = await getFeatureContainingPoint(lat, lng);
        out.push({ id: pt.id, properties: feature ? feature.properties : { NOTA: 'Sin coincidencia en caché' } });
      } catch (e) {
        out.push({ id: pt.id, properties: { NOTA: 'Capa offline sin WFS en este backend' } });
      }
    }
    res.json(out);
  } catch (e) {
    logger.error('autocompletar', e);
    res.status(500).json({ error: 'Error procesando autocompletado' });
  }
});

// ==========================================
// ENDPOINT POSTGIS — Motor espacial (buffer 200m, catastro, hídrica)
// ==========================================
// Este endpoint delega al backend PostGIS las consultas espaciales pesadas:
// - ST_Buffer/ST_Touches/ST_Difference para gaps
// - ST_DWithin para restricción hídrica 30m
// - ST_Intersects para cruce catastral
app.get('/api/postgis/analisis-espacial', authMiddleware, async (req, res) => {
  try {
    const { lat, lng, buffer_metros = 200 } = req.query;
    if (!lat || !lng) return res.status(400).json({ error: 'Faltan parámetros lat, lng' });

    const latNum = Number(lat);
    const lngNum = Number(lng);
    if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
      return res.status(400).json({ error: 'Coordenadas inválidas' });
    }
    const bufferM = Number(buffer_metros);
    if (!Number.isFinite(bufferM) || bufferM <= 0 || bufferM > 10000) {
      return res.status(400).json({ error: 'Buffer debe ser un número entre 1 y 10000' });
    }

    // Si hay PG_HOST configurado, ejecuta la consulta PostGIS
    if (process.env.PG_HOST && process.env.PG_DATABASE && process.env.PG_USER) {
      const { Client } = await import('pg').catch(() => ({ Client: null }));
      if (!Client) {
        return res.status(503).json({ error: 'Módulo pg no disponible. Instalar con: npm install pg' });
      }
      const client = new Client({
        host: process.env.PG_HOST,
        port: Number(process.env.PG_PORT || 5432),
        database: process.env.PG_DATABASE,
        user: process.env.PG_USER,
        password: process.env.PG_PASSWORD || ''
      });
      await client.connect();
      try {
        // Consulta combinada: buffer, hidrografía 30m, cruce catastral
        const sql = `
          WITH punto AS (
            SELECT ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography AS geom
          ),
          buffer_zone AS (
            SELECT ST_Buffer(geom, $3)::geometry AS geom FROM punto
          )
          SELECT
            (SELECT json_agg(json_build_object('nombre', h.nombre, 'dist_m', ST_Distance(h.geom, (SELECT geom FROM punto))))
             FROM hidrografia_mades h
             WHERE ST_DWithin(h.geom, (SELECT geom FROM punto), 30.0)) AS hidrografia_cercana,
            (SELECT count(*) FROM parcelas_oficiales po
             WHERE ST_Intersects(po.geom, (SELECT geom FROM buffer_zone))) AS parcelas_en_buffer,
            (SELECT json_agg(json_build_object('id', po.id, 'dist_m', ST_Distance(po.geom, (SELECT geom FROM punto))))
             FROM parcelas_oficiales po
             WHERE ST_DWithin(po.geom, (SELECT geom FROM punto), 30.0)) AS restriccion_hidrica
        `;
        const result = await client.query(sql, [lngNum, latNum, bufferM]);
        await client.end();
        return res.json({
          source: 'postgis',
          buffer_m: bufferM,
          coordenadas: { lat: latNum, lng: lngNum },
          resultados: result.rows[0] || {}
        });
      } catch (pgErr) {
        await client.end().catch(() => {});
        logger.error('Error PostGIS:', pgErr.message);
        return res.status(502).json({ error: 'Error consultando PostGIS', detalle: pgErr.message });
      }
    }

    // Fallback: sin PostGIS, usar WFS del Catastro + caché local
    logger.warn('PostGIS no configurado, usando fallback WFS');
    const offset = bufferM / 111000; // conversión aprox grados
    const bbox = `${lngNum - offset},${latNum - offset},${lngNum + offset},${latNum + offset},EPSG:4326`;
    const wfsUrl = `https://www.catastro.gov.py/geoserver/ows?service=WFS&version=1.0.0&request=GetFeature&typeName=snc:parcelas_activas&outputFormat=application/json&srsName=EPSG:4326&bbox=${bbox}`;
    const response = await fetch(wfsUrl);
    if (!response.ok) throw new Error(`WFS devolvió status ${response.status}`);
    const geojson = await response.json();

    // Determinar zona de restricción hídrica (simplificado, sin hidrografia_mades)
    const zonaHidrica = geojson.features?.some(f =>
      f.properties?.TIPO === 'RIO' || f.properties?.TIPO === 'ARROYO' || f.properties?.TIPO ==='LAGUNA'
    ) ? 'Posible zona de restricción hídrica. Verificar con hidrografia_mades en PostGIS.' : 'Sin hidrografía detectada en buffer';

    // Guardar features en caché local
    if (geojson?.features?.length > 0) {
      try {
        const cacheResult = await saveFeaturesBatch(geojson.features);
        logger.debug(`[Caché] Guardadas ${cacheResult.saved} parcelas en SQLite WGS84.`);
      } catch (cacheErr) {
        logger.warn('Error guardando caché:', cacheErr.message);
      }
    }

    return res.json({
      source: 'wfs_fallback',
      buffer_m: bufferM,
      coordenadas: { lat: latNum, lng: lngNum },
      total_parcelas: geojson.features?.length || 0,
      zona_hidrica: zonaHidrica,
      geoserver_disponible: true,
      note: 'PostGIS no configurado. Para análisis completo (gaps, linderos, hidrografía) configurar PG_HOST, PG_DATABASE, PG_USER en .env'
    });
  } catch (error) {
    logger.error('Error en análisis espacial:', error.message);
    return res.status(500).json({ error: 'Error consultando análisis espacial' });
  }
});


app.get('/api/entorno', authMiddleware, async (req, res) => {
  try {
    const { lat, lng } = req.query;
    if (!lat || !lng) return res.status(400).json({ error: 'Faltan parámetros lat, lng' });
    const offset = 0.01;
    const minX = parseFloat(lng) - offset;
    const maxX = parseFloat(lng) + offset;
    const minY = parseFloat(lat) - offset;
    const maxY = parseFloat(lat) + offset;
    const bbox = `${minX},${minY},${maxX},${maxY},EPSG:4326`;
    const wfsUrl = `https://www.catastro.gov.py/geoserver/ows?service=WFS&version=1.0.0&request=GetFeature&typeName=snc:parcelas_activas&outputFormat=application/json&srsName=EPSG:4326&bbox=${bbox}`;
    logger.debug(`[WFS] Descargando entorno para ${lat}, ${lng}...`);
    const response = await fetch(wfsUrl);
    if (!response.ok) throw new Error(`WFS devolvió status ${response.status}`);
    const geojson = await response.json();
    if (geojson && geojson.features && geojson.features.length > 0) {
      // El WFS ya responde en EPSG:4326; conservar esas coordenadas evita una
      // segunda reproyección que desplazaría las parcelas fuera de Paraguay.
      geojson.features.forEach(feature => delete feature.bbox);
      const cacheResult = await saveFeaturesBatch(geojson.features);
      logger.debug(`[Caché] Guardadas ${cacheResult.saved} parcelas en SQLite WGS84.`);
    }
    res.json(geojson);
  } catch (error) {
    logger.error('Error en /api/entorno:', error.message);
    res.status(500).json({ error: 'Error consultando WFS' });
  }
});

const spatialIdentifyCache = new Map();
// ==================== CATASTRO OFICIAL ABIERTO Y DIRECCIONES (PM-35, PM-38) ====================
// Rutas públicas de solo lectura: reenvían al WFS de catastro.gov.py y a Nominatim/Photon con caché,
// validación estricta (oficialCatastro.js) y sin registrar coordenadas ni textos buscados en los logs.
function responderOficial(res, promesa) {
  promesa.then(data => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json(data);
  }).catch(err => {
    const status = err.status || (err.name === 'TimeoutError' ? 504 : 502);
    if (status >= 500) logger.error('catastro oficial / direcciones:', err.message);
    res.status(status).json({ ok: false, error: status === 504 ? 'El servicio externo tardó demasiado' : err.message });
  });
}

app.get('/api/v3/oficial/parcelas', (req, res) => responderOficial(res, oficial.parcelasEnRecuadro(req.query)));
// Parcelas desde el parcelario descargado: primero la vista, después el resto del distrito (parcelarioLocal.js).
const responderLocal = (res, fn) => { try { res.setHeader('Cache-Control', 'private, max-age=600'); res.json(fn()); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); } };
app.get('/api/v3/parcelario/vista', (req, res) => responderLocal(res, () => parcelario.parcelasEnVista(req.query)));
app.get('/api/v3/edificios/vista', (req, res) => responderLocal(res, () => edificios.edificiosEnVista(req.query, parcelario.distritosEnVista(req.query))));
app.get('/api/v3/asentamientos/vista', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.json(await asentamientos.asentamientosEnVista(req.query));
  } catch (e) {
    res.status(e.status || 502).json({ ok: false, error: e.message });
  }
});
// PM-36: Mosaicos vectoriales teselados por demanda para edificios y parcelas
app.get('/api/v3/teselas/vector/:capa/:z/:x/:y.geojson', (req, res) => {
  try {
    const { capa, z, x, y } = req.params;
    const [west, south, east, north] = tileABbox(Number(z), Number(x), Number(y));
    const bbox = { minX: west, minY: south, maxX: east, maxY: north };
    if (capa === 'edificios') return responderLocal(res, () => edificios.edificiosEnVista(bbox, parcelario.distritosEnVista(bbox)));
    if (capa === 'parcelas') return responderLocal(res, () => parcelario.parcelasEnVista(bbox));
    res.status(404).json({ error: 'Capa vectorial no encontrada' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Tablero de gestión catastral del municipio (portal municipal) y sus listas de trabajo.
app.get('/api/v3/municipio/tablero', async (req, res) => {
  try { res.json(await municipio.tablero(req.query)); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/v3/municipio/archivo', (req, res) => {
  try { const a = municipio.archivo(req.query); res.attachment(a.nombre).type('text/csv').send(a.contenido); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
const resolverAutoridadFuncionarioDemo = async req => {
  let user = await dbAPI.users.findById(req.user?.userId);
  if ((!user || !user.id) && req.user?.email) user = await dbAPI.users.findByEmail(req.user.email);
  if (!user?.id || user.status !== 'active') return null;
  const codigo = String(user.id);
  if (['superadmin', 'admin', 'admin_municipal'].includes(user.role)) return { codigo, area_id: null, rol: user.role };
  const acceso = await plataforma.accesoDe(user.email);
  if (acceso.cliente?.id === 'municipio_demo' && acceso.rol === 'admin_cliente' && acceso.habilitado && acceso.dependencia?.id) {
    return { codigo, area_id: acceso.dependencia.id, rol: 'jefe_area' };
  }
  return null;
};
app.use('/api/v3/funcionarios-demo', crearMunicipioFuncionariosDemoRouter(express, { authMiddleware, resolveAuthority: resolverAutoridadFuncionarioDemo }));

// ─── Administración de la plataforma (plataformaServicio.js) ─────────────────────────────────────
// Rutas nuevas: usan authMiddleware/adminMiddleware sin modificarlos (zonas congeladas por la auditoría).
const soloGeneral = (req, res, next) => (['superadmin', 'admin', 'soporte_plataforma'].includes(req.member?.role) ? next() : res.status(403).json({ ok: false, error: 'Solo la administración general de la plataforma' }));
const responderPlat = (res, p) => p.then(d => res.json(d)).catch(e => res.status(e.status || 500).json({ ok: false, error: e.message }));
const quien = req => req.member?.email || req.user?.email || req.user?.userId || 'usuario';
app.get('/api/v3/plataforma/catalogo', authMiddleware, adminMiddleware, soloGeneral, (req, res) => res.json({ modulos: plataforma.MODULOS, tipos: plataforma.TIPOS_CLIENTE, roles: plataforma.ROLES_CLIENTE }));
app.get('/api/v3/plataforma/clientes', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.listarClientes()));
app.post('/api/v3/plataforma/clientes', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.guardarCliente(req.body || {})));
app.post('/api/v3/plataforma/clientes/:id/modulos', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.ajustarModulo(req.params.id, req.body?.modulo, req.body?.habilitado)));
app.post('/api/v3/plataforma/clientes/:id/usuarios', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.guardarUsuario(req.params.id, req.body || {}, quien(req), true)));
app.delete('/api/v3/plataforma/clientes/:id/usuarios/:email', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.quitarUsuario(req.params.id, req.params.email, true)));
app.post('/api/v3/plataforma/clientes/:id/dependencias', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.guardarDependencia(req.params.id, req.body || {})));
app.delete('/api/v3/plataforma/clientes/:id/dependencias/:dependenciaId', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.quitarDependencia(req.params.id, req.params.dependenciaId)));
app.get('/api/v3/plataforma/planes', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.listarPlanes()));
app.post('/api/v3/plataforma/planes', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.guardarPlan(req.body || {})));
app.get('/api/v3/plataforma/pagos/pendientes', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.pagosPendientes()));
app.post('/api/v3/plataforma/pagos/:id', authMiddleware, adminMiddleware, soloGeneral, (req, res) => responderPlat(res, plataforma.verificarPago(req.params.id, req.body?.estado, quien(req), req.body?.observacion)));
// Acceso del usuario y administración de su propio cliente (admin del municipio, escribanía, etc.).
app.get('/api/v3/mi-acceso', authMiddleware, (req, res) => responderPlat(res, plataforma.accesoDe(req.user?.email)));
const adminDeCliente = async (req, res, next) => {
  try {
    const a = await plataforma.accesoDe(req.user?.email);
    if (!a.cliente || a.rol !== 'admin_cliente') return res.status(403).json({ ok: false, error: 'Se requiere ser administrador del cliente' });
    req.clienteId = a.cliente.id; next();
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
};
app.get('/api/v3/mi-cliente', authMiddleware, adminDeCliente, (req, res) => responderPlat(res, plataforma.cliente(req.clienteId)));
app.post('/api/v3/mi-cliente/usuarios', authMiddleware, adminDeCliente, (req, res) => responderPlat(res, plataforma.guardarUsuario(req.clienteId, req.body || {}, req.user?.email, false)));
app.delete('/api/v3/mi-cliente/usuarios/:email', authMiddleware, adminDeCliente, (req, res) => responderPlat(res, plataforma.quitarUsuario(req.clienteId, req.params.email, false)));
app.post('/api/v3/mi-cliente/dependencias', authMiddleware, adminDeCliente, (req, res) => responderPlat(res, plataforma.guardarDependencia(req.clienteId, req.body || {})));
app.delete('/api/v3/mi-cliente/dependencias/:dependenciaId', authMiddleware, adminDeCliente, (req, res) => responderPlat(res, plataforma.quitarDependencia(req.clienteId, req.params.dependenciaId)));
app.post('/api/v3/mi-cliente/pagos', authMiddleware, adminDeCliente, (req, res) => responderPlat(res, plataforma.informarPago(req.clienteId, req.body || {}, req.user?.email)));

// ─── Enlace compartible de registro de funcionarios (vinculado a esta cuenta) ──
// El admin de la municipalidad genera un vínculo; quien lo abre se registra y queda
// vinculado al cliente (municipalidad) y a la dependencia del enlace, con cuenta de login.
// Público: GET .../registro?cliente_id=&invitacion=  (valida sin consumir)
//          POST .../registro {cliente_id, invitacion, nombre, email, password, cedula?, dependencia_id?, rol?}
const invResp = (res, p) => Promise.resolve(p).then(d => res.json(d)).catch(e => res.status(e.status || 500).json({ ok: false, error: e.message }));
const limiterInv = new Map();
const limitarInvitacion = (req, res, next) => {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const prev = limiterInv.get(ip);
  if (prev && now - prev.startedAt < 3600000 && prev.count >= 40) return res.status(429).json({ ok: false, error: 'Demasiados intentos. Espere un momento.' });
  const entry = prev && now - prev.startedAt < 3600000 ? prev : { startedAt: now, count: 0 };
  entry.count += 1; limiterInv.set(ip, entry);
  if (limiterInv.size > 10000) limiterInv.delete(limiterInv.keys().next().value);
  next();
};
app.post('/api/v3/mi-cliente/invitaciones', authMiddleware, adminDeCliente, (req, res) =>
  invResp(res, invitacionesFunc.crearInvitacion(req.clienteId, req.body || {}, req.user?.email)));
app.get('/api/v3/mi-cliente/invitaciones', authMiddleware, adminDeCliente, (req, res) =>
  invResp(res, invitacionesFunc.listarInvitaciones(req.clienteId).then(list => ({ ok: true, invitaciones: list }))));
app.post('/api/v3/mi-cliente/invitaciones/revocar', authMiddleware, adminDeCliente, async (req, res) => {
  try { res.json(await invitacionesFunc.revocarInvitacion(req.clienteId, req.body?.invitacion || '')); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/v3/mi-cliente/invitaciones/registro', limitarInvitacion, async (req, res) => {
  try {
    const ctx = await invitacionesFunc.validarInvitacion(req.query.invitacion || req.query.token || '', req.query.cliente_id || null);
    res.json({ ok: true, ...ctx });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.post('/api/v3/mi-cliente/invitaciones/registro', limitarInvitacion, async (req, res) => {
  // Honeypot anti-bot (igual que la demo): si viene "website" lleno, fingimos éxito sin crear nada.
  if (String(req.body?.website || '').trim()) return res.status(201).json({ ok: true });
  try {
    const b = req.body || {};
    const token = String(b.invitacion || b.token || '').trim();
    const clienteEsperado = String(b.cliente_id || '').trim() || null;
    const ctx = await invitacionesFunc.validarInvitacion(token, clienteEsperado);

    const email = String(b.email || '').trim().toLowerCase();
    const nombre = String(b.nombre || b.name || '').trim().slice(0, 120);
    const password = String(b.password || '');
    if (!nombre || nombre.length < 3) return res.status(400).json({ ok: false, error: 'Ingrese su nombre completo.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: 'Email inválido.' });
    const pw = enforcePasswordPolicy(password);
    if (!pw.ok) return res.status(400).json({ ok: false, error: pw.reason });

    // La cuenta de login no debe existir todavía.
    const existente = await dbAPI.users.findByEmail(email);
    if (existente) return res.status(409).json({ ok: false, error: 'Ese correo ya tiene una cuenta. Inicie sesión o recupere su contraseña.' });
    // Ni estar vinculado a otra municipalidad.
    const accOtro = await plataforma.accesoDe(email).catch(() => null);
    if (accOtro?.cliente && accOtro.cliente.id !== ctx.cliente_id) return res.status(409).json({ ok: false, error: 'Ese correo ya está vinculado a otra municipalidad.' });

    const rol = ['tecnico', 'consulta'].includes(String(b.rol || '')) ? String(b.rol) : ctx.rol_defecto;
    let depId = ctx.dependencia_id || null;
    if (b.dependencia_id) {
      const dep = (ctx.dependencias || []).find(d => d.id === b.dependencia_id);
      if (!dep) return res.status(400).json({ ok: false, error: 'Dependencia no válida para esta municipalidad.' });
      depId = dep.id;
    }
    const alcRaw = typeof b.alcance === 'string' ? (() => { try { return JSON.parse(b.alcance); } catch { return null; } })() : b.alcance;

    // 1) Cuenta de login (mismo criterio que /api/auth/register, pero rol municipal sin pago individual).
    const now = new Date().toISOString();
    const hash = await hashPasswordBcrypt(password);
    const nuevo = { id: crypto.randomUUID(), email, password_hash: null, password_hash_v2: hash,
      name: nombre, plan: 'free', role: 'admin_municipal', status: 'active', created_at: now, updated_at: now };
    try { await dbAPI.users.insert(nuevo); }
    catch (e) {
      if (/UNIQUE|constraint/i.test(String(e?.message || ''))) return res.status(409).json({ ok: false, error: 'Ese correo ya tiene una cuenta.' });
      throw e;
    }
    // 2) Vinculación a la municipalidad del enlace (usuarios_cliente). Si requiere aprobación, nace deshabilitado.
    try {
      await plataforma.guardarUsuario(ctx.cliente_id, {
        email, rol, dependencia_id: depId, habilitado: !ctx.requiere_aprobacion,
        alcance: alcRaw && typeof alcRaw === 'object' ? alcRaw : undefined,
      }, `enlace:${ctx.cliente_id}`, false);
    } catch (e) {
      // No dejar cuenta huérfana sin vínculo: se informa el error (la cuenta queda creada pero sin acceso municipal).
      logger.error('registro por enlace: guardarUsuario falló', e);
      return res.status(500).json({ ok: false, error: 'Cuenta creada pero no se pudo vincular a la municipalidad. Avisá al administrador.', userId: nuevo.id });
    }
    // 3) Consumir un uso del enlace.
    await invitacionesFunc.consumirInvitacion(token, clienteEsperado).catch(() => null);

    const acceso = await plataforma.accesoDe(email).catch(() => null);
    const tokenJwt = jwt.sign({ userId: nuevo.id, email: nuevo.email }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
    res.status(201).json({
      ok: true, token: tokenJwt,
      user: { id: nuevo.id, email: nuevo.email, name: nuevo.name, role: nuevo.role, status: nuevo.status },
      acceso: acceso ? { cliente: acceso.cliente, rol: acceso.rol, habilitado: acceso.habilitado,
        funcionarioHabilitado: acceso.funcionarioHabilitado, dependencia: acceso.dependencia, alcance: acceso.alcance } : null,
      mensaje: ctx.requiere_aprobacion
        ? 'Registro recibido y vinculado a ' + ctx.municipio + '. Queda pendiente de habilitación por el administrador.'
        : 'Funcionario registrado y vinculado a ' + ctx.municipio + '. Ya podés iniciar sesión.',
    });
  } catch (e) {
    logger.error('registro por enlace error', e);
    res.status(e.status || 500).json({ ok: false, error: e.message || 'Error en el registro' });
  }
});

// ─── Base vinculada del lote: terreno + DNIT + observaciones + inspector ──────
// Unifica el informe del lote (municipal/informe-lote.html) con usuarios y DNIT.
// Clave: ?dpto=L&dist=7&ref=finca 1344 dist 7 padrón 2115 (también ?ctacte= o ?padron=).
// Escriben solo funcionarios habilitados del distrito; lectura exige sesión.
const refDeLote = (req) => {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  let ref = src.ref || '';
  if (!ref && src.ctacte) ref = src.ctacte;
  if (!ref && src.padron) ref = `padrón ${src.padron}`;
  if (!ref && src.finca) ref = `finca ${src.finca}`;
  if (!ref && src.zona != null) ref = `${src.zona}-${src.manzana ?? ''}-${src.lote ?? ''}`;
  return { dpto: String(src.dpto || '').toUpperCase(), dist: src.dist, ref: String(ref), ctacte: src.ctacte || null, padron: src.padron || null, finca: src.finca || null };
};
const guardLote = async (req, res, next) => {
  try {
    const a = await plataforma.accesoDe(req.user?.email);
    if (!a.cliente || a.funcionarioHabilitado === false || a.habilitado === false) return res.status(403).json({ ok: false, error: 'Funciónarios: requiere sesión habilitada de una municipalidad' });
    if (a.rol === 'consulta' && req.method !== 'GET') return res.status(403).json({ ok: false, error: 'Su usuario es de solo consulta' });
    const { dpto, dist } = refDeLote(req);
    if (a.cliente.cod_dpto && dpto && (a.cliente.cod_dpto !== dpto || Number(a.cliente.cod_distrito) !== Number(dist))) return res.status(403).json({ ok: false, error: 'Solo puede trabajar sobre el distrito de su municipio' });
    req.accesoLote = a; req.clienteIdLote = a.cliente.id; next();
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
};
const resolverUserId = async (email) => {
  try { const u = await dbAPI.users.findByEmail(String(email || '').toLowerCase()); return u && u.id ? u.id : null; } catch { return null; }
};
const notifDeps = () => ({ crearNotif: (n) => dbAPI.notifications.crear(n), resolverUsuario: resolverUserId });
// GET /api/v3/lotes?dpto=L&dist=7[&q=] — ficha del terreno + observaciones + notificaciones.
app.get('/api/v3/lotes', authMiddleware, guardLote, async (req, res) => {
  try {
    const { dpto, dist, ref } = refDeLote(req);
    if (!ref) return res.json({ lotes: await lotesVinculados.listarLotes({ dpto, dist, q: req.query.q, limite: req.query.limite }) });
    const detalle = await lotesVinculados.listarObservaciones(dpto, dist, ref, req.query.limite || 100);
    res.json(detalle);
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// POST /api/v3/lotes/observaciones — guarda observación vinculada (y asegura el lote).
// Acepta además la ficha completa: dnit_payload (todas las cuentas crudas), snc_props completo,
// geometria completa y procesados (diferencias/verificaciones/POUT/construcciones). Nada se pierde:
// todo queda en lotes + lote_cuentas_dnit + lote_snapshots.
app.post('/api/v3/lotes/observaciones', authMiddleware, guardLote, async (req, res) => {
  try {
    const { dpto, dist, ref } = refDeLote(req);
    const b = req.body || {};
    const out = await lotesVinculados.agregarObservacion({
      dpto, dist, ref, tipo: b.tipo, texto: b.texto, autor_email: req.user?.email, autor_nombre: b.autor_nombre || null,
      patente_nro: b.patente_nro, patente_estado: b.patente_estado, actividad: b.actividad, lat: b.lat, lng: b.lng,
      fuente: 'informe-lote',
      snaps: { ctacte: b.ctacte, padron: b.padron, finca: b.finca, objectid: b.objectid, zona: b.zona, manzana: b.manzana, lote: b.lote,
        barrio: b.barrio, avenida: b.avenida, sentido: b.sentido, departamento: b.departamento, distrito: b.distrito,
        ccatastral: b.ccatastral, clave_snc: b.clave_snc, matricula: b.matricula,
        superficie_snc: b.superficie_snc, superficie_dnit: b.superficie_dnit,
        perimetro: b.perimetro, centro_e: b.centro_e, centro_n: b.centro_n, centro_lat: b.centro_lat, centro_lng: b.centro_lng,
        lado_max: b.lado_max, n_lados: b.n_lados, lados: b.lados, geometria: b.geometria, urbano: b.urbano,
        dnit_payload: b.dnit_payload || b.dnit || null, dnit_cuentas: b.dnit_cuentas || null,
        dnit_resumen_json: b.dnit_resumen_json || null, snc_props: b.snc_props || b.snc_props_json || null,
        procesados: b.procesados || b.procesados_json || null,
        _origen: 'informe-lote:observacion' } });
    // Inspector indicado: notifica en bandeja + deja tarea de inspección en gestión municipal.
    const inspector = b.inspector_email || b.inspector || null;
    let notificacion = null;
    if (inspector) {
      notificacion = await lotesVinculados.notificarInspector({
        dpto, dist, ref, inspector_email: inspector, obs_id: out.observacion.id, tipo: b.tipo_notif || 'inspeccion',
        titulo: b.titulo_notif || `Inspección · ${out.lote.ref_original || out.lote.ref_normalizada}`,
        mensaje: b.mensaje_notif || b.texto, creado_por: req.user?.email }, notifDeps()).catch(() => null);
      try {
        await gestion.asignarInspeccion({ dpto, dist, ctacte: b.ctacte || out.lote.ctacte || null,
          motivo: (b.titulo_notif || 'Observación de informe de lote').slice(0, 200), inspector }, req.user?.email);
      } catch {}
    }
    res.status(201).json({ ok: true, lote: out.lote, observacion: out.observacion, notificacion });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// POST /api/v3/lotes/notificar — notificación independiente al inspector.
app.post('/api/v3/lotes/notificar', authMiddleware, guardLote, async (req, res) => {
  try {
    const { dpto, dist, ref } = refDeLote(req);
    const b = req.body || {};
    const n = await lotesVinculados.notificarInspector({
      dpto, dist, ref, inspector_email: b.inspector_email || b.inspector, obs_id: b.obs_id || null,
      tipo: b.tipo || 'inspeccion', titulo: b.titulo, mensaje: b.mensaje, creado_por: req.user?.email }, notifDeps());
    res.status(201).json({ ok: true, notificacion: n });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// GET /api/v3/lotes/mis-notificaciones — bandeja del inspector autenticado.
app.get('/api/v3/lotes/mis-notificaciones', authMiddleware, async (req, res) => {
  try {
    const lista = await lotesVinculados.listarNotificacionesInspector(req.user?.email, req.query.limite || 50);
    res.json({ notificaciones: lista });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// POST /api/v3/lotes/ficha — guarda la ficha COMPLETA sin observación (DNIT crudo + SNC completo +
// geometría + procesados). Idempotente: actualiza la ficha y deja snapshot en el historial.
app.post('/api/v3/lotes/ficha', authMiddleware, guardLote, async (req, res) => {
  try {
    const b = req.body || {};
    const { dpto, dist, ref } = refDeLote(req);
    const lote = await lotesVinculados.asegurarLote({
      dpto, dist, ref, actividad: b.actividad, ctacte: b.ctacte, padron: b.padron, finca: b.finca, objectid: b.objectid,
      zona: b.zona, manzana: b.manzana, lote: b.lote, barrio: b.barrio, avenida: b.avenida, sentido: b.sentido,
      departamento: b.departamento, distrito: b.distrito, ccatastral: b.ccatastral, clave_snc: b.clave_snc, matricula: b.matricula,
      superficie_snc: b.superficie_snc, superficie_dnit: b.superficie_dnit, perimetro: b.perimetro,
      centro_e: b.centro_e, centro_n: b.centro_n, centro_lat: b.centro_lat, centro_lng: b.centro_lng,
      lado_max: b.lado_max, n_lados: b.n_lados, lados: b.lados, geometria: b.geometria, urbano: b.urbano,
      dnit_payload: b.dnit_payload || b.dnit || null, dnit_cuentas: b.dnit_cuentas || null,
      dnit_resumen_json: b.dnit_resumen_json || null, snc_props: b.snc_props || b.snc_props_json || null,
      procesados: b.procesados || b.procesados_json || null, _origen: 'informe-lote:ficha' }, req.user?.email);
    res.status(201).json({ ok: true, lote });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// GET /api/v3/lotes/snapshots?dpto=L&dist=7&ref=... — historial completo (crudo inmutable).
app.get('/api/v3/lotes/snapshots', authMiddleware, guardLote, async (req, res) => {
  try {
    const { dpto, dist, ref } = refDeLote(req);
    res.json(await lotesVinculados.listarSnapshots(dpto, dist, ref, req.query.limite || 50));
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});

// ─── Gestión municipal: locales y patentes, inspecciones, liquidaciones, planificación (POUT) ─────
// Lectura y escritura de datos internos con sesión; si el usuario pertenece a un cliente, solo su distrito.
const enSuDistrito = async (req, res, next) => {
  try {
    const a = await plataforma.accesoDe(req.user?.email);
    const d = String(req.query.dpto || req.body?.dpto || '').toUpperCase(), n = Number(req.query.dist ?? req.body?.dist);
    if (a.cliente?.cod_dpto && (a.cliente.cod_dpto !== d || Number(a.cliente.cod_distrito) !== n)) return res.status(403).json({ ok: false, error: 'Solo puede trabajar sobre el distrito de su municipio' });
    if (a.cliente && a.rol === 'consulta' && req.method !== 'GET') return res.status(403).json({ ok: false, error: 'Su usuario es de solo consulta' });
    next();
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
};
const resp = (res, p) => Promise.resolve(p).then(d => res.json(d)).catch(e => res.status(e.status || 500).json({ ok: false, error: e.message }));
app.get('/api/v3/gestion/locales', authMiddleware, enSuDistrito, (req, res) => resp(res, gestion.locales(req.query)));
app.post('/api/v3/gestion/locales', authMiddleware, enSuDistrito, (req, res) => resp(res, gestion.guardarLocal(req.body || {}, quien(req))));
app.post('/api/v3/gestion/inspecciones', authMiddleware, enSuDistrito, (req, res) => resp(res, gestion.asignarInspeccion(req.body || {}, quien(req)).then(async r => {
  // Si la inspección es sobre una cuenta, avisar a sus suscriptos verificados.
  if (req.body?.ctacte) await ciudadano.avisar({ dpto: String(req.body.dpto).toUpperCase(), dist: req.body.dist, cuenta: ciudadano.normalizarCuenta(req.body.ctacte), tipo: 'inspeccion', mensaje: `SNC: el municipio programó una inspección para la cuenta ${req.body.ctacte}.`, clave: `insp|${r.id}` }).catch(() => 0);
  return r;
})));
app.post('/api/v3/gestion/inspecciones/:id', authMiddleware, enSuDistrito, (req, res) => resp(res, gestion.registrarInspeccion(req.params.id, req.body || {}, quien(req))));
app.get('/api/v3/gestion/usos', authMiddleware, enSuDistrito, (req, res) => resp(res, gestion.usos(req.query)));
app.get('/api/v3/gestion/residencial', (req, res) => resp(res, Promise.resolve().then(() => gestion.residencial(req.query))));
app.get('/api/v3/gestion/avisos', authMiddleware, enSuDistrito, (req, res) => resp(res, ciudadano.bandeja(String(req.query.dpto).toUpperCase(), req.query.dist)));
app.get('/api/v3/gestion/liquidaciones', (req, res) => resp(res, dnit.listarLiquidaciones(req.query)));
app.get('/api/v3/gestion/planificacion', (req, res) => resp(res, Promise.resolve({ documentos: gestion.documentosPout(req.query.distrito) })));
app.get('/api/v3/gestion/planificacion/:n', (req, res) => { try { const a = gestion.archivoPout(req.params.n); res.type('application/pdf').sendFile(a.ruta); } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); } });
// Ciudadano: vincular su teléfono a una cuenta para recibir avisos (consentimiento + código de verificación).
app.post('/api/v3/ciudadano/vincular', (req, res) => resp(res, ciudadano.vincular(req.body || {})));
app.post('/api/v3/ciudadano/verificar', (req, res) => resp(res, ciudadano.verificar(req.body?.id, req.body?.codigo)));
app.post('/api/v3/ciudadano/baja', (req, res) => resp(res, ciudadano.baja(req.body?.id)));
app.get('/municipal/gestion.html', (req, res) => res.sendFile(join(__dirname, 'municipal', 'gestion.html')));
app.get('/municipal/inconsistencias.html', (req, res) => res.sendFile(join(__dirname, 'municipal', 'inconsistencias.html')));

app.get('/api/v3/parcelario/limite', (req, res) => responderLocal(res, () => parcelario.limiteDistrito(req.query)));
app.get('/api/v3/parcelario/distrito', (req, res) => responderLocal(res, () => parcelario.parcelasDeDistrito(req.query)));
app.get('/api/v3/oficial/parcela-en-punto', (req, res) => responderOficial(res, oficial.parcelaEnPunto(req.query)));
// GPS del portal ciudadano: parcelas dentro del círculo de precisión, con su edificación según la liquidación DNIT.
app.get('/api/v3/oficial/parcelas-en-radio', (req, res) => responderOficial(res, oficial.parcelasEnRadio(req.query).then(fc => dnit.edificacionDeParcelas(fc).catch(() => fc))));
// Edificios de OpenStreetMap vinculados a parcelas y comparados con la liquidación (edificiosServicio.js).
app.get('/api/v3/edificios', (req, res) => {
  try { res.json(edificios.leerEdificios(req.query.dpto, req.query.dist)); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// Asignación manual de un edificio repartido entre varias parcelas: requiere sesión (queda registrado quién asignó).
app.post('/api/v3/edificios/asignar', authMiddleware, async (req, res) => {
  try { res.json(await edificios.asignarManual(req.body || {}, req.user?.email || req.user?.userId || 'usuario')); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// Construcciones dibujadas en el visor: techo, área cubierta y m² a completar frente a la liquidación.
app.post('/api/v3/relevamientos', authMiddleware, async (req, res) => {
  try { res.json(await edificios.guardarRelevamiento(req.body || {}, req.user?.email || req.user?.userId || 'usuario')); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/v3/relevamientos', async (req, res) => {
  try {
    const filas = await edificios.listarRelevamientos(req.query.dpto, req.query.dist);
    if (req.query.formato === 'csv') {
      const cols = ['id', 'ctacte', 'trazo', 'niveles', 'pisos_json', 'm2_techo', 'm2_cubierta', 'construido_m2', 'declarado_m2', 'm2_a_completar', 'perimetro_m', 'alero_m', 'lados_json', 'usuario', 'fecha'];
      res.type('text/csv').send(cols.join(',') + '\n' + filas.map(f => cols.map(c => JSON.stringify(f[c] ?? '')).join(',')).join('\n') + '\n');
    } else res.json({ relevamientos: filas });
  } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/v3/oficial/buscar', (req, res) => {
  const consulta = req.query.q ? oficial.interpretarConsultaCatastral(req.query.q) : req.query;
  if (!consulta) return res.status(400).json({ ok: false, error: 'Use: finca 15783, A|5|#|14|885|20|#|#, D-12-19-58-5 o Cta. Cte.' });
  // Ámbito del cliente (municipalidad): la búsqueda se limita a su distrito.
  if (req.query.q && req.query.dpto && req.query.dist && !consulta.clave) { consulta.dpto = req.query.dpto; consulta.dist = req.query.dist; }
  return responderOficial(res, oficial.buscarParcela(consulta));
});
app.get('/api/v3/oficial/capa/:capa', (req, res) => responderOficial(res, oficial.capaEnRecuadro(req.params.capa, req.query)));
app.get('/api/v3/geocodificar', (req, res) => responderOficial(res, oficial.geocodificar(req.query.q)));

// Cuentas catastrales con la liquidación del Impuesto Inmobiliario (DNIT) — base local data/dnit_cuentas.sqlite (PM-39).
// /cuenta informa además si la planilla de esa cuenta tiene una actualización publicada sin importar.
app.get('/api/v3/dnit/cuenta', (req, res) => responderOficial(res, dnit.consultarCuenta(req.query)));
app.get('/api/v3/dnit/estado', (req, res) => responderOficial(res, dnit.estadoActualizacion({ departamento: req.query.departamento })));
app.get('/api/v3/dnit/resumen', (req, res) => responderOficial(res, dnit.resumen()));

// ─── Cartera de cuentas corrientes catastrales con mora (DATOS FICTICIOS) ────
// La liquidación de la DNIT no trae propietario ni estado de pago, así que el estado de cuenta se
// simula (scripts/morosidad-ficticia.mjs) para poder diseñar el circuito de cobro. Toda respuesta
// sale con ficticio: true y con el aviso, para que ninguna pantalla la muestre como deuda real.
// La escala y el marco legal son públicos: son la ordenanza, no datos de nadie. El resto pide sesión
// porque lleva nombre y documento del contribuyente, aunque sean inventados.
app.get('/api/v3/morosidad/escala', (req, res) => responderLocal(res, () => morosidad.escala()));
app.get('/api/v3/morosidad/resumen', authMiddleware, (req, res) => responderLocal(res, () => morosidad.resumen({ ...req.query, ...ambitoFiscalizacion(req) })));
app.get('/api/v3/morosidad/cartera', authMiddleware, (req, res) => responderLocal(res, () => morosidad.cartera({ ...req.query, ...ambitoFiscalizacion(req) })));
app.get('/api/v3/morosidad/parcela', authMiddleware, (req, res) => responderLocal(res, () => morosidad.porParcela({ ...req.query, ...ambitoFiscalizacion(req) })));
app.get('/api/v3/morosidad/geojson', authMiddleware, (req, res) => responderLocal(res, () => morosidad.geojson({ ...req.query, ...ambitoFiscalizacion(req) })));

// ─── Identidad: titular de un RUC o cédula ───────────────────────────────────
// Contra el índice local armado desde el listado de la DNIT. Sirve para que el
// alta de un cliente muestre de quién es el RUC antes de grabarlo, en vez de
// aceptar un número tipeado sin verificar.
app.get('/api/v3/identidad/ruc', authMiddleware, async (req, res) => {
  try {
    const resultado = await identidad.porRuc(req.query.ruc ?? req.query.cedula);
    if (!resultado) return res.status(404).json({ ok: false, error: 'No figura en el listado de la DNIT' });
    res.json({ ok: true, ...resultado });
  } catch (e) {
    if (e.code === 'SIN_INDICE') return res.status(503).json({ ok: false, error: e.message });
    if (e.code === 'ENTRADA_INVALIDA') return res.status(400).json({ ok: false, error: e.message });
    logger.error('consulta de identidad', e);
    res.status(500).json({ ok: false, error: 'No se pudo consultar el RUC' });
  }
});

// --- GESTIÓN MUNICIPAL / CATASTRO DISTRITAL / POUT / INSPECTORES Y PATENTES COMERCIALES (Ley 3966) ---
// Ámbito territorial de la fiscalización. Antes el panel mandaba dpto y dist
// escritos a mano en el cliente, así que cualquiera podía pedir el padrón de
// otro municipio cambiando la URL. Ahora manda el servidor, a partir de la
// sesión; la query solo se respeta para roles que administran la plataforma.
const DISTRITO_POR_DEFECTO = { dpto: 'D', dist: '12' };

function ambitoFiscalizacion(req) {
  const rol = String(req.user?.role || '').toLowerCase();
  const esPlataforma = rol === 'admin' || rol === 'superadmin';
  if (esPlataforma && req.query?.dpto && req.query?.dist) {
    return { dpto: String(req.query.dpto), dist: String(req.query.dist) };
  }
  const dpto = req.user?.dpto || DISTRITO_POR_DEFECTO.dpto;
  const dist = req.user?.dist || DISTRITO_POR_DEFECTO.dist;
  return { dpto: String(dpto), dist: String(dist) };
}

// Encuadre territorial por distrito, para que el mapa de cada funcionario abra
// sobre SU municipio y no sobre una coordenada fija. Las cajas se calculan una
// sola vez al primer pedido: el GeoJSON de distritos pesa decenas de MB y no
// puede viajar al navegador ni leerse en cada request.
let cajasDistritos = null;

function cargarCajasDistritos() {
  if (cajasDistritos) return cajasDistritos;
  cajasDistritos = new Map();
  const ruta = join(__dirname, 'data', 'DISTRITOS_PY_CNPV2022.geojson');
  if (!existsSync(ruta)) return cajasDistritos;

  const fc = JSON.parse(readFileSync(ruta, 'utf8'));
  for (const f of fc.features || []) {
    const p = f.properties || {};
    let minx = 180, miny = 90, maxx = -180, maxy = -90;
    const recorrer = c => {
      if (typeof c[0] === 'number') {
        minx = Math.min(minx, c[0]); maxx = Math.max(maxx, c[0]);
        miny = Math.min(miny, c[1]); maxy = Math.max(maxy, c[1]);
      } else c.forEach(recorrer);
    };
    recorrer(f.geometry.coordinates);
    const entrada = {
      nombre: p.DIST_DESC_,
      departamento: p.DPTO_DESC,
      dpto: p.DPTO,
      distrito: p.DISTRITO,
      bbox: [miny, minx, maxy, maxx],
      centro: [(miny + maxy) / 2, (minx + maxx) / 2]
    };
    cajasDistritos.set(normalizarNombreDistrito(p.DIST_DESC_), entrada);
    cajasDistritos.set(`${p.DPTO}-${p.DISTRITO}`, entrada);
  }
  return cajasDistritos;
}

// El cliente manda el nombre de la municipalidad tal como está cargado en la
// plataforma ("Municipalidad de Piribebuy", "MUNICIPALIDAD DE PIRIBEBUY.") y
// acá se reduce al nombre del distrito, que es como figura en la capa CNPV.
// Los códigos cod_dpto/cod_distrito de la plataforma son internos y no
// coinciden con los del CNPV, así que el nombre es la única llave confiable.
function normalizarNombreDistrito(v) {
  return String(v ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .trim().toLowerCase()
    .replace(/^(municipalidad|municipio|intendencia)\s+(de|del)\s+/, '')
    .replace(/[.\s]+$/, '')
    .replace(/\s+/g, ' ');
}

app.get('/api/v3/territorio/distrito', authMiddleware, (req, res) => {
  try {
    const cajas = cargarCajasDistritos();
    if (!cajas.size) return res.status(503).json({ ok: false, error: 'Capa de distritos no disponible en el servidor.' });
    const { nombre, dpto, dist } = req.query;
    const clave = nombre ? normalizarNombreDistrito(nombre) : `${dpto}-${dist}`;
    const encontrado = cajas.get(clave);
    if (!encontrado) return res.status(404).json({ ok: false, error: 'Distrito no encontrado' });
    res.json({ ok: true, distrito: encontrado });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Lista de inspectores para repartir trabajo. Devuelve a cada uno con su zona
// y con cuántos locales tiene asignados hoy, ordenados de menos a más carga:
// quien distribuye elige de arriba y el reparto se empareja solo.
//
// Se juntan dos fuentes porque ninguna alcanza sola: la plataforma sabe quién
// es funcionario de la municipalidad y qué sector tiene, pero el padrón de
// patentes guarda el inspector como texto ("Juan Coronel (Insp. 01)"), que es
// el nombre con el que ya están cargadas las asignaciones existentes.
// "ana.benitez@..." sin nombre cargado se muestra como "Ana Benitez": el que
// reparte el trabajo lee nombres, no casillas de correo.
function nombreDesdeEmail(correo) {
  return String(correo || '').split('@')[0].replace(/[._-]+/g, ' ').trim()
    .replace(/(^|\s)\p{Ll}/gu, c => c.toUpperCase());
}

app.get('/api/v3/municipal/inspectores', authMiddleware, async (req, res) => {
  try {
    const ambito = ambitoFiscalizacion(req);
    const carga = patentesMunicipal.cargaPorInspector(ambito);
    const inspectores = new Map();

    const anotar = (nombre, extra = {}) => {
      const clave = String(nombre || '').trim();
      if (!clave) return;
      const previo = inspectores.get(clave) || { nombre: clave, zona: null, dependencia: null, email: null };
      inspectores.set(clave, { ...previo, ...extra, nombre: clave, asignaciones: carga.get(clave) || 0 });
    };

    // Funcionarios de la municipalidad del usuario, con su sector asignado.
    try {
      const acceso = await plataforma.accesoDe(req.user?.email);
      if (acceso?.cliente?.id) {
        const ficha = await plataforma.cliente(acceso.cliente.id);
        for (const u of ficha.usuarios || []) {
          // Sólo los técnicos salen a terreno. El admin del cliente es quien
          // reparte, y 'consulta' no inspecciona nada.
          if (!u.habilitado || u.rol !== 'tecnico') continue;
          const cuenta = await dbAPI.users.findByEmail(u.email).catch(() => null);
          const alc = u.alcance || {};
          const partes = [];
          if (alc.manzanas?.length) partes.push(`Manzanas ${alc.manzanas.join(', ')}`);
          if (alc.barrios?.length) partes.push(alc.barrios.join(', '));
          if (alc.avenidas?.length) partes.push(alc.avenidas.map(v => v.nombre).join(', '));
          anotar(cuenta?.name || nombreDesdeEmail(u.email), {
            email: u.email,
            dependencia: u.dependencia_nombre || null,
            zona: partes.join(' · ') || 'Todo el distrito'
          });
        }
      }
    } catch { /* sin plataforma, queda sólo lo que diga el padrón */ }

    // Inspectores que ya figuran en el padrón aunque no tengan cuenta todavía.
    for (const nombre of carga.keys()) anotar(nombre);

    const lista = [...inspectores.values()].sort((a, b) =>
      a.asignaciones - b.asignaciones || a.nombre.localeCompare(b.nombre, 'es'));
    res.json({ ok: true, ambito, total: lista.length, inspectores: lista });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/v3/municipal/patentes/:id/asignar-inspector', authMiddleware, (req, res) => {
  try {
    const r = patentesMunicipal.asignarInspector({ local_id: req.params.id, inspector: req.body?.inspector || '' });
    res.status(r.ok ? 200 : 404).json(r);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Negocios del mapa (OSM) que todavía no están vinculados a ningún local
// fiscalizado. Es la misma fuente que usa uso-inspector.
app.get('/api/v3/municipal/patentes/candidatos-osm', authMiddleware, (req, res) => {
  try {
    const ruta = join(__dirname, 'data', 'comercios_osm', 'comercios_osm.geojson');
    if (!existsSync(ruta)) {
      return res.json({ ok: true, candidatos: [], total: 0, aviso: 'Sin comercios OSM descargados. Ejecute scripts/descargar_comercios_osm.mjs --distrito=<NOMBRE>.' });
    }
    const fc = JSON.parse(readFileSync(ruta, 'utf8'));
    const ambito = ambitoFiscalizacion(req);
    const yaVinculados = new Set(patentesMunicipal.idsOsmVinculados(ambito));
    const q = String(req.query.q || '').trim().toLowerCase();
    const limite = Math.min(Number(req.query.limit) || 100, 500);

    const candidatos = (fc.features || [])
      .map(f => f.properties || {})
      .filter(p => p.id_osm && !yaVinculados.has(p.id_osm))
      .filter(p => !q || `${p.nombre || ''} ${p.rubro_desc || ''} ${p.addr_street || ''}`.toLowerCase().includes(q))
      .slice(0, limite)
      .map(p => ({
        id_osm: p.id_osm,
        nombre: p.nombre || '',
        rubro_clave: p.rubro_clave || '',
        rubro_tipo: p.rubro_tipo || '',
        rubro_desc: p.rubro_desc || '',
        direccion: [p.addr_street, p.addr_housenumber].filter(Boolean).join(' '),
        oportunidad_patente: p.oportunidad_patente || ''
      }));

    res.json({ ok: true, candidatos, total: candidatos.length, ambito: fc.meta?.ambito || null });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/v3/municipal/patentes/:id/vincular-osm', authMiddleware, (req, res) => {
  try {
    const local = patentesMunicipal.vincularReferenciaOsm({
      local_id: req.params.id,
      id_osm: req.body?.id_osm,
      nombre: req.body?.nombre,
      rubro_clave: req.body?.rubro_clave,
      rubro_tipo: req.body?.rubro_tipo,
      inspector: req.user?.name || req.user?.email || ''
    });
    res.json({ ok: true, local });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/v3/municipal/patentes/:id/vincular-osm', authMiddleware, (req, res) => {
  try {
    res.json({ ok: true, local: patentesMunicipal.desvincularReferenciaOsm(req.params.id) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/v3/municipal/patentes', authMiddleware, (req, res) => {
  try {
    const ambito = ambitoFiscalizacion(req);
    const locales = patentesMunicipal.listarLocales({ ...req.query, ...ambito });
    const resumen = patentesMunicipal.obtenerResumenDistrito(ambito.dpto, ambito.dist);
    res.json({ ok: true, locales, resumen, ambito });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/v3/municipal/patentes/resumen', authMiddleware, (req, res) => {
  try {
    const ambito = ambitoFiscalizacion(req);
    const resumen = patentesMunicipal.obtenerResumenDistrito(ambito.dpto, ambito.dist);
    res.json({ ok: true, resumen });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/v3/municipal/patentes/:id', authMiddleware, (req, res) => {
  try {
    const local = patentesMunicipal.obtenerLocalPorId(req.params.id);
    if (!local) return res.status(404).json({ ok: false, error: 'Local comercial no encontrado' });
    res.json({ ok: true, local });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/v3/municipal/patentes/inspeccionar', authMiddleware, async (req, res) => {
  try {
    const inspectorNombre = req.user?.name || req.user?.email || 'Inspector Municipal';
    const datos = {
      ...req.body,
      inspector: req.body?.inspector || inspectorNombre
    };
    const localGuardado = patentesMunicipal.registrarInspeccion(datos);
    res.json({ ok: true, local: localGuardado });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// --- CIUDADANO / PROPIETARIO PARTICULAR: VINCULACIÓN CTA CTE, SITUACIÓN Y NOTIFICACIONES ---
app.get('/api/v3/ciudadano/situacion-cta-cte', async (req, res) => {
  try {
    const { cta_cte, dpto, dist } = req.query;
    if (!cta_cte) return res.status(400).json({ ok: false, error: 'cta_cte es requerido' });
    const situacion = notificacionesCiudadano.obtenerSituacionCtaCte(cta_cte, dpto || 'D', dist || '12');
    const patentes = patentesMunicipal.obtenerLocalesPorCtaCte(cta_cte);
    res.json({ ok: true, situacion, patentes });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/v3/ciudadano/vincular-cta-cte', authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.user?.email;
    const datos = { ...req.body, user_id: userId };
    const vinculacion = notificacionesCiudadano.vincularCtaCte(datos);
    res.json({ ok: true, vinculacion });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/v3/ciudadano/mis-parcelas', authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.user?.email;
    const vinculaciones = notificacionesCiudadano.listarVinculaciones(userId);
    const parcelasConSituacion = vinculaciones.map(v => ({
      ...v,
      situacion: notificacionesCiudadano.obtenerSituacionCtaCte(v.cta_cte, v.dpto, v.dist),
      patentes: patentesMunicipal.obtenerLocalesPorCtaCte(v.cta_cte)
    }));
    res.json({ ok: true, parcelas: parcelasConSituacion });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/v3/ciudadano/desvincular-cta-cte', authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.user?.email;
    const ok = notificacionesCiudadano.desvincularCtaCte(userId, req.body?.cta_cte);
    res.json({ ok, desvinculado: ok });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/v3/ciudadano/notificaciones', authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.user?.email;
    const notificaciones = notificacionesCiudadano.listarNotificaciones(userId);
    res.json({ ok: true, notificaciones });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/v3/ciudadano/notificaciones/:id/leida', authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.user?.email;
    const ok = notificacionesCiudadano.marcarNotificacionLeida(req.params.id, userId);
    res.json({ ok });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});
// Análisis territorial por distrito (HTML autónomo generado por scripts/analisis-territorial.mjs).
app.use('/analisis-territorial', express.static(join(__dirname, 'data', 'analisis'), { index: false, maxAge: 0 }));
app.get(['/analisis-territorial', '/analisis-territorial/', '/analisis-territorial.html', '/AnalisisTerritorial.html'], (req, res) => {
  const archivo = join(__dirname, 'data', 'analisis', 'AnalisisTerritorial.html');
  if (!existsSync(archivo)) return res.status(404).send('Todavía no se generó el análisis: node scripts/analisis-territorial.mjs');
  res.setHeader('Cache-Control', 'no-cache');
  return res.sendFile(archivo);
});
// Visor 3D Catastral
app.get(['/visor-3d', '/visor-3d.html', '/Visor3D.html'], (req, res) => res.sendFile(join(__dirname, 'visor-3d.html')));
app.get(['/visor-topografico', '/visor-topografico.html', '/topographic_viewer', '/topographic_viewer.html'], (req, res) => res.sendFile(join(__dirname, 'visor-topografico.html')));
// Mosaicos del visor 3D a través del propio servidor (la CSP solo permite conexiones al mismo origen), con copia local
// en data/teselas/. Fuentes públicas sin clave: OpenStreetMap, imagen Esri World Imagery y elevación Terrarium (AWS).
const FUENTES_TESELAS = {
  osm: { url: (z, x, y) => `https://tile.openstreetmap.org/${z}/${x}/${y}.png`, max: 19, tipo: 'image/png' },
  // Satélite: primero Esri «Clarity» (más nítido; 404 si no tiene), si no el World Imagery común.
  satelite: { url: (z, x, y) => `https://clarity.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
    respaldo: (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`, max: 19, tipo: 'image/jpeg' },
  terreno: { url: (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`, max: 15, tipo: 'image/png' }
};
// Lista de distritos (código y nombre oficial del SNC) para el selector del visor 3D.
let distritosVisor3d = null;
app.get('/api/v3/visor3d/distritos', (req, res) => {
  try {
    distritosVisor3d ||= JSON.parse(readFileSync(join(__dirname, 'data', 'snc_estadisticas', 'ly_dist_utm.geojson'), 'utf8')).features
      .map(f => ({ dpto: f.properties.cod_dpto, dist: Number(f.properties.cod_dist), nombre: f.properties.nom_dist })).sort((a, b) => a.dpto.localeCompare(b.dpto) || a.nombre.localeCompare(b.nombre, 'es'));
    res.json({ distritos: distritosVisor3d });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Capas municipales extra disponibles por distrito (reemplaza el checkbox fijo "POUT Filadelfia"):
// cada distrito con datos propios (POUT, Google My Maps, capas base) aparece acá; los demás, nada.
// Mantener a mano: no hay forma automática de saber qué carpeta de data/ corresponde a qué distrito SNC.
const MUNICIPIOS_EXTRA = {
  'D|12': [{ carpeta: '2.Municipal/piribebuy', ruta: 'municipal/piribebuy', etiqueta: 'Piribebuy' }],
  'G|8': [{ carpeta: 'pout_municipal/tavai', ruta: 'pout_municipal/tavai', etiqueta: 'Tavaí (CECTEC)' }],
  'Q|1': [{ carpeta: 'pout_municipal/mcal_estigarribia', ruta: 'pout_municipal/mcal_estigarribia', etiqueta: 'Mcal. Estigarribia' }, { carpeta: 'pout_municipal/limites_boqueron', ruta: 'pout_municipal/limites_boqueron', etiqueta: 'Límites del departamento Boquerón' }],
  'Q|3': [{ carpeta: 'pout_municipal/loma_plata', ruta: 'pout_municipal/loma_plata', etiqueta: 'Loma Plata' }, { carpeta: 'pout_municipal/limites_boqueron', ruta: 'pout_municipal/limites_boqueron', etiqueta: 'Límites del departamento Boquerón' }],
  'Q|5': [{ carpeta: 'pout_filadelfia', ruta: 'pout_filadelfia', etiqueta: 'Filadelfia (POUT)' }, { carpeta: 'pout_municipal/limites_boqueron', ruta: 'pout_municipal/limites_boqueron', etiqueta: 'Límites del departamento Boquerón' }],
  'Q|7': [{ carpeta: 'pout_municipal/boqueron', ruta: 'pout_municipal/boqueron', etiqueta: 'Municipio Boquerón' }, { carpeta: 'pout_municipal/limites_boqueron', ruta: 'pout_municipal/limites_boqueron', etiqueta: 'Límites del departamento Boquerón' }]
};
function humanizar(nombreArchivo) {
  return nombreArchivo.replace(/\.geojson$/i, '').replace(/^mymaps_/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
function listarGeojsonRecursivo(dirFisico, dirRuta, prefijo = '') {
  let out = [];
  let entradas;
  try { entradas = readdirSync(dirFisico); } catch { return out; }
  for (const nombre of entradas) {
    if (nombre === 'fuentes') continue;   // KML/PDF originales, no son capas para el mapa
    const rutaFisica = join(dirFisico, nombre);
    let info;
    try { info = statSync(rutaFisica); } catch { continue; }
    if (info.isDirectory()) {
      out = out.concat(listarGeojsonRecursivo(rutaFisica, `${dirRuta}/${nombre}`, prefijo ? `${prefijo} · ${humanizar(nombre)}` : humanizar(nombre)));
    } else if (/\.geojson$/i.test(nombre)) {
      const nombreCapa = prefijo ? `${prefijo}: ${humanizar(nombre)}` : humanizar(nombre);
      out.push({ nombre: nombreCapa, url: `/data/${dirRuta}/${nombre}`, geometria: null, cantidad: null });
    }
  }
  return out;
}
function listarCapasFuente(fuente) {
  const dirFisico = join(__dirname, 'data', fuente.carpeta);
  const manifest = join(dirFisico, 'capas.json');
  if (existsSync(manifest)) {
    try {
      const m = JSON.parse(readFileSync(manifest, 'utf8'));
      return (m.capas || []).map(c => ({ nombre: c.capa, url: `/data/${fuente.ruta}/${c.archivo}`, geometria: c.geometria || null, cantidad: c.cantidad ?? null }));
    } catch { /* si el manifest está roto, seguimos al escaneo de carpeta */ }
  }
  return listarGeojsonRecursivo(dirFisico, fuente.ruta);
}
app.get('/api/v3/visor3d/capas-distrito', (req, res) => {
  const clave = `${req.query.dpto}|${req.query.dist}`;
  const fuentes = MUNICIPIOS_EXTRA[clave] || [];
  const resultado = fuentes.map(f => ({ etiqueta: f.etiqueta, capas: listarCapasFuente(f) })).filter(f => f.capas.length);
  res.json({ distrito: clave, fuentes: resultado });
});
const limiteTeselas = new Map();   // ip → { n, nuevas: {fuente: n}, hasta }: 8000 mosaicos/min; descargas nuevas al exterior según la fuente
const CUPO_NUEVAS = { osm: 600, satelite: 2400, terreno: 2400 };   // OpenStreetMap pide uso moderado
// Tipografías del mapa (rótulos de cotas) a través del servidor, con copia local (fuentes de OpenMapTiles, licencia abierta).
app.get('/api/v3/glifos/:fuente/:rango', async (req, res) => {
  const fuente = String(req.params.fuente), rango = String(req.params.rango).replace(/\.pbf$/, '');
  if (!/^[A-Za-z ]{3,40}$/.test(fuente) || !/^\d+-\d+$/.test(rango)) return res.status(400).end();
  const f = join(__dirname, 'data', 'teselas', 'glifos', fuente, `${rango}.pbf`);
  res.setHeader('Cache-Control', 'public, max-age=2592000');
  if (existsSync(f)) return res.type('application/x-protobuf').sendFile(f);
  try {
    const r = await fetch(`https://fonts.openmaptiles.org/${encodeURIComponent(fuente)}/${rango}.pbf`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return res.status(404).end();
    const b = Buffer.from(await r.arrayBuffer()); mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, b);
    res.type('application/x-protobuf').send(b);
  } catch { res.status(504).end(); }
});
// POUT del Área Metropolitana (poutAmaServicio.js): zona y norma en un punto o parcela, capas y resumen. Datos públicos referenciales.
const poutResp = fn => async (req, res) => { try { res.json(await fn(req)); } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Error POUT' }); } };
app.get('/api/v3/pout-ama/punto', poutResp(req => poutAma.enPunto(req.query)));
app.get('/api/v3/pout-ama/parcela', poutResp(req => poutAma.deParcela(req.query)));
app.get('/api/v3/pout-ama/capa/:tipo', poutResp(req => poutAma.capa(req.params.tipo, req.query.municipio)));
app.get('/api/v3/pout-ama/resumen', poutResp(() => poutAma.resumen()));
app.get('/api/v3/pout-ama/usos-suelo', poutResp(() => poutAma.usosSuelo()));

// Curvas de nivel (visor 3D) y exportación de curvas / elevación en UTM 21S (curvasServicio.js, GDAL del QGIS).
app.get('/api/v3/curvas', async (req, res) => {
  try { res.setHeader('Cache-Control', 'public, max-age=86400'); res.json(await curvas.curvasGeojson(req.query)); }
  catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
app.get('/api/v3/curvas/exportar', async (req, res) => {
  let r = null;
  try {
    let q = { ...req.query }, limite = null;
    if (req.query.dpto && req.query.dist) {
      limite = parcelario.limiteDistrito({ dpto: req.query.dpto, dist: req.query.dist });
      let w = 180, s = 90, e = -180, n = -90;
      const rec = c => { if (typeof c[0] === 'number') { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]); } else c.forEach(rec); };
      rec(limite.geometry.coordinates);
      q = { ...q, minX: w, minY: s, maxX: e, maxY: n, nombre: q.nombre || limite.properties.nombre };
    }
    r = await curvas.exportar(q, limite);
    res.download(r.archivo, r.nombre, () => curvas.limpiar(r.carpeta));
  } catch (e) { if (r) curvas.limpiar(r.carpeta); res.status(e.status || 500).json({ ok: false, error: e.message }); }
});
// Tinta hipsométrica (altura en colores) generada desde los mosaicos de elevación.
// ?paleta=clasico|espectral|gris (default clasico) y ?bandas=1 (escalón, sin interpolar; default degradado).
const PALETAS_HIPSO = new Set(['clasico', 'espectral', 'gris']);
app.get('/api/v3/teselas/hipsometria/:z/:x/:y', async (req, res) => {
  const [z, x, y] = [req.params.z, req.params.x, req.params.y].map(Number);
  if (![z, x, y].every(Number.isInteger) || z < 0 || z > 15 || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return res.status(400).end();
  const paleta = PALETAS_HIPSO.has(req.query.paleta) ? req.query.paleta : 'clasico';
  const bandas = req.query.bandas === '1';
  const estilo = `${paleta}-${bandas ? 'bandas' : 'degradado'}`;
  const destino = join(__dirname, 'data', 'teselas', 'hipsometria', estilo, String(z), String(x), `${y}`);
  res.setHeader('Cache-Control', 'public, max-age=604800');
  if (existsSync(destino)) return res.type('image/png').sendFile(destino);
  try {
    const origen = join(__dirname, 'data', 'teselas', 'terreno', String(z), String(x), `${y}`);
    let dem = existsSync(origen) ? readFileSync(origen) : null;
    if (!dem) {
      const r = await fetch(FUENTES_TESELAS.terreno.url(z, x, y), { headers: { 'User-Agent': 'CatastroPYPro/3 (SNC v3; visor 3D catastral)' }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return res.status(r.status === 404 ? 404 : 502).end();
      dem = Buffer.from(await r.arrayBuffer());
      mkdirSync(join(origen, '..'), { recursive: true }); writeFileSync(origen, dem);
    }
    const png = colorearTerrarium(dem, { paleta, bandas });
    mkdirSync(join(destino, '..'), { recursive: true }); writeFileSync(destino, png);
    res.type('image/png').send(png);
  } catch { res.status(504).end(); }
});
app.get('/api/v3/teselas/:fuente/:z/:x/:y', async (req, res) => {
  const ip = req.ip || 'x', ahora = Date.now(), e = limiteTeselas.get(ip) || { n: 0, nuevas: {}, hasta: ahora + 60_000 };
  if (ahora > e.hasta) { e.n = 0; e.nuevas = {}; e.hasta = ahora + 60_000; }
  e.n++; limiteTeselas.set(ip, e);
  if (e.n > 8000) return res.status(429).end();
  const f = FUENTES_TESELAS[req.params.fuente];
  const [z, x, y] = [req.params.z, req.params.x, String(req.params.y).replace(/\.(png|jpg)$/, '')].map(Number);
  if (!f || ![z, x, y].every(Number.isInteger) || z < 0 || z > f.max || x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) return res.status(400).end();
  const archivo = join(__dirname, 'data', 'teselas', req.params.fuente, String(z), String(x), `${y}`);
  res.setHeader('Cache-Control', 'public, max-age=604800');
  if (existsSync(archivo)) return res.type(f.tipo).sendFile(archivo);
  if (existsSync(archivo + '.vacio')) return res.status(404).end();   // ya se sabe que el origen no tiene imagen ahí
  e.nuevas[req.params.fuente] = (e.nuevas[req.params.fuente] || 0) + 1;
  if (e.nuevas[req.params.fuente] > CUPO_NUEVAS[req.params.fuente]) return res.status(429).end();   // protege a los servidores de origen
  try {
    const pedir = u => fetch(u, { headers: { 'User-Agent': 'CatastroPYPro/3 (SNC v3; visor 3D catastral)' }, signal: AbortSignal.timeout(15000) });
    let r = await pedir(f.url(z, x, y));
    if (!r.ok && f.respaldo) r = await pedir(f.respaldo(z, x, y));
    const buf = r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    // Sin imagen: 404 o el cartel «Map data not yet available» de Esri (siempre 2521 bytes). Se responde 404 y el
    // visor muestra la imagen del zoom anterior agrandada; se recuerda para no volver a pedirla.
    if (!buf || (req.params.fuente === 'satelite' && buf.length === 2521)) {
      if (r.status === 404 || buf) { mkdirSync(join(archivo, '..'), { recursive: true }); writeFileSync(archivo + '.vacio', ''); }
      return res.status(buf || r.status === 404 ? 404 : 502).end();
    }
    mkdirSync(join(archivo, '..'), { recursive: true });
    writeFileSync(archivo, buf);
    res.type(f.tipo).send(buf);
  } catch { res.status(504).end(); }
});


app.get('/api/spatial-identify', async (req, res) => {
  try {
    const { lat, lng, noGeom } = req.query;
    if (!lat || !lng) return res.status(400).json({ ok: false, error: 'Faltan parámetros lat, lng' });
    const parsedLat = parseFloat(lat);
    const parsedLng = parseFloat(lng);
    if (isNaN(parsedLat) || isNaN(parsedLng)) return res.status(400).json({ ok: false, error: 'Coordenadas inválidas' });

    const cacheKey = `${parsedLat.toFixed(4)},${parsedLng.toFixed(4)}_${noGeom || '0'}`;
    if (spatialIdentifyCache.has(cacheKey)) {
      return res.json(spatialIdentifyCache.get(cacheKey));
    }

    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);

    const scriptPath = join(__dirname, 'scripts', 'spatial_identify.py');
    const args = ['--lat', String(parsedLat), '--lng', String(parsedLng)];
    if (noGeom === 'true' || noGeom === '1') args.push('--no-geom');

    const { stdout } = await execFileAsync('python', [scriptPath, ...args], { timeout: 45000 });
    const data = JSON.parse(stdout);

    if (spatialIdentifyCache.size > 500) spatialIdentifyCache.clear();
    spatialIdentifyCache.set(cacheKey, data);

    res.json(data);
  } catch (error) {
    logger.error('Error en /api/spatial-identify:', error.message);
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ── PM-16: ENDPOINTS INGESTA RASTER ───────────────────────────────────────────
// Pipeline: POST /api/v3/rasters (crear) → POST /api/v3/rasters/{id}/upload (subir)
//           → GET /api/v3/rasters/{id} (estado) → GET /api/v3/rasters (catálogo)
//           → GET /api/v3/rasters/{id}/metadata (metadatos) → POST /api/v3/rasters/{id}/publish (publicar)
//           → DELETE /api/v3/rasters/{id} (eliminar)

app.post('/api/v3/rasters', async (req, res) => {
  try {
    const { name, category, source, municipality, department, acquisition_date, epsg, storage_path } = req.body || {};
    if (!name || !category) return res.status(400).json({ error: 'Faltan nombre o category' });
    const raster = await createRasterEntry({ name, category, source, municipality, department, acquisition_date, epsg, storage_path });
    res.status(201).json({ id: raster.id, status: 'uploaded', message: 'Raster registrado en catálogo' });
  } catch (e) {
    logger.error('create raster error', e);
    res.status(500).json({ error: 'Error registrando raster', detail: e.message });
  }
});

app.post('/api/v3/rasters/:id/upload', async (req, res) => {
  try {
    const { id } = req.params;
    const { file, meta } = req.body || {};
    const raster = await dbAPI.rasterDataset.findById(id);
    if (!raster) return res.status(404).json({ error: 'Raster no encontrado' });

    // 1. Validación del archivo (gdalinfo si está disponible)
    const validation = file ? await validateRaster(file.path, file.originalname) : null;

    // 2. Conversión a COG (si GDAL está disponible)
    let cogPath = null;
    if (validation && validation.valid && file) {
      const cogPath = join(__dirname, 'data', 'rasters', `${id}_cog.tif`);
      const result = await convertToCOG(file.path, cogPath, { compression: 'DEFLATE' });
      if (!result.success) {
        logger.warn(`COG conversion failed for ${id}: ${result.error}`);
      } else {
        cogPath = cogPath;
      }
    }

    // 3. Guardar metadatos
    await dbAPI.rasterDataset.updateStatus(id, 'uploaded');
    if (meta) {
      await dbAPI.rasterDataset.updateTiling(id, meta.tile_url || null, cogPath || null);
    }

    res.json({
      id,
      status: 'uploaded',
      message: 'Raster recibido y registrado',
      validation: validation || null,
      cog_path: cogPath || null
    });
  } catch (e) {
    logger.error('upload raster error', e);
    res.status(500).json({ error: 'Error subiendo raster', detail: e.message });
  }
});

app.get('/api/v3/rasters/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const raster = await dbAPI.rasterDataset.findById(id);
    if (!raster) return res.status(404).json({ error: 'Raster no encontrado' });
    res.json(raster);
  } catch (e) {
    logger.error('get raster error', e);
    res.status(500).json({ error: 'Error obteniendo raster', detail: e.message });
  }
});

app.get('/api/v3/rasters', async (req, res) => {
  try {
    const { status, category, department } = req.query;
    let rows = await dbAPI.rasterDataset.listAll();
    if (status) rows = rows.filter(r => r.status === status);
    if (category) rows = rows.filter(r => r.category === category);
    if (department) rows = rows.filter(r => r.department === department);
    res.json({ items: rows });
  } catch (e) {
    logger.error('list rasters error', e);
    res.status(500).json({ error: 'Error listando rasters', detail: e.message });
  }
});

app.get('/api/v3/rasters/:id/metadata', async (req, res) => {
  try {
    const { id } = req.params;
    const meta = await getRasterMetadata(id);
    if (!meta) return res.status(404).json({ error: 'Raster no encontrado' });
    res.json(meta);
  } catch (e) {
    logger.error('metadata raster error', e);
    res.status(500).json({ error: 'Error obteniendo metadatos', detail: e.message });
  }
});

app.post('/api/v3/rasters/:id/publish', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await publishRaster(id);
    if (result.error) return res.status(404).json({ error: result.error });
    res.json({ id, ...result });
  } catch (e) {
    logger.error('publish raster error', e);
    res.status(500).json({ error: 'Error publicando raster', detail: e.message });
  }
});

app.delete('/api/v3/rasters/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await deleteRasterEntry(id);
    if (result.error) return res.status(404).json({ error: result.error });
    res.json({ ok: true, id, deleted: result.deleted });
  } catch (e) {
    logger.error('delete raster error', e);
    res.status(500).json({ error: 'Error eliminando raster', detail: e.message });
  }
});

app.get('/api/v3/rasters/health', async (req, res) => {
  try {
    const { dbAPI } = await import('./db.cjs');
    const status = await dbAPI.rasterDataset.listAll();
    res.json({ status: 'ok', rasters: status.length, source: 'sqlite' });
  } catch (e) {
    res.status(500).json({ status: 'error', error: e.message });
  }
});

app.get('/api/resolve-maps-url', async (req, res) => {
  try {
    const rawUrl = req.query.url;
    if (!rawUrl) return res.status(400).json({ ok: false, error: 'Falta parámetro url' });
    let targetUrl = String(rawUrl).trim();

    if (!/^https?:\/\//i.test(targetUrl)) {
      return res.status(400).json({ ok: false, error: 'URL no válida' });
    }

    if (/maps\.app\.goo\.gl|goo\.gl\/maps/i.test(targetUrl)) {
      try {
        const response = await fetch(targetUrl, {
          redirect: 'manual',
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });
        const loc = response.headers.get('location');
        if (loc) {
          targetUrl = loc;
        } else if (response.status >= 300 && response.status < 400) {
          const r2 = await fetch(targetUrl, { redirect: 'follow' });
          targetUrl = r2.url;
        }
      } catch (fetchErr) {
        logger.warn('Error resolviendo redirect de Google Maps:', fetchErr.message);
      }
    }

    const dLat = targetUrl.match(/!3d(-?\d+(?:\.\d+)?)/);
    const dLng = targetUrl.match(/!4d(-?\d+(?:\.\d+)?)/);
    const atMatch = targetUrl.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
    const qMatch = targetUrl.match(/[?&](?:q|ll|query)=(-?\d+(?:\.\d+)?)[,+](-?\d+(?:\.\d+)?)/);
    const placeMatch = targetUrl.match(/\/place\/([^/@?]+)/);
    const label = placeMatch ? decodeURIComponent(placeMatch[1].replace(/\+/g, ' ')) : 'Ubicación Google Maps';

    let lat = null, lng = null;
    if (dLat && dLng) {
      lat = parseFloat(dLat[1]);
      lng = parseFloat(dLng[1]);
    } else if (qMatch) {
      lat = parseFloat(qMatch[1]);
      lng = parseFloat(qMatch[2]);
    } else if (atMatch) {
      lat = parseFloat(atMatch[1]);
      lng = parseFloat(atMatch[2]);
    }

    if (lat !== null && lng !== null && !isNaN(lat) && !isNaN(lng)) {
      return res.json({ ok: true, lat, lng, label, resolvedUrl: targetUrl });
    }

    return res.status(422).json({ ok: false, error: 'No se pudieron extraer coordenadas del enlace', targetUrl });
  } catch (error) {
    logger.error('Error en /api/resolve-maps-url:', error.message);
    res.status(500).json({ ok: false, error: error.message });
  }
});

async function activatePayment(payment, paidAt = new Date().toISOString(), providerData = null) {
  if (!payment) throw new Error('Pago inexistente');
  if (payment.status !== 'paid') await dbAPI.payments.updateStatus(payment.id, 'paid', paidAt);
  await dbAPI.users.updatePlan(payment.user_id, payment.plan_id, paidAt);
  const user = await dbAPI.users.findById(payment.user_id);
  const plan = resolvePlan(payment.plan_id);
  try {
    await sendAdminAlert({ to: user?.email, subject: 'Plan activado', message: `Confirmamos el pago. Tu plan ${plan?.name || payment.plan_id} ya está activo en SNC v3.` });
  } catch (mailErr) { logger.error('[MAIL] activation email error', mailErr); }
  return { user, plan, providerData };
}

app.get('/api/payments/mine', authMiddleware, async (req, res) => {
  try {
    const rows = await dbAPI.payments.list();
    res.json(rows.filter(row => row.user_id === req.user.userId));
  } catch (error) { res.status(500).json({ error: 'No se pudieron cargar los pagos' }); }
});

app.get('/api/admin/finance', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const payments = await dbAPI.payments.list();
    const paid = payments.filter(row => row.status === 'paid');
    const pending = payments.filter(row => row.status === 'pending');
    const totals = paid.reduce((acc, row) => { const key = String(row.currency || 'PYG').toUpperCase(); acc[key] = (acc[key] || 0) + Number(row.amount || 0); return acc; }, {});
    const providerFees = paid.reduce((acc, row) => acc + Number(row.provider_fee || 0), 0);
    res.json({ summary: { transactions: payments.length, paid: paid.length, pending: pending.length, totals, providerFees, providerFeeStatus: providerFees > 0 ? 'reported' : 'not_reported' }, payments: payments.slice(0, 200) });
  } catch (error) { logger.error('finance error', error); res.status(500).json({ error: 'No se pudo cargar la información financiera' }); }
});

// Fase 11, paso 5 (dashboard de indicadores — ver docs/PLAN_FASE11_BACKLOG.md, M-3):
// agregado de TODAS las parcelas (sin filtrar por proyecto/usuario), solo para
// admin. No confundir con GET /api/expedientes/:id/parcelas, que es por
// expediente y con ownership normal.
// Fase 11, M-13 (ver docs/PLAN_FASE11_BACKLOG.md, nota 2026-10-24): el panel
// de indicadores no es "talle unico" — cada perfil ve las secciones que le
// sirven para su trabajo, y algunos ven mas que otros. Esto es un recorte
// REAL hecho en el servidor (nunca CSS ocultando datos que igual viajaron),
// basado en el rol y en `users.department` (el mismo campo que ya usa
// `DEPARTAMENTOS` en js/app-admin.js para las direcciones municipales —
// no se inventa un sistema de roles paralelo).
//
// adminMiddleware deja pasar por igual a admin/superadmin/admin_municipal/
// admin_notarial (no diferencia entre ellos) — la diferenciacion real
// empieza aca, no en el middleware.
function resolverPerfilVep(member) {
  const role = member?.role || '';
  const depts = String(member?.department || '').toLowerCase().split(',').map(d => d.trim()).filter(Boolean);
  if (role === 'admin' || role === 'superadmin' || depts.includes('catastro')) {
    return { perfil: 'catastro', secciones: ['resumen', 'datos', 'analisis', 'ambiental', 'notarial', 'administracion'] };
  }
  if (role === 'admin_notarial' || depts.includes('notarial')) {
    return { perfil: 'notarial', secciones: ['resumen', 'datos', 'notarial', 'administracion'] };
  }
  if (depts.includes('ambiental')) {
    return { perfil: 'ambiental', secciones: ['resumen', 'analisis', 'ambiental', 'administracion'] };
  }
  // admin_municipal sin dirección reconocida en `department`: el perfil con
  // menos insumos — confirma "algunos tienen mas que otros" con datos reales,
  // no solo en el discurso.
  return { perfil: 'municipal', secciones: ['resumen', 'administracion'] };
}

app.get('/api/admin/metrics/vep', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { perfil, secciones } = resolverPerfilVep(req.member);
    const parcelas = await dbAPI.parcelas.listAll({ limit: req.query.limit });
    const detalle = await Promise.all(parcelas.map(async (parcela) => ({
      ...parcela,
      matricula: await dbAPI.matriculas.findByParcela(parcela.id),
      propietarios: await dbAPI.parcelaPropietario.listByParcela(parcela.id)
    })));
    const catalogo = calcularCatalogoCompleto({ parcelasDetalle: detalle });
    // "Datos" del panel admin (vista tipo Power BI): fila por parcela, sin
    // volcar el geojson completo.
    const filas = detalle.map(p => ({
      id: p.id, codigo: p.codigo, departamento: p.departamento, distrito: p.distrito,
      superficie_m2: p.sup_sig_m ?? p.sup_legal ?? null,
      matricula_estado: p.matricula?.estado || 'sin_registrar',
      propietarios: p.propietarios.length
    }));

    const respuesta = { perfil, secciones, evaluadas: detalle.length };
    if (secciones.includes('resumen')) Object.assign(respuesta, catalogo);
    if (secciones.includes('datos')) respuesta.parcelas = filas;
    // Insumo propio de Notarial: cola priorizada de matriculas sin verificar
    // (su trabajo real, no una metrica generica de catastro).
    if (secciones.includes('notarial')) {
      respuesta.matriculasPendientes = filas.filter(f => f.matricula_estado === 'SIN_VERIFICAR');
    }
    // Insumo propio de Ambiental: conteo real de restricciones activas por tipo.
    if (secciones.includes('ambiental')) {
      const restricciones = await dbAPI.restriccionesAmbientales.listActivas();
      const porTipo = {};
      for (const r of restricciones) porTipo[r.tipo] = (porTipo[r.tipo] || 0) + 1;
      respuesta.restriccionesAmbientalesPorTipo = porTipo;
    }
    res.json(respuesta);
  } catch (err) {
    logger.error('vep metrics error', err);
    res.status(500).json({ error: 'Error calculando indicadores' });
  }
});

const TIPOS_RESTRICCION_AMBIENTAL = ['HUMEDAL', 'FAJA_RIBERENIA', 'RESERVA', 'BOSQUE_PROTEGIDO', 'VERTEDERO', 'ZONA_INUNDABLE', 'RIESGO_TECNOLOGICO', 'OTRO'];

// Fase 11, M-1: alta/gestión de restricciones ambientales — solo admin
// (son capas institucionales, no algo que cada usuario deba poder cargar).
app.get('/api/admin/ambiental/restricciones', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    res.json(await dbAPI.restriccionesAmbientales.listAll());
  } catch (err) {
    logger.error('list restricciones admin error', err);
    res.status(500).json({ error: 'Error listando restricciones ambientales' });
  }
});

app.post('/api/admin/ambiental/restricciones', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { tipo, nombre, fuente, geojson, buffer_metros, nivel_restriccion } = req.body || {};
    if (!TIPOS_RESTRICCION_AMBIENTAL.includes(tipo)) {
      return res.status(400).json({ error: `tipo inválido. Use uno de: ${TIPOS_RESTRICCION_AMBIENTAL.join(', ')}` });
    }
    if (!geojson) return res.status(400).json({ error: 'geojson requerido (Feature o Geometry)' });
    const creada = await dbAPI.restriccionesAmbientales.insert({
      tipo,
      nombre: nombre ? String(nombre).slice(0, 160) : null,
      fuente: fuente ? String(fuente).slice(0, 160) : null,
      geojson,
      buffer_metros,
      nivel_restriccion
    });
    res.status(201).json(creada);
  } catch (err) {
    logger.error('create restriccion ambiental error', err);
    res.status(500).json({ error: 'Error creando la restricción ambiental' });
  }
});

app.patch('/api/admin/ambiental/restricciones/:id/activo', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const existente = await dbAPI.restriccionesAmbientales.findById(req.params.id);
    if (!existente) return res.status(404).json({ error: 'Restricción no encontrada' });
    await dbAPI.restriccionesAmbientales.setActivo(req.params.id, !!(req.body || {}).activo);
    res.json(await dbAPI.restriccionesAmbientales.findById(req.params.id));
  } catch (err) {
    logger.error('toggle restriccion ambiental error', err);
    res.status(500).json({ error: 'Error actualizando la restricción ambiental' });
  }
});

app.post('/api/payments/checkout-session', authMiddleware, async (req, res) => {
  try {
    const { planId, provider = 'redticket', buyer } = req.body || {};
    if (provider !== 'redticket') return res.status(400).json({ error: 'Proveedor de pago no admitido' });
    if (!hasRedTicketConfig()) return res.status(503).json({ error: 'Red Ticket todavía no está configurado. Contacte a administración.' });
    const plan = resolvePlan(planId);
    if (!plan || plan.id === 'free') return res.status(400).json({ error: 'Plan no válido para compra' });
    const user = await dbAPI.users.findByEmail(req.user.email);
    if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });
    const paymentId = crypto.randomUUID();
    const external_ref = `SNC-${paymentId}`;
    const payment = {
      id: paymentId,
      user_id: user.id,
      plan_id: plan.id,
      provider: String(provider || 'redticket').trim().slice(0, 40),
      status: 'pending',
      amount: plan.price,
      currency: plan.currency,
      buyer: sanitizeBuyer(buyer),
      created_at: new Date().toISOString()
    };
    await dbAPI.payments.insert(payment);
    let checkout_url = `${req.protocol}://${req.get('host')}/api/payments/redticket/checkout/${payment.id}`;
    let provider_id = null;
    if (hasRedTicketConfig()) {
      try {
        const webhook_url = `${req.protocol}://${req.get('host')}/api/payments/redticket/webhook`;
        const charge = await createCharge({
          amount: Number(plan.price),
          currency: plan.currency || 'PYG',
          description: plan.name || 'Acceso SNC',
          external_ref,
          metadata: { payment_id: payment.id, user_id: user.id, plan_id: plan.id },
          webhook_url,
          success_url: `${req.protocol}://${req.get('host')}/api/payments/redticket/success/${payment.id}`,
          failure_url: `${req.protocol}://${req.get('host')}/members.html`,
          idempotencyKey: external_ref
        });
        provider_id = charge.charge_id || charge.id || null;
        checkout_url = charge.checkout_url || checkout_url;
      } catch (rtErr) {
        logger.error('[REDTICKET] charge create error', rtErr);
        await dbAPI.payments.updateStatus(payment.id, 'failed', null);
        return res.status(502).json({ error: 'Red Ticket rechazó la creación del cobro' });
      }
    }
    if (provider_id) await dbAPI.payments.updateProvider?.(payment.id, provider_id, 'created', JSON.stringify({ external_ref }));
    res.status(201).json({ payment, checkout_url, charge_id: provider_id, message: 'Compra iniciada. Completá el pago para activar el acceso.' });
  } catch (e) {
    logger.error('checkout error', e);
    res.status(500).json({ error: 'Error creando compra en Red Ticket' });
  }
});

app.post('/api/payments/confirm', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { paymentId } = req.body || {};
    const payment = await dbAPI.payments.findById(paymentId);
    if (!payment) return res.status(404).json({ error: 'Pago no encontrado' });
    if (payment.provider === 'redticket') return res.status(409).json({ error: 'Los pagos Red Ticket solo se activan al conciliarlos con el proveedor o mediante el simulador local autorizado.' });
    await activatePayment(payment);
    res.json({ ok: true, plan: payment.plan_id });
  } catch (e) {
    logger.error('confirm payment', e);
    res.status(500).json({ error: 'Error confirmando pago' });
  }
});

app.get('/api/payments/redticket/checkout/:id', authMiddleware, async (req, res) => {
  try {
    const payment = await dbAPI.payments.findById(req.params.id);
    if (!payment) return res.status(404).send('<h1>Compra no encontrada</h1>');
    const buyer = (payment.buyer && typeof payment.buyer === 'string') ? (() => { try { return JSON.parse(payment.buyer); } catch { return {}; } })() : (payment.buyer || {});
    const buyerName = buyer.name || '';
    const buyerEmail = buyer.email || '';
    const plan = resolvePlan(payment.plan_id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const checkoutHref = (hasRedTicketConfig() && payment.provider_id) ? `/api/payments/redticket/success/${payment.id}` : '#';
    res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Red Ticket - Checkout</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Inter,system-ui,sans-serif;background:#050505;color:#fff;padding:24px}.wrap{max-width:640px;margin:0 auto}.card{border:1px solid #262626;border-radius:16px;padding:20px;background:#0a0a0a;margin-top:16px}.btn{display:inline-block;margin-top:16px;padding:12px 16px;border-radius:12px;background:#111;border:1px solid #333;color:#fff;text-decoration:none;font-weight:700}</style></head><body><div class="wrap"><h1>Red Ticket</h1><div class="card"><h2>${plan?.name || 'Acceso'}</h2><p>Monto: ${payment.amount} ${payment.currency}</p><p>Comprador: ${buyerName}</p><p>Email: ${buyerEmail}</p><a class="btn" href="${checkoutHref}">Pagar ahora</a></div></div></body></html>`);
  } catch (e) {
    logger.error('redticket checkout', e);
    res.status(500).json({ error: 'Error mostrando checkout Red Ticket' });
  }
});

app.get('/api/payments/redticket/success/:id', authMiddleware, async (req, res) => {
  try {
    const payment = await dbAPI.payments.findById(req.params.id);
    if (!payment) return res.status(404).json({ error: 'Pago no encontrado' });
    if (payment.provider_id && hasRedTicketConfig()) {
      try {
        const charge = await getCharge(payment.provider_id);
        if (charge && charge.status === 'paid') {
           await activatePayment(payment, charge.paid_at || new Date().toISOString(), charge);
        }
      } catch (rtErr) {
        logger.error('[REDTICKET] get charge error', rtErr);
      }
    }
    const updatedPayment = await dbAPI.payments.findById(req.params.id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (updatedPayment.status === 'paid') {
      res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Red Ticket - Confirmado</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Inter,system-ui,sans-serif;background:#050505;color:#fff;padding:24px}.wrap{max-width:640px;margin:0 auto}.card{border:1px solid #27272a;border-radius:16px;padding:20px;background:#0a0a0a;margin-top:16px}</style></head><body><div class="wrap"><h1>✅ Pago confirmado</h1><div class="card"><p>Tu acceso <b>${payment.plan_id}</b> está activo.</p><p>Podés cerrar esta ventana y volver a la app.</p></div></body></html>`);
    } else {
      res.send(`<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Red Ticket - Pendiente</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font-family:Inter,system-ui,sans-serif;background:#050505;color:#fff;padding:24px}.wrap{max-width:640px;margin:0 auto}.card{border:1px solid #27272a;border-radius:16px;padding:20px;background:#0a0a0a;margin-top:16px}</style></head><body><div class="wrap"><h1>⏳ Pago pendiente</h1><div class="card"><p>Tu pago está siendo procesado.</p><p>Podés cerrar esta ventana y volver a la app.</p></div></body></html>`);
    }
  } catch (e) {
    logger.error('redticket success', e);
    res.status(500).json({ error: 'Error confirmando pago' });
  }
});

app.post('/api/payments/redticket/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = String(req.headers['x-redticket-signature'] || '');
    const timestamp = String(req.headers['x-redticket-timestamp'] || '');
    const eventType = String(req.headers['x-redticket-event'] || '');
    const body = req.body?.toString?.() || '';
    if (!verifyWebhook(body, signature, timestamp, process.env.RED_TICKET_WEBHOOK_SECRET || '')) {
      return res.status(401).send('Invalid signature');
    }
    let event;
    try { event = JSON.parse(body); } catch { return res.status(400).send('Invalid JSON'); }
    const chargeId = event?.data?.charge_id || event?.charge_id;
    const externalRef = event?.data?.external_ref || '';
    const status = event?.data?.status;
    const paymentId = externalRef.split('payment_id=')?.[1]?.split('&')?.[0] || null;
    const payment = paymentId ? await dbAPI.payments.findById(paymentId) : null;
    if (!payment && chargeId) {
      const allPayments = await dbAPI.payments.list?.() || [];
      const matched = allPayments.find(p => p.provider_id === chargeId);
      if (matched) {
        if (status === 'paid') {
          await dbAPI.payments.updateStatus(matched.id, 'paid', event?.data?.paid_at || new Date().toISOString());
          await dbAPI.users.updatePlan(matched.user_id, matched.plan_id, new Date().toISOString());
        }
      }
    } else if (payment) {
      if (status === 'paid') {
        await dbAPI.payments.updateStatus(payment.id, 'paid', event?.data?.paid_at || new Date().toISOString());
        await dbAPI.users.updatePlan(payment.user_id, payment.plan_id, new Date().toISOString());
      }
    }
    if (event?.event === 'charge.paid' || eventType === 'charge.paid') {
      try {
        const user = payment ? await dbAPI.users.findById(payment.user_id) : null;
        if (user) await sendAdminAlert({ to: user.email, subject: 'Pago confirmado', message: `Tu pago del plan ${payment?.plan_id || ''} fue confirmado.` });
      } catch (mailErr) {
        logger.error('[MAIL] payment webhook email error', mailErr);
      }
    }
    res.status(200).send('ok');
  } catch (e) {
    logger.error('redticket webhook error', e);
    res.status(200).send('ok');
  }
});

app.post('/api/payments/redticket/simulate-pay/:id', authMiddleware, adminMiddleware, (_req, res) => {
  return res.status(410).json({ error: 'Ruta heredada desactivada. La simulación local requiere SNC_REDTICKET_SIMULATOR=true y usa /api/admin/redticket/simulate-approval/:id.' });
});

app.get('/api/usage', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findByEmail(req.user.email);
    const projects = await dbAPI.projects.findByUser(req.user.userId);
    const plan = resolvePlan(user?.plan || 'free');
    const projectsCount = projects.length;
    const expedientesPromises = projects.map(p => dbAPI.expedientes.findByProject(p.id));
    const expedientesLists = await Promise.all(expedientesPromises);
    const expedientesCount = expedientesLists.reduce((acc, list) => acc + list.length, 0);
    res.json({
      plan: user?.plan || 'free',
      limits: plan.limits,
      usage: {
        projects: projectsCount,
        expedientes: expedientesCount,
        exportsToday: await countExportsToday(req.user.userId)
      }
    });
  } catch (err) {
    logger.error('usage error', err);
    res.status(500).json({ error: 'Error obteniendo usage' });
  }
});

app.post('/api/usage/increment', authMiddleware, async (req, res) => {
  try {
    const user = await dbAPI.users.findByEmail(req.user.email);
    const plan = resolvePlan(user?.plan || 'free');
    const today = getTodayKey();
    const key = `exports:${req.user.userId}:${today}`;
    const current = Number(await dbAPI.usage.get(key)) || 0;
    const esAdminSinLimite = user?.role === 'admin' || user?.role === 'superadmin';
    if (!esAdminSinLimite && !canExport(user?.plan || 'free', current)) {
      return res.status(403).json({ error: 'Límite de exportaciones diarias alcanzado para tu plan', code: 'EXPORT_LIMIT' });
    }
    await dbAPI.usage.increment(key);
    res.json({ ok: true });
  } catch (err) {
    logger.error('usage increment error', err);
    res.status(500).json({ error: 'Error registrando exportación' });
  }
});

// ============================================================
// ENDPOINTS POSTGIS - Validación territorial avanzada
// Diseñados para ejecutarse contra PostGIS cuando está disponible
// ============================================================

/**
 * POST /api/validation/gaps-catastro
 * Verifica solapamientos y gaps (huecos) contra el catastro oficial
 * Body: { geojson: FeatureCollection, bufferMeters?: number }
 * Requiere: Capa 'parcelas_oficiales' en PostGIS con índice GiST
 */
app.post('/api/validation/gaps-catastro', authMiddleware, async (req, res) => {
  try {
    const { geojson, bufferMeters = 0.05 } = req.body || {};
    if (!geojson?.features?.length) {
      return res.status(400).json({ error: 'GeoJSON requerido con al menos una feature' });
    }

    // Verificar si PostGIS está disponible (via dbAPI extension)
    const hasPostGIS = typeof dbAPI.postgis?.query === 'function';
    
    if (!hasPostGIS) {
      // Fallback: delegar validación al cliente (turf.js worker)
      return res.json({
        delegated: true,
        message: 'PostGIS no disponible. Validación delegada al cliente (turf.js).',
        clientAction: 'RUN_TOPOLOGY_WORKER',
        bufferMeters
      });
    }

    // Ejecutar consulta PostGIS real
    const results = await dbAPI.postgis.query(`
      WITH lote_utm AS (
        SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 32721) AS geom
      ),
      colindantes AS (
        SELECT p.id, p.padron, p.geom,
               ST_Intersection(p.geom, l.geom) AS inter,
               ST_Area(ST_Intersection(p.geom, l.geom)) AS area_inter_m2,
               ST_Touches(p.geom, l.geom) AS toca_lindero
        FROM parcelas_oficiales p, lote_utm l
        WHERE ST_DWithin(p.geom, l.geom, $2)
      ),
      gaps AS (
        SELECT ST_Difference(ST_Buffer(l.geom, $2), ST_Union(c.geom)) AS gap_geom
        FROM lote_utm l, colindantes c
        WHERE ST_Area(ST_Difference(ST_Buffer(l.geom, $2), ST_Union(c.geom))) > 0.01
      )
      SELECT 
        json_agg(json_build_object(
          'padron', c.padron,
          'tipo', CASE 
            WHEN ST_Area(c.inter) > 0.1 THEN 'SOLAPAMIENTO'
            WHEN c.toca_lindero THEN 'LINDERO_COINCIDENTE'
            ELSE 'HUECO_POTENCIAL'
          END,
          'area_m2', ROUND(ST_Area(c.inter)::numeric, 2),
          'distancia_m', ROUND(ST_Distance(c.geom, l.geom)::numeric, 2)
        )) AS conflictos,
        (SELECT json_agg(ST_AsGeoJSON(gap_geom)) FROM gaps) AS huecos
      FROM colindantes c, lote_utm l;
    `, [JSON.stringify(geojson), bufferMeters]);

    res.json({
      source: 'POSTGIS',
      timestamp: new Date().toISOString(),
      ...results.rows[0]
    });
  } catch (e) {
    logger.error('validación gaps-catastro error:', e);
    res.status(500).json({ error: 'Error en validación catastral', detail: e.message });
  }
});

/**
 * POST /api/validation/restriccion-hidrica
 * Verifica invasión de franja de servidumbre hídrica (Ley 3239/2007 - 30m)
 * Body: { geojson: FeatureCollection, franjaMetros?: number }
 * Requiere: Capa 'hidrografia_mades' en PostGIS con índice GiST
 */
app.post('/api/validation/restriccion-hidrica', authMiddleware, async (req, res) => {
  try {
    const { geojson, franjaMetros = 30.0 } = req.body || {};
    if (!geojson?.features?.length) {
      return res.status(400).json({ error: 'GeoJSON requerido' });
    }

    const hasPostGIS = typeof dbAPI.postgis?.query === 'function';
    
    if (!hasPostGIS) {
      return res.json({
        delegated: true,
        message: 'PostGIS no disponible. Validación delegada al cliente.',
        clientAction: 'CHECK_HIDROGRAFIA_CLIENT',
        franjaMetros
      });
    }

    const results = await dbAPI.postgis.query(`
      WITH lote_utm AS (
        SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 32721) AS geom
      ),
      cruce AS (
        SELECT h.nombre, h.tipo, h.geom AS rio_geom,
               ST_Distance(h.geom, l.geom) AS distancia_m,
               ST_Intersection(ST_Buffer(h.geom, $2), l.geom) AS area_invasion
        FROM hidrografia_mades h, lote_utm l
        WHERE ST_DWithin(h.geom, l.geom, $2)
      )
      SELECT json_agg(json_build_object(
        'curso_agua', nombre,
        'tipo', tipo,
        'distancia_m', ROUND(distancia_m::numeric, 2),
        'area_invasion_m2', ROUND(ST_Area(area_invasion)::numeric, 2),
        'invade_franja', CASE WHEN ST_Area(area_invasion) > 0 THEN true ELSE false END,
        'violacion_ley_3239', CASE WHEN ST_Area(area_invasion) > 0 THEN true ELSE false END
      )) AS restricciones
      FROM cruce;
    `, [JSON.stringify(geojson), franjaMetros]);

    res.json({
      source: 'POSTGIS',
      ley: 'Ley 3239/2007 - Franja de servidumbre hídrica 30m',
      timestamp: new Date().toISOString(),
      franjaMetros,
      ...results.rows[0]
    });
  } catch (e) {
    logger.error('validación restricción hídrica error:', e);
    res.status(500).json({ error: 'Error en validación hídrica', detail: e.message });
  }
});

/**
 * POST /api/validation/municipal
 * Validación de parámetros urbanos municipales (Ley 3966/2010)
 * Body: { geojson: FeatureCollection, configMunicipal?: Object }
 */
app.post('/api/validation/municipal', authMiddleware, async (req, res) => {
  try {
    const { geojson, configMunicipal = {} } = req.body || {};
    if (!geojson?.features?.length) {
      return res.status(400).json({ error: 'GeoJSON requerido' });
    }

    // Esta validación puede hacerse en cliente (js/municipal.js)
    // El endpoint sirve para validación oficial con datos municipales actualizados
    
    const hasPostGIS = typeof dbAPI.postgis?.query === 'function';
    const config = {
      frenteMinimo: configMunicipal.frenteMinimo || 12.0,
      superficieMinima: configMunicipal.superficieMinima || 360.0,
      porcentajeCallesMin: configMunicipal.porcentajeCallesMin || 0.16,
      porcentajePlazasMin: configMunicipal.porcentajePlazasMin || 0.05,
      porcentajePlazasMax: configMunicipal.porcentajePlazasMax || 0.07,
      franjaHidricaMinima: configMunicipal.franjaHidricaMinima || 30.0,
      retiroFondoMinimo: configMunicipal.retiroFondoMinimo || 3.0,
      retiroLateralMinimo: configMunicipal.retiroLateralMinimo || 1.5
    };

    if (!hasPostGIS) {
      return res.json({
        delegated: true,
        message: 'Validación municipal delegada al cliente (js/municipal.js).',
        clientAction: 'RUN_MUNICIPAL_VALIDATOR',
        config
      });
    }

    // Con PostGIS: validar contra plano regulador, zonificación, afectaciones viales
    const results = await dbAPI.postgis.query(`
      WITH lote_utm AS (
        SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 32721) AS geom
      ),
      zonificacion AS (
        SELECT z.nombre, z.tipo, z.normativa,
               ST_Intersection(z.geom, l.geom) AS area_afectada
        FROM plano_regulador z, lote_utm l
        WHERE ST_Intersects(z.geom, l.geom)
      ),
      afectaciones AS (
        SELECT a.tipo, a.nombre, a.ancho_m,
               ST_Distance(a.geom, l.geom) AS distancia_m
        FROM afectaciones_viales a, lote_utm l
        WHERE ST_DWithin(a.geom, l.geom, a.ancho_m)
      )
      SELECT 
        json_agg(DISTINCT jsonb_build_object(
          'tipo', 'ZONIFICACION',
          'zona', z.nombre,
          'clasificacion', z.tipo,
          'normativa', z.normativa
        )) as zonificacion,
        json_agg(DISTINCT jsonb_build_object(
          'tipo', 'AFECTACION_VIAL',
          'nombre', a.nombre,
          'ancho_requerido_m', a.ancho_m,
          'distancia_actual_m', ROUND(a.distancia_m::numeric, 2)
        )) as afectaciones
      FROM lote_utm l
      LEFT JOIN zonificacion z ON true
      LEFT JOIN afectaciones a ON true;
    `, [JSON.stringify(geojson)]);

    res.json({
      source: 'POSTGIS',
      normativa: 'Ley Orgánica Municipal Nº 3966/2010',
      timestamp: new Date().toISOString(),
      config,
      ...results.rows[0]
    });
  } catch (e) {
    logger.error('validación municipal error:', e);
    res.status(500).json({ error: 'Error en validación municipal', detail: e.message });
  }
});

/**
 * POST /api/validation/completa
 * Ejecuta validación SNC + Municipal + Hidric + Gaps en una sola llamada
 * Body: { geojson, metadatosGeodesicos?, configMunicipal? }
 */
app.post('/api/validation/completa', authMiddleware, async (req, res) => {
  try {
    const { geojson, metadatosGeodesicos, configMunicipal } = req.body || {};
    if (!geojson?.features?.length) {
      return res.status(400).json({ error: 'GeoJSON requerido' });
    }

    const resultados = {
      timestamp: new Date().toISOString(),
      metadatosGeodesicos,
      snc: { delegated: true, clientAction: 'RUN_SNC_VALIDATOR' },
      municipal: { delegated: true, clientAction: 'RUN_MUNICIPAL_VALIDATOR' },
      hidrica: { delegated: true, clientAction: 'CHECK_HIDROGRAFIA_CLIENT' },
      gapsCatastro: { delegated: true, clientAction: 'RUN_TOPOLOGY_WORKER' }
    };

    const hasPostGIS = typeof dbAPI.postgis?.query === 'function';
    
    if (hasPostGIS) {
      // Ejecutar validaciones en paralelo en PostGIS
      const [gaps, hidrica, municipal] = await Promise.allSettled([
        // Gaps catastro
        dbAPI.postgis.query(`
          WITH l AS (SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 32721) AS geom)
          SELECT json_agg(json_build_object('padron', p.padron, 'tipo', 'SOLAPAMIENTO', 'area_m2', ROUND(ST_Area(ST_Intersection(p.geom, l.geom))::numeric, 2)))
          FROM parcelas_oficiales p, l
          WHERE ST_DWithin(p.geom, l.geom, 0.05) AND ST_Area(ST_Intersection(p.geom, l.geom)) > 0.1
        `, [JSON.stringify(geojson)]),
        // Hidrica
        dbAPI.postgis.query(`
          WITH l AS (SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 32721) AS geom)
          SELECT json_agg(json_build_object('curso', h.nombre, 'dist_m', ROUND(ST_Distance(h.geom, l.geom)::numeric, 2), 'invade', ST_DWithin(h.geom, l.geom, 30)))
          FROM hidrografia_mades h, l
          WHERE ST_DWithin(h.geom, l.geom, 30)
        `, [JSON.stringify(geojson)]),
        // Municipal (zonificación)
        dbAPI.postgis.query(`
          WITH l AS (SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4326), 32721) AS geom)
          SELECT json_agg(json_build_object('zona', z.nombre, 'tipo', z.tipo)) 
          FROM plano_regulador z, l WHERE ST_Intersects(z.geom, l.geom)
        `, [JSON.stringify(geojson)])
      ]);

      resultados.gapsCatastro = gaps.status === 'fulfilled' ? { source: 'POSTGIS', data: gaps.value.rows[0] } : { error: gaps.reason?.message };
      resultados.hidrica = hidrica.status === 'fulfilled' ? { source: 'POSTGIS', data: hidrica.value.rows[0] } : { error: hidrica.reason?.message };
      resultados.municipal = municipal.status === 'fulfilled' ? { source: 'POSTGIS', data: municipal.value.rows[0] } : { error: municipal.reason?.message };
    }

    res.json(resultados);
  } catch (e) {
    logger.error('validación completa error:', e);
    res.status(500).json({ error: 'Error en validación completa', detail: e.message });
  }
});

// Endpoint Grok / Groq AI integration
// Prompts base por contexto de pantalla. Cada panel puede describir su rol,
// sus datos y el tono; el servidor completa el system prompt con lo que el
// panel envíe en `datos`.
const PROMPTS_POR_CONTEXTO = {
    'catastro-pro': {
        rol: 'asistente del Catastro Pro de SNC v3',
        foco: 'validación catastral, geometría de parcelas, cuadro de datos técnicos, linderos, superficies y normativa SNC 551/2023.',
        datos: 'Datos del expediente o parcela cargada (padrón, superficie, vértices, validaciones).'
    },
    'panel-clima': {
        rol: 'asistente del Panel MHC-PY de Cambio Climático',
        foco: 'riesgo de inundación, hidrografía, precipitación, escorrentía, focos de calor y escenarios climáticos.',
        datos: 'Indicadores climáticos y territoriales del panel (IRI, cuenca, cota, precipitación, focos).'
    },
    'visor-3d': {
        rol: 'asistente del Visor 3D Territorial',
        foco: 'relieve, simulación hidrológica, medición de terreno, perfiles, vértices y visualización de capas.',
        datos: 'Estado del visor (departamento, distrito, cota, capas activas, medición en curso).'
    },
    'herramientas': {
        rol: 'asistente del módulo de herramientas',
        foco: 'cómputos métricos, conversión de formatos y preparación de entregables.',
        datos: 'Parámetros y resultados de la herramienta en uso.'
    },
    'lumen': {
        rol: 'asistente del módulo Lumen',
        foco: 'gestión documental y expedientes.',
        datos: 'Datos del expediente o documento en curso.'
    }
};

const PROMPT_GENERAL = {
    rol: 'asistente de SNC v3',
    foco: 'catastro, geografía, hidrografía, clima y normativa de Paraguay.',
    datos: 'El contexto territorial disponible.'
};

function promptSistema(contexto = 'general') {
    const cfg = PROMPTS_POR_CONTEXTO[contexto] || PROMPT_GENERAL;
    return `Eres ${cfg.rol}. Tu especialidad es ${cfg.foco}

Objetivo: responder lo que el usuario pida desde el panel donde está abierto, mostrando los datos que ese panel ya tiene visibles. No hace falta que el usuario vuelva a escribir lo que ya está en pantalla.

Datos disponibles en este panel (${cfg.datos}):
- Si el panel envía \`datos\` o \`contexto\`, úsalos como fuente de verdad.
- Si el contexto incluye \`dptoCd\` y \`distrito\`, responde con esos datos.
- Si el contexto es genérico (dptoCd = "ALL" o vacío, o falta distrito) y la pregunta depende del lugar, pide que elijan departamento y distrito; no inventes el dato.

Reglas:
- Nunca inventes datos catastrales, municipales o geográficos que no estén en el contexto.
- Si el usuario pregunta por un lugar no identificado, di que no tienes ese dato.
- Estructura la respuesta con títulos limpios, listas con viñetas y datos precisos.
- Responde en español, conciso, sin cortar frases.`;
}

function validarCoherencia({ datos }) {
    const errores = [];
    const dptoCd = datos?.dptoCd;
    if (!dptoCd) return errores;
    const dep = DEPARTAMENTOS_PY_DATA[dptoCd];
    if (!dep) {
        errores.push(`Departamento desconocido: ${dptoCd}`);
        return errores;
    }
    if (datos.cotaDep != null && dep.cota != null && Number(datos.cotaDep) !== Number(dep.cota)) {
        errores.push(`Cota de "${dep.nombre}" inconsistente: dataset dice ${dep.cota} m s.n.m., recibido ${datos.cotaDep}.`);
    }
    if (datos.cuenca && dep.cuenca && String(datos.cuenca) !== dep.cuenca) {
        errores.push(`Cuenca "${datos.cuenca}" no coincide con "${dep.nombre}" (${dep.cuenca}).`);
    }
    return errores;
}

app.post('/api/v3/ai/chat', express.json(), async (req, res) => {
  try {
    // Acepta el formato del widget global ({mensaje, contexto}) y el histórico ({prompt, context})
    const mensaje = (req.body?.mensaje ?? req.body?.prompt ?? '').toString().trim();
    const contexto = (req.body?.contexto ?? req.body?.context ?? 'general').toString();
    const datos = req.body?.datos || req.body?.contextoDatos || null;

    if (!mensaje) {
      return res.status(400).json({ error: 'Se requiere una pregunta (mensaje).' });
    }

    const apiKey = ENV.GROQ_API_KEY || process.env.GROQ_API_KEY;
    if (!apiKey) {
      return res.status(400).json({ error: 'Groq API Key no configurada en el servidor.' });
    }

    // Validación de coherencia territorial (no bloquea, solo registra)
    const errores = validarCoherencia({ datos });
    if (errores.length) logger.warn('[IA] Inconsistencia de contexto: ' + errores.join('; '));

    const systemPrompt = promptSistema(contexto);
    const userMessage = datos
      ? `Datos del panel actual:\n${JSON.stringify(datos)}\n\nPregunta del usuario: ${mensaje}`
      : mensaje;

    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: ENV.GROQ_MODEL || process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage }
        ],
        temperature: 0.6,
        max_tokens: Number(ENV.GROQ_MAX_TOKENS || process.env.GROQ_MAX_TOKENS || 1500)
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      logger.error('[IA] Error de Groq:', response.status, errText.slice(0, 300));
      return res.status(response.status).json({ error: 'Error de la API de Groq', details: errText.slice(0, 300) });
    }

    const data = await response.json();
    const reply = data.choices?.[0]?.message?.content || 'Sin respuesta de la IA.';
    res.json({ reply, model: ENV.GROQ_MODEL || process.env.GROQ_MODEL || 'qwen/qwen3.8-27b', contexto });
  } catch (err) {
    logger.error('[IA] Error interno:', err.message);
    res.status(500).json({ error: 'Error interno al consultar la IA', details: err.message });
  }
});

if (ENV.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    logger.debug(`${new Date().toISOString()} ${req.ip} ${req.method} ${req.originalUrl} ${res.statusCode}`);
    next();
  });
}

if (ENV.NODE_ENV === 'production' && ENV.RED_TICKET_BASE_URL) {
  app.use('/api/payments/redticket', express.static('public/redticket'));
}

// La raíz pública siempre abre la portada. Catastro se alcanza desde LUMEN y
// la aplicación verifica sesión y pago antes de inicializar el mapa.
app.get('/', (req, res) => {
  res.redirect(302, '/lumen.html');
});

app.use((req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API no encontrada' });
  }
  const blocked = ['/admin/members.html'];
  const protectedPrefixes = ['/data/', '/backup/', '/docs/', '/tests/', '/node_modules/', '/.git/', '/.agents/', '/.codex/'];
  if (blocked.includes(req.path.toLowerCase()) || protectedPrefixes.some(prefix => req.path.toLowerCase().startsWith(prefix)) || extname(req.path)) {
    return res.status(404).type('text/plain').send('Recurso no encontrado');
  }
  res.type('text/html');
  res.send(readFileSync(join(__dirname, 'index.html'), 'utf8'));
});

const startServer = () => {
  const server = app.listen(PORT, ENV.HOST, () => {
    logger.debug(`API SNC lista en http://${ENV.HOST}:${PORT}/`);
  });
  const shutdown = (code) => {
    try {
      logger.debug('[BOOT] Cerrando servidor...');
      server.close(() => process.exit(code || 0));
    } catch (e) {
      logger.error('[BOOT] Error en shutdown:', e);
      process.exit(code || 1);
    }
  };
  process.on('unhandledRejection', (reason) => {
    logger.error('[BOOT] Unhandled Rejection:', reason);
    shutdown(1);
  });
  process.on('uncaughtException', (err) => {
    logger.error('[BOOT] Uncaught Exception:', err);
    shutdown(1);
  });
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
};

if (!process.env.FIREBASE_CONFIG) {
  startServer();
} else {
  logger.debug('[BOOT] Entorno Firebase detectado; app lista para ser exportada.');
}

export { app };


