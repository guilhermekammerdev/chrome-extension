import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { ALERT_STATUS } from './store.js';

const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};
const SESSION_MS = 12 * 3_600_000;

export const hashToken = (t) => createHash('sha256').update(t).digest('hex');

function body(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (d) => {
      text += d;
      if (text.length > 16_384) { reject(new Error('corpo grande demais')); req.destroy(); }
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(text);
        if (v === null || typeof v !== 'object') throw new Error();
        resolve(v);
      } catch { reject(new Error('JSON inválido')); }
    });
    req.on('error', reject);
  });
}

export function createServer({ soc, store, config, tokenHash }) {
  const sessions = new Map();
  let failures = [];
  const { host, port } = config.dashboard;
  const hosts = () => {
    const p = server.address()?.port ?? port;
    return [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`];
  };

  const server = http.createServer(async (req, res) => {
    const send = (code, data, extra = {}) => {
      res.writeHead(code, { ...HEADERS, 'content-type': 'application/json; charset=utf-8', ...extra });
      res.end(JSON.stringify(data));
    };
    try {
      // Impede DNS rebinding: um site externo apontando para 127.0.0.1.
      if (!hosts().includes(req.headers.host)) return send(421, { error: 'host inválido' });
      const { pathname } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && Object.hasOwn(FILES, pathname)) {
        const [name, type] = FILES[pathname];
        res.writeHead(200, { ...HEADERS, 'content-type': type });
        return res.end(fs.readFileSync(new URL(`../public/${name}`, import.meta.url)));
      }
      // Cabeçalho próprio exige preflight entre origens, que nunca é concedido.
      if (req.method !== 'GET' && req.headers['x-soc'] !== '1') return send(403, { error: 'requisição recusada' });

      const now = Date.now();
      if (pathname === '/api/login' && req.method === 'POST') {
        failures = failures.filter((t) => t > now - 60_000);
        if (failures.length >= 10) return send(429, { error: 'Muitas tentativas. Aguarde um minuto.' });
        const { token } = await body(req);
        const given = Buffer.from(hashToken(String(token)), 'hex');
        if (!timingSafeEqual(given, Buffer.from(tokenHash, 'hex'))) {
          failures.push(now);
          store.audit('login recusado', 'token incorreto no painel');
          return send(401, { error: 'Token incorreto.' });
        }
        const id = randomBytes(32).toString('hex');
        sessions.set(id, now + SESSION_MS);
        store.audit('login', 'acesso ao painel');
        return send(200, { ok: true }, { 'set-cookie': `soc=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}` });
      }

      const id = /(?:^|;\s*)soc=([0-9a-f]{64})/.exec(req.headers.cookie ?? '')?.[1];
      if (!id || !(sessions.get(id) > now)) { sessions.delete(id); return send(401, { error: 'Entre com o token.' }); }

      if (pathname === '/api/state' && req.method === 'GET') {
        return send(200, {
          mode: config.mode, health: soc.health, events: soc.events, counts: store.openCounts(),
          alerts: store.alerts(), blocks: store.blocks(), audit: store.auditLog(),
        });
      }
      if (pathname === '/api/logout' && req.method === 'POST') { sessions.delete(id); return send(200, { ok: true }); }
      const alert = /^\/api\/alerts\/(\d{1,15})$/.exec(pathname);
      if (alert && req.method === 'POST') {
        const { status, note = '' } = await body(req);
        if (!ALERT_STATUS.includes(status) || typeof note !== 'string') return send(400, { error: 'Dados inválidos.' });
        if (!store.updateAlert(Number(alert[1]), status, note.slice(0, 2000))) return send(404, { error: 'Alerta não encontrado.' });
        store.audit('alerta', `#${alert[1]} → ${status}`);
        return send(200, { ok: true });
      }
      if (pathname === '/api/block' && req.method === 'POST') {
        const b = await body(req);
        const error = soc.manualBlock(b.actor, String(b.reason ?? '').slice(0, 200), Number(b.hours));
        return error ? send(400, { error }) : send(200, { ok: true });
      }
      if (pathname === '/api/unblock' && req.method === 'POST') {
        const { actor } = await body(req);
        return soc.unblock(String(actor)) ? send(200, { ok: true }) : send(404, { error: 'Bloqueio não encontrado.' });
      }
      return send(404, { error: 'não encontrado' });
    } catch (error) {
      if (!res.headersSent) return send(400, { error: error.message });
      return res.end();
    }
  });
  server.listenAsync = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}
