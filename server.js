const express = require('express');
const http = require('http');
const httpProxy = require('http-proxy');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = process.env.DATA_DIR || '/data';
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();
const IDLE_TIMEOUT_MS = parseInt(process.env.IDLE_TIMEOUT_MINUTES || '10', 10) * 60 * 1000;

const CONFIG_FILE = path.join(DATA_DIR, 'routers.json');
const SECRET_FILE = path.join(DATA_DIR, '.secret');
const DISPLAY = ':99';
const VNC_PORT = 5901;
const WEBSOCKIFY_PORT = 6080;

fs.mkdirSync(DATA_DIR, { recursive: true });

// --- Criptografia & Sessão ---
function getMasterKey() {
  if (fs.existsSync(SECRET_FILE)) {
    return Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, key.toString('hex'), { mode: 0o600 });
  return key;
}

const MASTER_KEY = getMasterKey();

function encrypt(text) {
  if (!text) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', MASTER_KEY, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decrypt(payload) {
  if (!payload) return '';
  const [ivHex, tagHex, encHex] = payload.split(':');
  if (!ivHex || !tagHex || !encHex) return '';
  const decipher = crypto.createDecipheriv('aes-256-gcm', MASTER_KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return cookies;
}

function createAuthToken() {
  const exp = Date.now() + 7 * 24 * 60 * 60 * 1000;
  const sig = crypto.createHmac('sha256', MASTER_KEY).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}

function isAuthenticated(req) {
  if (!APP_PASSWORD) return true;
  const token = parseCookies(req).rd_auth;
  if (!token || !token.includes('.')) return false;
  const [expStr, sig] = token.split('.');
  if (Date.now() > Number(expStr)) return false;
  const expected = crypto.createHmac('sha256', MASTER_KEY).update(expStr).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

// --- Persistência de Routers ---
function loadRouters() {
  if (!fs.existsSync(CONFIG_FILE)) return [];
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveRouters(routers) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(routers, null, 2), { mode: 0o600 });
}

function sanitizeRouter(r) {
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    username: r.username || '',
    hasPassword: Boolean(r.passwordEncrypted),
    ignoreHttpsErrors: r.ignoreHttpsErrors !== false,
    autoLogin: r.autoLogin !== false,
    customSelectors: r.customSelectors || { user: '', pass: '', submit: '' }
  };
}

// --- Stack Gráfica (Xvnc + Openbox + Websockify) ---
const childProcesses = [];

function startDisplayStack() {
  // Limpar locks antigos em caso de reinício forçado
  try { fs.unlinkSync('/tmp/.X99-lock'); } catch {}
  try { fs.unlinkSync('/tmp/.X11-unix/X99'); } catch {}

  const xvnc = spawn('/usr/bin/Xvnc', [
    DISPLAY,
    '-geometry', '1280x800',
    '-depth', '24',
    '-rfbport', String(VNC_PORT),
    '-localhost',
    '-SecurityTypes', 'None',
    '-AlwaysShared',
    '-AcceptSetDesktopSize'
  ], { stdio: 'inherit' });
  childProcesses.push(xvnc);

  setTimeout(() => {
    const ob = spawn('/usr/bin/openbox', ['--config-file', '/app/openbox-rc.xml'], {
      env: { ...process.env, DISPLAY },
      stdio: 'inherit'
    });
    childProcesses.push(ob);

    const ws = spawn('/usr/bin/websockify', [`127.0.0.1:${WEBSOCKIFY_PORT}`, `127.0.0.1:${VNC_PORT}`], {
      stdio: 'inherit'
    });
    childProcesses.push(ws);
  }, 800);
}

// --- Gestão do Browser (Playwright On-Demand) ---
let browser = null;
let context = null;
let activePage = null;
let activeRouterId = null;
let browserStatus = 'idle'; // idle | starting | authenticating | connected | error
let statusMessage = 'Browser em espera (poupança de RAM)';
let lastActivity = Date.now();

function touchActivity() {
  lastActivity = Date.now();
}

