import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { IntegrityMonitor } from './integrity.js';
import { Notifier } from './notify.js';
import { syncFirewall, WindowsEventCollector } from './powershell.js';
import { createServer, hashToken } from './server.js';
import { Soc } from './soc.js';
import { Store } from './store.js';
import { WebLogCollector } from './weblogs.js';

const args = process.argv.slice(2);
const configIndex = args.indexOf('--config');
const configFile = path.resolve(configIndex >= 0 ? args[configIndex + 1] : 'config.json');

const config = loadConfig(configFile);
const dataDir = path.resolve(path.dirname(configFile), config.dataDir);
if (args.includes('--check')) { console.log('configuração válida'); process.exit(0); }

fs.mkdirSync(dataDir, { recursive: true });
const tokenFile = path.join(dataDir, 'token.sha256');
if (args.includes('--new-token')) {
  const token = randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, hashToken(token), { mode: 0o600 });
  console.log(token);
  process.exit(0);
}
if (!fs.existsSync(tokenFile)) { console.error('Token do painel ausente. Execute: node src/main.js --new-token'); process.exit(1); }

const logFile = path.join(dataDir, 'soc.log');
function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  try {
    if ((fs.statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > 5_000_000) fs.renameSync(logFile, `${logFile}.1`);
    fs.appendFileSync(logFile, `${line}\n`);
  } catch { /* sem disco para o log: o SOC continua */ }
}
process.on('uncaughtException', (error) => { log(`erro fatal: ${error.stack}`); process.exit(1); });

const isWindows = process.platform === 'win32' || Boolean(process.env.SOC_POWERSHELL);
if (config.mode === 'block' && !isWindows) { console.error('O modo "block" só funciona no Windows.'); process.exit(1); }

const store = new Store(path.join(dataDir, 'soc.db'));
const notifier = new Notifier(config.notify, { onError: (m) => { log(m); store.audit('notificação', m); } });
const soc = new Soc({ config, store, notifier, syncFirewall });
const server = createServer({ soc, store, config, tokenHash: fs.readFileSync(tokenFile, 'utf8').trim() });

// A porta serve de trava: uma segunda instância para aqui, antes de coletar.
try {
  await server.listenAsync();
} catch (error) {
  log(error.code === 'EADDRINUSE' ? 'O SOC já está em execução (ou a porta do painel está ocupada).' : error.message);
  process.exit(1);
}
log(`painel em http://${config.dashboard.host}:${config.dashboard.port} | modo ${config.mode}`);

let stopping = false;
/** Repete a tarefa sem sobreposição e registra a saúde do componente. */
function every(ms, name, task) {
  const run = async () => {
    if (stopping) return;
    try { await task(); if (name) soc.setHealth(name, true); } catch (error) {
      log(`${name ?? 'tarefa'}: ${error.message}`);
      soc.setHealth(name ?? 'interno', false, error.message);
    }
    setTimeout(run, ms);
  };
  void run();
}

if (config.webLogs.length) {
  const collector = new WebLogCollector({ sources: config.webLogs, store, trustedProxies: config.trustedProxies, onEvent: (e) => soc.event(e) });
  every(3000, 'logs-web', async () => {
    const before = collector.malformed;
    const read = await collector.poll();
    const bad = collector.malformed - before;
    if (bad > 20 && bad > read) throw new Error(`${bad} linhas em formato não reconhecido; confira type e os campos do log`);
  });
}
if (config.webRoots.length) {
  const monitor = new IntegrityMonitor({ roots: config.webRoots, exclude: config.webRootExclude, store, onFinding: (f) => soc.handle(f) });
  every(60_000, 'integridade', () => monitor.scan());
}
let events;
if (config.windowsEvents && isWindows) {
  let lastBeat = Date.now();
  events = new WindowsEventCollector({ store, flushHttpLog: config.webLogs.some((l) => l.type === 'iis'), onEvent: (e) => soc.event(e), onStatus: (ok, detail) => { lastBeat = Date.now(); soc.setHealth('eventos-windows', ok, detail); } });
  events.start();
  setInterval(() => {
    if (Date.now() - lastBeat > 180_000) { // travado: encerra para que seja reiniciado
      soc.setHealth('eventos-windows', false, 'leitor de eventos sem resposta há mais de 3 minutos');
      events.child?.kill();
    }
  }, 60_000);
}
every(30_000, null, () => soc.tick());
// Reaplica tudo periodicamente, caso alguém altere as regras do firewall.
if (config.mode === 'block') setInterval(() => void soc.sync({ force: true }), 10 * 60_000);
every(6 * 3_600_000, null, async () => store.purge(Date.now(), config.retentionDays));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { stopping = true; events?.stop(); server.close(); store.close(); process.exit(0); });
}
