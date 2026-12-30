import { actorOf } from './ip.js';

const MIN = 60_000;

function decode(text) {
  let out = text;
  for (let i = 0; i < 2; i += 1) { // cobre codificação dupla
    out = out.replace(/%u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return out.replaceAll('+', ' ').replaceAll('\\', '/').toLowerCase();
}

// points: 10 bloqueia na primeira ocorrência; valores menores exigem repetição.
const SIGNATURES = [
  { rule: 'web.log4shell', title: 'Tentativa de exploração Log4Shell', severity: 'high', points: 10, ua: true,
    re: /\$\{(?:jndi:|[^}]{0,20}(?:lower|upper|env|sys|:-)[^}]{0,40}\}?)/ },
  { rule: 'web.scanner', title: 'Ferramenta de ataque identificada', severity: 'medium', points: 10, only: 'ua',
    re: /\b(?:sqlmap|nikto|nuclei|wpscan|dirbuster|gobuster|feroxbuster|acunetix|nessus|masscan|zgrab|havij|ffuf)\b/ },
  { rule: 'web.rce', title: 'Tentativa de execução de comandos', severity: 'high', points: 10,
    re: /(?:[;|&`]|\$\()\s*(?:cat|wget|curl|bash|sh|nc|whoami|powershell|cmd(?:\.exe)?|certutil)\s+[\w/.\-$]|\bcmd(?:\.exe)?\s*\/c\b|\bxp_cmdshell\b|allow_url_include|auto_prepend_file|powershell(?:\.exe)?\s+-/ },
  { rule: 'web.traversal', title: 'Tentativa de acesso a arquivos do sistema', severity: 'high', points: 5,
    re: /(?:\.\.\/){2,}|\/etc\/passwd|\/windows\/(?:win\.ini|system32)|php:\/\/(?:input|filter)/ },
  { rule: 'web.sqli', title: 'Tentativa de SQL injection', severity: 'high', points: 5,
    re: /\bunion\b(?:\s|\/\*.*?\*\/)+(?:all\s+)?select\b|'\s*(?:or|and)\s+['\d][^&]*=|\bwaitfor\s+delay\b|\bsleep\s*\(\s*\d|\bbenchmark\s*\(|information_schema|;\s*(?:drop|truncate)\s+table|\bextractvalue\s*\(/ },
  { rule: 'web.xss', title: 'Tentativa de XSS', severity: 'medium', points: 4,
    re: /<script\b|javascript:\s*\w+\s*\(|<\w+[^>]*\son(?:error|load|mouseover|focus)\s*=/ },
  { rule: 'web.sensitive', title: 'Procura por arquivo sensível', severity: 'medium', points: 4, only: 'path', exposure: true,
    re: /\/\.(?:env|git|svn|aws|ssh)(?:[./]|$)|\/(?:web(?:\.\w+)?\.config|wp-config\.php|appsettings(?:\.\w+)?\.json)(?:[.~]\w*)?$|\.(?:sql|bak|mdf|pfx|kdbx)$|\/(?:id_rsa|phpinfo\.php)$/ },
  { rule: 'web.webshell', title: 'Procura por webshell conhecido', severity: 'high', points: 5, only: 'path', exposure: true,
    re: /\/(?:cmd|shell|c99|r57|wso|b374k|aspxspy|webshell|china)\.(?:aspx?|ashx|php|jsp)$/ },
];

const THRESHOLDS = {
  notFoundScan: { count: 40, windowMinutes: 2 },
  authFailures: { count: 30, windowMinutes: 5 },
  loginPosts: { count: 20, windowMinutes: 5 },
  requestFlood: { count: 1500, windowMinutes: 1 },
  windowsLogonFailures: { count: 10, windowMinutes: 10 },
};

const SHELLS = /[\\/](?:cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32|certutil|bitsadmin|whoami|net1?|nltest|curl|wmic|systeminfo|tasklist|ipconfig)\.exe$/i;

/** Mantém contadores por origem em janelas deslizantes e devolve achados. */
export class Detector {
  constructor({ thresholds = {}, loginPaths = [], blockScore = 10, maxKeys = 50_000 } = {}) {
    this.thresholds = { ...THRESHOLDS, ...thresholds };
    this.loginPaths = loginPaths.map((p) => p.toLowerCase());
    this.blockScore = blockScore;
    this.maxKeys = maxKeys;
    this.windows = new Map();
  }

  /** Soma `value` à janela e devolve o total vigente. */
  #add(key, time, windowMs, value = 1) {
    let w = this.windows.get(key);
    // Reinserir mantém o Map em ordem de uso, para descartar os mais antigos.
    if (w) this.windows.delete(key); else w = { items: [], total: 0, windowMs };
    this.windows.set(key, w);
    if (this.windows.size > this.maxKeys) this.windows.delete(this.windows.keys().next().value);
    // Agrupa por segundo para limitar memória em floods.
    const sec = Math.floor(time / 1000) * 1000;
    const last = w.items.at(-1);
    if (last?.t === sec) last.n += value; else w.items.push({ t: sec, n: value });
    w.total += value;
    while (w.items.length && w.items[0].t <= time - windowMs) w.total -= w.items.shift().n;
    return w.total;
  }

  #total(key, now) {
    const w = this.windows.get(key);
    return w ? w.items.reduce((n, i) => n + (i.t > now - w.windowMs ? i.n : 0), 0) : 0;
  }

  /** True uma vez a cada vez que o limite é atingido; zera a janela em seguida. */
  #exceeds(name, actor, time) {
    const { count, windowMinutes } = this.thresholds[name];
    const key = `${name}|${actor}`;
    if (this.#add(key, time, windowMinutes * MIN) < count) return false;
    this.windows.delete(key);
    return true;
  }

  prune(now) {
    for (const [key, w] of this.windows) {
      if (!w.items.length || w.items.at(-1).t <= now - w.windowMs) this.windows.delete(key);
    }
  }

  forget(actor) {
    for (const key of this.windows.keys()) if (key.endsWith(`|${actor}`)) this.windows.delete(key);
  }

  process(event) {
    const actor = actorOf(event.ip ?? '');
    const found = event.kind === 'http' ? this.#http(event, actor) : this.#windows(event, actor);
    return found.map((f) => {
      const score = actor && f.points ? this.#add(`score|${actor}`, event.time, 10 * MIN, f.points) : 0;
      return {
        rule: f.rule, title: f.title, severity: f.severity, evidence: f.evidence,
        time: event.time, actor: actor ?? f.subject ?? 'servidor',
        // Atrás de proxy, a conexão chega do proxy: o firewall local não alcança o atacante.
        block: Boolean(actor) && score >= this.blockScore && !event.viaProxy,
        viaProxy: Boolean(event.viaProxy),
      };
    });
  }

  #http(e, actor) {
    const out = [];
    const path = decode(e.path);
    const full = `${path}?${decode(e.query)}`;
    const ua = e.ua.toLowerCase();
    const evidence = `${e.method} ${e.path}${e.query ? `?${e.query}` : ''} → ${e.status} | ${e.host} | ${e.ua}`.slice(0, 600);
    for (const s of SIGNATURES) {
      const hit = s.only === 'ua' ? s.re.test(ua)
        : s.only === 'path' ? s.re.test(path)
          : s.re.test(full) || (s.ua && s.re.test(ua));
      if (!hit) continue;
      const exposed = s.exposure && e.status === 200;
      out.push({
        rule: exposed ? `${s.rule}.exposed` : s.rule,
        title: exposed ? 'Arquivo sensível pode estar exposto (resposta 200): verifique' : s.title,
        severity: exposed ? 'critical' : s.severity, points: s.points, evidence,
      });
    }
    if (e.status === 404 && this.#exceeds('notFoundScan', actor, e.time)) {
      out.push({ rule: 'web.scan', title: 'Varredura de páginas inexistentes', severity: 'medium', points: 10, evidence });
    }
    // 401 com win32 5 ou 2148074254 é o início normal da autenticação integrada do Windows.
    const handshake = e.status === 401 && [5, 2148074254].includes(e.win32);
    if ((e.status === 401 || e.status === 403) && !handshake && this.#exceeds('authFailures', actor, e.time)) {
      out.push({ rule: 'web.auth-failures', title: 'Muitas respostas de acesso negado', severity: 'high', points: 10, evidence });
    }
    if (e.method === 'POST' && this.loginPaths.includes(path) && this.#exceeds('loginPosts', actor, e.time)) {
      out.push({ rule: 'web.login-bruteforce', title: 'Possível força bruta no login do site', severity: 'high', points: 10, evidence });
    }
    if (this.#exceeds('requestFlood', actor, e.time)) {
      out.push({ rule: 'web.flood', title: 'Volume anormal de requisições', severity: 'high', points: 10, evidence });
    }
    return out;
  }

  #windows(e, actor) {
    const d = e.data ?? {};
    const user = [d.TargetDomainName, d.TargetUserName].filter(Boolean).join('\\');
    const by = [d.SubjectDomainName, d.SubjectUserName].filter(Boolean).join('\\');
    const one = (rule, severity, title, evidence, subject) => [{ rule, severity, title, evidence: evidence.slice(0, 600), subject }];
    const provider = e.provider ?? '';

    if (/Windows Defender/i.test(provider)) {
      if (e.eventId === 1116 || e.eventId === 1117) {
        return one('win.malware', 'critical', 'Defender detectou malware', `${d['Threat Name'] ?? ''} | ${d.Path ?? ''}`);
      }
      if ([5001, 5010, 5012].includes(e.eventId)) {
        return one('win.defender-off', 'critical', 'Proteção do Defender foi desativada', `Evento ${e.eventId}`);
      }
      return [];
    }
    if (/Service Control Manager/i.test(provider)) {
      return e.eventId === 7045
        ? one('win.service', 'medium', 'Novo serviço instalado', `${d.ServiceName ?? ''} | ${d.ImagePath ?? ''} | conta ${d.AccountName ?? ''}`, d.ServiceName)
        : [];
    }
    // IDs como 104 e 1102 existem em outros provedores; só valem estes.
    if (/Eventlog$/i.test(provider)) {
      return e.eventId === 1102 || e.eventId === 104
        ? one('win.log-cleared', 'critical', 'Log de eventos foi apagado', `Canal ${d.Channel ?? e.channel} | por ${by || 'desconhecido'}`)
        : [];
    }
    if (!/Security-Auditing$/i.test(provider)) return [];

    switch (e.eventId) {
      case 4625: {
        const source = actor ?? 'origem-desconhecida';
        this.#add(`logonFail|${source}`, e.time, 30 * MIN);
        if (!this.#exceeds('windowsLogonFailures', source, e.time)) return [];
        return [{
          rule: 'win.bruteforce', severity: 'high', points: 10, title: 'Força bruta em contas do Windows',
          evidence: `Última conta: ${user} | tipo de logon ${d.LogonType ?? '?'}`, subject: source,
        }];
      }
      case 4624: {
        const failures = actor ? this.#total(`logonFail|${actor}`, e.time) : 0;
        if (failures < 5 || /\$$/.test(d.TargetUserName ?? '') || d.TargetUserSid === 'S-1-5-7') return [];
        this.windows.delete(`logonFail|${actor}`);
        return one('win.logon-after-failures', 'critical', 'Logon com sucesso após várias falhas',
          `${user} após ${failures} falhas | tipo de logon ${d.LogonType ?? '?'}`);
      }
      case 4720: return one('win.user-created', 'high', 'Conta de usuário criada', `${user} | por ${by}`, user);
      case 4728: case 4732: case 4756: {
        // Compara por SID: o nome do grupo muda conforme o idioma do Windows.
        if (!/^S-1-5-32-544$|-(?:512|518|519)$/.test(d.TargetSid ?? '')) return [];
        return one('win.admin-added', 'critical', 'Conta adicionada a grupo de administradores',
          `${d.MemberName && d.MemberName !== '-' ? d.MemberName : d.MemberSid} → ${user} | por ${by}`, d.MemberSid);
      }
      case 4740: return one('win.lockout', 'medium', 'Conta bloqueada por tentativas de senha', `${d.TargetUserName} | origem ${d.TargetDomainName}`, d.TargetUserName);
      case 4698: return one('win.task', 'medium', 'Tarefa agendada criada', `${d.TaskName} | por ${by}`, d.TaskName);
      case 4688: {
        if (!/[\\/](?:w3wp|httpd|nginx|php|php-cgi|dotnet|java|tomcat\d*)\.exe$/i.test(d.ParentProcessName ?? '') || !SHELLS.test(d.NewProcessName ?? '')) return [];
        return one('win.web-shell-exec', 'critical', 'Servidor web executou comando do sistema (possível invasão)',
          `${d.ParentProcessName} → ${d.NewProcessName} | ${d.CommandLine ?? ''}`, d.ParentProcessName);
      }
      default: return [];
    }
  }
}