async function closeBrowser() {
  try {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  } finally {
    browser = null;
    context = null;
    activePage = null;
    activeRouterId = null;
    browserStatus = 'idle';
    statusMessage = 'Browser desligado por inatividade';
  }
}

setInterval(() => {
  if (browser && Date.now() - lastActivity > IDLE_TIMEOUT_MS) {
    console.log('[RouterDeck] A encerrar Chromium por inatividade...');
    closeBrowser();
  }
}, 60 * 1000);

async function ensureBrowser() {
  if (browser && browser.isConnected()) return browser;
  browserStatus = 'starting';
  statusMessage = 'A iniciar browser...';
  browser = await chromium.launch({
    headless: false,
    env: { ...process.env, DISPLAY },
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-infobars',
      '--no-first-run',
      '--no-default-browser-check',
      '--start-maximized',
      '--kiosk'
    ]
  });
  browser.on('disconnected', () => {
    browser = null;
    context = null;
    activePage = null;
    browserStatus = 'idle';
  });
  return browser;
}

// --- Motor Universal de Auto-Login ---
async function performAutoLogin(page, router, plainPassword) {
  if (!router.autoLogin) return { attempted: false, reason: 'disabled' };
  if (!router.username && !plainPassword) return { attempted: false, reason: 'no_credentials' };

  const custom = router.customSelectors || {};
  const frames = [page.mainFrame(), ...page.frames().filter(f => f !== page.mainFrame())];

  // Pequena espera para SPAs (MEO FiberGateway, ASUS, etc.) renderizarem inputs
  await page.waitForTimeout(1200);

  for (const frame of frames) {
    try {
      // Estratégia A: Seletores personalizados
      if (custom.pass) {
        const passLoc = frame.locator(custom.pass).first();
        if (await passLoc.isVisible({ timeout: 2500 }).catch(() => false)) {
          if (custom.user && router.username) {
            const userLoc = frame.locator(custom.user).first();
            if (await userLoc.isVisible().catch(() => false)) {
              await userLoc.fill(router.username);
            }
          }
          if (plainPassword) await passLoc.fill(plainPassword);
          if (custom.submit) {
            await frame.locator(custom.submit).first().click();
          } else {
            await passLoc.press('Enter');
          }
          return { attempted: true, strategy: 'custom' };
        }
      }

      // Estratégia B: Deteção Heurística Universal
      const passLoc = frame.locator('input[type="password"]:visible').first();
      const hasPass = await passLoc.isVisible({ timeout: 2000 }).catch(() => false);
      if (!hasPass) continue;

      // Tentar encontrar campo de utilizador visível no mesmo formulário/página
      if (router.username) {
        const userCandidates = [
          'input[type="text"]:visible',
          'input[type="email"]:visible',
          'input:not([type]):visible'
        ];
        let filledUser = false;

        // Priorizar atributos típicos de username
        const prioritySelector = [
          'input[name*="user" i]:visible',
          'input[id*="user" i]:visible',
          'input[name*="login" i]:visible',
          'input[id*="login" i]:visible',
          'input[name*="admin" i]:visible',
          'input[name*="name" i]:visible',
          'input[placeholder*="user" i]:visible',
          'input[placeholder*="utilizador" i]:visible'
        ].join(', ');

        const priorityLoc = frame.locator(prioritySelector).first();
        if (await priorityLoc.isVisible().catch(() => false)) {
          await priorityLoc.fill(router.username);
          filledUser = true;
        }

        if (!filledUser) {
          // Fallback: primeiro input de texto visível dentro do mesmo form ou antes da password
          const fallbackLoc = frame.locator(userCandidates.join(', ')).first();
          if (await fallbackLoc.isVisible().catch(() => false)) {
            await fallbackLoc.fill(router.username);
          }
        }
      }

      if (plainPassword) {
        await passLoc.fill(plainPassword);
      }

      // Procurar botão de submissão visível
      const submitSelectors = [
        'button[type="submit"]:visible',
        'input[type="submit"]:visible',
        'button:has-text("Entrar"):visible',
        'button:has-text("Login"):visible',
        'button:has-text("Sign In"):visible',
        'button:has-text("Log In"):visible',
        'button:has-text("Iniciar"):visible',
        'input[type="button"][value*="Login" i]:visible',
        'input[type="button"][value*="Entrar" i]:visible',
        'a[role="button"]:has-text("Login"):visible',
        '[id*="login" i][type="button"]:visible',
        '[id*="submit" i]:visible'
      ];

      let clicked = false;
      for (const sel of submitSelectors) {
        const btn = frame.locator(sel).first();
        if (await btn.isVisible().catch(() => false)) {
          await btn.click({ timeout: 2000 }).catch(() => {});
          clicked = true;
          break;
        }
      }

      if (!clicked) {
        await passLoc.press('Enter');
      }

      return { attempted: true, strategy: 'heuristic' };
    } catch {
      // Tentar próximo frame
    }
  }

  return { attempted: false, reason: 'form_not_found' };
}

