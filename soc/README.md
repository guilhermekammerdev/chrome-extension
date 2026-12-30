# SOC local para Windows Server

Detecta sinais de invasão em um servidor Windows que hospeda sites ou APIs, registra alertas em um painel e bloqueia os IPs atacantes no Firewall do Windows. Usa Node.js e PowerShell, sem dependências externas.

> **Situação:** a lógica, o painel e a integração foram testados em Linux, com os comandos do Windows simulados. Os instaladores tiveram apenas a sintaxe verificada. **Falta validar em um Windows Server real**: instale primeiro em homologação.

## O que ele detecta

| Fonte | Detecções |
| --- | --- |
| Logs do IIS, Nginx ou Apache | SQL injection, XSS, leitura de arquivos do sistema, execução de comandos, Log4Shell, ferramentas de ataque, procura por webshell e arquivos sensíveis, varredura, força bruta e excesso de requisições |
| Eventos do Windows | Força bruta em contas, logon após várias falhas, novo usuário ou administrador, novo serviço ou tarefa agendada, log apagado, malware ou proteção desligada no Defender, servidor web executando comandos |
| Pastas dos sites | Arquivos executáveis novos ou alterados e conteúdo típico de webshell |
| O próprio SOC | Coletor parado, firewall desligado ou bloqueio não aplicado |

## Instalar

1. Instale o Node.js LTS (22.13 ou superior) em `Program Files`.
2. Copie a pasta `soc` para o servidor e abra o PowerShell **como administrador** dentro dela.
3. Execute, trocando os valores pelos seus:

```powershell
powershell -ExecutionPolicy Bypass -Command "& .\windows\Install-Soc.ps1 -WebRoot 'C:\inetpub\wwwroot' -NeverBlock 'IP.DO.ESCRITORIO','IP.DA.VPN' -ConfigureAudit"
```

4. Guarde o token exibido e abra `http://127.0.0.1:8787` no próprio servidor. O painel não aceita acesso pela rede.

`-ConfigureAudit` ativa a auditoria necessária às detecções do Windows. Ela passa a gravar a linha de comando dos processos no log de Segurança, que pode conter senhas passadas como argumento.

## Do modo de observação ao bloqueio

O SOC começa em `observe`: gera alertas e mostra quem *seria* bloqueado, sem tocar no firewall. Deixe assim por uma a duas semanas, depois:

1. Revise os bloqueios simulados e inclua endereços legítimos em `neverBlock`: escritório, VPN, monitoramento, integrações e webhooks de pagamento.
2. **Se usa Cloudflare, outro CDN ou balanceador**, preencha `trustedProxies` com as faixas dele e registre `X-Forwarded-For` no log. Sem isso, o SOC enxerga o proxy como atacante e pode bloquear todos os visitantes. Atrás de proxy, o SOC só alerta; o bloqueio precisa ser feito no proxy.
3. Troque `mode` para `block` e reinicie a tarefa "SOC Local" no Agendador de Tarefas.

Os bloqueios duram 1 hora, depois 24 horas e 7 dias para reincidentes. Redes privadas e os IPs do próprio servidor nunca são bloqueados. Em IPv6, o bloqueio vale para o /64.

**Se bloquear alguém por engano:** desbloqueie no painel ou volte `mode` para `observe`. Em emergência, no PowerShell:

```powershell
Stop-ScheduledTask 'SOC Local'; Disable-ScheduledTask 'SOC Local'
Get-NetFirewallRule -Group 'SOC-Local' | Remove-NetFirewallRule
```

## Configuração

Arquivo: `C:\ProgramData\SOC\config.json`. Reinicie a tarefa após alterar. Exemplo completo em [`config.example.json`](config.example.json).

| Opção | Uso |
| --- | --- |
| `webLogs` | `type`: `iis` (pasta) ou `combined` (arquivo do Nginx/Apache) |
| `webRoots` | Pastas dos sites a vigiar |
| `loginPaths` | Caminhos de login, como `/login`, para detectar força bruta por POST |
| `notify` | Webhook HTTPS. `format`: `slack`, `discord` ou `json`. Envia título e origem, nunca a evidência |
| `thresholds` | Limites: `notFoundScan`, `authFailures`, `loginPosts`, `requestFlood`, `windowsLogonFailures`, cada um com `count` e `windowMinutes` |
| `blockHours`, `retentionDays` | Duração dos bloqueios e retenção do histórico (90 dias) |

Para trocar o token: `node "C:\Program Files\SOC\src\main.js" --config "C:\ProgramData\SOC\config.json" --new-token` e reinicie a tarefa. Falhas ficam em `C:\ProgramData\SOC\data\soc.log`. Para remover tudo, use `windows\Uninstall-Soc.ps1`.

## Limites

- **Não é um WAF.** Ele lê o log depois que a requisição foi atendida: a primeira tentativa sempre chega ao site. Ataques no corpo de um POST não aparecem no log.
- Não substitui atualizações, backup fora do servidor, MFA, antivírus nem correções na aplicação.
- Não segura DDoS; isso exige proteção no provedor ou CDN.
- Quem obtiver acesso de administrador pode desligar o SOC e apagar o histórico. Envie alertas para fora com `notify` e monitore o servidor externamente.
- Se o SOC parar, os bloqueios já aplicados continuam no firewall até ele voltar.
- Publicar uma nova versão do site gera alerta de arquivos alterados. É esperado.
- Evidências contêm IPs e URLs, que podem ser dados pessoais (LGPD). O acesso à pasta de dados fica restrito a administradores.

## Testes

```sh
npm test
SOC_TEST_PWSH=/caminho/do/pwsh npm test   # inclui o teste com PowerShell (Linux)
```
