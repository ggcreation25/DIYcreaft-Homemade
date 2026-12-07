/**
 * GG Creation — Backend Auth & Static Server
 * Provides strictly separated User and Admin authentication endpoints,
 * HMAC-SHA256 signed role-scoped tokens, server-side credential validation,
 * and static file serving for the GG Creation web app.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

// ── Load .env if present ──
function loadEnvFile() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}
loadEnvFile();

const PORT = parseInt(process.env.PORT || '3000', 10);
const TOKEN_TTL_SECONDS = parseInt(process.env.TOKEN_TTL_SECONDS || '43200', 10); // 12 hours
const BASE_SECRET = process.env.TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
// Separate signing secrets per role so a token from one flow can never verify as the other
const USER_TOKEN_SECRET = crypto.createHmac('sha256', BASE_SECRET).update('role:user').digest();
const ADMIN_TOKEN_SECRET = crypto.createHmac('sha256', BASE_SECRET).update('role:admin').digest();

// Server-side Admin configuration (never exposed to frontend)
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'ggokuljourney2@gmail.com').toLowerCase().trim();
const ADMIN_SALT = crypto.createHash('sha256').update(BASE_SECRET + ':admin-salt').digest('hex').slice(0, 32);
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH ||
  hashPassword(process.env.ADMIN_PASSWORD || 'gopigokul', ADMIN_SALT);

// Revoked token JTIs (cleared on restart; handles explicit logout before expiry)
const revokedUserTokens = new Set();
const revokedAdminTokens = new Set();

// ── Password Hashing Helpers ──
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!password || !storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

// ── Token Helpers (HMAC-SHA256 signed JWT-like tokens) ──
function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const pad = 4 - (str.length % 4 || 4);
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad === 4 ? 0 : pad);
  return Buffer.from(b64, 'base64').toString('utf8');
}

function signToken(payload, role) {
  const secret = role === 'admin' ? ADMIN_TOKEN_SECRET : USER_TOKEN_SECRET;
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT', role }));
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    role,
    jti: crypto.randomBytes(12).toString('hex'),
    iat: nowSec,
    exp: nowSec + TOKEN_TTL_SECONDS
  };
  const body = base64UrlEncode(JSON.stringify(fullPayload));
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

function verifyToken(token, expectedRole) {
  if (!token || typeof token !== 'string') return { valid: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false, reason: 'malformed' };

  const [headerB64, bodyB64, sigB64] = parts;
  const secret = expectedRole === 'admin' ? ADMIN_TOKEN_SECRET : USER_TOKEN_SECRET;
  const expectedSig = base64UrlEncode(
    crypto.createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest()
  );

  const sigBuf = Buffer.from(sigB64);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  try {
    const payload = JSON.parse(base64UrlDecode(bodyB64));
    if (payload.role !== expectedRole) {
      return { valid: false, reason: 'role_mismatch' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || nowSec >= payload.exp) {
      return { valid: false, reason: 'expired' };
    }
    const revokedSet = expectedRole === 'admin' ? revokedAdminTokens : revokedUserTokens;
    if (payload.jti && revokedSet.has(payload.jti)) {
      return { valid: false, reason: 'revoked' };
    }
    return { valid: true, payload };
  } catch (e) {
    return { valid: false, reason: 'parse_error' };
  }
}

// ── User Store (Local JSON persistence for normal users) ──
function ensureUserStore() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(USERS_FILE)) {
    const defaultUser = {
      uid: 'user-demo-001',
      name: 'Demo Maker',
      email: 'maker@ggcreation.com',
      phone: '+91 9876543210',
      passwordHash: hashPassword('Maker@123'),
      avatar: 'assets/images/avatar.jpg',
      role: 'user',
      handle: '@demomaker',
      bio: 'DIY Maker & Community Member at GG Creation',
      joinDate: 'Nov 2026',
      createdAt: new Date().toISOString()
    };
    fs.writeFileSync(USERS_FILE, JSON.stringify([defaultUser], null, 2), 'utf8');
  }
}
ensureUserStore();

function readUsers() {
  try {
    return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  } catch (e) {
    return [];
  }
}

function writeUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

function sanitizeUser(u) {
  return {
    uid: u.uid,
    name: u.name,
    email: u.email,
    phone: u.phone || '',
    avatar: u.avatar || 'assets/images/avatar.jpg',
    role: 'user',
    handle: u.handle || '',
    bio: u.bio || '',
    joinDate: u.joinDate || 'Nov 2026'
  };
}

// ── HTTP Helpers ──
function parseCookies(req) {
  const cookies = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    cookies[k] = v;
  }
  return cookies;
}

function extractToken(req, role) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req);
  return role === 'admin' ? cookies.admin_token : cookies.user_token;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1e6) {
        req.destroy();
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...extraHeaders
  });
  res.end(body);
}

function buildCookie(name, value, maxAgeSeconds) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8'
};

function serveFile(res, filePath, noStore = false) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'
    };
    if (noStore || ext === '.html') {
      headers['Cache-Control'] = 'no-store';
    }
    res.writeHead(200, headers);
    res.end(content);
  });
}

// ── Request Router ──
const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(reqUrl.pathname);
  console.log(`[${new Date().toISOString()}] ${req.method} ${pathname}`);

  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end();
    return;
  }

  try {
    // =================================================================
    // USER AUTH API ENDPOINTS (/api/user/*)
    // =================================================================
    if (pathname === '/api/user/signup' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone || '').trim();
      const password = String(body.password || '');

      if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { error: 'Please provide a valid name and email address.' });
      }
      if (password.length < 6) {
        return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
      }
      if (email === ADMIN_EMAIL) {
        return sendJson(res, 403, { error: 'This email is reserved and cannot be registered as a user account.' });
      }

      const users = readUsers();
      if (users.some(u => u.email.toLowerCase() === email)) {
        return sendJson(res, 409, { error: 'An account with this email already exists. Please sign in.' });
      }

      const newUser = {
        uid: 'user-' + crypto.randomUUID(),
        name,
        email,
        phone,
        passwordHash: hashPassword(password),
        avatar: 'assets/images/avatar.jpg',
        role: 'user',
        handle: '@' + name.toLowerCase().replace(/[^a-z0-9]/g, ''),
        bio: 'Customer & DIY Maker at GG Creation',
        joinDate: new Date().toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
        createdAt: new Date().toISOString()
      };
      users.push(newUser);
      writeUsers(users);

      const safeUser = sanitizeUser(newUser);
      const token = signToken({ sub: safeUser.uid, email: safeUser.email, name: safeUser.name }, 'user');
      return sendJson(
        res,
        201,
        { token, user: safeUser },
        { 'Set-Cookie': buildCookie('user_token', token, TOKEN_TTL_SECONDS) }
      );
    }

    if (pathname === '/api/user/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '').trim();

      if (!email || !password) {
        return sendJson(res, 400, { error: 'Email and password are required.' });
      }

      const users = readUsers();
      const user = users.find(u => u.email.toLowerCase() === email && u.role === 'user');
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return sendJson(res, 401, { error: 'Invalid user email or password.' });
      }

      const safeUser = sanitizeUser(user);
      const token = signToken({ sub: safeUser.uid, email: safeUser.email, name: safeUser.name }, 'user');
      return sendJson(
        res,
        200,
        { token, user: safeUser },
        { 'Set-Cookie': buildCookie('user_token', token, TOKEN_TTL_SECONDS) }
      );
    }

    if (pathname === '/api/user/verify' && req.method === 'GET') {
      const token = extractToken(req, 'user');
      const result = verifyToken(token, 'user');
      if (!result.valid) {
        return sendJson(res, 401, { authenticated: false, reason: result.reason });
      }
      const users = readUsers();
      const user = users.find(u => u.uid === result.payload.sub);
      const safeUser = user
        ? sanitizeUser(user)
        : { uid: result.payload.sub, email: result.payload.email, name: result.payload.name, role: 'user' };
      return sendJson(res, 200, { authenticated: true, role: 'user', user: safeUser, exp: result.payload.exp });
    }

    if (pathname === '/api/user/logout' && req.method === 'POST') {
      const token = extractToken(req, 'user');
      const result = verifyToken(token, 'user');
      if (result.valid && result.payload.jti) {
        revokedUserTokens.add(result.payload.jti);
      }
      return sendJson(
        res,
        200,
        { loggedOut: true, role: 'user' },
        { 'Set-Cookie': buildCookie('user_token', '', 0) }
      );
    }

    // =================================================================
    // ADMIN AUTH API ENDPOINTS (/api/admin/*)
    // =================================================================
    if (pathname === '/api/admin/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!email || !password) {
        return sendJson(res, 400, { error: 'Admin email and password are required.' });
      }

      // Constant-time-safe check: validate both email and password server-side
      const emailMatch = email === ADMIN_EMAIL;
      const pwMatch = verifyPassword(password, ADMIN_PASSWORD_HASH);
      if (!emailMatch || !pwMatch) {
        return sendJson(res, 401, { error: 'Invalid administrator credentials.' });
      }

      const adminUser = {
        uid: 'admin-super-001',
        name: 'GG Super Admin',
        email: ADMIN_EMAIL,
        role: 'admin'
      };
      const token = signToken({ sub: adminUser.uid, email: adminUser.email, name: adminUser.name }, 'admin');
      return sendJson(
        res,
        200,
        { token, admin: adminUser },
        { 'Set-Cookie': buildCookie('admin_token', token, TOKEN_TTL_SECONDS) }
      );
    }

    if (pathname === '/api/admin/verify' && req.method === 'GET') {
      const token = extractToken(req, 'admin');
      const result = verifyToken(token, 'admin');
      if (!result.valid) {
        return sendJson(res, 401, { authenticated: false, reason: result.reason });
      }
      return sendJson(res, 200, {
        authenticated: true,
        role: 'admin',
        admin: {
          uid: result.payload.sub,
          email: result.payload.email,
          name: result.payload.name,
          role: 'admin'
        },
        exp: result.payload.exp
      });
    }

    if (pathname === '/api/admin/logout' && req.method === 'POST') {
      const token = extractToken(req, 'admin');
      const result = verifyToken(token, 'admin');
      if (result.valid && result.payload.jti) {
        revokedAdminTokens.add(result.payload.jti);
      }
      return sendJson(
        res,
        200,
        { loggedOut: true, role: 'admin' },
        { 'Set-Cookie': buildCookie('admin_token', '', 0) }
      );
    }

    // Protected Admin Data API (never accessible with a userToken)
    if (pathname === '/api/admin/customers' && req.method === 'GET') {
      const token = extractToken(req, 'admin');
      const result = verifyToken(token, 'admin');
      if (!result.valid) {
        return sendJson(res, 403, { error: 'Forbidden: Valid admin session required.' });
      }
      const customers = readUsers().map(sanitizeUser);
      return sendJson(res, 200, { customers });
    }

    // =================================================================
    // STATIC ROUTES & PAGE ACCESS CONTROL
    // =================================================================
    // Block access to server internals & data files
    if (
      pathname === '/server.js' ||
      pathname === '/.env' ||
      pathname.startsWith('/data/') ||
      pathname.startsWith('/.vscode/') ||
      pathname.startsWith('/.git')
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }

    // Root "/" -> serve index.html directly (no user login gate)
    if (pathname === '/') {
      return serveFile(res, path.join(ROOT_DIR, 'index.html'), true);
    }

    // Clean URL rewrites matching firebase.json
    let targetPath = pathname;
    if (targetPath === '/login' || targetPath === '/login/') {
      targetPath = '/login.html';
    } else if (targetPath === '/stats') {
      targetPath = '/stats.html';
    } else if (targetPath === '/admin') {
      targetPath = '/admin.html';
    }

    const safeRel = path.normalize(targetPath).replace(/^(\.\.[/\\])+/, '');
    let fullPath = path.join(ROOT_DIR, safeRel);

    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isDirectory()) {
      fullPath = path.join(fullPath, 'index.html');
    } else if (!fs.existsSync(fullPath) && !path.extname(fullPath) && fs.existsSync(fullPath + '.html')) {
      fullPath = fullPath + '.html';
    }

    if (!fullPath.startsWith(ROOT_DIR) || !fs.existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    return serveFile(res, fullPath);
  } catch (err) {
    console.error('Server error:', err);
    return sendJson(res, 500, { error: 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`GG Creation server running at http://localhost:${PORT}`);
});
