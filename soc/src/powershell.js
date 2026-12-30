import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../windows/', import.meta.url));
// Caminho absoluto: evita executar um "powershell.exe" plantado no PATH.
const EXE = process.env.SOC_POWERSHELL
  ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function start(script, args = []) {
  return spawn(EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(SCRIPTS, script), ...args],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Aplica a lista completa de bloqueios no Firewall do Windows. */
export function syncFirewall(addresses, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = start('Sync-Firewall.ps1');
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('tempo esgotado ao atualizar o firewall')); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error((err || `código ${code}`).trim().slice(0, 500)));
      try { return resolve(JSON.parse(out)); } catch { return reject(new Error('resposta inválida do script de firewall')); }
    });
    child.stdin.end(JSON.stringify({ addresses }));
  });
}

/** Mantém o leitor de eventos do Windows ativo e o reinicia se cair. */
export class WindowsEventCollector {
  constructor({ store, onEvent, onStatus, flushHttpLog = false }) {
    Object.assign(this, { store, onEvent, onStatus, flushHttpLog });
    this.stopped = false;
  }

  start() {
    const cursors = this.store.get('winevent-cursors', {});
    const child = start('Read-SecurityEvents.ps1', this.flushHttpLog ? ['-FlushHttpLog'] : []);
    this.child = child;
    let err = '';
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(cursors));
    child.stderr.on('data', (d) => { err = (err + d).slice(-1000); });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        this.#message(JSON.parse(line), cursors);
      } catch (error) {
        this.onStatus(false, `mensagem do leitor de eventos não processada: ${error.message}`);
      }
    });
    let ended = false;
    const restart = (reason) => {
      if (ended || this.stopped) return;
      ended = true;
      this.onStatus(false, reason);
      this.timer = setTimeout(() => this.start(), 15_000);
    };
    child.on('error', (e) => restart(e.message));
    child.on('close', (code) => restart(`leitor de eventos encerrou (código ${code}) ${err.trim()}`));
  }

  #message(m, cursors) {
    if (m.type === 'event') {
      const time = Date.parse(m.time);
      this.onEvent({ kind: 'windows', time: Number.isFinite(time) ? time : Date.now(), eventId: m.id, provider: m.provider, channel: m.channel, data: m.data ?? {}, ip: m.data?.IpAddress });
    } else if (m.type === 'cursor') {
      cursors[m.channel] = m.recordId;
      this.store.set('winevent-cursors', cursors);
    } else if (m.type === 'heartbeat') {
      this.onStatus(m.errors.length === 0, m.errors.join('; '));
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.child?.kill();
  }
}
