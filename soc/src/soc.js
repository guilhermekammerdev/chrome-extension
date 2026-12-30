import { actorOf, inRanges, isBlockable, parseRange } from './ip.js';
import { Detector } from './detector.js';

const HOUR = 3_600_000;

/** Liga detecção, alertas e resposta. */
export class Soc {
  constructor({ config, store, notifier, syncFirewall, now = Date.now }) {
    Object.assign(this, { config, store, notifier, syncFirewall, now });
    this.detector = new Detector(config);
    this.health = {};
    this.events = { http: 0, windows: 0 };
    this.dirty = true;
    this.syncing = null;
    // Troca de modo: registros do modo anterior deixam de valer.
    const retired = store.retire(config.mode === 'block' ? 'simulated' : 'active');
    // Voltar para observação precisa retirar do firewall o que já foi aplicado.
    this.mustClear = config.mode === 'observe' && (retired > 0 || store.get('firewall-in-use', false));
  }

  setHealth(name, ok, detail = '') {
    const before = this.health[name];
    this.health[name] = { ok, detail, time: this.now() };
    if (!ok && before?.ok !== false) {
      this.handle({ rule: `soc.${name}`, severity: 'high', title: 'Componente do SOC com falha', actor: name, evidence: detail.slice(0, 600), time: this.now(), block: false });
    }
  }

  event(e) {
    this.events[e.kind] += 1;
    for (const f of this.detector.process(e)) this.handle(f);
  }

  handle(f) {
    const evidence = f.viaProxy ? `[via proxy: bloqueie este IP no proxy/CDN] ${f.evidence}` : f.evidence;
    const alert = this.store.addAlert({ ...f, evidence });
    if (alert.isNew) void this.notifier.send(f);
    if (f.block) this.#autoBlock(f);
    return alert;
  }

  #autoBlock(f) {
    const now = this.now();
    if (inRanges(f.actor, this.config.protectedRanges) || !isBlockable(f.actor) || this.store.currentBlock(f.actor, now)) return;
    if (this.store.activeBlocks().length >= this.config.maxActiveBlocks) {
      this.setHealth('limite-de-bloqueios', false, `máximo de ${this.config.maxActiveBlocks} bloqueios ativos atingido`);
      return;
    }
    const steps = this.config.blockHours;
    const hours = steps[Math.min(this.store.priorBlocks(f.actor, now - 30 * 24 * HOUR), steps.length - 1)];
    this.#insert(f.actor, f.title, 'automático', hours);
  }

  #insert(actor, reason, source, hours) {
    const now = this.now();
    const state = this.config.mode === 'block' ? 'active' : 'simulated';
    this.store.addBlock({ actor, reason, source, created: now, expires: now + hours * HOUR, state });
    this.store.audit(state === 'active' ? 'bloqueio' : 'bloqueio simulado', `${actor} por ${hours} h (${source}): ${reason}`);
    if (state === 'active') { this.dirty = true; void this.sync(); }
  }

  manualBlock(value, reason, hours) {
    if (this.config.mode !== 'block') return 'O SOC está em modo de observação; nenhum bloqueio é aplicado.';
    const text = String(value).trim();
    const actor = text.includes('/') ? (parseRange(text) && text) : actorOf(text);
    if (!actor || !isBlockable(actor)) return 'Endereço inválido ou faixa ampla demais.';
    if (inRanges(actor, this.config.protectedRanges)) return 'Este endereço está protegido contra bloqueio.';
    if (this.store.currentBlock(actor, this.now())) return 'Este endereço já está bloqueado.';
    if (!(hours > 0 && hours <= 8760)) return 'Duração inválida.';
    this.#insert(actor, reason || 'Bloqueio manual', 'manual', hours);
    return null;
  }

  unblock(actor) {
    if (!this.store.removeBlock(actor)) return false;
    this.detector.forget(actor);
    this.store.audit('desbloqueio', actor);
    this.dirty = true;
    void this.sync();
    return true;
  }

  /** Expira bloqueios e limpa memória; chamado periodicamente. */
  async tick() {
    if (this.store.expireBlocks(this.now()) > 0) this.dirty = true;
    this.detector.prune(this.now());
    await this.sync();
  }

  /** Envia ao firewall o estado completo. Uma sincronização por vez. */
  sync({ force = false } = {}) {
    if (force) this.dirty = true;
    this.syncing ??= this.#sync().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  async #sync() {
    if (this.config.mode !== 'block' && !this.mustClear) return;
    while (this.dirty || this.mustClear) {
      this.dirty = false;
      const blocks = this.config.mode === 'block' ? this.store.activeBlocks() : [];
      try {
        this.store.set('firewall-in-use', true);
        const result = await this.syncFirewall(blocks.map((b) => b.actor));
        this.store.markApplied(blocks.map((b) => b.id));
        this.mustClear = false;
        if (!blocks.length) this.store.set('firewall-in-use', false);
        const off = result.disabledProfiles ?? [];
        this.setHealth('firewall', off.length === 0, off.length ? `Firewall do Windows desligado em: ${off.join(', ')}. Bloqueios não têm efeito.` : '');
      } catch (error) {
        this.dirty = true; // tenta de novo no próximo tick
        this.setHealth('firewall', false, error.message);
        return;
      }
    }
  }
}
