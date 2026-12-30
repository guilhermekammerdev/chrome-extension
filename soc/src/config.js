import fs from 'node:fs';
import os from 'node:os';
import { parseRange } from './ip.js';

const DEFAULTS = {
  mode: 'observe',
  dataDir: './data',
  dashboard: { host: '127.0.0.1', port: 8787 },
  webLogs: [],
  windowsEvents: true,
  webRoots: [],
  webRootExclude: [],
  neverBlock: [],
  trustedProxies: [],
  loginPaths: [],
  thresholds: {},
  blockScore: 10,
  blockHours: [1, 24, 168],
  maxActiveBlocks: 2000,
  retentionDays: 90,
  notify: { url: '', format: 'slack', minSeverity: 'high' },
};

// Loopback, redes privadas e link-local nunca são bloqueados automaticamente.
const ALWAYS_SAFE = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '::/64', 'fe80::/10', 'fc00::/7'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function buildConfig(input) {
  const errors = [];
  const check = (ok, message) => { if (!ok) errors.push(message); };
  if (!isObject(input)) throw new Error('Configuração inválida: o arquivo deve conter um objeto JSON.');
  for (const key of Object.keys(input)) check(key in DEFAULTS, `opção desconhecida "${key}"`);

  const c = { ...DEFAULTS, ...input };
  for (const key of ['dashboard', 'notify', 'thresholds']) {
    check(isObject(c[key]), `"${key}" deve ser um objeto`);
    c[key] = { ...DEFAULTS[key], ...c[key] };
  }
  check(['observe', 'block'].includes(c.mode), '"mode" deve ser "observe" ou "block"');
  check(['127.0.0.1', '::1'].includes(c.dashboard.host), '"dashboard.host" deve ser 127.0.0.1 ou ::1');
  check(Number.isInteger(c.dashboard.port) && c.dashboard.port > 0 && c.dashboard.port < 65536, '"dashboard.port" inválida');
  for (const key of ['webLogs', 'webRoots', 'webRootExclude', 'neverBlock', 'trustedProxies', 'loginPaths', 'blockHours']) {
    if (!Array.isArray(c[key])) { check(false, `"${key}" deve ser uma lista`); c[key] = []; }
  }
  for (const log of c.webLogs) {
    check(isObject(log) && ['iis', 'combined'].includes(log.type) && typeof log.path === 'string' && log.path !== '',
      'cada item de "webLogs" precisa de type ("iis" ou "combined") e path');
  }
  check(c.webRoots.every((p) => typeof p === 'string' && p), '"webRoots" deve conter caminhos');
  check(c.blockHours.length > 0 && c.blockHours.every((h) => h > 0), '"blockHours" deve conter números positivos');
  for (const key of ['blockScore', 'maxActiveBlocks', 'retentionDays']) check(Number.isFinite(c[key]) && c[key] > 0, `"${key}" deve ser positivo`);
  for (const [name, t] of Object.entries(c.thresholds)) {
    check(['notFoundScan', 'authFailures', 'loginPosts', 'requestFlood', 'windowsLogonFailures'].includes(name), `limite desconhecido "${name}"`);
    check(t?.count > 0 && t?.windowMinutes > 0, `limite "${name}" precisa de count e windowMinutes positivos`);
  }
  check(['slack', 'discord', 'json'].includes(c.notify.format), '"notify.format" deve ser slack, discord ou json');
  check(['critical', 'high', 'medium'].includes(c.notify.minSeverity), '"notify.minSeverity" deve ser critical, high ou medium');
  check(!c.notify.url || /^https:\/\//.test(c.notify.url), '"notify.url" deve usar https');

  const ranges = (key) => c[key].map((v) => {
    const r = parseRange(v);
    check(r, `"${key}" contém endereço inválido: ${v}`);
    return r;
  }).filter(Boolean);
  c.trustedProxies = ranges('trustedProxies');
  c.protectedRanges = [...ALWAYS_SAFE.map(parseRange), ...ranges('neverBlock'), ...c.trustedProxies,
    ...Object.values(os.networkInterfaces()).flat().map((i) => parseRange(i.address.replace(/%.*/, ''))).filter(Boolean)];
  if (errors.length) throw new Error(`Configuração inválida:\n- ${errors.join('\n- ')}`);
  return c;
}

export function loadConfig(file) {
  // O Bloco de Notas pode gravar BOM no início.
  return buildConfig(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
}
