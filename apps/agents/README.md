# Criação de agentes Pi no Element

Primeira fatia da [direção do Element Agents](https://github.com/fmercurio/claw-tenant/issues/167), acompanhada na [issue 1 deste fork](https://github.com/voltdatalab/element-web/issues/1).

O menu **Criar agente** abre um formulário de nome e descrição. O serviço autentica o dono pela sessão Matrix, provisiona um usuário de bot e uma DM privada criptografada, abre uma conversa Pi Durable e devolve a sala. O Element entra na sala e registra a DM. Novas mensagens do dono são admitidas em uma fila persistente, processadas pelo Pi e respondidas com transação Matrix estável.

A revisão inicial usa Pi Durable 1.5.2, os providers `openai` (API key) e `openai-codex` (token de acesso), com o modelo da variável `PI_MODEL`. As ferramentas de shell e arquivos pertencem à fatia Firecracker posterior. O estado Pi, a identidade Matrix e as credenciais ficam no serviço.

## Executar o serviço

Usar Node 22.19 ou superior e as dependências do workspace instaladas. Configurar no ambiente do serviço as seguintes variáveis.

| Variável                       | Uso                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `MATRIX_HOMESERVER`            | URL fixa do Synapse da instalação.                                                         |
| `MATRIX_SERVER_NAME`           | Domínio dos IDs Matrix desse servidor.                                                     |
| `MATRIX_ADMIN_TOKEN`           | Credencial de provisionamento de usuários do Synapse, restrita ao backend.                 |
| `ELEMENT_AGENTS_ALLOWED_USERS` | MXIDs autorizados a criar agentes, separados por vírgula.                                  |
| `PI_PROVIDER`                  | `openai` (padrão) ou `openai-codex`.                                                       |
| `OPENAI_API_KEY`               | Credencial para o provider `openai`.                                                       |
| `PI_CODEX_ACCESS_FILE`         | Caminho de arquivo privado com `access` e `expires` em milissegundos, para `openai-codex`. |
| `PI_MODEL`                     | ID do modelo no catálogo Pi fixado.                                                        |
| `ELEMENT_AGENTS_STATE_DIR`     | Diretório privado persistente, padrão `./state`.                                           |
| `HOST` / `PORT`                | Bind do serviço, padrão `127.0.0.1:8787`.                                                  |

```sh
pnpm --filter @voltdatalab/element-agents start
```

O diretório de estado usa permissões privadas e lock com heartbeat para um único processo escritor. Ao reiniciar, o serviço recupera cadastros, credenciais dos dispositivos, salas, conversas Pi e mensagens pendentes. Uma requisição de criação repetida conserva sua chave e seu corpo. O navegador guarda esse rascunho por usuário na sessão da aba até conseguir abrir a DM.

Ativar `clawdia_agents` no `config.json` do Element e rotear `/clawdia/` na mesma origem para o serviço. Em desenvolvimento, `ELEMENT_AGENTS_URL` configura o proxy do servidor web. A API recebe o access token Matrix da sessão pelo cabeçalho Authorization e consulta `whoami` no homeserver configurado. O corpo do formulário fornece nome e descrição.

## Laboratório no nucleotech-02

O compose tem nome, rede, volumes e portas próprios. Publica Synapse em `127.0.0.1:18008` e a API em `127.0.0.1:18787`. Preparar a configuração do Synapse uma vez, a partir de `apps/agents`.

```sh
docker compose run --rm -e SYNAPSE_SERVER_NAME=clawdia-lab.local -e SYNAPSE_REPORT_STATS=no synapse generate
docker compose up -d synapse
```

Criar o usuário de laboratório pelo `register_new_matrix_user` do Synapse e obter sua credencial administrativa para `MATRIX_ADMIN_TOKEN`. Guardar as variáveis acima em `.env` local, protegido, e então executar `docker compose up -d --build agents`. O admin token pertence somente a este homeserver de laboratório. As portas de loopback podem ser acessadas por túnel SSH.

No modo legado (antes do primeiro login próprio da API), colocar uma cópia autorizada apenas do token de acesso em `/data/codex-access.json`, no volume privado do serviço, com modo `0600` e dono do processo. Definir `PI_PROVIDER=openai-codex`, `PI_CODEX_ACCESS_FILE=/data/codex-access.json` e o `PI_MODEL` existente na instalação. O arquivo tem formato `{"access":"<token>","expires":<epoch em milissegundos>}`. O serviço relê o arquivo a cada resolução de autenticação e recusa tokens a menos de cinco minutos da expiração. A renovação fica com o dono da credencial. O laboratório não recebe refresh token e não altera o perfil Hermes. Uma nova cópia de acesso deve ser provisionada após a renovação da origem.

O arquivo `element.config.example.json` configura o cliente para esse laboratório. O serviço web em desenvolvimento pode usar `ELEMENT_AGENTS_URL=http://127.0.0.1:18787`. Para validar o produto, criar o agente pela interface, enviar uma mensagem na DM e reiniciar o serviço, verificando a continuidade da conversa e da mesma sala.

## Login Codex da API no CapRover

Procedimento operacional para Felippe, **somente após autorização de deploy**. Os testes offline abaixo não fazem login nem demonstram que a conta consegue usar o modelo.

1. No CapRover, identifique **apenas a aplicação da API `element-agents`**. Antes de alterar a aplicação, registre a imagem atual `img-captain-element-agents:1` **e confira o ID imutável no host**. Preserve essa imagem, os mounts, a configuração anterior e o arquivo de acesso legado privado. Não copie o conteúdo das credenciais. Não publique o frontend, Synapse ou worker; mantenha uma única réplica escritora no mesmo volume `/data`, sem sobreposição durante a troca de imagem.
2. Implante a imagem da API revisada, construída com `apps/agents/Dockerfile` a partir da raiz. Mantenha o `PI_MODEL` atual e `PI_PROVIDER=openai-codex`. Defina `PI_CODEX_OAUTH_FILE=/data/codex-service/oauth.json` no ambiente da API. Esse caminho é exclusivo do serviço, em diretório privado do usuário `node` e distinto de `PI_CODEX_ACCESS_FILE`. Não substitua o arquivo legado: ele mantém a compatibilidade antes do primeiro login e permite voltar à imagem anterior enquanto o acesso legado for válido. Não monte diretórios do Hermes.
3. **Felippe, em seu próprio TTY privado, sem gravação**, selecione o container ativo da API revisada. Não use console compartilhado, executor de agente, CI, `tee`, redirecionamentos, debug HTTP, tracing ou telemetria. No host autorizado, substitua `CONTAINER_DA_API` pelo identificador verificado e execute:

    ```sh
    docker exec -it --user node --workdir /app CONTAINER_DA_API \
        env -i PATH=/usr/local/bin:/usr/bin:/bin PI_PROVIDER=openai-codex \
        PI_CODEX_OAUTH_FILE=/data/codex-service/oauth.json node apps/agents/src/codex-device-login.ts
    ```

    A CLI apresenta somente `https://auth.openai.com/codex/device` e o código. Abra pessoalmente esse endereço e confirme a conta destinada ao serviço. Não envie código, URL de sessão, captura de tela ou tokens por chat. A CLI usa o device flow nativo do Pi, não abre servidor de callback e não consulta credenciais Hermes. Entrega os tokens diretamente ao store do serviço. A saída de sucesso é o status `0`, sem recibo com segredos. Em caso de falha ou expiração (limite de 15 minutos; 30 segundos por requisição), confira o status, o TTY e a configuração sem exibir arquivos; inicie um novo login privado se necessário.

4. Após o login, abra **duas DMs privadas e criptografadas já existentes**, uma de cada agente alvo. Em cada DM, envie um desafio sintético distinto e confirme a resposta do bot correto com o resultado solicitado. A mensagem fixa de falha não conta. Não crie agentes ou salas; não envie os desafios em sala compartilhada. Registre somente imagem e resultado por DM, sem diálogo nem identificação privada.
5. Se houver regressão, interrompa a nova réplica, restaure no CapRover a imagem anterior pelo ID conferido e as variáveis/mounts anteriores da **API apenas**. Preserve `/data` e o novo arquivo privado separado; o binário antigo usa `PI_CODEX_ACCESS_FILE`, não o refresh token. Se o acesso legado expirou, voltar à imagem não restabelece por si só o modelo. Não reverta bancos ou identidades. Confirme uma só réplica e repita o teste nas duas DMs.

O primeiro login prepara a credencial antes de criar o marcador permanente `/data/codex-service.initialized`. Uma falha de escrita antes dessa confirmação mantém o acesso legado; depois dela, a API retoma uma ativação interrompida e nunca usa o legado para contornar perda ou revogação. Preserve o marcador junto com o volume; não edite arquivos `.pending` manualmente. A renovação usa o Pi nativo em um worker dedicado, com POST restrito ao endpoint de tokens e sem seguir redirecionamentos. O Dockerfile verifica a trava `/usr/bin/flock` como usuário `node` durante a construção.

Testes offline do login e da renovação (sem TTY, rede ou credenciais reais): `cd apps/agents && node --test src/codex-device-login.test.ts src/ServiceCodexCredentials.test.ts`.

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

O outbox da sala persiste resposta, destino, revisão e payload cifrado. O identificador de transação continua estável, mas não autoriza repetir um envio. Mensagens já enviadas seguem o histórico Matrix.

### Recuperação de turnos após interrupção

| Último registro durável                                                                  | Classificação no restart | Ação automática                                                                                              |
| ---------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| Pedido admitido na versão nova, antes da reserva de execução                             | `resumable`              | Revalidar acesso; executar uma vez se a conversa estiver ociosa.                                             |
| Reserva de execução sem resposta final comprovada (inclui modelo ou ferramenta em curso) | `execution_lost`         | Reter o pedido original e a chave do evento; não submeter novamente ao Pi.                                   |
| Resposta gravada pela API, sem reserva de envio                                          | `resumable`              | Revalidar acesso; enviar sem abrir Pi.                                                                       |
| Reserva anterior ao PUT ou upload, sem confirmação SQLite                                | `delivery_uncertain`     | Reter sem reenviar, refazer upload ou chamar ferramentas; vale mesmo se o processo caiu antes de transmitir. |
| Entrega confirmada, evento duplicado ou revisão bloqueada                                | Terminal                 | Não executar nem publicar novamente.                                                                         |

As reservas são confirmadas **antes** do efeito. A garantia é de **no máximo uma tentativa da API por efeito**, não entrega garantida nem prova de recebimento remoto. No corte entre a conclusão do Pi e a gravação no outbox, a API lê `pi.sqlite` em modo somente leitura. Só importa texto de uma submissão `input/done` única da conversa raiz, com o mesmo ID de evento, a entrada original exata e uma geração `pi.generation` terminal e concluída dentro daquele turno. O `byTaskId` da resposta deve identificar essa geração, e o `entryId` do resultado deve apontar de volta à mesma resposta. Um ponteiro para outro turno não vale, mesmo quando os pedidos têm texto idêntico. Usa o banco da DM ou da revisão autorizada da sala, nunca a última mensagem do histórico. Registro ausente, parcial ou ambíguo continua `execution_lost`; não há nova chamada ao Pi. Repetir explicitamente um pedido com outro ID constitui um novo turno. Não apagar registros de deduplicação nem restaurar um snapshot anterior a efeitos externos para retomar o serviço.

Artefatos novos pertencem ao evento de origem. Upload e publicação de cada arquivo reservam, na mesma transação, o arquivo e o turno da DM; confirmar o upload libera a publicação e confirmar a publicação libera o próximo efeito. Uma incerteza interrompe a sequência inteira. As confirmações de comandos na DM também reservam o envio antes do PUT; entrar em uma sala continua condicionado à consulta das salas já ingressadas. Salas compartilhadas só entregam texto e mantêm todas as verificações de audiência e revisão.

No Pi Durable 1.5.2, não basta remover `harness.resume()`: `submit`, `wait` e `abort` também ativam o scheduler inteiro. A abertura consulta `inspect()` ainda pausado; tarefas vivas (inclusive geração, resultado diferido ou ferramenta) ou submissões em fila/colocadas impedem devolver o harness. Nenhuma dessas tarefas é retomada; as ferramentas da máquina também declaram replay inseguro. Uma conversa Pi em quarentena pode bloquear novos pedidos nessa conversa; pedidos não iniciados continuam retidos, sem limpar o histórico ou criar um contexto substituto. Na DM e em cada revisão de sala, a fila entrega respostas prontas antes de abrir Pi para os pedidos sem resposta; estes mantêm a ordem de admissão, inclusive após falha de abertura.

A criação só confirma `ready` com máquina configurada após um `ensure` bem-sucedido e registrado em `provisioned_machines`. Um `room_id` não é esse recibo. Uma criação interrompida sem trabalho admitido volta a tentar o provisionamento. Um dispositivo com trabalho admitido pode entregar seu outbox sem iniciar máquina; na ausência de recibo, permanece `preparing` até uma nova tentativa explícita de criação ou a preparação de um turno real.

**Migração e reversão.** Sob o lock do escritor, a primeira abertura acrescenta `artifacts.event_id`, a visão de contagens e um gatilho de compatibilidade; preserva as tabelas, IDs e conteúdo. Na base anterior, DM sem resposta e sala pendente sem resposta não provam ausência de execução. DM com resposta não entregue, artefatos pendentes sem vínculo e confirmações já preparadas não provam ausência de envio. Todos ficam retidos na classe conservadora correspondente. Na sala antiga, `pending` com resposta prova ausência de PUT, pois o binário anterior gravava `sending` antes da chamada. `sending` e `uncertain` migram para `delivery_uncertain`.

Com o serviço **parado**, em `apps/agents`, use `node src/turnRecovery.ts status <diretório-de-estado>` para ler somente contagens por escopo e classe (lista vazia se drenado). O diagnóstico não contém IDs, caminhos, mensagens, respostas, ciphertext, credenciais ou arquivos. Não representa entregas remotas. Para retornar à base anterior, faça backup consistente do estado inteiro, inclusive bancos Pi e WAL, e use `node src/turnRecovery.ts downgrade <diretório-de-estado>`. O comando adquire o mesmo lock do serviço, exige filas drenadas e verifica nos bancos Pi se há tarefas não terminais ou submissões abertas. Na recusa mantém o bloqueio de startup do binário antigo; nunca converte uma incerteza em pendência. Não remova o gatilho nem edite as filas para forçar o downgrade.

Os testes `RoomSharing.test.ts`, `AgentMatrixClient.test.ts`, `store.test.ts` e `pi.test.ts` cobrem identidade, audiência, fila, revogação concorrente, recuperação e isolamento. O cenário `playwright/e2e/agents/shared-agent.spec.ts` usa Synapse descartável, duas instâncias do Element, E2EE real e Pi/SQLite com provider determinístico. As fixtures `shared-model.ts` e `shared-browser-agent.ts` são importadas explicitamente pelo teste; não usam credenciais reais nem o socket Firecracker. Esse teste local não acessa o laboratório.

## Contadores locais por conversa

Na pasta `apps/agents`, execute `node src/conversationUsage.ts counts <diretório-de-estado>`. A CLI abre somente `agents.sqlite` em modo de leitura. Não cria banco, não inicializa Pi, não consulta o provedor e não expõe endpoint HTTP. `[]` significa nenhuma chamada registrada; um banco ausente ou anterior à migração resulta em erro, não em contadores zerados.

Cada linha agrupa por conversa opaca, escopo (`dm` ou `room`), dia UTC do despacho, provedor e modelo do catálogo. Uma nova revisão da autorização de sala começa outra conversa Pi. O registro adicional não contém mensagens, nomes de agentes/ferramentas, argumentos, caminhos, identificadores Matrix legíveis ou credenciais. A chave opaca por chamada não aparece no relatório. Não há backfill por leitura de históricos privados.

- `model_calls` conta invocações lógicas ao adaptador Pi após a autorização final de despacho, não mensagens Matrix nem tentativas internas de transporte. Inclui novas gerações após ferramentas, retries do Pi, compactações que realmente chamam o modelo e chamadas que falham. `model_errors` conta erros e abortos terminais; `model_unfinished` conta despachos sem resultado terminal observado.
- `tool_calls` conta entradas em `execute`, inclusive se a ferramenta falhar. Uma solicitação rejeitada pelo Pi antes da execução não conta. Preparar a máquina e reenviar uma resposta Matrix não são ferramentas do modelo.
- `input_tokens` e `output_tokens` somam só os campos numéricos informados nos eventos Responses do provedor (entrada inclui cache se o provedor o incluir). `null` significa nenhum valor informado naquele grupo; `0` é um zero explícito. `input_unknown` e `output_unknown` contam chamadas sem o campo correspondente: quando não são zero, a soma é parcial. Não se usam estimativas nem os zeros iniciais do SDK. Custo OAuth **não disponível** (`cost: "unavailable"`); a CLI também não calcula preços para API keys.

Exemplo de saída da CLI, exercitada com SQLite descartável, Pi e resposta sintética:

```json
[
    {
        "conversation": "03f7b0b6b19ad06db13db9fad778934d18b5fe465e59e0ae4f7a0d3026551737",
        "scope": "dm",
        "day": "2026-11-29",
        "provider": "faux",
        "model": "faux-1",
        "model_calls": 1,
        "tool_calls": 0,
        "model_errors": 0,
        "model_unfinished": 0,
        "input_tokens": 9,
        "output_tokens": 2,
        "input_unknown": 0,
        "output_unknown": 0,
        "cost": "unavailable"
    }
]
```

Falhas de escrita exclusivas das métricas não alteram a resposta do modelo nem a execução das ferramentas. O serviço emite `Usage counts may be incomplete` uma vez por observador afetado, sem imprimir o erro SQLite ou identificadores. Nesse caso o relatório pode subcontar chamadas, tokens ou resultados; não há recálculo nem retry para completar a medição. A autorização da sala e a reserva de execução continuam obrigatórias. Após reabrir o banco Pi, a ferramenta é atribuída à geração que a solicitou, mesmo que o modelo configurado na abertura tenha mudado.

**Falha entre despacho e SQLite.** A reserva durável da API continua precedendo `reply`. O recibo de modelo deriva da execução e do ordinal da chamada; o de ferramenta usa a tarefa Pi. Cada recibo ocupa no máximo uma linha; tokens e resultado atualizam essa linha. Um crash pode deixar a intenção registrada sem que o provedor tenha recebido a requisição, ou perder o resultado ou os tokens depois que o provedor já trabalhou. Não é possível decidir isso retroativamente. O relatório mede o lado observado pela API: não garante exactly-once no provedor, não é fatura e não provoca novo despacho para preencher lacunas. Recuperar a resposta Pi ou repetir a entrega Matrix não altera os contadores.

**Atualização e reversão.** Pare o único escritor e faça backup consistente dos bancos e WAL antes de trocar o binário. Ao subir sobre `fcb91291a3`, a API acrescenta `usage_calls` sem reescrever o estado de recuperação. Para voltar **a essa base**, pare a versão nova e use o binário anterior: ele ignora a tabela, portanto o intervalo nessa versão não gera métricas. Para voltar **a antes de turnRecovery**, aplique o procedimento de drenagem e `turnRecovery.ts downgrade` acima. As métricas não bloqueiam nem liberam a drenagem. A tabela permanece e seus dados reaparecem na atualização seguinte. Não a apague para forçar uma reversão.

Não há factory ou filhos provisionados por esta API. Quando houver, cada conversa de filho deve ter identidade própria de contabilização; não atribuir automaticamente seu consumo ao pai.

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