async function connectToRouter(routerId) {
  touchActivity();
  const routers = loadRouters();
  const router = routers.find(r => r.id === routerId);
  if (!router) throw new Error('Router não encontrado');

  const plainPassword = decrypt(router.passwordEncrypted);

  await ensureBrowser();

  if (context) {
    await context.close().catch(() => {});
    context = null;
    activePage = null;
  }

  activeRouterId = router.id;
  browserStatus = 'authenticating';
  statusMessage = `A ligar a ${router.name}...`;

  const contextOptions = {
    viewport: null,
    ignoreHTTPSErrors: router.ignoreHttpsErrors !== false
  };

  if (router.username || plainPassword) {
    contextOptions.httpCredentials = {
      username: router.username || '',
      password: plainPassword || ''
    };
  }

  context = await browser.newContext(contextOptions);
  activePage = await context.newPage();

  try {
    await activePage.goto(router.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const loginRes = await performAutoLogin(activePage, router, plainPassword);
    browserStatus = 'connected';
    statusMessage = loginRes.attempted
      ? `Ligado a ${router.name} (auto-login aplicado)`
      : `Ligado a ${router.name}`;
  } catch (err) {
    browserStatus = 'error';
    statusMessage = `Erro ao abrir ${router.url}: ${err.message}`;
    throw err;
  }
}

// --- Servidor Web & Proxy WebSocket ---
const app = express();
app.use(express.json());

const wsProxy = httpProxy.createProxyServer({
  target: `http://127.0.0.1:${WEBSOCKIFY_PORT}`,
  ws: true
});
wsProxy.on('error', (err) => console.error('[WS Proxy Error]', err.message));

// Endpoints de Autenticação (ZimaOS / acesso exposto)
app.get('/api/auth/status', (req, res) => {
  res.json({
    authRequired: Boolean(APP_PASSWORD),
    authenticated: isAuthenticated(req)
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!APP_PASSWORD) return res.json({ ok: true });
  const input = String(req.body?.password || '');
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Password incorreta' });
  }
  res.setHeader('Set-Cookie', `rd_auth=${encodeURIComponent(createAuthToken())}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`);
  res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'rd_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

// Middleware de proteção para APIs e noVNC
function requireAuth(req, res, next) {
  if (isAuthenticated(req)) return next();
  return res.status(401).json({ error: 'Não autenticado' });
}

app.use('/novnc', requireAuth, express.static('/usr/share/novnc'));
app.get('/vnc-frame.html', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'vnc-frame.html'));
});

// Ficheiros públicos da interface (login screen gerida pelo frontend)
app.use(express.static(path.join(__dirname, 'public')));

// API: Estado & Heartbeat
app.get('/api/status', requireAuth, (req, res) => {
  res.json({
    status: browserStatus,
    message: statusMessage,
    activeRouterId,
    currentUrl: activePage ? activePage.url() : null
  });
});

app.post('/api/heartbeat', requireAuth, (req, res) => {
  touchActivity();
  res.json({ ok: true });
});

// API: CRUD de Routers
app.get('/api/routers', requireAuth, (req, res) => {
  res.json(loadRouters().map(sanitizeRouter));
});

