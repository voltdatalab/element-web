# Criação de agentes Pi no Element

O menu **Criar agente** abre um formulário de nome e descrição. O serviço autentica o dono pela sessão Matrix, provisiona um usuário de bot e uma DM privada criptografada, abre uma conversa Pi Durable e devolve a sala. O Element entra na sala e registra a DM. Novas mensagens do dono são admitidas em uma fila persistente, processadas pelo Pi e respondidas com transação Matrix estável.

A revisão inicial usa Pi Durable 1.5.2, os providers `openai` (API key), `openai-codex` (token de acesso) e `anthropic` (chave de API ou [login de assinatura via proxy](#login-anthropic-por-assinatura-claude-promax-via-proxy)), com o modelo da variável `PI_MODEL`. As ferramentas de shell e arquivos pertencem à fatia Firecracker posterior. O estado Pi, a identidade Matrix e as credenciais ficam no serviço.

## Executar o serviço

Usar Node 22.19 ou superior e as dependências do workspace instaladas. Configurar no ambiente do serviço as seguintes variáveis.

| Variável                       | Uso                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `MATRIX_HOMESERVER`            | URL fixa do Synapse da instalação.                                                         |
| `MATRIX_SERVER_NAME`           | Domínio dos IDs Matrix desse servidor.                                                     |
| `MATRIX_ADMIN_TOKEN`           | Credencial de provisionamento de usuários do Synapse, restrita ao backend.                 |
| `ELEMENT_AGENTS_ALLOWED_USERS` | MXIDs autorizados a criar agentes, separados por vírgula.                                  |
| `ELEMENT_AGENTS_OPENID`        | `1` liga a [identidade por OpenID](#identidade-por-token-openid); ausente, desligada.      |
| `PI_PROVIDER`                  | `openai` (padrão do código), `openai-codex` ou `anthropic`.                                |
| `OPENAI_API_KEY`               | Credencial para o provider `openai`.                                                       |
| `PI_ANTHROPIC_AUTH`            | Com `anthropic`: `api_key` (padrão) ou `proxy` (login de assinatura no proxy).             |
| `ANTHROPIC_API_KEY`            | Chave da API Anthropic, somente no modo `api_key`.                                         |
| `ANTHROPIC_PROXY_URL`          | Origem do proxy Anthropic no modo `proxy`, no Compose `http://anthropic-proxy:8788`.       |
| `ANTHROPIC_PROXY_KEY`          | Segredo compartilhado com o proxy no modo `proxy`; nunca um token Anthropic.               |
| `PI_CODEX_ACCESS_FILE`         | Caminho de arquivo privado com `access` e `expires` em milissegundos, para `openai-codex`. |
| `PI_MODEL`                     | ID do modelo no catálogo Pi fixado; o coordenador da factory sempre usa este.              |
| `PI_MODEL_TIERS`               | JSON opcional de faixa da factory para modelo dos filhos; ausente usa `PI_MODEL`.          |
| `ELEMENT_AGENTS_STATE_DIR`     | Diretório privado persistente, padrão `./state`.                                           |
| `HOST` / `PORT`                | Bind do serviço, padrão `127.0.0.1:8787`.                                                  |

```sh
pnpm --filter @voltdatalab/element-agents start
```

O diretório de estado usa permissões privadas e lock com heartbeat para um único processo escritor. Ao reiniciar, o serviço recupera cadastros, credenciais dos dispositivos, salas, conversas Pi e mensagens pendentes. Uma requisição de criação repetida conserva sua chave e seu corpo. O navegador guarda esse rascunho por usuário na sessão da aba até conseguir abrir a DM.

Ativar `clawdia_agents` no `config.json` do Element e rotear `/clawdia/` na mesma origem para o serviço. Em desenvolvimento, `ELEMENT_AGENTS_URL` configura o proxy do servidor web. O corpo do formulário fornece nome e descrição. O dono se identifica de um de dois jeitos: pelo access token Matrix da sessão (`Authorization: Bearer`), que a API confere com `whoami` no homeserver configurado, ou, com `ELEMENT_AGENTS_OPENID=1`, por um token OpenID Matrix (`Authorization: MatrixOpenID`), descrito abaixo. O primeiro jeito existe só durante a transição.

## Identidade por token OpenID

O access token da sessão Matrix age pela pessoa em tudo; a API só precisa saber quem ela é. Com `ELEMENT_AGENTS_OPENID=1`, o Element pede um token OpenID ao homeserver (`POST /_matrix/client/v3/user/{userId}/openid/request_token`) e o envia no lugar do token da sessão. Esse token só prova a identidade, vale uma hora e não age pela pessoa. Sem a variável, a API responde exatamente como a imagem anterior: cria só pelo token da sessão e não tem `/clawdia/session`.

**Verificação.** A API pergunta quem gerou o token em `MATRIX_HOMESERVER` + `/_matrix/federation/v1/openid/userinfo?access_token=…`, a mesma origem do `whoami`, fixada na configuração; o `matrix_server_name` que o cliente recebe é ignorado. Não segue redirecionamentos, espera até 10 s e lê no máximo 64 KiB da resposta: acima disso, `503`, sem guardar o corpo. O `sub` devolvido precisa ser deste servidor (`@…:MATRIX_SERVER_NAME`) e estar em `ELEMENT_AGENTS_ALLOWED_USERS`. Cada token é aceito **uma vez**: a API guarda seu SHA-256 em memória por 65 minutos e recusa o mesmo token depois, mesmo que o homeserver ainda o aceite, venha de quem vier. De pedidos simultâneos com o mesmo token, um vence e os outros recebem `401` sem gastar os limites da pessoa. Um reinício esquece esse registro, então um token já usado antes dele ainda vale uma vez enquanto não vencer.

**Rotas.** Nenhuma resposta ecoa o token recebido.

| Rota                      | Autorização            | Resposta                                                                     |
| ------------------------- | ---------------------- | ---------------------------------------------------------------------------- |
| `POST /clawdia/agents`    | `MatrixOpenID <token>` | A mesma criação idempotente de sempre (`Idempotency-Key`, nome e descrição). |
| `POST /clawdia/session`   | `MatrixOpenID <token>` | `200 {session, userId, expiresIn}`: uma sessão deste serviço.                |
| `GET /clawdia/session`    | `Bearer <sessão>`      | `200 {userId, expiresIn}`.                                                   |
| `DELETE /clawdia/session` | `Bearer <sessão>`      | `204`: encerra a sessão.                                                     |

**Sessão do serviço.** Formato `eas1_` seguido de 32 bytes aleatórios em base64url, nunca confundível com um token Matrix. Vale 15 minutos a partir da troca e não é renovada: o cliente troca um token OpenID novo. Fica só na memória do processo, pelo SHA-256; nada vai para o diretório de estado. Um reinício ou uma nova réplica encerra todas, e o cliente troca de novo. Cada pessoa tem até 8 sessões vivas (uma por aba, grosso modo); a nona encerra a mais antiga. Encerrar (`DELETE`) nunca é limitado. A sessão serve às rotas de leitura da central de agentes (fatia 1) e **nunca cria agentes**. Ela também nunca chega ao homeserver: apresentada como `Bearer` em `POST /clawdia/agents` ou como `MatrixOpenID` em qualquer rota, é recusada com `401` antes da consulta.

**Limites por pessoa.** Contados depois da verificação, em memória (um reinício os zera), e respondidos com `429 {"error":"rate_limited"}` e `Retry-After` em segundos. Na criação, o 429 do limite de criações chega antes do gasto do token e só conta o pedido que insere um agente novo. A repetição de uma criação que a pessoa já fez (mesma `Idempotency-Key`) não toma nada do limite: a API confere isso antes de cobrar, então um reenvio em sequência recebe a mesma resposta `200` mesmo com o limite esgotado. Corpo inválido toma um pedido e o devolve no fim. Conflito (mesma `Idempotency-Key` com outro corpo) não toma nada, porque a chave já existe e conta como repetição antes do limite; responde `409`. Reenvios **simultâneos** do primeiro pedido, antes de ele inserir o agente, ainda contam como criações novas até um deles inserir; com menos créditos do que reenvios, algum pode receber um `429` passageiro. O token continua de uso único: um pedido que não criou nada também o gasta.

**Limite de trocas por pessoa.** O limite de `POST /clawdia/session` é aplicado depois de registrar o token na cota de tokens gastos e decidir a prova. Um 429 do limite de trocas deixa o token gasto. Em `require`, uma prova recusada após a identificação gasta o token, sem contar no limite de trocas.

**Cota de tokens gastos por pessoa.** A cota é compartilhada entre criação e troca. Repetições e criações com corpo inválido podem gastar tokens sem consumir o limite de criações. O registro aceita até 512 tokens vivos (os limites de troca e de criação aceitam uns 90 em 65 minutos). Quem enche a sua cota, sozinho ou entregando tokens a outra pessoa, recebe `429` na criação e na troca, com `Retry-After` até o seu token mais antigo vencer (até 65 minutos), e o token recusado não fica gasto. As outras pessoas não são afetadas. Só pessoas da lista gastam tokens, então o registro guarda no máximo 512 por pessoa da lista. Até a revisão 2 a cota era única para todos (4096): uma pessoa da lista enchia o registro com pedidos inválidos e trancava a criação e a troca de todas por 65 minutos.

| O quê                                   | Limite                                 |
| --------------------------------------- | -------------------------------------- |
| Trocas por sessão                       | 10 seguidas, depois 1 por minuto       |
| Criações por token OpenID (novas)       | 5 seguidas, depois 1 a cada 10 minutos |
| Pedidos com sessão (`/clawdia/session`) | 60 seguidos, depois 1 por segundo      |

Falhas de verificação não têm limite compartilhado, de propósito: um limite comum a todos deixaria qualquer um, mandando tokens inválidos, bloquear os donos. Cada falha custa uma consulta ao `userinfo`, que o homeserver já responde a qualquer um; adivinhar um token (o Synapse emite 24 letras) não é viável.

**Erros.** Corpos fixos, sem token, usuário ou resposta do homeserver:

- `401 unauthorized`: token inválido, vencido, mal formado, já usado, ou sessão no lugar de token OpenID;
- `403 forbidden`: pessoa de outro servidor ou fora da lista;
- `429 rate_limited`: limite da pessoa ou cota de tokens gastos dela cheia, com `Retry-After`;
- `503 identity_unavailable`: o homeserver não respondeu quem é. O log traz só o código: `Agent API identity check failed openid_unreachable`, `openid_404` (o listener não tem o recurso `federation` nem `openid`), `openid_<status>`, `openid_invalid_answer` ou `openid_answer_too_large` (resposta acima de 64 KiB).

**Logs.** Nenhum token aparece. Cada pedido de criação que o token da sessão autentica (o `whoami` respondeu uma pessoa da lista) registra `Agent API creation authenticated by a Matrix session token`, sem identificador, mesmo que depois não crie nada (corpo inválido, conflito, falha de provisionamento). A linha conta tentativas autenticadas, não criações. É a métrica do passo 4: aparece para qualquer aba antiga que ainda tente criar.

**Antes de ativar.** Duas conferências, ambas sem credencial. São pré-requisitos da ativação (passo 2), não do deploy da imagem: com a variável desligada, a API não consulta o `userinfo`.

1. O endereço `${MATRIX_HOMESERVER}/_matrix/federation/v1/openid/userinfo` precisa responder pela URL do homeserver configurada no serviço: `401 M_UNKNOWN_TOKEN` com um token inválido. Um `404` significa a rota não exposta nesse endereço, e toda criação por OpenID daria `503`. No host, com o container da API em execução (só leitura; um único GET com um token aleatório inválido):

    ```sh
    docker exec -i --user node "$(docker ps -q --filter label=com.docker.swarm.service.name=element-agents | head -n 1)" node -e '
    const base = (process.env.MATRIX_HOMESERVER || "").replace(/\/$/, "");
    const origin = URL.canParse(base) ? new URL(base).origin : null;
    const probe = "invalid" + require("node:crypto").randomBytes(12).toString("hex");
    fetch(base + "/_matrix/federation/v1/openid/userinfo?access_token=" + probe, { redirect: "error", signal: AbortSignal.timeout(10000) })
      .then(async (r) => {
        const b = await r.json().catch(() => ({}));
        console.log(JSON.stringify({ homeserver: origin, status: r.status, errcode: typeof b.errcode === "string" ? b.errcode : null }));
      })
      .catch((e) => console.log(JSON.stringify({ homeserver: origin, error: String((e.cause && (e.cause.code || e.cause.message)) || e.name).slice(0, 80) })));
    '
    ```

    O esperado é `"status":401,"errcode":"M_UNKNOWN_TOKEN"`. Um `404` (`M_UNRECOGNIZED`) indica listener sem os recursos `federation` e `openid`: a criação por OpenID responderia `503`. Uma falha de rede sai em `error`, com o código da causa (`ECONNREFUSED`, `ENOTFOUND`, `TimeoutError`, `unexpected redirect`…); `"homeserver":null` com `ERR_INVALID_URL` indica `MATRIX_HOMESERVER` ausente ou inválido. O teste `src/openidHostCheck.test.ts` roda este mesmo comando, tirado deste README.

2. O token OpenID não tem destinatário: quem recebe um token da pessoa pode apresentá-lo aqui enquanto ele vale. O Element original entrega esses tokens a terceiros pelo gerenciador de integrações (Scalar, ligado por padrão), por widgets com permissão de OpenID (o Element Call recebe sem pergunta) e pelo servidor de identidade. Só configuração não fecha esses caminhos (`integrationProvisioning` em `setting_defaults` é ignorada, `element_call.disable` não impede entrar numa chamada já aberta, `UIFeature.widgets` não cobre o painel direito nem o widget maximizado). Por decisão de 03/12/2026, o web deste fork fecha todos no código (`apps/web/src/OpenIdGate.ts`, branch `web/central-f0-openid`): entrega tokens só a esta API. O que isso desliga e o que fica aberto está em `apps/web/README.md`. A ativação só entra com esse web. O **Element Desktop** oficial e o **Element X** não têm o patch: para quem da lista os usa, a exposição continua nesses clientes, com ou sem ativação. Os limites acima, o uso único do token e a lista de pessoas reduzem o estrago, mas não o eliminam.

**Ativação em três passos** (decisão de 03/12/2026; a mesma numeração está em `apps/web/README.md`). Antes dela, esta imagem pode ir para produção com a variável desligada: responde como a anterior.

1. Implantar o web com o patch (`web/central-f0-openid`). As abas carregadas a partir daí mandam só token OpenID e não entregam tokens a mais ninguém.
2. Logo em seguida, ligar `ELEMENT_AGENTS_OPENID=1` nesta API. Entre o passo 1 e o 2, uma aba nova que tente criar um agente recebe `401` e mostra o erro; o formulário guarda o pedido, e basta tentar de novo depois do passo 2.
3. Ao mesmo tempo, pedir às pessoas de `ELEMENT_AGENTS_ALLOWED_USERS` que recarreguem todas as abas do Element, em todos os navegadores. Não há espera por essa recarga: o servidor não tem como saber se todas as abas recarregaram (uma aba antiga só aparece quando tenta criar, na linha do token da sessão; aberta e parada, não aparece), e por isso a variável liga junto com o web em vez de esperar. Uma aba antiga continua criando pelo token da sessão (a API aceita os dois jeitos) e continua entregando tokens OpenID a widgets, ao Element Call, ao gerenciador e ao servidor de identidade até recarregar.

A janela de exposição vai do passo 2 até a última aba antiga recarregar, mais uma hora (a validade do último token que ela entregou). No Element Desktop e no Element X ela não fecha (ver acima).

**Passo 4, depois.** Um commit remove o caminho do token da sessão e a variável, e o OpenID passa a ser incondicional. Só entra quando as linhas `Agent API creation authenticated by a Matrix session token` sumirem por um período combinado depois do passo 3. A partir dele, uma aba antiga que ainda reste dá `401` ao criar até recarregar.

**Depois do passo 1, a variável é obrigatória.** O web novo só manda token OpenID; com a variável desligada, toda criação nele recebe `401`. Cada uma destas ações quebra a criação:

- tirar `ELEMENT_AGENTS_OPENID` ou mudar seu valor (só `1` liga);
- voltar a API para a `:12` (produção atual, de `b93c36997f`) ou para outra imagem sem este código;
- implantar uma branch da API que não contenha esta;
- um `update` da definição do app no CapRover que omita a variável: ele zera os campos omitidos.

Depois de cada deploy da API ou mudança na definição do app, confira de fora, sem credencial: `curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://ORIGEM_DA_API/clawdia/session` precisa dar `401`. Um `404` indica a variável desligada ou uma imagem sem a rota.

**Volta.** A identidade por OpenID não cria tabela nem coluna e não escreve nada além da criação de sempre: a imagem anterior inicia sobre o mesmo estado (o teste `the OpenID identity adds no table or column` confere o esquema e o `INSERT` posicional da imagem anterior). As sessões e o registro de tokens usados somem com o processo. Esta branch contém a `:12` (merge de `b93c36997f`, `api/sync-resilience`, que já tem os artefatos de `1ba8f60230`); com a variável desligada, voltar dela para a `:12` é só trocar a imagem. Depois do passo 1, a API só volta para uma imagem com este código e a variável ligada; para chegar à `:12`, volte antes o Element para uma versão que manda o token da sessão.

## Laboratório local de exemplo

O compose tem nome, rede, volumes e portas próprios. Publica Synapse em `127.0.0.1:18008` e a API em `127.0.0.1:18787`. Preparar a configuração do Synapse uma vez, a partir de `apps/agents`.

```sh
docker compose run --rm -e SYNAPSE_SERVER_NAME=matrix.example.test -e SYNAPSE_REPORT_STATS=no synapse generate
docker compose up -d synapse
```

Criar o usuário de laboratório pelo `register_new_matrix_user` do Synapse e obter sua credencial administrativa para `MATRIX_ADMIN_TOKEN`. Guardar as variáveis acima em `.env` local, protegido, e então executar `docker compose up -d --build agents`. O admin token pertence somente a este homeserver de laboratório. As portas de loopback podem ser acessadas por túnel SSH.

No modo legado (antes do primeiro login próprio da API), colocar uma cópia autorizada apenas do token de acesso em `/data/codex-access.json`, no volume privado do serviço, com modo `0600` e dono do processo. Definir `PI_PROVIDER=openai-codex`, `PI_CODEX_ACCESS_FILE=/data/codex-access.json` e o `PI_MODEL` existente na instalação. O arquivo tem formato `{"access":"<token>","expires":<epoch em milissegundos>}`. O serviço relê o arquivo a cada resolução de autenticação e recusa tokens a menos de cinco minutos da expiração. A renovação fica com o dono da credencial. O laboratório não recebe refresh token nem altera credenciais de outras aplicações. Uma nova cópia de acesso deve ser provisionada após a renovação da origem.

O arquivo `element.config.example.json` configura o cliente para esse laboratório. O serviço web em desenvolvimento pode usar `ELEMENT_AGENTS_URL=http://127.0.0.1:18787`. Para validar o produto, criar o agente pela interface, enviar uma mensagem na DM e reiniciar o serviço, verificando a continuidade da conversa e da mesma sala.

## Login Codex da API no CapRover

Procedimento operacional para o operador, **somente após autorização de deploy**. Os testes offline abaixo não fazem login nem demonstram que a conta consegue usar o modelo.

1. No CapRover, identifique **apenas a aplicação da API `element-agents`**. Antes de alterar a aplicação, registre a imagem atual **pelo ID imutável verificado no host**. Preserve essa imagem, os mounts, a configuração anterior e o arquivo de acesso legado privado. Não copie o conteúdo das credenciais. Não publique o frontend, Synapse ou worker; mantenha uma única réplica escritora no mesmo volume `/data`, sem sobreposição durante a troca de imagem.
2. Implante a imagem da API revisada, construída com `apps/agents/Dockerfile` a partir da raiz. Mantenha o `PI_MODEL` atual e `PI_PROVIDER=openai-codex`. Defina `PI_CODEX_OAUTH_FILE=/data/codex-service/oauth.json` no ambiente da API. Esse caminho é exclusivo do serviço, em diretório privado do usuário `node` e distinto de `PI_CODEX_ACCESS_FILE`. Não substitua o arquivo legado: ele mantém a compatibilidade antes do primeiro login e permite voltar à imagem anterior enquanto o acesso legado for válido. Não monte perfis pessoais.
3. **Em um terminal privado, sem gravação**, selecione o container ativo da API revisada. Não use console compartilhado, executor de agente, CI, `tee`, redirecionamentos, debug HTTP, tracing ou telemetria. No host autorizado, substitua `CONTAINER_DA_API` pelo identificador verificado e execute:

    ```sh
    docker exec -it --user node --workdir /app CONTAINER_DA_API \
        env -i PATH=/usr/local/bin:/usr/bin:/bin PI_PROVIDER=openai-codex \
        PI_CODEX_OAUTH_FILE=/data/codex-service/oauth.json node apps/agents/src/codex-device-login.ts
    ```

    A CLI apresenta somente `https://auth.openai.com/codex/device` e o código. Abra pessoalmente esse endereço e confirme a conta destinada ao serviço. Não envie código, URL de sessão, captura de tela ou tokens por chat. A CLI usa o device flow nativo do Pi, não abre servidor de callback e não consulta credenciais pessoais. Entrega os tokens diretamente ao store do serviço. A saída de sucesso é o status `0`, sem recibo com segredos. Se a CLI informar que a credencial já está instalada, ela não foi substituída. Não repita o login nem remova arquivos: valide a credencial existente com o passo 4. Em caso de falha ou expiração (limite de 15 minutos; 30 segundos por requisição), confira o status, o TTY e a configuração sem exibir arquivos; inicie um novo login privado se necessário.

4. Após o login, abra uma **DM de teste privada e criptografada**. Envie um desafio sintético distinto e confirme a resposta do bot correto com o resultado solicitado. A mensagem fixa de falha não conta. Não crie agentes ou salas; não envie os desafios em sala compartilhada. Registre somente imagem e resultado por DM, sem diálogo nem identificação privada.
5. Se houver regressão, interrompa a nova réplica, restaure no CapRover a imagem anterior pelo ID conferido e as variáveis/mounts anteriores da **API apenas**. Preserve `/data` e o novo arquivo privado separado; o binário antigo usa `PI_CODEX_ACCESS_FILE`, não o refresh token. Se o acesso legado expirou, voltar à imagem não restabelece por si só o modelo. Não reverta bancos ou identidades. Confirme uma só réplica e repita o teste na DM autorizada.

O primeiro login prepara a credencial antes de criar o marcador permanente `/data/codex-service.initialized`. Uma falha de escrita antes dessa confirmação mantém o acesso legado; depois dela, a API retoma uma ativação interrompida e nunca usa o legado para contornar perda ou revogação. Preserve o marcador junto com o volume; não edite arquivos `.pending` manualmente. A renovação usa o Pi nativo em um worker dedicado, com POST restrito ao endpoint de tokens e sem seguir redirecionamentos. O Dockerfile verifica a trava `/usr/bin/flock` como usuário `node` durante a construção.

Testes offline do login e da renovação (sem TTY, rede ou credenciais reais): `cd apps/agents && node --test src/codex-device-login.test.ts src/ServiceCodexCredentials.test.ts`.

### Substituir o login Codex instalado

A recusa «Credencial já instalada» preserva o login atual. Só faça a troca com autorização explícita para substituir essa credencial e interromper a API. Este foi o procedimento usado na substituição de 30/11/2026; não é necessário para o primeiro login.

1. Registre em privado a imagem imutável, ambiente, mounts, flags e bindings da API. Suspenda novas solicitações e confira, em leitura, que não há mensagens, artefatos, controles ou turnos de sala pendentes, nem tarefas Pi não terminais ou submissões abertas nos bancos de DM e sala. Só então escale a API a zero e confirme **zero escritores** no volume. Faça uma segunda fotografia privada com a origem somente leitura: copie os bancos e seus arquivos auxiliares SQLite para uma área temporária privada e consulte apenas as cópias. Exija as mesmas contagens e zero pendências; se houver divergência, não mova a credencial. Descarte a fotografia após a conferência.
2. Confira o marcador `/data/codex-service.initialized` e a ausência de `oauth.json.pending`. Se houver ativação incompleta, pare; não remova o marcador nem manipule o `.pending`. Como `node`, crie um diretório de backup novo, `0700`, **no mesmo volume**. Mova o `oauth.json` ativo para ele sem sobrescrever (por exemplo, `mv -nT`); confirme que a origem ficou ausente e o destino é arquivo regular de `node`, `0600`. Mantenha o diretório ativo `0700`, o marcador e o acesso legado intactos.
3. Com a API ainda parada, monte o mesmo volume em `/data` num container temporário da **mesma imagem imutável**, com o comando de entrada substituído para **não iniciar a API**. No TTY privado do operador, execute o `docker exec` do passo 3 do primeiro login, apontando para esse auxiliar: usuário `node`, `/app`, `env -i`, somente o `PATH`, provedor e caminho do store indicados. O operador confirma a conta no navegador. Antes de retomar, confira em privado se a identidade instalada é a autorizada, se `expires` está no futuro e se dono e modos estão corretos. Não imprima tokens, JSON, códigos nem identificadores no recibo. Remova o auxiliar e confirme que saiu.
4. Restaure **uma** réplica com a mesma imagem, ambiente e mounts. Não ligue nem desligue delegação: preserve flags e bindings exatamente como estavam. Confira 1/1, HTTPS 200 e `node apps/agents/src/turnRecovery.ts status /data`. Envie **uma única mensagem nova** com desafio único numa DM autorizada e cifrada. Confirme uma resposta exata do agente correlacionada ao pedido, releia-a e compare status e uso antes/depois. Na troca observada, o status foi `[]` antes e depois; a resposta levou 11 s, com uma chamada de modelo a mais e nenhum erro novo.

**Validade não é renovação.** O login instalado em 30/11 tinha `expires` em 10/12/2026 às 17:54:03 UTC. Isso e a resposta da DM demonstram que a substituição funcionou, não que houve renovação automática. Para verificá-la depois, registre em privado `mtime`, dono, modo e `expires` antes e depois de um uso normal na janela de renovação, sem outro login ou escritor. Confira que o store foi atualizado, a validade avançou e o modelo respondeu; `mtime` ou uma DM isoladamente não bastam. Não provoque expiração nem exponha tokens.

**Volta autorizada:** repita a drenagem, a parada e a segunda conferência com zero escritores. Preserve o login novo movendo-o primeiro para outro backup privado e inédito no mesmo volume. Só então devolva o anterior ao caminho ativo sem sobrescrever; confira origem, destino, marcador, dono, modos e validade. Não restaure bancos. Retome uma réplica e repita as verificações de saúde, status e DM do passo 4.

## Login Anthropic por assinatura (Claude Pro/Max) via proxy

> **Aviso de risco aceito pelo dono do projeto em 30/11/2026.** Os termos da Anthropic não preveem o uso do login de uma assinatura Claude Pro/Max em serviço de terceiros. A Anthropic pode limitar ou bloquear a conta usada. O dono do projeto decidiu, em 30/11/2026 e ciente desse risco, permitir este modo. Ele continua desligado por padrão: produção segue em `openai-codex` até uma mudança explícita de configuração. Uma recusa da Anthropic nunca leva o serviço a outro provedor.

**Arquitetura.** O login da assinatura fica num serviço separado, [`apps/anthropic-proxy`](../anthropic-proxy/README.md), que é o **único processo** que lê, renova e grava a credencial. A API do Element Agents nunca vê um token Anthropic:

```text
API Element Agents (Pi, requisição de chave de API comum)
    │  POST /v1/messages, x-api-key: ANTHROPIC_PROXY_KEY       rede interna "anthropic-internal"
    ▼
anthropic-proxy  ── único dono de /data/credential.json (volume anthropic-proxy-data)
    │  Authorization: Bearer <token OAuth>, identidade Claude Code, nomes mcp__*   rede "anthropic-egress"
    ▼
api.anthropic.com
```

- O proxy expõe só `POST /v1/messages` (com e sem streaming) e `GET /health`, sem porta publicada. Ele compara a chave do cliente em tempo constante; qualquer outra chave recebe 401 sem detalhes.
- Login (PKCE S256, fluxo _copy code_) e refresh são do próprio proxy, com o mesmo cliente OAuth do Pi 1.5.2 (`client_id`, escopos, endpoints e redirect conferidos contra `auth/oauth/anthropic.js` nos testes). Diferente do Pi, o `state` da URL é aleatório e independente do verificador PKCE, que nunca sai do processo a não ser na troca do código.
- A imitação nativa do Pi não basta: o classificador de cobrança da Anthropic responde 400 «Third-party apps now draw from extra usage» a requisições com nomes de ferramenta e prosa de terceiros. O proxy aplica as transformações do Hermes Agent (MIT, `agent/anthropic_adapter.py`, tag `v0.23.5`): bloco de sistema `You are Claude Code, Anthropic's official CLI for Claude.` primeiro; troca configurável de nomes de produto no sistema; nomes de ferramenta como `mcp__<nome>` (sem duplicar o prefixo, `mcp_x` vira `mcp__x`) com aliases e a regra anti-colisão do Hermes, em `tools[]`, `tool_choice` e nos `tool_use` do histórico; cabeçalhos `Authorization: Bearer`, `anthropic-beta` com `claude-code-20250219,oauth-2025-04-20` somados aos do cliente, `user-agent: claude-code/<versão> (external, cli)` e `x-app: cli`. Do cliente só passam `anthropic-version`, `anthropic-beta`, `content-type` e `accept`. Na resposta, o proxy devolve os nomes originais das ferramentas (SSE e JSON).
- No modo `proxy`, o Pi da API manda a requisição comum de chave de API para `ANTHROPIC_PROXY_URL`; só o proxy aplica a identidade. Por isso a chave do proxy não pode conter `sk-ant-oat`: o Pi a trataria como token de assinatura e aplicaria a imitação dele por cima (`anthropic_proxy_key_invalid`).
- Logs do proxy: uma linha JSON por requisição com status, modelo, latência, tokens de uso e código de erro. Nunca tokens, chave, cabeçalhos ou corpo.

**O Element Agents precisa de login próprio.** Faça um login novo para esta instalação. Nunca copie nem reutilize o token ou o arquivo de credencial de outra instalação (Hermes, Claude Code, outro servidor): o refresh token gira a cada renovação e só um dos lados pode usá-lo; o outro falha fechado, e o uso das duas instalações se mistura na mesma sessão.

| Variável (proxy)                      | Uso                                                                                                                   |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_PROXY_KEY`                 | Segredo compartilhado com a API, 32 a 256 caracteres ASCII imprimíveis, sem `sk-ant-oat`. Obrigatório no `serve`.     |
| `ANTHROPIC_PROXY_CREDENTIAL_FILE`     | Arquivo da credencial, padrão `/data/credential.json` (volume próprio).                                               |
| `ANTHROPIC_PROXY_CLAUDE_CODE_VERSION` | Versão no `user-agent`, padrão `2.1.322` (a mesma do Pi 1.5.2).                                                       |
| `ANTHROPIC_PROXY_SYSTEM_REPLACEMENTS` | JSON `[["de", "para"], ...]`, padrão `[["Element Agents","Claude Code"],["Pi Durable","Claude Code"]]`.               |
| `ANTHROPIC_PROXY_TOOL_ALIASES`        | JSON `{"ferramenta": "alias"}`, padrão do Hermes `{"session_search":"chat_history_lookup","memory":"context_notes"}`. |
| `ANTHROPIC_PROXY_PROSE_ALIASES`       | JSON com os aliases que também valem na prosa, padrão `["session_search"]`.                                           |
| `HOST` / `PORT`                       | Bind, padrão `0.0.0.0:8788` dentro da rede interna.                                                                   |

O prompt real do Element Agents hoje não cita o serviço nem o Pi: é `Your name is <nome>. <descrição> ...` e as ferramentas `write_file`, `read_file` e `restart_machine` (conferido em `pi.test.ts`). As trocas padrão protegem descrições escritas pelo dono; ajuste a lista se a sonda acusar o 400.

**Refresh e falha fechada.** O proxy lê o arquivo uma vez ao iniciar. Requisições simultâneas com o token vencido compartilham um único refresh; um cliente que desconecta durante a espera termina na hora (499), e o refresh segue sozinho. **Antes de enviar o refresh**, o proxy troca o arquivo (temporário `0600`, fsync, rename, fsync do diretório) por um registro `renewing` sem nenhum token: o refresh token só fica na memória durante o pedido. O POST sai por `node:https`, sem `fetch`, sem reaproveitar conexão, sem repetição e sem seguir redirecionamento, e o corpo só é escrito depois do handshake TLS daquele socket. Com 200 válido, o login novo é gravado antes de ser usado; se essa gravação falhar, o proxy serve o token novo da memória enquanto viver (log `persist_failed`), e o disco fica com `renewing`, nunca com o token antigo. **Só conta como "não enviado"** um erro antes do handshake terminar, quando nenhum byte do corpo saiu: nome não resolvido, conexão recusada, falha de TLS ou abort antes do handshake. Nesse caso o login anterior volta ao disco e é tentado de novo na próxima requisição (`refresh_unavailable`). `invalid_grant`, 401 ou 403 gravam `login_required`. Qualquer outro desfecho deixa `renewing`, que o proxy lê ao iniciar como login gasto: qualquer outro status HTTP (inclusive 3xx e 421), um 200 malformado, erro ou prazo esgotado depois do handshake, e a queda do processo durante o pedido. Em todos esses casos o refresh antigo nunca é reenviado e só um novo login resolve. Um 401 da Anthropic com o token atual força um refresh na requisição seguinte.

**Logar (com o proxy parado).** Em `apps/agents`, num terminal privado, sem gravação, com as mesmas restrições do login Codex (sem console compartilhado, executor de agente, CI, `tee`, redirecionamentos, debug HTTP ou telemetria):

```sh
docker compose --profile anthropic stop anthropic-proxy
docker compose --profile anthropic run --rm anthropic-proxy login
docker compose --profile anthropic up -d anthropic-proxy
```

A CLI imprime um aviso e a URL `https://claude.ai/oauth/authorize?...`. A URL não é segredo (o verificador PKCE não está nela) e pode aparecer no log do Docker. Abra-a pessoalmente e entre com a conta destinada a esta instalação. **O código que a Anthropic mostra é segredo**: cole a linha `código#state` no mesmo terminal; o eco é desligado antes do prompt aparecer, e a linha não vai para a tela nem para o log. `Ctrl-C`, `SIGHUP`, `SIGQUIT` e `SIGTERM` cancelam e devolvem o terminal ao normal. A CLI só aceita o `state` desta tentativa. Não envie o código nem capturas por chat. Sucesso imprime `Login Anthropic instalado.`

**Validação do 200.** `expires_in` precisa ser um inteiro entre 301 segundos e um ano; `access_token` e `refresh_token` precisam ser ASCII imprimível, sem espaço, controle ou quebra de linha, com 16 a 4096 caracteres. Um 200 fora disso conta como ambíguo (o token antigo pode ter sido consumido). Um 200 válido **sem** `refresh_token` é um login só de acesso: o proxy o usa até vencer e então exige novo login (`expired_without_refresh`), sem nunca reaproveitar o refresh antigo.

**`/health`.** Responde `ready` enquanto há um token válido ou um refresh token a tentar; isso não confirma que a próxima renovação vai dar certo. Uma renovação recusada ou ambígua só aparece depois dela (`login_required`).

**Dois escritores nunca.** O diretório da credencial tem uma trava exclusiva de dono único: `flock(2)` no diretório, tomada por `/usr/bin/flock` num descritor que o processo mantém aberto. `serve` a mantém durante toda a vida do processo e `login` durante toda a tentativa. Quem não consegue a trava recusa na hora: o proxy não inicia (`store_locked`) e o login responde «O proxy (ou outro login) está usando a credencial». O kernel libera a trava quando o descritor fecha, inclusive se o processo morrer, e ela vale entre containers que montam o mesmo volume no mesmo host. Ao encerrar, o proxy para de aceitar requisições, espera o refresh em curso e a gravação do resultado, e só então solta a trava; morto à força, o kernel solta a trava, e o `renewing` já gravado faz o próximo processo exigir login. Por isso o prazo de parada do proxy precisa cobrir os 30 s do refresh mais a gravação: o Compose usa `stop_grace_period: 45s` (o padrão de 10 s mataria um refresh em curso). Em qualquer outro orquestrador, configure o mesmo prazo de no mínimo 45 s antes do `SIGKILL` (no CapRover/Swarm, `StopGracePeriod` do serviço, cujo padrão também é 10 s). Como segunda defesa, cada gravação confere, logo antes do rename, que o arquivo ainda é o que aquele processo leu.

**Sonda.** Depois do login, com o proxy rodando:

```sh
docker compose --profile anthropic exec anthropic-proxy node apps/anthropic-proxy/src/cli.ts probe
```

Ela faz uma requisição mínima com uma ferramenta pelo proxy e imprime `status=200 extra_usage=no` quando tudo está certo. `status=400 extra_usage=yes` significa que o classificador ainda trata a requisição como app de terceiros: não ative o modo; revise trocas, aliases e a versão do `user-agent`. A sonda gasta alguns tokens da assinatura. `ANTHROPIC_PROXY_PROBE_MODEL` troca o modelo (padrão `claude-sonnet-4-6`).

**Ativar (somente configuração).** Com o proxy saudável (`GET /health` 200 e sonda ok) e as filas vazias, defina no ambiente: `ANTHROPIC_PROXY_KEY` (gere com `openssl rand -hex 32`; o mesmo valor vai para a API e o proxy), `PI_PROVIDER=anthropic`, `PI_ANTHROPIC_AUTH=proxy`, `PI_MODEL` com um modelo Anthropic do catálogo Pi (por exemplo `claude-sonnet-4-6`) e, se não usar o padrão `http://anthropic-proxy:8788`, `ANTHROPIC_PROXY_URL` (origem `http(s)` sem caminho; senão `anthropic_proxy_url_invalid`). Depois `docker compose --profile anthropic up -d`. Nesse modo, `ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN` e federação do ambiente são ignorados. Sem `PI_ANTHROPIC_AUTH`, ou com `api_key`, vale o modo de chave de API direto, que nunca fala com o proxy. A delegação funciona nesse modo (veja [Delegação](#delegação-para-conversas-filhas-desligada-por-padrão)). Exemplo do dono, coordenador em Opus e executores em Sonnet: `PI_MODEL=claude-opus-5-5` e `PI_MODEL_TIERS={"hard":"claude-sonnet-5-5","simple":"claude-sonnet-5-5","search":"claude-sonnet-5-5","orchestrator":"claude-opus-5-5"}`. **Ligar a Anthropic com a factory ativa:** drene a factory e rode `factory-off` com o provedor anterior, troque o provedor e só então religue a delegação. Com delegação ligada, a API recusa iniciar (`delegation_provider_drain_required`) se houver filho pendente reservado sob o outro provedor.

**Erros em operação.** O proxy responde 503 com a mensagem `anthropic_proxy_<código>` e `x-should-retry: false` (exceto `refresh_unavailable`). `GET /health` mostra o mesmo código. Diferente do store embutido anterior, a API não segura a fila: o turno que encontra o erro termina com a mensagem fixa «Agent response failed…», e o dono reenvia depois da correção.

| Código                  | Significado e ação                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `login_required`        | Sem login, login gasto (`refresh_rejected`, `expired_without_refresh`) ou `renewing` deixado por um refresh sem desfecho. Faça o login. |
| `refresh_unavailable`   | O refresh comprovadamente não saiu (DNS, conexão recusada). O login foi mantido; a próxima requisição tenta de novo.                    |
| `persist_failed`        | O arquivo não pôde ser marcado `renewing`, então nenhum refresh foi enviado. Verifique o volume e reinicie o proxy.                     |
| `credential_changed`    | O arquivo mudou por fora da trava. Reinicie o proxy.                                                                                    |
| `credential_unreadable` | Arquivo corrompido, link, ou legível por outros. Pare o proxy e rode `login --replace`.                                                 |

Um 400 «extra usage» da Anthropic passa ao cliente com o status e o tipo originais, e o log do proxy marca `extra_usage: true`.

**Backups.** Não restaure cópias antigas de `credential.json`: o refresh token delas pode já ter sido gasto. Depois de qualquer restauração, faça um novo login.

**Store embutido anterior.** Esta versão não lê `/data/anthropic-service/oauth.json` (branch `api/anthropic-oauth`). Não o copie para o proxy; se existir num volume de laboratório, apague-o em privado com a API parada.

**Contexto na troca de provedor.** Cada DM e cada revisão de sala compartilhada tem um arquivo Pi por provedor no mesmo diretório: `pi.sqlite` para OpenAI/Codex e `pi-anthropic.sqlite` para Anthropic. Na primeira troca para Anthropic, **cada DM recomeça com contexto vazio**: o modelo não vê o histórico Codex. Nome, descrição e ferramentas continuam; o histórico Matrix permanece na sala. Ao voltar para `openai-codex`, cada DM retoma o histórico Codex de antes da troca, sem os turnos atendidos pela Anthropic. Uma nova troca para Anthropic retoma o histórico Anthropic anterior, que não fica vazio de novo. Uma DM Anthropic nunca reabre uma raiz de outro provedor (`model_mismatch_existing_conversation`). Faça a troca com as filas vazias, como no passo 1 da substituição Codex. Um turno iniciado em um provedor e não concluído não é repetido no outro. Cada turno reservado registra em `agents.sqlite` o arquivo Pi que o executa. A recuperação após reinício e `turnRecovery.ts status` leem esse arquivo, mesmo que o provedor tenha mudado. A drenagem de `downgrade` e `factory-off` exige os dois arquivos ociosos em todas as DMs e revisões de sala.

**Voltar para `openai-codex` (somente configuração).** Com as filas vazias, restaure `PI_PROVIDER=openai-codex` e o `PI_MODEL` anterior; `PI_ANTHROPIC_AUTH` e `ANTHROPIC_PROXY_*` passam a ser ignorados. Reinicie **uma** réplica no mesmo volume. O proxy pode ser parado (`docker compose --profile anthropic stop anthropic-proxy`); o volume dele guarda o login para uma volta futura. Não apague os arquivos `pi-anthropic.sqlite` nem a credencial Codex. Confira uma resposta numa DM autorizada.

**Voltar ao binário anterior (`:7`).** O binário anterior não conhece `pi-anthropic.sqlite`. Um turno Anthropic com recibo terminal aparece como `result_recorded` nesta versão, mas como `execution_unconfirmed` no `:7`, que não o recupera. Antes de trocar a imagem, mantenha esta versão rodando até reconciliar e drenar esses turnos: `node apps/agents/src/turnRecovery.ts status /data` não deve mostrar `result_recorded`, `executing`, nem pendências. Só então volte ao `:7`.

### Substituir o login Anthropic instalado

A recusa «Credencial já instalada» preserva o login atual. Só faça a troca com autorização explícita para substituir essa credencial. Num login gasto (`login_required` ou `renewing`), basta logar sem `--replace`. Com o proxy rodando, o login recusa por causa da trava: pare-o antes.

1. Pare o proxy: `docker compose --profile anthropic stop anthropic-proxy`. A API pode continuar no ar; os turnos Anthropic recebem a mensagem fixa de falha enquanto isso.
2. Rode `docker compose --profile anthropic run --rm anthropic-proxy login --replace` no terminal privado e conclua o login como acima. O refresh token anterior só é abandonado, não revogado.
3. Inicie o proxy (`docker compose --profile anthropic up -d anthropic-proxy`), confira `GET /health` e rode a sonda.
4. Envie **uma única mensagem nova** com desafio único numa DM autorizada e confirme a resposta correta; a mensagem fixa de falha não conta.

Para descartar o login de vez, pare o proxy e remova o volume `anthropic-proxy-data`.

Testes offline (sem TTY, rede ou credenciais reais; upstream e endpoint de token falsos): `pnpm --filter @voltdatalab/anthropic-proxy test:unit` e `cd apps/agents && node --test src/pi.test.ts src/turnRecovery.test.ts src/store.test.ts`.

## Cross-signing dos agentes

Sem cross-signing, o Element marca cada mensagem de um agente como “criptografada por um dispositivo não verificado pelo dono”. Sempre que o cliente Matrix de um agente inicia (inclusive na retomada só da outbox), a API confere e completa, **com o token do próprio bot**, a identidade de cross-signing daquele usuário (`src/crossSigning.ts`):

1. consulta `keys/query` e só prossegue se o dispositivo `CLAWDIA_<id>` publicado for o local (usuário, dispositivo, chave ed25519 e assinatura do próprio dispositivo);
2. sem master key no servidor, gera as chaves master, self-signing e user-signing, **grava no banco antes de enviar** e publica por `keys/device_signing/upload` sem `auth`, o que o Synapse aceita no primeiro envio (MSC3967). Se o envio falhar e o servidor continuar sem master key, a tentativa seguinte reenvia as mesmas chaves, ainda sem `auth`. Se o envio chegou inteiro e só a resposta se perdeu, a identidade publicada já confere e o fluxo segue no passo 3. Se só parte foi gravada, veja **Publicação incompleta**;
3. com a identidade publicada igual à local, assina o dispositivo se faltar uma assinatura válida e envia por `keys/signatures/upload`. Depois do envio, consulta `keys/query` outra vez e só registra sucesso se o servidor tiver a master e a self-signing locais e uma assinatura válida da self-signing sobre o dispositivo: o Synapse responde 200 sem falhas mesmo quando ignora o envio porque o dispositivo já tem uma assinatura, válida ou não, com o ID daquela chave. Com tudo em ordem, nada é escrito.

A etapa corre à parte: não atrasa o agente e uma falha não o interrompe. Cada tentativa registra uma linha `Agent cross-signing <id do agente> <resultado>`, com no máximo os IDs das chaves públicas: `published`, `signed` ou `unchanged` indicam sucesso; `device_mismatch`, `uia_required`, `manual_replacement_required`, `incomplete_publication`, `manual_repair_required` e `failed <etapa>` pedem atenção. Depois de um `failed` que pode ser passageiro (rede, prazo esgotado, HTTP 5xx ou 429, resposta inutilizável), a API repete o fluxo inteiro em segundo plano após 10 s, 30 s, 90 s, 5 min e 15 min, no máximo cinco novas tentativas; esgotadas, registra `retries_exhausted attempts=6`, e só o próximo início do cliente tenta de novo. Uma assinatura recusada em `failures` (`failed signature_upload_rejected`), um erro local (`failed <etapa>_local_error`, do banco ou de uma seed inutilizável), os demais resultados e um `failed` por outro HTTP 4xx encerram as tentativas. Cada agente tem no máximo uma execução por vez, que só começa depois que o início do cliente não pode mais falhar. O encerramento da API cancela a espera e o pedido em andamento.

**Chaves.** As seeds privadas ficam, sem cifra própria, na tabela `agent_cross_signing` de `agents.sqlite`, junto do token do bot. Nenhum arquivo novo é criado no estado. O banco e seus backups são sensíveis. Uma imagem anterior ignora a tabela; não a apague.

**Limitação: troca manual.** A API apaga a senha do bot depois do login, então não responde à autenticação interativa exigida para substituir uma identidade. Se o servidor tiver uma master key sem as chaves privadas locais correspondentes (banco perdido ou restaurado de antes da publicação, identidade criada por outro cliente) ou uma self-signing key diferente, a API apenas avisa (`troca manual necessária`) e não escreve nada. A troca nunca é automática e ainda não há comando para ela. As chaves user-signing são publicadas, mas o agente não verifica outros usuários.

**Publicação incompleta.** O Synapse grava master, self-signing e user-signing separadamente. Se o servidor tiver a master local e faltar a self-signing ou a user-signing, o resultado é `incomplete_publication` e nada é escrito. Reenviar exige autenticação interativa (UIA), porque o Synapse trata chave ausente como diferente. A recuperação é um envio autenticado **das mesmas chaves** guardadas no banco, que o serviço nunca faz sozinho e para o qual ainda não há comando. A identidade local é preservada; não a apague.

**Reparo manual.** `manual_repair_required` significa que, depois de um envio aceito, o servidor continua sem uma assinatura válida do dispositivo (ou a identidade publicada deixou de conferir). Como o Synapse ignora novos envios sobre uma assinatura existente com o mesmo ID, repetir não resolve: o reparo é manual, no servidor, e a identidade local é preservada.

## Falhas do Synapse: sync, partida e token

Quando o Synapse reinicia, cai ou fica inalcançável (virada 7.10, troca do appservice 1.10, uma barreira de tráfego), cada agente continua tentando sozinho e o processo não cai (`src/AgentMatrixClient.ts`, `src/matrix.ts`). O `/health` continua respondendo 200 fixo e não reflete o sync: o estado de cada agente aparece só no log, nas linhas abaixo.

**Sync.** Um `/sync` que falha (rede, prazo esgotado, HTTP 5xx ou 429) é repetido pelo SDK depois de 5 a 15 s, sem limite, a partir do cursor salvo. Os pedidos de criptografia que o SDK envia depois de cada lote (`keys/upload`, `keys/query`, `keys/claim`, to-device) não param mais o sync quando falham: o lote é processado e reconhecido, e a máquina de criptografia entrega de novo o pedido não confirmado depois do lote seguinte, com as mesmas chaves. Um erro local da máquina ou do banco de criptografia, ou uma admissão que falha, ainda para o sync daquele agente, como antes, e só um reinício da API o traz de volta (`Agent sync stopped`). A regra da 7.13 continua: um lote que termina depois de começado o desligamento nunca é reconhecido.

**Envio com pedidos de criptografia falhando.** Enquanto durar `Agent crypto requests failing`, todo envio cifrado do agente falha, porque o envio termina mandando os mesmos pedidos pendentes. O agente continua recebendo e guardando mensagens. Na DM, só a primeira mensagem roda o turno: a resposta dela fica na outbox, as seguintes esperam na fila sem rodar turno, e cada nova tentativa (a cada 5 s) registra `Agent turn interrupted <agente>`. Nas salas compartilhadas, a resposta também espera, sem linha própria. Nada é refeito: as respostas guardadas saem quando os pedidos voltarem a passar. Se a linha continuar com o Synapse no ar (um 4xx persistente em `keys/upload`, por exemplo), é preciso agir: confira o código da linha e o que há entre a API e o Synapse (proxy, barreira), porque até lá nenhuma resposta sai.

**Rastreamento de criptografia.** O SDK acompanha os membros das salas cifradas (entrada do agente numa sala, eventos de membro, ativação da cifragem) sem esperar o resultado. Uma falha de rede ali virava rejeição sem tratamento, que encerrava o processo com todos os agentes. Agora ela é registrada, e a sala é rastreada de novo depois do próximo lote reconhecido: no máximo 100 salas, 10 novas tentativas cada, uma de cada vez. Cada uma segura a criptografia do agente por até 5 s enquanto a máquina espera as chaves de membros novos. Uma falha ao gravar o mapa `m.direct` (cache do SDK, que o serviço não lê) só é registrada.

**Partida.** Na partida da API, a recuperação de um agente tenta de novo depois de 5, 10, 20 e 40 s e depois a cada minuto, até o agente subir ou o encerramento começar, enquanto um pedido do cliente Matrix falhar sem um erro Matrix do homeserver: rede ou TLS (com qualquer código), prazo esgotado, ou um status de um proxy ou barreira na frente dele (4xx ou 5xx sem corpo Matrix). 5xx e 429 também são repetidos. Enquanto isso, o agente fica `preparing`. Um erro Matrix que o homeserver responde num 4xx (`M_UNKNOWN_TOKEN`, `M_FORBIDDEN` e afins), uma falha de provisionamento ou da microVM e um erro local deixam o agente `failed` na hora, como antes. A criação de agente pelo HTTP não espera: responde 503, e a próxima partida da API recupera o agente. Um encerramento durante a espera termina a recuperação com o último erro (`Agent recovery failed <agente>`).

**Token rejeitado.** Se o homeserver recusar o token de um agente (`M_UNKNOWN_TOKEN`, com ou sem `soft_logout`), a API registra isso uma vez e passa a tentar o `/sync` a cada 5 minutos (mais o recuo do SDK), sem relogin: a senha do bot é apagada depois do login. Se o homeserver voltar a aceitar o token (banco restaurado, fim de uma migração), o sync retoma sozinho. Senão, o agente precisa de um token novo, por ação manual, para a qual ainda não há comando.

**Linhas.** Todas trazem o ID do agente (o mesmo das pastas em `/data`; o usuário Matrix é `clawdia_<ID sem hífens>`), e nenhuma traz token, texto do servidor, URL, usuário ou sala. Os códigos são do Matrix (`M_*`), de rede ou TLS (`ECONNREFUSED`, `ETIMEDOUT`, `CERT_HAS_EXPIRED` etc.), `http_<status>`, do serviço (`matrix_*`) ou `unknown`.

- `Matrix client operation failed <operação> <código> <agente>`: cada pedido que falha. O agente vem no fim, e as outras posições não mudaram.
- `Agent sync failing <agente> <código> attempts=N duration=Ns`: primeira falha do `/sync` e, enquanto durar, no máximo uma vez por minuto. `Agent sync resumed <agente> attempts=N duration=Ns`: primeiro lote reconhecido depois da falha.
- `Agent sync stopped <agente> <código>`: o sync daquele agente parou; reiniciar a API.
- `Agent crypto requests failing <agente> <código> attempts=N duration=Ns` e `Agent crypto requests resumed <agente> …`: pedidos de criptografia depois de um lote.
- `Agent crypto tracking failed <agente> room_event|room_join <código> retrying_after_next_sync|dropped` e `Agent crypto tracking recovered <agente> <tipo>`: rastreamento dos membros de uma sala.
- `Agent direct map update failed <agente> <código>`: gravação do `m.direct` depois de um convite direto.
- `Agent start failed <agente> <código> attempts=N [retry_in=Ns]`: recuperação na partida; `retry_in` só quando vai tentar de novo. `Agent started <agente> attempts=N duration=Ns`: o agente subiu na recuperação, também na primeira tentativa (`attempts=1`). Depois de um reinício da API, há uma linha dessas por agente que voltou.
- `Agent Matrix token rejected <agente> M_UNKNOWN_TOKEN soft_logout=true|false retry_every=300s`: uma vez por sequência de rejeições.
- `Agent turn interrupted [código] <agente>`: turno ou envio que não terminou; o código só aparece numa falha de configuração ou credencial do modelo. O agente vem no fim, e as outras posições não mudaram.

**Numa janela do Synapse.** Espere `Agent sync failing` de cada agente logo depois da parada e, na volta, `Agent sync resumed`. Se a API reiniciou, cada agente diz `Agent started <agente> attempts=N` quando sobe. Um agente sem `Agent sync resumed` depois da volta (ou sem `Agent started`, depois de um reinício), ou com `Agent sync stopped`, `Agent Matrix token rejected` ou estado `failed`, pede atenção. Para acompanhar no host: `docker service logs --since 30m srv-captain--element-agents 2>&1 | grep -E 'Agent (sync|start|crypto|Matrix token|direct map)'`.

**Filhos reservados da factory.** Não reinicie a API no meio de uma queda do Synapse se houver filho reservado (delegação `running` ainda não despachada ao modelo). Na partida, cada um confere a DM do dono no homeserver antes de rodar; se esse pedido falhar por rede, o filho vira `execution_lost` já na primeira tentativa (`src/FactoryChildren.ts`), antes de a recuperação do agente tentar de novo. Isso já acontecia antes da 7.15, e a nova tentativa da partida não muda isso.

**Compatibilidade.** A 7.15 não traz variável de ambiente nova nem muda o formato de `/data`; voltar para a imagem anterior (`:11`, de `1ba8f60230`, que já tem os artefatos) é só trocar a imagem.

## Verificação

No startup, `direct_map M_NOT_FOUND` pode ser um GET de `m.direct` que retornou 404: esse mapa é opcional. O SDK usa um mapa vazio e continua; não refaz a consulta imediatamente. Três GETs desse tipo, seguidos de `joined_rooms` e `/sync` com sucesso e de uma aprovação respondida, indicam ausência do mapa, não falha da ativação ou da delegação. Uma linha antiga `Matrix client operation failed` sozinha não identifica a operação: confira as contagens e os códigos do homeserver sem expor URLs, usuários ou salas. Desde a 7.15, a linha termina com o ID do agente cujo cliente falhou (veja **Falhas do Synapse**).

A CI `Element Agents and Firecracker Lab` roda em todo push para `codex/firecracker-agent-workspace`. O check `element-agents` instala as dependências fixadas no lockfile com Node 26.7.0 e verifica tipos e testes do serviço, incluindo salas compartilhadas e ferramentas de máquina. O check `firecracker-lab` executa os testes Python de worker/guest, confere a sintaxe dos scripts e valida o Compose com `python3 apps/agents/test_compose.py -v`.

Esses checks usam runners descartáveis do GitHub, sem credenciais de modelo ou do laboratório. O teste de integração Matrix que requer credenciais fica ignorado nesse ambiente. A configuração do Compose é validada sem iniciar containers. A publicação continua sendo uma etapa operacional separada, fora desse workflow.

Os testes do store cobrem repetição, conflito e recuperação de provisionamento/fila. O teste Pi usa harness e SQLite reais com provider determinístico. Os testes HTTP verificam identidade, acesso, tamanho de entrada e ausência de segredos na resposta. Os da identidade por OpenID (`src/openid.test.ts`, `src/serviceSessions.test.ts` e os de `src/server.test.ts`) cobrem token válido, gasto uma vez, inválido, vencido, mal formado, de outro servidor e fora da lista; homeserver sem o endpoint; a sessão do serviço (troca, leitura, validade, revogação e reinício); os limites por pessoa, a repetição que não os gasta e a cota de tokens gastos que só tranca a própria pessoa; a variável desligada; e o esquema que a imagem anterior lê, sem nenhum token nos logs. Os testes do view model e do formulário cobrem abertura, erro, recarga e submissão repetida. O Playwright cobre o fluxo de interface com resposta de provisionamento controlada.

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

O [README do worker](./firecracker/README.md) descreve instalação, recursos, isolamento, persistência e aceite pelo navegador.

O override `compose.firecracker.yaml` conecta o container sem privilégios ao socket do worker host. A variável `FIRECRACKER_LAB_SOCKET` ativa o provisionamento de uma máquina por cadastro e as ferramentas Pi de arquivo e reinício. A configuração base preserva a execução da primeira fatia. O worker deve ser instalado e validado antes de ativar esse override.

## Artefatos HTML

Todo arquivo que o agente grava com `write_file` chega à DM como `m.file` cifrado e `text/plain`. Um arquivo `.html` também leva a chave `org.voltdatalab.agent_artifact` (`{"v": 1, "kind": "html", "name": "<nome>.html"}`) e chega como `<nome>.html.txt`. O Element Web com o laboratório `feature_agent_artifacts` ligado usa a chave para abrir o arquivo num painel isolado, sem rede; qualquer outro cliente, e um download aberto com duplo clique, mostra texto em vez de executar o HTML num navegador comum.

`ELEMENT_AGENTS_ARTIFACTS=1` acrescenta às instruções das **conversas novas com workspace** um parágrafo que pede um único `.html` autocontido, só com HTML e CSS (gráficos em SVG, animações em CSS, **sem JavaScript**, que o Element não executa), com as variáveis de tema `--ea-*` e cerca de 380 px de largura. Qualquer outro valor, ou a ausência, mantém as instruções de hoje. As DMs existentes não ganham o parágrafo, nem quando são reconfiguradas na abertura (delegação); uma conversa criada com ele o perde se a variável for desligada e a DM for reconfigurada. Ligue a variável só junto com o laboratório no cliente do dono: antes disso, ele só consegue baixar o arquivo.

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

`status` informa `executing` para uma reserva `-2` de DM somente se observar avanço do contador daquele evento enquanto o escritor aguarda a resposta do Pi (inclusive durante ferramenta). A amostragem leva cerca de um segundo para todas as reservas, em paralelo. Cada resposta publica uma nova geração no arquivo privado `.turn-activity` do agente. Só o contador muda durante a execução; o arquivo não guarda texto, credenciais nem IDs em claro e não precisa de backup. A CLI confere o vínculo ao banco, evento e geração nas duas leituras. Um arquivo de um processo morto, um PID, lock, mtime ou tarefa Pi não terminal não prova atividade. Sem avanço, inclusive com escritor bloqueado ou arquivo indisponível, a classe é `execution_unconfirmed`, não perda. `executing` atesta atividade no intervalo observado, não continuidade após a consulta. `result_recorded` indica um recibo final verificável da DM ainda sem resposta no outbox, não entrega. Uma aprovação cuja execução foi marcada como perdida conserva `execution_lost`. Nenhuma destas observações altera a fila ou autoriza repetir um efeito.

Para a conferência de drenagem, com o serviço **parado**, em `apps/agents`, use `node src/turnRecovery.ts status <diretório-de-estado>` para ler somente contagens por escopo e classe (lista vazia se drenado). O diagnóstico não contém IDs, caminhos, mensagens, respostas, ciphertext, credenciais ou arquivos. Não representa entregas remotas. Para retornar à base anterior, faça backup consistente do estado inteiro, inclusive bancos Pi e WAL, e use `node src/turnRecovery.ts downgrade <diretório-de-estado>`. O comando adquire o mesmo lock do serviço, exige filas drenadas e verifica nos bancos Pi se há tarefas não terminais ou submissões abertas. Na recusa mantém o bloqueio de startup do binário antigo; nunca converte uma incerteza em pendência. Não remova o gatilho nem edite as filas para forçar o downgrade.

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
        "conversation": "0000000000000000000000000000000000000000000000000000000000000000",
        "scope": "dm",
        "day": "2000-01-01",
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

## Delegação para conversas filhas (desligada por padrão)

Um agente vinculado a uma factory (`src/factories`) pode delegar uma tarefa a uma conversa filha pela ferramenta `delegate`. O backend autoriza cada chamada contra o manifesto: papel e estação existentes, papel exigido pela estação, limites de filhos e o OK do dono quando a estação ou o papel o exigem. A recusa volta ao modelo com um código estável e nada é criado.

O recurso vem desligado. `ELEMENT_AGENTS_DELEGATION=1` o liga; qualquer outro valor, ou a ausência, mantém o comportamento anterior. `ELEMENT_AGENTS_FACTORY_BINDINGS` vincula agentes a factories em JSON, por exemplo `{"<id-do-agente>": "principal"}`. O id do agente é o UUID do store e o id da factory segue o formato dos manifestos. Com o recurso ligado, JSON inválido, id inválido ou manifesto inválido interrompem a inicialização. O log mostra o código do erro e, para manifesto, o caminho do arquivo, que contém o id da factory; nunca mostra o JSON configurado nem o conteúdo do arquivo. Os manifestos são lidos uma vez na inicialização, e cada delegação grava o hash da versão com que foi autorizada.

Ao entrar em `awaiting_owner`, **cada** pedido gera um `m.notice` cifrado na DM original, mesmo que o modelo ainda não tenha terminado o turno. Exemplo (ID ilustrativo):

```text
Delegação 7ca013bf. Papel: analista. Estação: entregar. Ação: Publicar, gastar ou agir fora do sistema só depois do OK do dono. Mostrar antes o que sai e para onde. Só o dono decide. Envie !clawdia aprovar 7ca013bf ou !clawdia recusar 7ca013bf.
```

A ação é uma linha curta derivada da estação no manifesto autorizado, não um resumo do encargo. Se a versão original não estiver disponível, o aviso identifica a estação sem usar o texto de outro manifesto. O aviso não mostra objetivo livre, entradas, evidência, histórico nem prévias antigas; ele é separado da resposta normal do modelo na DM. Pedidos do mesmo papel têm IDs distintos naquela DM; os IDs anteriores de oito caracteres continuam válidos.

Só a mensagem de texto descriptografada do MXID do dono na DM original decide. Copie o comando com o ID inteiro. A primeira decisão vence: aprovar autoriza retomar **aqueles argumentos**; recusar encerra o pedido sem executar o filho. A confirmação do serviço não significa que o filho já executou. Revisão, resposta do modelo, edição de mensagem ou texto de outro membro não valem como aprovação. O comando é literal: verbo em minúsculas, um espaço entre os campos, ID de oito caracteres hexadecimais minúsculos e nada depois. Uma tentativa com sintaxe incorreta recebe ajuda, não vira entrada para o modelo. ID desconhecido e pedido já decidido recebem o mesmo erro, sem confirmar a existência de um alvo.

Se outra pessoa tentar decidir na DM original, nada muda. O serviço avisa **somente o dono**, quando a DM tiver exatamente o dono e o bot: “Tentativa de decisão não autorizada. Nada foi alterado. Só o dono decide na DM privada com o bot.” O aviso não cita a mensagem nem guarda o remetente, o texto ou o ID de delegação fornecido. O ID do evento Matrix impede repetição; há no máximo um aviso pendente e um intervalo mínimo de uma hora após a entrega. Não há resposta em grupo, contato com o terceiro nem aviso por eco do bot.

Na primeira timeline da DM, em timeline limitada ou quando o cursor não coincide com o último lote registrado, o serviço descarta os comandos históricos e guarda os IDs de evento **antes** de descriptografar. Só uma decisão identificada pelo tipo, remetente e conteúdo pode receber um tombstone. Um envelope do dono ainda indecifrável bloqueia o retorno; texto comum não ganha recibo de entrega pela classificação. Reenviar o mesmo comando não o torna válido; após restabelecer a continuidade, o dono precisa enviar uma nova mensagem. Uma falha local de admissão interrompe o sync sem avançar o cursor do SDK. O mesmo vale para o desligamento: quando o `/sync` em voo termina depois de o serviço começar a parar (ou depois de `stop()` no cliente), os ouvintes já não admitem eventos, e o lote não é confirmado. Nem o `matrix.json` nem o `owner_sync` (nem o cursor das salas em verificação) avançam: a próxima subida retoma do cursor anterior e readmite os eventos que o homeserver devolver a partir dele. Isso não garante o mesmo lote: depois de uma parada longa, ou se muitos eventos chegarem nesse intervalo, o homeserver pode responder com uma timeline `limited` e omitir eventos ([sync na especificação Matrix](https://spec.matrix.org/latest/client-server-api/#syncing)); nesse caso valem as regras de continuidade que já existem: as do início deste parágrafo para decisões do dono e, nas salas compartilhadas, a suspensão do compartilhamento ativo cuja timeline vem limitada. Os eventos que o lote já tinha admitido antes da parada não viram turnos repetidos, porque a admissão é idempotente pelo ID do evento.

Decisão e fila de confirmação são gravadas na mesma transação SQLite. Aprovar ou recusar exige também uma conferência da audiência do lote de sincronização; se falhar, o dono precisa enviar um novo comando na DM privada. O serviço verifica a audiência antes de cifrar e antes de enviar cada aviso; uma falha antes da reserva do PUT deixa o aviso pendente. A reserva é durável antes do PUT. Sem confirmação, o aviso fica `delivery_uncertain`: nem replay nem reinício repetem a tentativa. Eventos repetidos não aplicam uma segunda decisão. Um envio já aceito pelo servidor não pode ser recolhido se a audiência mudar depois.

`!clawdia cancelar <id>` continua independente: também pode interromper um filho já em execução. Depois de cancelada, a delegação não produz resultado nem volta a ser aprovada. Uma chamada já enviada pode consumir tokens; o resultado é descartado. Não há retomada do scheduler de uma execução incerta. Com a delegação desligada, os comandos continuam no fluxo de ajuda anterior.

Limites desta etapa: o filho não tem ferramentas e vê só o encargo serializado pelo backend, nunca o histórico da DM; papéis persistentes e papéis que exigem isolamento (`container`, `microvm`) são sempre recusados.

**Provedores.** A delegação funciona com `PI_PROVIDER=openai-codex` (como antes: pai e filho exigem o store OAuth próprio) e com `PI_PROVIDER=anthropic`, nos dois modos: `PI_ANTHROPIC_AUTH=proxy` (pai e filho pelo mesmo proxy, mesma URL e chave) e `api_key` (a mesma chave). Nos dois modos Anthropic a credencial vem do ambiente e não há store nem refresh no serviço, então pai e filho não dividem nada mutável. `PI_PROVIDER=openai` continua recusado (`delegation_requires_service_codex`).

**Modelo por faixa.** O pai (coordenador) usa sempre `PI_MODEL`. Cada filho usa o modelo da faixa do seu papel (`model:` no manifesto: `orchestrator`, `hard`, `simple` ou `search`), tirado de `PI_MODEL_TIERS`: um objeto JSON de faixa para ID de modelo **do provedor do serviço**, por exemplo `{"hard":"claude-sonnet-5-5","simple":"claude-sonnet-5-5","search":"claude-sonnet-5-5","orchestrator":"claude-opus-5-5"}`. Faixas ausentes, ou a variável vazia, usam `PI_MODEL`: sem ela, o comportamento é o anterior. Na inicialização, chave ou valor fora do formato recusa com `model_tiers_invalid` e um modelo fora do catálogo do provedor configurado recusa com `model_not_supported`. Com `anthropic` e `openai-codex`, o próprio `PI_MODEL` também é conferido no catálogo na inicialização (`model_not_supported`); o `gpt-6.1-sol` da produção Codex está no catálogo do Pi. Com `openai` (chave de API) a conferência continua só na abertura da conversa, como antes. As linhas `models:` dos manifestos (`<provedor> <modelo>`, hoje `openai-codex service-model`) continuam só registradas e não escolhem provedor nem modelo: quem decide é o serviço, então os manifestos existentes não mudam. Os contadores `scope=child` gravam o provedor e o modelo de cada chamada do filho.

**Arquivos por provedor.** Um filho roda no provedor do turno do pai que o reservou (o arquivo Pi registrado para esse turno): `child-<id>.sqlite` para OpenAI/Codex, como antes, e `child-<id>-anthropic.sqlite` para Anthropic. A comprovação do pai lê o arquivo Pi daquele turno. Um filho reservado num provedor nunca é aberto pelo outro: a recuperação o deixa intocado e uma execução recusa com `model_mismatch_existing_conversation`, sem marcá-lo como perdido, de modo que voltar ao provedor original o retoma. **Troca de provedor com delegação pendente é recusada, não drenada automaticamente.** Com a delegação ligada, a API só inicia se nenhuma pendência da factory vier de outro provedor; senão recusa com `delegation_provider_drain_required`. Contam como pendentes: filho `awaiting_owner`, `approved` ou `running`; qualquer aviso ao dono não entregue, inclusive `warning` e entrega incerta (`-3`); e resposta de aprovação ainda não entregue. A origem de cada pendência é o arquivo Pi do turno do pai da sua delegação; uma delegação sem esse registro veio de uma versão que só conhecia o Codex e conta como Codex. Um aviso sem delegação (o `warning` de tentativa não autorizada) não tem origem própria: conta como o provedor sob o qual a factory iniciou por último (`factory_provider`), ou Codex antes desse registro. Pendência do próprio provedor que está iniciando nunca bloqueia, então voltar ao provedor original depois de um rollback funciona. Drenar sozinha exigiria executar, aprovar ou descartar filhos sem o dono; a recusa deixa essa decisão com quem opera. Drene com o provedor original, rode `factory-off` e só então troque.

**Entrega incerta bloqueia a troca e o `factory-off`.** Um aviso ou resposta em `-3` nunca é reenviado (pode ter chegado). Volte ao provedor original e deixe a outbox entregar o que estiver em `0`. **Para o que estiver em `-3`, hoje não há saída sem mexer no banco**: depois de conferir na sala se a mensagem chegou, alguém precisa marcar o registro como resolvido no SQLite, com o serviço parado. Não há comando para isso ainda; não improvise em produção sem um procedimento revisado.

**IDs de delegação por provedor.** Cada arquivo Pi numera suas tarefas sozinho, então a tarefa `12` existe nos dois. O ID da delegação e a busca de replay usam também o arquivo do turno do pai: o Codex mantém o ID original (`<agente>:<tarefa>`), então delegações e replays existentes continuam iguais; o Anthropic acrescenta o arquivo ao hash. Uma delegação concluída num provedor nunca bloqueia nem é confundida com uma tarefa de mesmo número no outro. IDs de delegação Anthropic só existem a partir desta versão: nenhuma reserva Anthropic de uma versão intermediária foi implantada, então não há ID anterior a preservar.

### Integração sobre a API :5 (Fase 1 offline)

Base `f2519417db`; somente os diffs de `43cd1cf829`, `2b113a964e`, `0f849aaf94`, `dbcb59252f`, `1699587b1b`, `2f1cd6453d` e `f1f2dd0629`. Não é um merge da branch histórica. Em `matrix`, `pi`, `RoomSharing` e `store` prevalecem a abertura tardia, a autorização de sala, a reserva por evento, a precedência de respostas prontas, o isolamento de credenciais e as métricas da :5. Os testes de ambas as linhas foram mantidos. Não há alteração no worker ou no cliente web.

Com `PI_PROVIDER=openai-codex`, as faixas sem `PI_MODEL_TIERS` apontam para o modelo do serviço (`PI_MODEL`), não para quatro provedores. Pai e filho usam o mesmo resolvedor `ServiceCodexCredentials`, exigindo o store OAuth próprio ativo tanto na abertura quanto ao resolver a credencial do transporte. Um arquivo de acesso legado não libera a factory; a flag OFF mantém a resolução de :5; não copie chave, OAuth, arquivos ou histórico do pai. O filho temporário requer exatamente `[text]`, sem ferramentas, recursão, máquina ou identidade Matrix. Cada filho usa `child-<id>.sqlite` no diretório privado do agente, com seu próprio contador `scope=child`; a ferramenta `delegate` conta no pai, nunca os tokens do filho. A cobrança OAuth permanece indisponível.

A aprovação não pede ao modelo para reconstruir argumentos. A transação registra evento do dono, ID e decisão; o executor relê a autorização antes de abrir Pi e no despacho, confere o hash do manifesto e o SHA-256 dos argumentos canônicos. O encargo fica no SQLite **privado**, nunca nos avisos, métricas ou `status`. O resultado aprovado é publicado pela outbox da DM. Uma reserva anterior ao despacho só é retomada quando existem o vínculo, o encargo e o recibo correspondentes, e não há trabalho Pi anterior. Na retomada comprova-se também o pedido, a geração e a tarefa `delegate` no Pi do pai. O mesmo teste de origem vale para `approved`. Após despacho só se importa a resposta terminal do Pi filho ligada à chave de submissão, evento, tarefa do pai, autoridade e encargo exatos. A conclusão e o outbox da aprovação são atômicos. Concluir o filho não inventa resposta final do pai. Uma execução iniciada sem conclusão comprovada é perdida: não repita para recuperar tokens ou para adivinhar a resposta. O status é agregado por escopo e classificação, não por ID.

**Drenagem e reversão.** A flag OFF preserva :5 em estado que nunca foi ativado; não desinstala uma factory usada. Interrompa novas entradas, mantenha a API candidata com o vínculo durante a drenagem de pedidos/decisões/avisos, e pare o único escritor. Não inicie :5 em paralelo. Sob cópia consistente e privada, verifique `node src/turnRecovery.ts status <estado>` e os bancos Pi de pais, filhos e salas, nos dois provedores (`pi.sqlite`, `pi-anthropic.sqlite`, `child-<id>.sqlite`, `child-<id>-anthropic.sqlite`). `node src/turnRecovery.ts factory-off <estado>` é uma operação offline com lock: exige drenagem e rejeita tarefas ou submissões não terminais. Preserva decisões, avisos, mensagens, recibos Pi e métricas. Acrescenta tombstones já entregues nas filas que :5 consulta antes de processar um replay. `factory-off` confere o arquivo Pi do pai de cada delegação e o arquivo do filho do provedor em que ele rodou, recusa um despacho sem a delegação correspondente (`orphan_child_work`), recusa nomes de filho fora desses dois formatos e restaura a raiz de um pai Anthropic configurado para a factory em `pi-anthropic.sqlite`. No Pi do pai, restaura a configuração persistida antes da ativação, incluindo instrução e seleção de ferramentas, sem reconstruí-la a partir do ambiente; arquiva a configuração substituída no próprio SQLite. Chamadas históricas `delegate` continuam no transcript; não são ferramentas disponíveis para novos turnos. A projeção é idempotente e o gate de escritores só abre no commit final. `status` vazio é necessário, não suficiente. Desligue a flag após o sucesso, valide a candidata OFF e só então volte a :5 no **mesmo volume**, sem restaurar snapshot antigo. A fase passada sob :5 também é preservada numa nova atualização. O gate de turnRecovery fica instalado. `downgrade` para antes de :4 é outro procedimento e exige as mesmas provas adicionais. Em caso de recusa ou interrupção, mantenha a candidata parada, preserve os bancos e investigue; nunca apague um marcador ou converta entrega incerta em pendência. Um trigger barra escritores antigos sobre agentes marcados, mas não substitui o gate operacional antes de expor a porta HTTP.

**Fase 2 — plano, não executado.** Antes da parada e de novo com o escritor parado, medir o mesmo gate: contagens e estados SQLite (incluindo comandos, reservas, outboxes e turnRecovery) e tarefas/submissões Pi dos pais, salas **e filhos**. Usar cópia consistente em tmpfs privada incluindo WAL; comparar leituras sem expor conteúdo, remover cópia ao final. Divergência, estado incerto ou histórico de delegação incompatível bloqueiam a troca. Guardar imagem :5 e backup com acesso restrito. Primeiro deploy somente da API, **flag OFF e uma réplica**, preservar volume, porta e ambiente; verificar gate, DM normal e contadores. Reversão a :5 só mediante gate favorável. A ativação com binding é uma decisão posterior e separada do responsável pela instalação. O teste humano deve copiar o ID de um aviso na DM original, aprovar ou recusar, verificar exatamente um resultado ou nenhuma execução, e comparar métricas sem expor texto. Nada disso está autorizado pela Fase 1.

Para reproduzir o contexto de build sem Docker: `python3 apps/agents/scripts/package-api.py <árvore-git> <novo-arquivo.tar>` na raiz; stdout contém o manifesto SHA-256 dos membros. A entrada é um objeto imutável, não o diretório de trabalho ou seu estado privado.

## Laboratório sintético de memória

O experimento independente em [`../../spikes/scoped-memory`](../../spikes/scoped-memory/README.md) valida
fronteiras de acesso, fontes, correções e persistência com dados inventados, sem LLM ou integração com produção.
O guia contém os comandos reproduzíveis e os limites do que foi exercitado. Não é uma funcionalidade da API.

## Nomes de implantação e estado existente

O prefixo da aplicação é `element-agents`; o worker host usa `firecracker-lab`. O Compose usa o projeto `element-agents`, e o pacote Node é `@voltdatalab/element-agents`. O frontend de exemplo mostra a marca Element Agents. Os volumes padrão acompanham o nome efetivo do projeto, inclusive quando definido por `ELEMENT_AGENTS_PROJECT_NAME` ou `-p`, para isolar instalações diferentes.

A renomeação não altera `/clawdia/agents`, `!clawdia`, a opção `clawdia_agents`, o domínio Matrix existente, MXIDs, dispositivos ou o conteúdo das conversas. Essas identidades e contratos são preservados. As variáveis novas `ELEMENT_AGENTS_ALLOWED_USERS`, `ELEMENT_AGENTS_STATE_DIR`, `ELEMENT_AGENTS_URL` e `FIRECRACKER_LAB_SOCKET` têm precedência; os nomes anteriores continuam aceitos como compatibilidade.

A imagem usa `/data` como padrão por `ELEMENT_AGENTS_DEFAULT_STATE_DIR`. Um diretório explícito em `ELEMENT_AGENTS_STATE_DIR` ou no nome anterior `CLAWDIA_STATE_DIR` tem precedência sobre esse padrão.

Trocar o nome do projeto Compose não migra volumes. Antes de reutilizar uma instalação existente, informar os nomes reais em `ELEMENT_AGENTS_STATE_VOLUME` e `ELEMENT_AGENTS_SYNAPSE_VOLUME`, com `ELEMENT_AGENTS_EXTERNAL_VOLUMES=true`. Preservar também o `MATRIX_SERVER_NAME` da instalação: ele identifica as contas existentes.

O override usa o socket canônico `/run/firecracker-lab/worker.sock` dentro do container. Se o host ainda usa o diretório anterior, `FIRECRACKER_LAB_SOCKET_DIR=/run/clawdia-firecracker-lab` seleciona o bind existente sem mover o socket. A migração dos nomes dos serviços e volumes no host exige uma etapa operacional própria; editar estes arquivos não a executa.

## Central de agentes, fatia 1

Com `ELEMENT_AGENTS_OPENID=1` e `ELEMENT_AGENTS_CENTRAL=1`, a central usa a sessão curta (`Authorization: Bearer eas1_…`) para:

- `GET /clawdia/workspace` — identidade da sessão.
- `GET /clawdia/agents` — lista de agentes do dono, com dono, modelo configurado, factory, autor e contagem de execuções ativas.
- `GET /clawdia/agents/{id}` — ficha, incluindo configuração de modelo, modelos observados por dia na DM com o dono e identificação dos manifestos.
- `GET /clawdia/agents/{id}/delegations` — filhos, estado, datas e encargo do dono. A prévia vem vazia.

`ELEMENT_AGENTS_CENTRAL` ausente ou igual a `0` mantém as quatro rotas em 404. Somente `1` habilita as leituras.
Qualquer outro valor impede a partida. A troca, a consulta e o encerramento da sessão continuam sob
`ELEMENT_AGENTS_OPENID`, independentemente da flag da central.

O limite de leitura é compartilhado com `GET /clawdia/session`. Uma ficha fora do alcance do dono responde 404.
A metadata de criação e as datas das delegações anteriores à migração ficam vazias. A versão da fatia 0 consegue
ler e gravar sobre esse banco, usando suas inserções existentes.

### Prova para abrir a sessão

O `POST /clawdia/session` verifica que o corpo está vazio antes da identidade. Depois de conferir a pessoa no Synapse,
o token OpenID conta na cota de tokens gastos dela. A prova vem a seguir e só então a troca consome seu limite próprio.
Esse limite pode devolver 429 com o token já gasto. A criação de agentes mantém a ordem da fatia 0.

- `ELEMENT_AGENTS_SESSION_PROOF` ausente ou `off`: ignora o cabeçalho de prova.
- `accept`: abre a sessão com ou sem prova. Registra o motivo da ausência ou falha. Uma prova válida vincula o dispositivo à sessão.
- `require`: exige prova válida. Sem prova, retorna 400 `client_outdated`; indisponibilidade da consulta de chaves dá 503 `proof_unavailable` com `Retry-After`.
- `ELEMENT_AGENTS_PUBLIC_ORIGIN`: origem HTTPS canônica do web, sem barra final ou caminho. Obrigatória em `accept` e `require`.
- `ELEMENT_AGENTS_ACCOUNT_LABEL`: rótulo público e opcional da conta do provedor, definido pelo operador. Aceita até 80 caracteres em uma linha. Um valor inválido impede a partida.

O Synapse deve responder a `/keys/query` com a opção experimental MSC4263 desligada. A consulta tem teto de
64 KiB e 10 s no total. Usa tokens de bots em rodízio e pula uma credencial que receba 401, com até três tentativas.
A API registra `keys_person_missing` se o Synapse omitir a pessoa. O cache interno da MSC4263 pode reter uma
entrada por até 30 minutos sem leitura. A API não mantém cache das chaves.

Ordem proposta de ativação:

Cada passo de publicação e ativação requer aval próprio.

1. Publicar a API com `ELEMENT_AGENTS_OPENID=1`, deixando `ELEMENT_AGENTS_CENTRAL` e `ELEMENT_AGENTS_SESSION_PROOF` ausentes. Publicar o web com `clawdia_agents_center` omitida.
2. Configurar `ELEMENT_AGENTS_PUBLIC_ORIGIN` com a origem HTTPS do web e pôr `ELEMENT_AGENTS_SESSION_PROOF=accept`. Validar a consulta de chaves na cadeia nginx.
3. Ligar `ELEMENT_AGENTS_CENTRAL=1` e, no web, `clawdia_agents_center: true` para o piloto. Em `accept`, a API admite a leitura com sessão sem vínculo com um dispositivo.
4. Conferir os resultados em `accept`, incluindo navegadores iOS e Android. Passar a `require` após essa validação e aprovação.
5. Em caso de volta do web, pôr antes a API em `accept`. Para voltar a API à fatia 0, desabilitar as flags da central e manter `ELEMENT_AGENTS_OPENID=1`.
