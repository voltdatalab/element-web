# Criação de agentes Pi no Element

Primeira fatia da [direção do Element Agents](https://github.com/fmercurio/claw-tenant/issues/167), acompanhada na [issue 1 deste fork](https://github.com/voltdatalab/element-web/issues/1).

O menu **Criar agente** abre um formulário de nome e descrição. O serviço autentica o dono pela sessão Matrix, provisiona um usuário de bot e uma DM privada criptografada, abre uma conversa Pi Durable e devolve a sala. O Element entra na sala e registra a DM. Novas mensagens do dono são admitidas em uma fila persistente, processadas pelo Pi e respondidas com transação Matrix estável.

A revisão inicial usa Pi Durable 1.5.2, os providers `openai` e `anthropic` (chave de API) e `openai-codex` (token de acesso), com o modelo da variável `PI_MODEL`. As ferramentas de shell e arquivos pertencem à fatia Firecracker posterior. O estado Pi, a identidade Matrix e as credenciais ficam no serviço.

## Executar o serviço

Usar Node 22.19 ou superior e as dependências do workspace instaladas. Configurar no ambiente do serviço as seguintes variáveis.

| Variável                       | Uso                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `MATRIX_HOMESERVER`            | URL fixa do Synapse da instalação.                                                         |
| `MATRIX_SERVER_NAME`           | Domínio dos IDs Matrix desse servidor.                                                     |
| `MATRIX_ADMIN_TOKEN`           | Credencial de provisionamento de usuários do Synapse, restrita ao backend.                 |
| `ELEMENT_AGENTS_ALLOWED_USERS` | MXIDs autorizados a criar agentes, separados por vírgula.                                  |
| `PI_PROVIDER`                  | `openai` (padrão do código), `openai-codex` ou `anthropic`.                                |
| `OPENAI_API_KEY`               | Credencial para o provider `openai`.                                                       |
| `ANTHROPIC_API_KEY`            | Chave da API Anthropic, somente para o backend.                                            |
| `PI_CODEX_ACCESS_FILE`         | Caminho de arquivo privado com `access` e `expires` em milissegundos, para `openai-codex`. |
| `PI_MODEL`                     | ID do modelo no catálogo Pi fixado.                                                        |
| `ELEMENT_AGENTS_STATE_DIR`     | Diretório privado persistente, padrão `./state`.                                           |
| `HOST` / `PORT`                | Bind do serviço, padrão `127.0.0.1:8787`.                                                  |

```sh
pnpm --filter @voltdatalab/element-agents start
```

Para usar Anthropic, definir `PI_PROVIDER=anthropic` e, por exemplo, `PI_MODEL=claude-sonnet-4-6`. Injetar `ANTHROPIC_API_KEY` no ambiente privado do processo `agents` (no Compose, repassar a variável ao serviço por um override privado). Não colocar a chave no Element, no repositório ou nos logs. Tokens de assinatura Pro/Max, Bearer, OAuth e federação não são alternativas à chave. A instalação Codex continua selecionando `openai-codex` explicitamente.

### Troca de provedor: contexto vazio na mesma DM

1. Em uma instalação Codex existente, iniciar **esta versão primeiro com o provedor e modelo originais**, no mesmo `ELEMENT_AGENTS_STATE_DIR`. O serviço verifica o catálogo e a credencial local e, sob o lock do escritor, lê em modo somente leitura o par provedor/modelo das raízes de destino existentes de todas as DMs e revisões de sala ativas ou em verificação. Não abre o executor de tarefas durante essa inspeção. Só então registra o provedor responsável pelas filas antigas. Se o cadastro existir sem esse registro, a partida direta em Anthropic é recusada (`provider_transition_requires_original`). Se o primeiro boot selecionar `openai` por engano e encontrar uma raiz Codex, recusa o vínculo; corrigir para `openai-codex` e tentar novamente, sem editar o banco. Esta sequência não migra instalações legadas que já gravavam Anthropic em `pi.sqlite`.
2. Parar de enviar mensagens, deixar o provedor atual concluir as entregas e revogar compartilhamentos ativos com `!clawdia revogar <sala>`; aguardar as confirmações na DM. Parar o escritor atual normalmente. Manter o diretório inteiro, inclusive `agents.sqlite`, o cursor e as chaves Matrix. Não editar filas, mover bancos Pi ou iniciar um segundo processo.
3. Configurar `PI_PROVIDER=anthropic`, o `PI_MODEL` Anthropic e a chave de API privada como acima. Iniciar o mesmo serviço. Antes de abrir clientes, retomar o Pi ou atender HTTP, o escritor verifica **toda a instalação**: mensagem sem entrega (inclusive com resposta pronta), arquivo pendente, controle sem confirmação, sala ativa/em verificação, turno de sala pendente, em envio ou incerto impedem a troca (`provider_transition_busy`). Nada é reenfileirado no destino. Na recusa, restaurar a configuração anterior e concluir no provedor de origem. Uma publicação `uncertain` pode não se resolver sozinha: manter a troca bloqueada até reconciliação autorizada; não apagar o registro para liberar.
4. Quando o agente estiver pronto, enviar **uma nova mensagem** pelo compositor, não uma resposta a evento. A DM e os eventos continuam no Matrix. Para cada agente, a primeira mensagem usa uma raiz nova em `<id>/pi-anthropic-<época>.sqlite`. O caminho de uma nova época Anthropic deve estar livre na troca. A primeira abertura registra a identidade Pi para aquela DM e época antes de retomar tarefas. No reinício, uma raiz populada só é aceita se tiver a identidade registrada; a simples coincidência de provedor e modelo não basta (`anthropic_root_continuity`). Reiniciar sem mudar de provedor conserva a época, as filas e a conversa. Na saída de Codex para Anthropic, o serviço lê **somente a identificação da raiz** de cada DM Codex existente (modelo e `pi.provider.sessionId`), sem copiar o histórico, reconfigurar a raiz ou retomar tarefas. Grava a identidade esperada e a época de saída em `agents.sqlite` na mesma transação. Durante o atendimento Anthropic não abre o arquivo Codex.
5. **Reversão:** repetir o esvaziamento das filas e a parada, restaurar `PI_PROVIDER=openai-codex`, o `PI_MODEL` original e `PI_CODEX_ACCESS_FILE`, e iniciar no mesmo diretório, com esta versão. Não fazer downgrade do binário. O Codex retoma `<id>/pi.sqlite` sem importar turnos Anthropic. Se uma raiz Codex já comissionada desaparecer, ficar sem raiz ou for substituída por outra sessão, a validação recusa a reversão em vez de criar uma conversa vazia (`codex_root_continuity`). Nesse caso, preservar os bancos e recuperar o estado original por procedimento autorizado. Uma DM criada somente sob Anthropic não tem uma raiz Codex registrada: o rollback exige arquivo ausente ou apenas o esquema inicial comprovadamente vazio. Se encontrar uma raiz já populada, mesmo de `openai-codex` no modelo correto, recusa a troca antes de alterar a época. Não aprende a identidade a partir desse arquivo; a primeira raiz legítima é registrada antes de retomar tarefas. Se alguma raiz de destino for incompatível, o preflight falha antes de gravar a época ou retomar tarefas. Um rollback recusado por modelo Codex incorreto deixa o vínculo Anthropic intacto: restaurar a configuração Anthropic reabre a mesma conversa. Isso não é uma garantia contra falhas operacionais posteriores à validação. Outra troca para Anthropic inicia outra época vazia; não apaga a anterior. Para reativar salas compartilhadas, autorizar nova revisão com o provedor já selecionado.

**Provisionamento interrompido.** Em uma DM Codex ainda não comissionada ou na primeira abertura de uma DM dentro da mesma época Anthropic, `Harness.open` pode ter criado o esquema SQLite sem chegar a `harness.root()`. Se os contadores e tabelas ainda estiverem no estado inicial do Pi Durable 1.5.2, o boot pode concluir essa DM sem interromper as demais. Isso não libera um banco com registros parciais, tabelas adicionais ou raiz incompatível. Se o processo parar **depois** de criar a raiz, mas **antes** de registrar sua identidade em `agents.sqlite`, ou se a época Anthropic vier de uma versão sem esse registro, o serviço não adota automaticamente a raiz populada. Preservar o estado para reconciliação autorizada; não excluir arquivos ou editar o registro para contornar a recusa. O controle de continuidade não é backup nem hash do histórico: identifica a sessão original, não detecta uma cópia antiga da mesma sessão nem adulteração privilegiada. Não atesta perdas anteriores ao primeiro registro. Uma época de troca Codex → Anthropic iniciada por versão sem registro de saída não fornece prova para rollback automático.

**Fronteira Matrix.** Na troca e na reversão, o primeiro lote continua passando pela criptografia. Antes do fim desse lote, uma mensagem só pode entrar se seu ID estiver na timeline do lote com `origin_server_ts` inteiro, estritamente posterior ao corte e não futuro. IDs antigos ou sem data válida nesse lote ficam bloqueados inclusive no replay. A admissão também verifica a data do evento recebido, no primeiro lote e nos seguintes. O compositor pode enviar `format` e `formatted_body` normais, inclusive para mencionar o agente em sala autorizada; **só `body`**, nunca o HTML, vai ao modelo. Relações de resposta/edição, fallbacks `<mx-reply>`/`<blockquote>`, linhas citadas com `>` e conteúdo com campos desconhecidos são recusados. A revogação pelo dono continua possível. Eventos descartados continuam na sala, sem resposta automática. O corte temporal depende de relógios coerentes no serviço e no homeserver; não autentica a idade de texto colado como mensagem nova. Retirar o backlog antes da troca continua importante. O isolamento é do **histórico Pi**: nome, descrição e ferramentas configuradas continuam disponíveis. Não isola arquivos da máquina nem detecta conteúdo antigo reescrito pelo usuário.

**Prova offline:** `node --test apps/agents/src/providerContext.test.ts` (raiz do repositório). O teste usa cadastro e Pi SQLite reais, duas DMs sintéticas, callbacks de sincronização e transporte Matrix simulado e captura do contexto recebido pelo modelo falso. Não comprova entrega E2EE real, relógios da instalação, autenticação externa nem comportamento da API comercial.

O diretório de estado usa permissões privadas e lock com heartbeat para um único processo escritor. Ao reiniciar, o serviço recupera cadastros, credenciais dos dispositivos, salas, conversas Pi e mensagens pendentes. Uma requisição de criação repetida conserva sua chave e seu corpo. O navegador guarda esse rascunho por usuário na sessão da aba até conseguir abrir a DM.

Ativar `clawdia_agents` no `config.json` do Element e rotear `/clawdia/` na mesma origem para o serviço. Em desenvolvimento, `ELEMENT_AGENTS_URL` configura o proxy do servidor web. A API recebe o access token Matrix da sessão pelo cabeçalho Authorization e consulta `whoami` no homeserver configurado. O corpo do formulário fornece nome e descrição.

## Laboratório no nucleotech-02

O compose tem nome, rede, volumes e portas próprios. Publica Synapse em `127.0.0.1:18008` e a API em `127.0.0.1:18787`. Preparar a configuração do Synapse uma vez, a partir de `apps/agents`.

```sh
docker compose run --rm -e SYNAPSE_SERVER_NAME=clawdia-lab.local -e SYNAPSE_REPORT_STATS=no synapse generate
docker compose up -d synapse
```

Criar o usuário de laboratório pelo `register_new_matrix_user` do Synapse e obter sua credencial administrativa para `MATRIX_ADMIN_TOKEN`. Guardar as variáveis acima em `.env` local, protegido, e então executar `docker compose up -d --build agents`. O admin token pertence somente a este homeserver de laboratório. As portas de loopback podem ser acessadas por túnel SSH.

Para o provider Codex no laboratório, colocar uma cópia autorizada apenas do token de acesso em `/data/codex-access.json`, no volume privado do serviço, com modo `0600` e dono do processo. Definir `PI_PROVIDER=openai-codex`, `PI_CODEX_ACCESS_FILE=/data/codex-access.json` e o `PI_MODEL` existente na instalação. O arquivo tem formato `{"access":"<token>","expires":<epoch em milissegundos>}`. O serviço relê o arquivo a cada resolução de autenticação e recusa tokens a menos de cinco minutos da expiração. A renovação fica com o dono da credencial. O laboratório não recebe refresh token e não altera o perfil Hermes. Uma nova cópia de acesso deve ser provisionada após a renovação da origem.

O arquivo `element.config.example.json` configura o cliente para esse laboratório. O serviço web em desenvolvimento pode usar `ELEMENT_AGENTS_URL=http://127.0.0.1:18787`. Para validar o produto, criar o agente pela interface, enviar uma mensagem na DM e reiniciar o serviço, verificando a continuidade da conversa e da mesma sala.

## Verificação

A CI `Element Agents and Firecracker Lab` roda em todo push para `codex/firecracker-agent-workspace`. O check `element-agents` instala as dependências fixadas no lockfile com Node 26.7.0 e verifica tipos e testes do serviço, incluindo salas compartilhadas e ferramentas de máquina. O check `firecracker-lab` executa os testes Python de worker/guest, confere a sintaxe dos scripts e valida o Compose com `python3 apps/agents/test_compose.py -v`.

Esses checks usam runners descartáveis do GitHub, sem credenciais de modelo ou do laboratório. O teste de integração Matrix que requer credenciais fica ignorado nesse ambiente. A configuração do Compose é validada sem iniciar containers. A publicação continua sendo uma etapa operacional separada, fora desse workflow.

Os testes do store cobrem repetição, conflito e recuperação de provisionamento/fila. O teste Pi usa harness e SQLite reais com provider determinístico. Os testes HTTP verificam identidade, acesso, tamanho de entrada e ausência de segredos na resposta. Os testes do view model e do formulário cobrem abertura, erro, recarga e submissão repetida. O Playwright cobre o fluxo de interface com resposta de provisionamento controlada.

Uma resposta de LLM e uma DM real no laboratório constituem verificações adicionais, registradas na issue com ambiente e versão. O provider determinístico comprova a integração persistente do harness.

Para repetir os testes integrados, usar um arquivo privado do usuário de laboratório com `user_id`, `password` e `access_token`, e definir `CLAWDIA_MATRIX_TEST_CREDENTIALS` com seu caminho. `CLAWDIA_MATRIX_TEST_URL` seleciona o Synapse, com padrão de loopback na porta 18008.

```sh
CLAWDIA_MATRIX_TEST_CREDENTIALS=/caminho/privado/usuario-lab.json node --test --test-force-exit apps/agents/src/matrix.integration.test.ts
BASE_URL=http://127.0.0.1:8088 CLAWDIA_MATRIX_TEST_CREDENTIALS=/caminho/privado/usuario-lab.json pnpm --filter element-web exec playwright test playwright/e2e/agents/live-onboarding.spec.ts --project=Chrome --ignore-snapshots
```

Para validar uma resposta real pela interface, iniciar o serviço normal com o provider e o modelo configurados e acrescentar `CLAWDIA_REAL_MODEL_TEST=1` ao comando Playwright acima. Esse modo verifica uma soma com valores e marcador aleatórios e uma segunda resposta que depende do histórico. O relatório anexa o diálogo de teste e a captura da DM.

O teste de processo também aceita `CLAWDIA_REAL_MODEL_TEST=1` com as variáveis do provider para validar a mesma DM e o histórico Pi após reiniciar o processo com LLM real. Sem essa opção, usa o provider determinístico por importação explícita da fixture. O teste de navegador requer uma API de laboratório iniciada com a mesma fixture, em estado separado. De `apps/agents`, com as demais variáveis Matrix configuradas, esse processo pode ser iniciado assim.

```sh
NODE_ENV=test PI_MODEL=faux-1 OPENAI_API_KEY=integration-fixture-unused node --import ./src/fixtures/faux-model.ts src/server.ts
```

A fixture exige `NODE_ENV=test`. O comando normal do serviço usa o provider configurado no código, e a prova com modelo real precisa ser registrada separadamente.

## Workspace Firecracker por agente

A fatia seguinte está em `firecracker/`, vinculada às issues [#167](https://github.com/fmercurio/claw-tenant/issues/167) e [#145](https://github.com/fmercurio/claw-tenant/issues/145). O [README do worker](./firecracker/README.md) descreve instalação, recursos, isolamento, persistência e aceite pelo navegador.

O override `compose.firecracker.yaml` conecta o container sem privilégios ao socket do worker host. A variável `FIRECRACKER_LAB_SOCKET` ativa o provisionamento de uma máquina por cadastro e as ferramentas Pi de arquivo e reinício. A configuração base preserva a execução da primeira fatia. O worker deve ser instalado e validado antes de ativar esse override.

## Compartilhar uma sala somente com texto

O dono pode convidar o bot usando o Element e autorizar uma sala privada criptografada pela DM original:

```text
!clawdia compartilhar https://matrix.to/#/!id-da-sala
!clawdia revogar https://matrix.to/#/!id-da-sala
```

O comando de compartilhamento registra a audiência atual após conferir os membros locais, a criptografia e a permissão do dono para convidar. A entrada do bot só acontece para o convite indicado pelo dono. Aguarde a confirmação na DM antes de mencionar o agente na sala. O gateway aceita somente eventos descriptografados com menção explícita em `m.mentions.user_ids`; convites e mensagens em outras salas não concedem acesso.

Cada sala e revisão de acesso têm um SQLite Pi próprio em `rooms/<hash-da-sala>/<revisão>/pi.sqlite`. O transcript e as ferramentas de arquivo da DM continuam privados. A sala não instala ferramentas de máquina, não consulta a fila de artefatos e não importa histórico anterior ao vínculo. Os IDs do lote inicial descartado são retidos para impedir sua admissão após uma repetição de sync. O cursor Matrix é persistido depois da admissão local.

Mudanças na audiência ou nos estados de acesso suspendem o vínculo e bloqueiam os turnos antigos. Uma nova autorização cria outra revisão e contexto vazio. Revogar pela DM grava o bloqueio antes de esperar pelo modelo e aborta a conversa compartilhada. A autorização é conferida antes de executar e de entregar, também no despacho ao provider e nos retries. Erros de consulta de permissões suspendem o acesso.

O outbox da sala persiste resposta, destino, revisão e payload cifrado. Uma retomada autorizada usa a mesma transação Matrix. Envios já iniciados quando ocorre revogação ficam identificados como incertos e não são reenviados depois dela. Mensagens já enviadas seguem o histórico Matrix.

Os testes `RoomSharing.test.ts`, `AgentMatrixClient.test.ts`, `store.test.ts` e `pi.test.ts` cobrem identidade, audiência, fila, revogação concorrente, recuperação e isolamento. O cenário `playwright/e2e/agents/shared-agent.spec.ts` usa Synapse descartável, duas instâncias do Element, E2EE real e Pi/SQLite com provider determinístico. As fixtures `shared-model.ts` e `shared-browser-agent.ts` são importadas explicitamente pelo teste; não usam credenciais reais nem o socket Firecracker. Esse teste local não acessa o laboratório.

## Laboratório sintético de memória

O experimento independente em [`../../spikes/scoped-memory`](../../spikes/scoped-memory/README.md) valida
fronteiras de acesso, fontes, correções e persistência com dados inventados, sem LLM ou integração com produção.
O guia contém os comandos reproduzíveis e os limites do que foi exercitado. Não é uma funcionalidade da API.

## Nomes de implantação e estado existente

O prefixo da aplicação é `element-agents`; o worker host usa `firecracker-lab`. O Compose usa o projeto `element-agents`, e o pacote Node é `@voltdatalab/element-agents`. O frontend de exemplo mostra a marca Element Agents. Os volumes padrão acompanham o nome efetivo do projeto, inclusive quando definido por `ELEMENT_AGENTS_PROJECT_NAME` ou `-p`, para isolar instalações diferentes.

A renomeação não altera `/clawdia/agents`, `!clawdia`, a opção `clawdia_agents`, o domínio Matrix existente, MXIDs, dispositivos ou o conteúdo das conversas. Essas identidades e contratos são preservados. As variáveis novas `ELEMENT_AGENTS_ALLOWED_USERS`, `ELEMENT_AGENTS_STATE_DIR`, `ELEMENT_AGENTS_URL` e `FIRECRACKER_LAB_SOCKET` têm precedência; os nomes anteriores continuam aceitos como compatibilidade.

A imagem usa `/data` como padrão por `ELEMENT_AGENTS_DEFAULT_STATE_DIR`. Um diretório explícito em `ELEMENT_AGENTS_STATE_DIR` ou no nome anterior `CLAWDIA_STATE_DIR` tem precedência sobre esse padrão.

Trocar o nome do projeto Compose não migra volumes. Antes de reutilizar uma instalação existente, informar os nomes reais em `ELEMENT_AGENTS_STATE_VOLUME` e `ELEMENT_AGENTS_SYNAPSE_VOLUME`, com `ELEMENT_AGENTS_EXTERNAL_VOLUMES=true`. O Compose anterior gera os nomes `clawdia-element-first-slice_agents-data` e `clawdia-element-first-slice_synapse-data`. Preservar também `MATRIX_SERVER_NAME=clawdia-lab.local`; esse domínio identifica as contas existentes. A configuração mantém esse valor como padrão de compatibilidade.

O override usa o socket canônico `/run/firecracker-lab/worker.sock` dentro do container. Se o host ainda usa o diretório anterior, `FIRECRACKER_LAB_SOCKET_DIR=/run/clawdia-firecracker-lab` seleciona o bind existente sem mover o socket. A migração dos nomes dos serviços e volumes no host exige uma etapa operacional própria; editar estes arquivos não a executa.
