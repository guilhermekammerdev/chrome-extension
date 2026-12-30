import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildConfig } from '../src/config.js';
import { IntegrityMonitor } from '../src/integrity.js';
import { Notifier } from '../src/notify.js';
import { createServer, hashToken } from '../src/server.js';
import { Soc } from '../src/soc.js';
import { Store } from '../src/store.js';
import { WebLogCollector } from '../src/weblogs.js';

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const silent = { send: async () => {} };
const finding = (actor, o = {}) => ({ rule: 'r', severity: 'high', title: 't', evidence: 'e', time: Date.now(), actor, block: true, ...o });
const until = async (fn, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('tempo esgotado');
    await new Promise((r) => { setTimeout(r, 100); });
  }
};

function build(input, fw = async () => ({ disabledProfiles: [] }), store = new Store(':memory:')) {
  const clock = { t: Date.now() };
  const soc = new Soc({ config: buildConfig(input), store, notifier: silent, syncFirewall: fw, now: () => clock.t });
  return { soc, store, clock };
}

test('configuração inválida é recusada com a lista de erros', () => {
  assert.throws(() => buildConfig({ mode: 'x', neverBlock: ['abc'], tipo: 1, dashboard: { host: '0.0.0.0' } }), /desconhecida "tipo"[\s\S]*mode[\s\S]*dashboard\.host[\s\S]*abc/);
  buildConfig(JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8')));
});

test('observação nunca toca no firewall', async () => {
  let calls = 0;
  const { soc, store } = build({ mode: 'observe' }, async () => { calls += 1; return {}; });
  soc.handle(finding('203.0.113.5'));
  await soc.tick();
  assert.equal(calls, 0);
  assert.equal(store.blocks()[0].state, 'simulated');
  assert.match(soc.manualBlock('203.0.113.6', '', 1), /observação/);
});

test('bloqueio: proteção, expiração, reincidência e desbloqueio', async () => {
  const lists = [];
  const { soc, store, clock } = build({ mode: 'block', neverBlock: ['198.51.100.0/24'] }, async (a) => { lists.push(a); return { disabledProfiles: [] }; });
  for (const safe of ['198.51.100.4', '192.168.0.9', '127.0.0.1']) soc.handle(finding(safe));
  assert.equal(store.blocks().length, 0);
  soc.handle(finding('203.0.113.5'));
  soc.handle(finding('203.0.113.5'));
  await soc.sync();
  assert.deepEqual(lists.at(-1), ['203.0.113.5']);
  assert.equal(store.blocks()[0].applied, 1);
  clock.t += 3_600_001;
  await soc.tick();
  assert.deepEqual(lists.at(-1), []);
  soc.handle(finding('203.0.113.5'));
  const b = store.activeBlocks()[0];
  assert.equal(b.expires - b.created, 24 * 3_600_000);
  assert.ok(soc.unblock('203.0.113.5'));
  await soc.sync();
  assert.deepEqual(lists.at(-1), []);
  assert.match(soc.manualBlock('0.0.0.0/0', '', 1), /inválido/);
  assert.match(soc.manualBlock('198.51.100.0/24', '', 1), /protegido/);
  assert.equal(soc.manualBlock('203.0.113.77', '', 1), null);
});

test('falha do firewall gera alerta e é tentada de novo; perfil desligado também alerta', async () => {
  let mode = 'erro';
  const { soc, store } = build({ mode: 'block' }, async () => { if (mode === 'erro') throw new Error('negado'); return { disabledProfiles: ['Public'] }; });
  soc.handle(finding('203.0.113.5'));
  await soc.sync();
  assert.equal(store.activeBlocks()[0].applied, 0);
  assert.equal(soc.health.firewall.ok, false);
  mode = 'ok';
  await soc.tick();
  assert.equal(store.activeBlocks()[0].applied, 1);
  assert.match(soc.health.firewall.detail, /desligado/);
  assert.ok(store.alerts().some((a) => a.rule === 'soc.firewall'));
});

test('voltar para observação remove os bloqueios aplicados', async () => {
  const lists = [];
  const fw = async (a) => { lists.push(a); return {}; };
  const first = build({ mode: 'block' }, fw);
  first.soc.handle(finding('203.0.113.5'));
  await first.soc.sync();
  const second = build({ mode: 'observe' }, fw, first.store);
  await second.soc.tick();
  await second.soc.tick();
  assert.deepEqual(lists, [['203.0.113.5'], []]);
});

test('coletor: ignora histórico, espera linha completa, retoma e segue rotação', async (t) => {
  const dir = path.join(tmp(t), 'logs');
  fs.mkdirSync(path.join(dir, 'W3SVC1'), { recursive: true });
  const file = path.join(dir, 'W3SVC1', 'u_ex260110.log');
  const head = '#Fields: date time cs-method cs-uri-stem c-ip sc-status\n';
  const line = (p) => `2026-01-10 12:00:00 GET ${p} 203.0.113.5 200\n`;
  fs.writeFileSync(file, head + line('/antigo'));
  const store = new Store(':memory:');
  const seen = [];
  const make = () => new WebLogCollector({ sources: [{ type: 'iis', path: dir }], store, trustedProxies: [], onEvent: (e) => seen.push(e.path) });
  await make().poll();
  assert.deepEqual(seen, []);
  fs.appendFileSync(file, line('/a') + line('/b').slice(0, 20));
  await make().poll();
  assert.deepEqual(seen, ['/a']);
  fs.appendFileSync(file, `${line('/b').slice(20)}${'\0'.repeat(500)}`);
  await make().poll(); // novo objeto = reinício do serviço
  fs.appendFileSync(file, line('/c'));
  fs.writeFileSync(path.join(dir, 'W3SVC1', 'u_ex260111.log'), head + line('/d'));
  await make().poll();
  assert.deepEqual(seen, ['/a', '/b', '/c', '/d']);
  await assert.rejects(new WebLogCollector({ sources: [{ type: 'iis', path: '/nao/existe' }], store, onEvent() {} }).poll());
});

test('integridade: linha de base, webshell, alteração e publicação em massa', async (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'index.aspx'), 'ok');
  const out = [];
  const m = new IntegrityMonitor({ roots: [dir], exclude: [], store: new Store(':memory:'), onFinding: (f) => out.push(f.rule) });
  await m.scan();
  assert.deepEqual(out, []);
  fs.writeFileSync(path.join(dir, 'x.aspx'), '<%@ Page Language="Jscript"%><%eval(Request.Item["a"],"unsafe");%>');
  fs.writeFileSync(path.join(dir, 'index.aspx'), 'mudou');
  fs.writeFileSync(path.join(dir, 'foto.jpg'), 'x');
  await m.scan();
  assert.deepEqual(out.sort(), ['file.changed', 'file.webshell']);
  await m.scan();
  assert.equal(out.length, 2);
  for (let i = 0; i < 30; i += 1) fs.writeFileSync(path.join(dir, `p${i}.dll`), 'x');
  await m.scan();
  assert.equal(out[2], 'file.bulk');
});

