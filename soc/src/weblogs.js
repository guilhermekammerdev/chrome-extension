import fs from 'node:fs/promises';
import path from 'node:path';
import { parseCombined, parseIis } from './parsers.js';

const CHUNK = 1024 * 1024;

/** Acompanha logs web em disco, retomando do último ponto lido. */
export class WebLogCollector {
  constructor({ sources, store, trustedProxies, onEvent }) {
    Object.assign(this, { sources, store, trustedProxies, onEvent });
    this.malformed = 0;
  }

  async #files(source) {
    if (source.type === 'combined') return [source.path];
    const dirs = [source.path];
    for (const d of await fs.readdir(source.path, { withFileTypes: true })) {
      if (d.isDirectory() && /^W3SVC\d+$/i.test(d.name)) dirs.push(path.join(source.path, d.name));
    }
    const out = [];
    for (const dir of dirs) {
      // Seleciona por nome: o tamanho e a data do log em uso ficam defasados no diretório.
      const names = (await fs.readdir(dir)).filter((n) => /\.log$/i.test(n)).sort();
      out.push(...names.slice(-2).map((n) => path.join(dir, n)));
    }
    return out;
  }

  async poll() {
    let read = 0;
    const errors = [];
    for (const source of this.sources) {
      try {
        const initKey = `weblog-init:${source.path}`;
        const initialized = this.store.get(initKey, false);
        for (const file of await this.#files(source)) read += await this.#tail(source, file, initialized);
        if (!initialized) this.store.set(initKey, true);
      } catch (error) {
        errors.push(`${source.path}: ${error.message}`);
      }
    }
    if (errors.length) throw new Error(errors.join('; '));
    return read;
  }

  async #tail(source, file, initialized) {
    const key = `weblog:${file}`;
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      let state = this.store.get(key);
      if (!state) {
        state = { offset: 0, fields: null };
        if (!initialized) { // Primeira execução: ignora o histórico, mas aprende as colunas.
          const head = Buffer.alloc(Math.min(size, 65536));
          await handle.read(head, 0, head.length, 0);
          const fields = [...head.toString('utf8').matchAll(/^#Fields: (.+?)\s*$/gm)].at(-1);
          state = { offset: size, fields: fields ? fields[1].split(' ') : null };
          this.store.set(key, state);
        }
      }
      if (size < state.offset) state = { offset: 0, fields: null }; // rotação ou truncamento
      let count = 0;
      const buffer = Buffer.alloc(CHUNK);
      while (state.offset < size) {
        const { bytesRead } = await handle.read(buffer, 0, CHUNK, state.offset);
        if (!bytesRead) break;
        let end = buffer.lastIndexOf(10, bytesRead - 1) + 1;
        if (!end) {
          if (bytesRead < CHUNK) break; // linha ainda incompleta
          end = bytesRead; // linha absurda: descarta para não travar a leitura
        }
        const next = { ...state, offset: state.offset + end };
        // O IIS pré-aloca espaço no log e pode deixar bytes nulos após uma queda.
        const lines = buffer.toString('utf8', 0, end).replaceAll('\0', '').split(/\r?\n/);
        this.store.transaction(() => {
          for (const line of lines) {
            if (line.startsWith('#')) {
              if (line.startsWith('#Fields: ')) next.fields = line.slice(9).trim().split(' ');
              continue;
            }
            if (!line) continue;
            const event = source.type === 'combined' ? parseCombined(line, this.trustedProxies)
              : next.fields && parseIis(line, next.fields, this.trustedProxies);
            if (event) { count += 1; this.onEvent(event); } else this.malformed += 1;
          }
          this.store.set(key, next);
        });
        state = next;
      }
      return count;
    } finally {
      await handle.close();
    }
  }
}
