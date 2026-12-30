import { inRanges, parseIp } from './ip.js';

const dash = (v) => (v === undefined || v === '-' ? '' : v);
const plus = (v) => dash(v).replaceAll('+', ' ');

/** Atrás de proxy confiável, usa o IP mais à direita que não seja proxy. */
export function resolveClient(peer, forwarded, trustedProxies) {
  if (!trustedProxies.length || !inRanges(peer, trustedProxies)) return { ip: peer, viaProxy: false };
  const chain = forwarded.split(/[,\s]+/).map((s) => s.replace(/^\[|\](:\d+)?$/g, '').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1'));
  for (const hop of chain.reverse()) {
    if (parseIp(hop) && !inRanges(hop, trustedProxies)) return { ip: hop, viaProxy: true };
  }
  return { ip: peer, viaProxy: true };
}

/** Linha W3C do IIS. `fields` vem da diretiva #Fields. Horários do IIS são UTC. */
export function parseIis(line, fields, trustedProxies = []) {
  const cols = line.split(' ');
  if (cols.length !== fields.length) return null;
  const row = Object.create(null);
  fields.forEach((f, i) => { row[f.toLowerCase()] = cols[i]; });
  const time = Date.parse(`${row.date}T${row.time}Z`);
  if (!Number.isFinite(time) || !parseIp(row['c-ip'])) return null;
  const forwarded = plus(row['x-forwarded-for'] ?? row['cs(x-forwarded-for)']);
  return {
    kind: 'http', time,
    ...resolveClient(row['c-ip'], forwarded, trustedProxies),
    method: dash(row['cs-method']).toUpperCase(),
    path: plus(row['cs-uri-stem']),
    query: dash(row['cs-uri-query']),
    status: Number(row['sc-status']) || 0,
    win32: Number(row['sc-win32-status']) || 0,
    ua: plus(row['cs(user-agent)']),
    host: dash(row['cs-host']),
  };
}

const COMBINED = /^(\S+) \S+ .*?\[(\d{2})\/(\w{3})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})\] "((?:[^"\\]|\\.)*)" (\d{3}) \S+(?: "(?:[^"\\]|\\.)*" "((?:[^"\\]|\\.)*)")?(?: "((?:[^"\\]|\\.)*)")?/;
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

/** Formato "combined" do Nginx/Apache; aceita X-Forwarded-For como último campo entre aspas. */
export function parseCombined(line, trustedProxies = []) {
  const m = COMBINED.exec(line);
  if (!m || !parseIp(m[1])) return null;
  const month = String(MONTHS.indexOf(m[3]) + 1).padStart(2, '0');
  const time = Date.parse(`${m[4]}-${month}-${m[2]}T${m[5]}${m[6]}:${m[7]}`);
  if (!Number.isFinite(time)) return null;
  const [method = '', target = ''] = m[8].split(' ');
  const q = target.indexOf('?');
  return {
    kind: 'http', time,
    ...resolveClient(m[1], dash(m[11]), trustedProxies),
    method: method.toUpperCase(),
    path: q < 0 ? target : target.slice(0, q),
    query: q < 0 ? '' : target.slice(q + 1),
    status: Number(m[9]), win32: 0, ua: dash(m[10]), host: '',
  };
}
