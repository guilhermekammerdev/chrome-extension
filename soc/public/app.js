// Todo dado vindo dos logs é controlado pelo atacante: use apenas textContent.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const SEVERITY = { critical: 'Crítico', high: 'Alto', medium: 'Médio' };
const STATUS = { open: 'Aberto', investigating: 'Em análise', closed: 'Encerrado' };
const BLOCK_STATE = { simulated: 'Simulado', expired: 'Expirado', removed: 'Removido' };
const when = (t) => new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'medium' });
let state = null;
let timer = null;

async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-soc': '1' }, body: JSON.stringify(body) });
  const data = await r.json();
  if (r.status === 401 && path !== '/api/login') { showLogin(); throw new Error('Sessão encerrada.'); }
  if (!r.ok) throw new Error(data.error);
  return data;
}

function showLogin() {
  clearTimeout(timer);
  $('app').hidden = true;
  $('login').hidden = false;
  $('token').focus();
}

async function act(path, body, done) {
  try {
    await api(path, body);
    $('message').textContent = done;
    await refresh();
    if (path.startsWith('/api/alerts')) renderAlerts();
  } catch (error) { $('message').textContent = error.message; }
}

function table(headers, rows, empty) {
  if (!rows.length) return el('p', { className: 'empty', textContent: empty });
  return el('table', {},
    el('thead', {}, el('tr', {}, ...headers.map((h) => el('th', { textContent: h, scope: 'col' })))),
    el('tbody', {}, ...rows.map((cells) => el('tr', {}, ...cells.map((c) => el('td', {}, c))))));
}

function alertItem(a) {
  const note = el('textarea', { rows: 2, value: a.note, maxLength: 2000 });
  const buttons = Object.entries(STATUS).filter(([s]) => s !== a.status).map(([s, label]) => el('button', {
    type: 'button', className: s === 'closed' ? '' : 'quiet',
    textContent: { open: 'Reabrir', investigating: 'Marcar em análise', closed: 'Encerrar' }[s],
    onclick: () => act(`/api/alerts/${a.id}`, { status: s, note: note.value }, `Alerta ${a.id}: ${label.toLowerCase()}.`),
  }));
  buttons.push(el('button', { type: 'button', className: 'quiet', textContent: 'Salvar anotação', onclick: () => act(`/api/alerts/${a.id}`, { status: a.status, note: note.value }, 'Anotação salva.') }));
  const item = el('details', {},
    el('summary', {},
      el('span', { className: `sev ${a.severity}`, textContent: SEVERITY[a.severity] }),
      el('span', { textContent: a.title }),
      el('span', { className: 'when', textContent: when(a.last) }),
      el('span', { className: 'who', textContent: `${a.actor} · ${a.count === 1 ? '1 ocorrência' : `${a.count} ocorrências`} · ${STATUS[a.status]}` })),
    el('div', { className: 'body' },
      el('p', { textContent: `Regra ${a.rule}. Primeira ocorrência em ${when(a.first)}. Evidência mais recente:` }),
      el('pre', { textContent: a.evidence }),
      el('label', {}, 'Anotação', note),
      el('div', { className: 'row' }, ...buttons)));
  item.dataset.id = a.id;
  return item;
}

function renderAlerts() {
  const mode = $('filter').value;
  const list = state.alerts.filter((a) => mode === 'all' || (mode === 'closed') === (a.status === 'closed'));
  $('alert-list').replaceChildren(...(list.length ? list.map(alertItem) : [el('p', { className: 'empty', textContent: 'Nenhum alerta nesta lista.' })]));
}

function render() {
  $('mode').textContent = state.mode === 'block' ? 'Bloqueio automático ativo' : 'Modo de observação: nenhum IP é bloqueado';
  const failing = Object.values(state.health).filter((h) => !h.ok).length;
  const now = Date.now();
  const current = state.blocks.filter((b) => ['active', 'simulated'].includes(b.state) && b.expires > now).length;
  const figure = (n, label, cls = '') => el('div', {}, el('b', { textContent: n.toLocaleString('pt-BR'), className: n ? cls : '' }), el('span', { textContent: label }));
  $('summary').replaceChildren(
    figure(state.counts.critical, 'críticos', 'critical'), figure(state.counts.high, 'altos', 'high'), figure(state.counts.medium, 'médios', 'medium'),
    figure(current, state.mode === 'block' ? 'IPs bloqueados' : 'IPs seriam bloqueados'),
    figure(failing, 'componentes com falha', 'critical'));
  // Não redesenha enquanto alguém lê ou anota um alerta.
  if (!$('alert-list').querySelector('details[open]')) renderAlerts();

  $('block-form').hidden = state.mode !== 'block';
  $('block-list').replaceChildren(table(['Endereço', 'Motivo', 'Origem', 'Início', 'Fim', 'Situação', ''], state.blocks.map((b) => {
    const live = b.state === 'active' || b.state === 'simulated';
    const label = b.state === 'active' ? (b.applied ? 'Bloqueado' : 'Aguardando firewall') : BLOCK_STATE[b.state];
    return [b.actor, b.reason, b.source, when(b.created), when(b.expires), label, live
      ? el('button', { className: 'quiet', textContent: b.state === 'active' ? 'Desbloquear' : 'Descartar', onclick: () => act('/api/unblock', { actor: b.actor }, `${b.actor} liberado.`) }) : ''];
  }), 'Nenhum bloqueio registrado.'));
  $('health-list').replaceChildren(table(['Componente', 'Situação', 'Detalhe', 'Atualizado'], Object.entries(state.health).map(([name, h]) => [
    name, el('span', { className: h.ok ? 'good' : 'critical', textContent: h.ok ? 'Funcionando' : 'Com falha' }), h.detail, when(h.time),
  ]), 'Os componentes ainda estão iniciando.'), el('p', { className: 'empty', textContent: `Desde o início: ${state.events.http.toLocaleString('pt-BR')} requisições web e ${state.events.windows.toLocaleString('pt-BR')} eventos do Windows analisados.` }));
  $('audit-list').replaceChildren(table(['Quando', 'Ação', 'Detalhe'], state.audit.map((a) => [when(a.time), a.action, a.detail]), 'Nenhuma ação registrada.'));
}

async function refresh() {
  clearTimeout(timer);
  try {
    state = await api('/api/state');
    $('login').hidden = true;
    $('app').hidden = false;
    render();
  } catch (error) {
    if ($('app').hidden) return showLogin();
    $('message').textContent = `Sem conexão com o SOC: ${error.message}`;
  }
  timer = setTimeout(refresh, 5000);
  return undefined;
}

function select(name) {
  for (const tab of document.querySelectorAll('[role=tab]')) {
    const on = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(on));
    $(tab.dataset.tab).hidden = !on;
  }
}

$('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/login', { token: $('token').value.trim() });
    $('token').value = '';
    $('login-error').textContent = '';
    await refresh();
  } catch (error) { $('login-error').textContent = error.message; }
});
$('logout').addEventListener('click', async () => { await api('/api/logout', {}).catch(() => {}); showLogin(); });
$('filter').addEventListener('change', renderAlerts);
$('block-form').addEventListener('submit', (e) => {
  e.preventDefault();
  void act('/api/block', { actor: $('block-ip').value, reason: $('block-reason').value, hours: Number($('block-hours').value) }, 'Bloqueio registrado.');
});
for (const tab of document.querySelectorAll('[role=tab]')) tab.addEventListener('click', () => select(tab.dataset.tab));
select('alerts');
void refresh();
