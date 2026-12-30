const RANK = { medium: 1, high: 2, critical: 3 };
const LABEL = { medium: 'MÉDIO', high: 'ALTO', critical: 'CRÍTICO' };

/** Envia alertas novos a um webhook. Não inclui a evidência: ela pode conter dados pessoais. */
export class Notifier {
  constructor({ url, format, minSeverity }, { fetchFn = fetch, onError = () => {}, retryMs = 2000 } = {}) {
    Object.assign(this, { url, format, min: RANK[minSeverity], fetchFn, onError, retryMs });
    this.sent = [];
  }

  async send(f) {
    if (!this.url || RANK[f.severity] < this.min) return false;
    const now = Date.now();
    this.sent = this.sent.filter((t) => t > now - 60_000);
    if (this.sent.length >= 20) { // evita que um ataque distribuído inunde o canal
      if (!this.muted) { this.muted = true; this.onError('limite de 20 notificações por minuto atingido; veja o painel'); }
      return false;
    }
    this.muted = false;
    this.sent.push(now);
    // Remove marcações que o canal interpretaria (menções, links).
    const actor = String(f.actor).replace(/[<>@`*_|]/g, '');
    const text = `[SOC ${LABEL[f.severity]}] ${f.title} | origem: ${actor}`;
    const body = this.format === 'discord' ? { content: text, allowed_mentions: { parse: [] } }
      : this.format === 'slack' ? { text }
        : { severity: f.severity, rule: f.rule, title: f.title, actor: f.actor, time: new Date(f.time).toISOString() };
    let last;
    for (let i = 0; i < 3; i += 1) {
      try {
        const r = await this.fetchFn(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (r.ok) return true;
        last = `HTTP ${r.status}`;
      } catch (error) { last = error.message; }
      await new Promise((r) => { setTimeout(r, this.retryMs * (i + 1)); });
    }
    this.onError(`notificação não enviada: ${last}`);
    return false;
  }
}
