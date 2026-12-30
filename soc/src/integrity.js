import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const WATCHED = /\.(?:aspx?|ashx|asmx|asax|ascx|cshtml|vbhtml|cer|soap|php\d?|phtml|phar|jspx?|cfm|exe|dll|ps1|bat|cmd|vbs|hta|config|htaccess)$/i;
const SCRIPT = /\.(?:aspx?|ashx|asmx|ascx|cshtml|php\d?|phtml|phar|jspx?)$/i;
const SUSPICIOUS = /eval\s*\(\s*(?:Request|base64_decode|\$_(?:POST|GET|REQUEST)|gzinflate)|(?:system|shell_exec|passthru|exec|assert)\s*\(\s*\$_(?:POST|GET|REQUEST)|Process(?:StartInfo)?\s*\([\s\S]{0,400}?Request|Request[\s\S]{0,400}?Process\.Start|Runtime\.getRuntime\(\)\.exec\s*\(\s*request|Assembly\.Load\s*\([\s\S]{0,200}?Request/i;
const BULK = 25;

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function looksLikeWebshell(file, size) {
  if (!SCRIPT.test(file) || size > 2 * 1024 * 1024) return false;
  return SUSPICIOUS.test(await fs.readFile(file, 'utf8'));
}

/** Compara os arquivos executáveis do site com a última versão conhecida. */
export class IntegrityMonitor {
  constructor({ roots, exclude, store, onFinding }) {
    this.roots = roots.map((r) => path.resolve(r));
    this.exclude = new Set(exclude.map((e) => e.toLowerCase()));
    this.store = store;
    this.onFinding = onFinding;
  }

  async #walk(dir, out, top = false) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (!top && error.code === 'ENOENT') return;
      throw error; // pasta ilegível não pode ser confundida com pasta vazia
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!this.exclude.has(e.name.toLowerCase())) await this.#walk(full, out);
      } else if (e.isFile() && WATCHED.test(e.name)) out.push(full);
    }
  }

  async scan() {
    for (const root of this.roots) await this.#scanRoot(root);
  }

  async #scanRoot(root) {
    const paths = [];
    await this.#walk(root, paths, true);
    const known = this.store.files(root + path.sep);
    const baseline = !this.store.get(`integrity-init:${root}`, false);
    const changes = [];
    for (const file of paths) {
      try {
        const st = await fs.stat(file);
        const stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
        const old = known.get(file);
        known.delete(file);
        if (old?.stamp === stamp) continue;
        const hash = await hashFile(file);
        if (old?.hash !== hash) {
          const webshell = await looksLikeWebshell(file, st.size);
          if (webshell || !baseline) changes.push({ file, type: old ? 'alterado' : 'novo', webshell });
        }
        this.store.putFile(file, stamp, hash);
      } catch (error) {
        // Arquivo em uso ou removido durante a leitura: tenta na próxima varredura.
        if (!['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        known.delete(file);
      }
    }
    for (const file of known.keys()) this.store.dropFile(file);
    this.store.set(`integrity-init:${root}`, true);
    this.#report(root, changes);
  }

  #report(root, changes) {
    const base = { time: Date.now(), block: false };
    const emit = (f) => this.onFinding({ ...base, ...f });
    for (const c of changes.filter((x) => x.webshell)) {
      emit({ rule: 'file.webshell', severity: 'critical', title: 'Arquivo com características de webshell', actor: c.file, evidence: `${c.type}: ${c.file}` });
    }
    const rest = changes.filter((x) => !x.webshell);
    if (rest.length > BULK) { // típico de publicação: um alerta em vez de centenas
      emit({ rule: 'file.bulk', severity: 'high', title: 'Muitos arquivos do site mudaram de uma vez (publicação?)', actor: root,
        evidence: `${rest.length} arquivos. Exemplos: ${rest.slice(0, 5).map((c) => c.file).join(' | ')}` });
    } else {
      for (const c of rest) {
        emit({ rule: 'file.changed', severity: 'high', title: 'Arquivo executável do site novo ou alterado', actor: c.file, evidence: `${c.type}: ${c.file}` });
      }
    }
  }
}