test('notificação: não envia evidência, respeita severidade e repete em erro', async () => {
  const sent = [];
  const n = new Notifier({ url: 'https://x', format: 'slack', minSeverity: 'high' }, { retryMs: 0, fetchFn: async (_, o) => { sent.push(o.body); return { ok: sent.length > 1 }; } });
  assert.equal(await n.send(finding('<!channel>', { evidence: 'senha=1' })), true);
  assert.equal(sent.length, 2);
  assert.ok(!sent[1].includes('senha') && !sent[1].includes('<!channel>'));
  assert.equal(await n.send(finding('a', { severity: 'medium' })), false);
});

test('painel: autenticação, host, origem e entradas', async (t) => {
  const { soc, store } = build({ mode: 'block' });
  const config = { ...soc.config, dashboard: { host: '127.0.0.1', port: 0 } };
  const server = createServer({ soc, store, config, tokenHash: hashToken('segredo') });
  await server.listenAsync();
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body, h = {}) => fetch(base + p, { method: 'POST', headers: { 'x-soc': '1', ...h }, body: JSON.stringify(body) });
  const badHost = await new Promise((resolve) => { http.get({ port, host: '127.0.0.1', headers: { host: 'mal.example' } }, (r) => { r.resume(); resolve(r.statusCode); }); });
  assert.equal(badHost, 421);
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  assert.equal((await fetch(`${base}/api/login`, { method: 'POST', body: '{"token":"segredo"}' })).status, 403);
  assert.equal((await post('/api/login', { token: 'errado' })).status, 401);
  const login = await post('/api/login', { token: 'segredo' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { id } = soc.handle(finding('203.0.113.5', { block: false }));
  assert.equal((await post(`/api/alerts/${id}`, { status: 'xx' }, { cookie })).status, 400);
  assert.equal((await post(`/api/alerts/${id}`, { status: 'closed', note: 'ok' }, { cookie })).status, 200);
  assert.equal((await post('/api/block', { actor: '203.0.113.8', hours: 1 }, { cookie })).status, 200);
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  assert.deepEqual([state.alerts[0].status, state.blocks[0].actor], ['closed', '203.0.113.8']);
  for (let i = 0; i < 10; i += 1) await post('/api/login', { token: 'errado' });
  assert.equal((await post('/api/login', { token: 'segredo' })).status, 429);
});

const pwsh = process.env.SOC_TEST_PWSH;
test('ponta a ponta com PowerShell e comandos do Windows simulados', { skip: !pwsh && 'defina SOC_TEST_PWSH' }, async (t) => {
  const dir = tmp(t);
  const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
  fs.mkdirSync(path.join(dir, 'events'));
  const xml = (id, provider, channel, body) => `<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event"><System><Provider Name="${provider}"/><EventID>${id}</EventID><TimeCreated SystemTime="${new Date().toISOString()}"/><Channel>${channel}</Channel></System>${body}</Event>`;
  const data = (o) => `<EventData>${Object.entries(o).map(([k, v]) => `<Data Name="${k}">${v}</Data>`).join('')}</EventData>`;
  const sec = 'Microsoft-Windows-Security-Auditing';
  let n = 0;
  const put = (text) => { n += 1; fs.writeFileSync(path.join(dir, 'tmp'), text); fs.renameSync(path.join(dir, 'tmp'), path.join(dir, 'events', `${n}.xml`)); };
  put(xml(4720, sec, 'Security', data({ TargetUserName: 'antigo' })));
  put(xml(7045, 'Service Control Manager', 'System', data({ ServiceName: 'antigo' })));

  const log = path.join(dir, 'access.log');
  fs.writeFileSync(log, '');
  const port = 18000 + (process.pid % 2000);
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, `\uFEFF${JSON.stringify({ mode: 'block', dataDir: 'data', dashboard: { port }, webLogs: [{ type: 'combined', path: log }], webRoots: [dir] })}`);
  const env = { ...process.env, SOC_POWERSHELL: pwsh, SOC_STUB_DIR: dir, PSModulePath: fileURLToPath(new URL('./stubs', import.meta.url)) };
  const token = (await promisify(execFile)(process.execPath, [main, '--config', cfg, '--new-token'], { env })).stdout.trim();
  const child = spawn(process.execPath, [main, '--config', cfg], { env, stdio: 'ignore' });
  t.after(() => child.kill());

  const base = `http://127.0.0.1:${port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: 'POST', headers: { 'x-soc': '1', ...h }, body: JSON.stringify(b) });
  const login = await until(() => post('/api/login', { token }).catch(() => null));
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const state = async () => (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  await until(async () => { const h = (await state()).health; return h['eventos-windows']?.ok && h['logs-web']?.ok && h.firewall?.ok; });

  const stamp = new Date().toUTCString().replace(/^\w+, (\d+) (\w+) (\d+) (\S+) GMT$/, '$1/$2/$3:$4 +0000');
  fs.appendFileSync(log, `203.0.113.50 - - [${stamp}] "GET / HTTP/1.1" 200 1 "-" "sqlmap/1.8"\n`);
  for (let i = 0; i < 10; i += 1) put(xml(4625, sec, 'Security', data({ TargetUserName: 'José', IpAddress: '203.0.113.60' })));
  const filler = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'x']));
  const web = 'C:\\Windows\\System32\\inetsrv\\w3wp.exe';
  put(xml(4688, sec, 'Security', data({ NewProcessName: 'C:\\Windows\\System32\\cmd.exe', CommandLine: 'cmd /c whoami', ...filler, ParentProcessName: web })));
  put(xml(1102, 'Microsoft-Windows-Eventlog', 'Security', '<UserData><LogFileCleared xmlns="x"><SubjectUserName>eva</SubjectUserName></LogFileCleared></UserData>'));

  const want = ['web.scanner', 'win.bruteforce', 'win.web-shell-exec', 'win.log-cleared'];
  const end = await until(async () => { const s = await state(); return want.every((r) => s.alerts.some((a) => a.rule === r)) && s.blocks.filter((b) => b.applied).length === 2 && s; });
  assert.ok(end.alerts.find((a) => a.rule === 'win.bruteforce').evidence.includes('José'));
  assert.ok(end.alerts.find((a) => a.rule === 'win.log-cleared').evidence.includes('eva'));
  assert.ok(!end.alerts.some((a) => a.evidence.includes('antigo')));
  const rules = () => JSON.parse(fs.readFileSync(path.join(dir, 'firewall.json'), 'utf8'));
  assert.deepEqual(rules()['SOC-Local-Block-0'].sort(), ['203.0.113.50', '203.0.113.60']);
  for (const actor of ['203.0.113.50', '203.0.113.60']) await post('/api/unblock', { actor }, { cookie });
  await until(() => Object.keys(rules()).length === 0); // lista vazia remove a regra, nunca vira "qualquer origem"
});
