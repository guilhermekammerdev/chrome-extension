import net from 'node:net';

function v6ToBigInt(text) {
  let s = text;
  const dotted = s.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    s = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array(fill).fill('0'), ...right]
    .reduce((n, h) => (n << 16n) | BigInt(parseInt(h, 16)), 0n);
}

/** Converte um IP em { v, n, text }; retorna null se for inválido. */
export function parseIp(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().replace(/%.*$/, '');
  const kind = net.isIP(text);
  if (kind === 4) {
    return { v: 4, n: text.split('.').reduce((n, o) => (n << 8n) | BigInt(o), 0n), text };
  }
  if (kind !== 6) return null;
  const n = v6ToBigInt(text);
  if (n >> 32n === 0xffffn) { // IPv4 mapeado em IPv6
    const low = Number(n & 0xffffffffn);
    return parseIp([low >>> 24, (low >>> 16) & 255, (low >>> 8) & 255, low & 255].join('.'));
  }
  return { v: 6, n, text: text.toLowerCase() };
}

/** Converte "IP" ou "IP/prefixo" em um intervalo; retorna null se for inválido. */
export function parseRange(value) {
  if (typeof value !== 'string') return null;
  const [addr, bitsText, extra] = value.trim().split('/');
  const ip = parseIp(addr);
  if (!ip || extra !== undefined) return null;
  const width = ip.v === 4 ? 32 : 128;
  if (bitsText !== undefined && !/^\d{1,3}$/.test(bitsText)) return null;
  const bits = bitsText === undefined ? width : Number(bitsText);
  if (bits > width) return null;
  const size = 1n << BigInt(width - bits);
  const start = (ip.n / size) * size;
  return { v: ip.v, start, end: start + size - 1n, bits };
}

const overlaps = (a, b) => a.v === b.v && a.start <= b.end && b.start <= a.end;

export function inRanges(value, ranges) {
  const target = parseRange(value);
  return Boolean(target) && ranges.some((r) => overlaps(target, r));
}

/**
 * Identidade usada para contagem e bloqueio. Em IPv6 usa o /64, porque um
 * único assinante controla o bloco inteiro e pode trocar de endereço à vontade.
 */
export function actorOf(value) {
  const ip = parseIp(value);
  if (!ip) return null;
  if (ip.v === 4) return ip.text;
  const parts = [112n, 96n, 80n, 64n].map((s) => ((ip.n >> s) & 0xffffn).toString(16));
  return `${parts.join(':')}::/64`;
}

/** Alvo aceitável para bloqueio: endereço válido e nunca uma faixa ampla. */
export function isBlockable(value) {
  const r = parseRange(value);
  return Boolean(r) && r.start !== 0n && r.bits >= (r.v === 4 ? 24 : 48);
}