app.post('/api/routers', requireAuth, (req, res) => {
  const { name, url, username, password, ignoreHttpsErrors, autoLogin, customSelectors } = req.body || {};
  if (!name || !url) return res.status(400).json({ error: 'Nome e Endereço (URL/IP) são obrigatórios' });

  const normalizedUrl = /^https?:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;
  const routers = loadRouters();
  const newRouter = {
    id: crypto.randomUUID(),
    name: name.trim(),
    url: normalizedUrl,
    username: (username || '').trim(),
    passwordEncrypted: password ? encrypt(password) : '',
    ignoreHttpsErrors: ignoreHttpsErrors !== false,
    autoLogin: autoLogin !== false,
    customSelectors: {
      user: customSelectors?.user?.trim() || '',
      pass: customSelectors?.pass?.trim() || '',
      submit: customSelectors?.submit?.trim() || ''
    }
  };
  routers.push(newRouter);
  saveRouters(routers);
  res.status(201).json(sanitizeRouter(newRouter));
});

app.put('/api/routers/:id', requireAuth, (req, res) => {
  const routers = loadRouters();
  const idx = routers.findIndex(r => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Router não encontrado' });

  const { name, url, username, password, clearPassword, ignoreHttpsErrors, autoLogin, customSelectors } = req.body || {};
  if (!name || !url) return res.status(400).json({ error: 'Nome e Endereço são obrigatórios' });

  const normalizedUrl = /^https?:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;
  const existing = routers[idx];

  routers[idx] = {
    ...existing,
    name: name.trim(),
    url: normalizedUrl,
    username: (username || '').trim(),
    passwordEncrypted: clearPassword ? '' : (password ? encrypt(password) : existing.passwordEncrypted),
    ignoreHttpsErrors: ignoreHttpsErrors !== false,
    autoLogin: autoLogin !== false,
    customSelectors: {
      user: customSelectors?.user?.trim() || '',
      pass: customSelectors?.pass?.trim() || '',
      submit: customSelectors?.submit?.trim() || ''
    }
  };
  saveRouters(routers);
  res.json(sanitizeRouter(routers[idx]));
});

app.delete('/api/routers/:id', requireAuth, async (req, res) => {
  const routers = loadRouters();
  const filtered = routers.filter(r => r.id !== req.params.id);
  saveRouters(filtered);
  if (activeRouterId === req.params.id) {
    await closeBrowser();
  }
  res.json({ ok: true });
});

// API: Controlo do Browser
app.post('/api/connect/:id', requireAuth, async (req, res) => {
  try {
    await connectToRouter(req.params.id);
    res.json({ ok: true, status: browserStatus, message: statusMessage });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/reload', requireAuth, async (req, res) => {
  touchActivity();
  if (!activePage) return res.status(400).json({ error: 'Nenhum router ativo' });
  await activePage.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  res.json({ ok: true });
});

app.post('/api/back', requireAuth, async (req, res) => {
  touchActivity();
  if (!activePage) return res.status(400).json({ error: 'Nenhum router ativo' });
  await activePage.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
  res.json({ ok: true });
});

app.post('/api/autologin', requireAuth, async (req, res) => {
  touchActivity();
  if (!activePage || !activeRouterId) return res.status(400).json({ error: 'Nenhum router ativo' });
  const router = loadRouters().find(r => r.id === activeRouterId);
  if (!router) return res.status(404).json({ error: 'Router não encontrado' });
  const result = await performAutoLogin(activePage, router, decrypt(router.passwordEncrypted));
  res.json({ ok: true, result });
});

app.post('/api/disconnect', requireAuth, async (req, res) => {
  await closeBrowser();
  res.json({ ok: true });
});

const server = http.createServer(app);

server.on('upgrade', (req, socket, head) => {
  if (req.url.startsWith('/websockify')) {
    if (!isAuthenticated(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    touchActivity();
    wsProxy.ws(req, socket, head);
  } else {
    socket.destroy();
  }
});

startDisplayStack();
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[RouterDeck] Servidor ativo na porta ${PORT}`);
});

async function shutdown() {
  await closeBrowser();
  for (const proc of childProcesses) {
    try { proc.kill('SIGTERM'); } catch {}
  }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);