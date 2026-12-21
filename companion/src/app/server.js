// Local web server for the app window. Listens on 127.0.0.1 only.
// Protection against other websites poking at it:
//  - the Host header must be our own address (blocks DNS rebinding);
//  - every POST needs the X-Forever-AI-Companion header, which a cross-site
//    page can only send after a CORS preflight that we never approve.
import http from 'node:http';
import { appIconPng, uiHtml } from '../assets.js';
import { APP_ID, LEGACY_NAME } from '../config.js';
import { BASE_PORT as IDENTITY_BASE_PORT, DEV_APP_ID, EDITION, LEGACY_MIGRATION_ENABLED } from '../identity.js';
import defaultCatalog from '../models/catalog.js';
import { isPackaged } from './system.js';

export const BASE_PORT = IDENTITY_BASE_PORT;
export const PORT_RANGE = 10;
export const pingAppId = (packaged = isPackaged()) => (packaged ? APP_ID : DEV_APP_ID);
const HEADER = 'x-forever-ai-companion';
// Copies from before the rename answer /api/ping with the previous name and
// expect the previous header: still recognized, to close them when updating.
const LEGACY_HEADER = `x-${LEGACY_NAME.toLowerCase()}`;

export function createServer(controller, {
  appId = pingAppId(), onQuit = () => {}, onWindowClosed = () => {}, onShowWindow = () => {}, closeDelayMs = 1000, log = () => {}, catalog = defaultCatalog,
} = {}) {
  // Open windows: each one has an id and asks for the status every 2 s.
  // When one closes, the app is "closed" unless another window was active in
  // the last moments or a new one appears right away (a reload).
  const pages = new Map(); // id -> last time seen
  const ALIVE_MS = 2600;
  const html = uiHtml();
  const icon = appIconPng();
  const actions = {
    'detect-wow': () => controller.detectWow(),
    'pick-wow': () => controller.pickWow(),
    'install-addon': () => controller.installAddon(),
    'set-ai': (body) => controller.setAI(body),
    'dismiss-model-notice': () => controller.dismissModelNotice(),
    'test-ai': () => controller.testAI(),
    autostart: (body) => controller.setAutostart(body),
    'claude-status': () => controller.claudeStatus(),
    'claude-acp-install': () => controller.claudeAcpInstall(),
    'voice-status': () => controller.voiceStatus(),
    'voice-install': () => controller.installVoice(),
    'voice-uninstall': () => controller.uninstallVoice(),
    'screen-settings': () => controller.openScreenSettings(),
    'claude-install': () => controller.claudeInstall(),
    'claude-login': () => controller.claudeLogin(),
    'codex-status': () => controller.codexStatus(),
    'codex-install': () => controller.codexInstall(),
    'codex-login': () => controller.codexLogin(),
    'codex-pick': () => controller.codexPick(),
    'codex-search': () => controller.codexSearch(),
    'antigravity-status': () => controller.antigravityStatus(),
    'antigravity-profile': (body) => controller.setAntigravityProfile(body),
    'antigravity-install': () => controller.antigravityInstall(),
    'antigravity-login': (body) => controller.antigravityLogin(body),
    'antigravity-login-code': (body) => controller.antigravityLoginCode(body),
    'antigravity-login-cancel': () => controller.antigravityLoginCancel(),
    'guide-check': () => controller.checkGuide(),
    'update-check': () => controller.checkUpdate(),
    'update-install': () => controller.installUpdate(),
    knowledge: () => controller.openKnowledge(),
    'memory-list': (body) => controller.listMemory(body || {}),
    'memory-upsert': (body) => controller.upsertMemory(body || {}),
    'memory-remove': (body) => controller.removeMemory(body || {}),
    'memory-clear': (body) => controller.clearMemory(body || {}),
    'usage-open': () => controller.openUsageDir(),
    'usage-clear': () => controller.clearUsage(),
    'close-action': (body) => controller.setCloseAction(body),
    'web-search': (body) => controller.setWebSearch(body),
    'window-closed': (body) => {
      const closedAt = Date.now();
      pages.delete(String(body?.page || ''));
      setTimeout(() => {
        for (const [id, seen] of pages) {
          if (seen > closedAt - ALIVE_MS) return; // another window, or the reloaded page
          pages.delete(id);
        }
        onWindowClosed();
      }, closeDelayMs);
      return {};
    },
    quit: () => { setTimeout(onQuit, 200); return {}; },
    // Another copy was opened (macOS): this one shows its window instead.
    'show-window': () => { onShowWindow(); return {}; },
    uninstall: async () => { await controller.uninstall(); setTimeout(onQuit, 300); return {}; },
  };

  const server = http.createServer(async (req, res) => {
    const port = server.address()?.port;
    const host = String(req.headers.host || '');
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403).end();
      return;
    }
    const send = (code, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
    };
    try {
      const url = new URL(req.url, `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/') return send(200, html, 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/icon.png') return send(200, icon, 'image/png');
      if (req.method === 'GET' && url.pathname === '/api/ping') {
        return send(200, { app: appId, edition: EDITION, packaged: appId === APP_ID });
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        pages.set(url.searchParams.get('page') || 'unknown', Date.now());
        return send(200, await controller.status());
      }
      if (req.method === 'GET' && url.pathname === '/api/models') {
        return send(200, catalog.list(url.searchParams.get('preset') || '', { background: true }));
      }
      if (req.method === 'POST' && url.pathname === '/api/models/refresh') {
        if (req.headers[HEADER] !== '1' && req.headers[LEGACY_HEADER] !== '1') return send(403, { error: 'forbidden' });
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 100000) throw new Error('Request too large');
        }
        const body = raw ? JSON.parse(raw) : {};
        const preset = String(body?.preset || '');
        const apiKey = preset === 'gemini' && typeof body?.apiKey === 'string' && body.apiKey.trim()
          ? body.apiKey.trim()
          : null;
        const opts = apiKey && typeof controller?.modelDiscoveryContext === 'function'
          ? { contextOverride: controller.modelDiscoveryContext('gemini', { apiKey }) }
          : undefined;
        return send(200, await catalog.refresh(preset, opts));
      }
      if (req.method === 'GET' && url.pathname === '/api/memory') {
        return send(200, await controller.listMemory({
          scope: url.searchParams.get('scope') || 'all',
          charKey: url.searchParams.get('charKey') || null,
        }));
      }
      if (req.method === 'GET' && url.pathname === '/api/usage') {
        return send(200, await controller.getUsage({
          range: url.searchParams.get('range') || '7d',
          kind: url.searchParams.get('kind') || 'all',
        }));
      }

      const m = url.pathname.match(/^\/api\/([a-z-]+)$/);
      if (req.method === 'POST' && m && actions[m[1]]) {
        // (An app window left open from before the rename sends the old header.)
        if (req.headers[HEADER] !== '1' && req.headers[LEGACY_HEADER] !== '1') return send(403, { error: 'forbidden' });
        let raw = '';
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 100000) throw new Error('Request too large');
        }
        const body = raw ? JSON.parse(raw) : {};
        return send(200, await actions[m[1]](body));
      }
      send(404, { error: 'not found' });
    } catch (e) {
      const msg = e instanceof SyntaxError ? 'Invalid JSON' : e.message;
      log(`Error in ${req.url}: ${msg}`);
      send(400, { error: msg });
    }
  });
  return server;
}

export function listen(server) {
  return new Promise((resolve, reject) => {
    let port = BASE_PORT;
    const attempt = () => {
      server.once('error', (e) => {
        if (e.code === 'EADDRINUSE' && port < BASE_PORT + PORT_RANGE - 1) { port++; attempt(); }
        else reject(e);
      });
      server.listen(port, '127.0.0.1', () => resolve(port));
    };
    attempt();
  });
}

// Finds an already running copy of this edition/mode (packaged vs dev).
// Returns { url, legacy } or null.
export async function findRunning({ appId = pingAppId() } = {}) {
  for (let port = BASE_PORT; port < BASE_PORT + PORT_RANGE; port++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(500) });
      const json = await res.json();
      const isLegacy = LEGACY_MIGRATION_ENABLED && json.app === LEGACY_NAME;
      if (json.app === appId || isLegacy) {
        return { url: `http://127.0.0.1:${port}/`, legacy: isLegacy };
      }
    } catch { /* not here */ }
  }
  return null;
}

// URL of a running copy of the app, or null.
export async function findRunningInstance(opts) {
  return (await findRunning(opts))?.url || null;
}

export async function quitRunningInstance(url, opts) {
  try {
    await fetch(`${url}api/quit`, {
      method: 'POST', headers: { [HEADER]: '1', [LEGACY_HEADER]: '1' }, signal: AbortSignal.timeout(2000),
    });
  } catch { /* already gone */ }
  for (let i = 0; i < 20; i++) {
    if (!(await findRunningInstance(opts))) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}
