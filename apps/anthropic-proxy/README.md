# Proxy Anthropic do Element Agents

Serviço interno, único dono do login de assinatura Anthropic (Claude Pro/Max) do Element Agents. A API do Element Agents fala com ele em `POST /v1/messages` usando uma chave compartilhada; o proxy acrescenta o token OAuth, aplica a identidade Claude Code portada do Hermes Agent e devolve a resposta com os nomes de ferramenta originais.

Operação completa (arquitetura, aviso de risco, login, sonda, ativação, volta ao Codex e substituição do login): [`apps/agents/README.md`](../agents/README.md#login-anthropic-por-assinatura-claude-promax-via-proxy).

## Comandos

| Comando                  | Uso                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `cli.ts serve` (padrão)  | Servidor HTTP: `POST /v1/messages` e `GET /health`.                                        |
| `cli.ts login`           | Login PKCE (_copy code_), num terminal privado e **com o servidor parado** (trava).        |
| `cli.ts login --replace` | Substitui um login que ainda funciona. Um login gasto (`login_required`) dispensa a flag.  |
| `cli.ts probe`           | Uma requisição mínima com uma ferramenta pelo proxy; imprime `status=... extra_usage=...`. |

## Arquivos

| Arquivo                 | Conteúdo                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `claudeCodeIdentity.ts` | Porte das transformações OAuth do Hermes Agent (MIT, atribuição no cabeçalho).                                 |
| `responseRestore.ts`    | Volta dos nomes de ferramenta no SSE (por linha completa, imune a fronteiras de chunk) e no JSON.              |
| `StoreLock.ts`          | Trava exclusiva de dono único (`flock` no diretório da credencial), liberada pelo kernel se o processo morrer. |
| `CredentialFile.ts`     | Arquivo único `0600`, gravação atômica (temporário, fsync, rename, fsync do diretório), troca condicional.     |
| `CredentialManager.ts`  | Refresh single-flight; registro `renewing` sem token antes do POST; persistência antes do uso; falha fechada.  |
| `anthropicOAuth.ts`     | PKCE (`state` independente do verificador) e refresh, com o mesmo cliente OAuth do Pi 1.5.2.                   |
| `hiddenInput.ts`        | Leitura do código colado sem eco.                                                                              |
| `service.ts`            | `serve`: trava, carga da credencial e escuta.                                                                  |
| `server.ts`             | HTTP, autenticação do cliente em tempo constante, allowlist de cabeçalhos, logs sem conteúdo.                  |

## Testes

Offline, com upstream e endpoint de token falsos: `pnpm --filter @voltdatalab/anthropic-proxy test:unit`. Tipos: `pnpm --filter @voltdatalab/anthropic-proxy lint:types`.
