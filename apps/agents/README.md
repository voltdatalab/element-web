# Criação de agentes Pi no Element

O menu **Criar agente** abre um formulário de nome e descrição. O serviço autentica o dono pela sessão Matrix, provisiona um usuário de bot e uma DM privada criptografada, abre uma conversa Pi Durable e devolve a sala. O Element entra na sala e registra a DM. Novas mensagens do dono são admitidas em uma fila persistente, processadas pelo Pi e respondidas com transação Matrix estável.

A revisão inicial usa Pi Durable 1.5.2, os providers `openai` (API key), `openai-codex` (token de acesso) e `anthropic` (chave de API ou [login de assinatura](#login-anthropic-por-assinatura-claude-promax)), com o modelo da variável `PI_MODEL`. As ferramentas de shell e arquivos pertencem à fatia Firecracker posterior. O estado Pi, a identidade Matrix e as credenciais ficam no serviço.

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
| `PI_ANTHROPIC_AUTH`            | Com `anthropic`: `api_key` (padrão) ou `oauth` (login de assinatura do serviço).           |
| `ANTHROPIC_API_KEY`            | Chave da API Anthropic, somente no modo `api_key`.                                         |
| `PI_ANTHROPIC_OAUTH_FILE`      | Store privado do login Anthropic, padrão `/data/anthropic-service/oauth.json`.             |
| `PI_CODEX_ACCESS_FILE`         | Caminho de arquivo privado com `access` e `expires` em milissegundos, para `openai-codex`. |
| `PI_MODEL`                     | ID do modelo no catálogo Pi fixado.                                                        |
| `ELEMENT_AGENTS_STATE_DIR`     | Diretório privado persistente, padrão `./state`.                                           |
| `HOST` / `PORT`                | Bind do serviço, padrão `127.0.0.1:8787`.                                                  |

```sh
pnpm --filter @voltdatalab/element-agents start
```

O diretório de estado usa permissões privadas e lock com heartbeat para um único processo escritor. Ao reiniciar, o serviço recupera cadastros, credenciais dos dispositivos, salas, conversas Pi e mensagens pendentes. Uma requisição de criação repetida conserva sua chave e seu corpo. O navegador guarda esse rascunho por usuário na sessão da aba até conseguir abrir a DM.

Ativar `clawdia_agents` no `config.json` do Element e rotear `/clawdia/` na mesma origem para o serviço. Em desenvolvimento, `ELEMENT_AGENTS_URL` configura o proxy do servidor web. A API recebe o access token Matrix da sessão pelo cabeçalho Authorization e consulta `whoami` no homeserver configurado. O corpo do formulário fornece nome e descrição.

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

## Login Anthropic por assinatura (Claude Pro/Max)

> **Aviso de risco aceito pelo dono do projeto em 30/11/2026.** Os termos da Anthropic não preveem o uso do login de uma assinatura Claude Pro/Max em serviço de terceiros. A Anthropic pode limitar ou bloquear a conta usada. O dono do projeto decidiu, em 30/11/2026 e ciente desse risco, permitir este modo. Ele continua desligado por padrão: produção segue em `openai-codex` até uma mudança explícita de configuração. Uma recusa da Anthropic nunca leva o serviço a outro provedor.

O modo usa somente o código nativo do Pi 1.5.2: login PKCE no fluxo _copy code_, refresh e a apresentação das requisições (cabeçalhos e betas) definidos pela própria biblioteca. O serviço não acrescenta cabeçalhos nem identidade além dos que a biblioteca define. A renovação roda em um worker dedicado, com POST restrito a `https://platform.claude.com/v1/oauth/token` e sem seguir redirecionamentos, como no Codex.

**Ativar (somente configuração).** Na API, defina `PI_PROVIDER=anthropic`, `PI_ANTHROPIC_AUTH=oauth`, `PI_MODEL` com um modelo Anthropic do catálogo Pi (por exemplo `claude-sonnet-4-6`) e, se não usar o padrão, `PI_ANTHROPIC_OAUTH_FILE`. O store é um único registro `oauth.json`, `0600` de `node`, num diretório próprio `0700`, com gravação atômica e trava `flock`. Os caminhos do store, de `PI_CODEX_OAUTH_FILE` e de `PI_CODEX_ACCESS_FILE` devem ser absolutos, sem `.` nem `..` e sem link simbólico em nenhum componente. O store confere os links de novo sob a trava, antes de cada leitura, gravação ou remoção. O diretório dele não pode ficar dentro do diretório de credencial Codex (o de `PI_CODEX_OAUTH_FILE` ou seu marcador `.initialized`), nem conter um deles ou o arquivo de `PI_CODEX_ACCESS_FILE` (`model_credential_path_invalid`). No Compose do laboratório, `PI_ANTHROPIC_AUTH`, `PI_ANTHROPIC_OAUTH_FILE` e `ANTHROPIC_API_KEY` são repassados com os mesmos padrões do serviço. Nesse modo, `ANTHROPIC_API_KEY`, `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN` e federação do ambiente são ignorados. Sem login instalado, o modelo fica não configurado. Sem `PI_ANTHROPIC_AUTH`, ou com `api_key`, vale o modo de chave de API, que nunca lê o store OAuth. Com `ELEMENT_AGENTS_DELEGATION` ligado, a API recusa iniciar com `delegation_requires_service_codex`: a delegação continua exclusiva de `openai-codex`. Não altere `ELEMENT_AGENTS_DELEGATION` nem `ELEMENT_AGENTS_FACTORY_BINDINGS` para ativar este modo.

**Logar.** O login pode ser feito antes da troca, com a API ainda em `openai-codex`: a CLI só grava o store Anthropic. **Em um terminal privado, sem gravação**, com as mesmas restrições do login Codex (sem console compartilhado, executor de agente, CI, `tee`, redirecionamentos, debug HTTP, tracing ou telemetria), execute:

```sh
docker exec -it --user node --workdir /app CONTAINER_DA_API sh -c 'exec env -i PATH=/usr/local/bin:/usr/bin:/bin \
    ${PI_ANTHROPIC_OAUTH_FILE:+PI_ANTHROPIC_OAUTH_FILE="$PI_ANTHROPIC_OAUTH_FILE"} \
    ${PI_CODEX_OAUTH_FILE:+PI_CODEX_OAUTH_FILE="$PI_CODEX_OAUTH_FILE"} \
    ${PI_CODEX_ACCESS_FILE:+PI_CODEX_ACCESS_FILE="$PI_CODEX_ACCESS_FILE"} \
    node apps/agents/src/anthropic-oauth-login.ts'
```

A receita repassa à CLI somente os caminhos configurados na própria API, lidos do ambiente do container. Variáveis ausentes ficam com os padrões, como na API, e nenhuma outra variável do container chega à CLI. Num container auxiliar, use o mesmo ambiente da API.

**A URL de autorização é um segredo até o código ser trocado.** O Pi 1.5.2 envia o verificador PKCE como `state` da URL. Quem tiver a URL e o código pode fazer a troca antes de você. A CLI imprime esse aviso antes da URL. Não a cole em chat nem a deixe em histórico, log ou captura de tela. Cada tentativa aceita um único código colado e uma única troca. Qualquer erro encerra a tentativa; a próxima gera outra URL.

A CLI apresenta uma URL `https://claude.ai/oauth/authorize?...`. Abra-a pessoalmente e entre com a conta destinada ao serviço. A Anthropic mostra um código no formato `código#state`. Cole a linha inteira no mesmo terminal. A CLI só aceita o `state` desta tentativa e recusa código solto, URL ou código de outra tentativa. Não abre servidor de callback e não consulta credenciais pessoais. O código colado aparece no terminal: não envie URL, código, captura de tela ou tokens por chat. Limites: 15 minutos no total e 30 segundos por requisição. Sucesso imprime `Login Anthropic instalado.`, com status `0`. Se houver login instalado, a CLI recusa **antes** de contatar a Anthropic: «Credencial já instalada», apontando para a seção de substituição abaixo. Outras falhas usam mensagens fixas: código de outra tentativa, código recusado/expirado, 403 (conta possivelmente limitada ou bloqueada) e 429 (aguarde antes de tentar de novo).

**Erros em operação.** Uma DM que não abre registra apenas `Agent turn interrupted <código>`. A mensagem do dono fica na fila e é atendida depois que a credencial voltar a funcionar. Se a falha ocorrer durante um turno, inclusive 401, 403 ou 429 na inferência, o dono recebe a mensagem fixa de falha do modelo; em 429, o Pi Durable antes tenta novamente com espera. Logs e erros do serviço não incluem tokens, códigos, URLs de sessão nem o corpo das respostas do endpoint de tokens. O texto de erro da inferência fica apenas nos registros privados do Pi, como nos demais provedores.

| Código                                 | Significado e ação                                                                                                                                                                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model_not_configured`                 | Nenhum login instalado. Faça o login.                                                                                                                                                                                                                                |
| `anthropic_oauth_revoked`              | 400 `invalid_grant` com erro OAuth bem formado: o refresh token está morto. O serviço removeu o arquivo; faça um novo login.                                                                                                                                         |
| `model_credential_refresh_failed`      | O pedido comprovadamente não saiu (nome não resolvido ou conexão recusada antes do envio). A credencial foi mantida.                                                                                                                                                 |
| `model_credential_persist_failed`      | Falha de gravação ou de fsync no volume, inclusive ao confirmar um registro `active` antes de usá-lo. Nenhum token não confirmado é usado. Verifique o volume (espaço, erros de I/O, montagem) e tente de novo antes de substituir o login; veja «Renovação» abaixo. |
| `model_credential_renewal_unconfirmed` | O registro ficou em `renewing`: o token antigo pode ter sido consumido. Siga a recuperação abaixo.                                                                                                                                                                   |
| `model_credential_login_required`      | O login vigente não tem refresh token e venceu. Siga «Login vencido» abaixo, que preserva a fila.                                                                                                                                                                    |
| `model_credential_invalid`             | Registro corrompido, com dono ou modo incorreto, ou link. Use a substituição abaixo.                                                                                                                                                                                 |

**Renovação.** O registro tem um de dois estados. `active` guarda o login. `renewing` guarda só a impressão SHA-256 do refresh token que está sendo gasto e o instante, sem nenhum token. A API decide e faz cada renovação sob a trava. O worker do Pi só monta o pedido nativo e termina antes do envio; a API envia o POST, lê a resposta inteira e a decodifica de forma estrita. Antes do POST, troca o registro `active` por `renewing` (arquivo temporário, fsync, rename e fsync do diretório); se essa gravação falhar, não há POST. Durante o pedido, o refresh token existe só na memória. Um registro `renewing` nunca é credencial utilizável, em nenhum processo nem após reinício.

Depois do POST, sob a mesma trava, só há três saídas de `renewing`:

- um 200 válido grava um registro `active` novo, com fsync do arquivo e do diretório, e só então entrega o token;
- o registro `active` anterior volta, com o token mantido em memória, só quando o pedido comprovadamente não foi enviado: falha ao preparar o pedido (worker ou corpo), prazo esgotado antes do `fetch`, nome não resolvido ou conexão recusada antes de qualquer byte. A API devolve `model_credential_refresh_failed`, e o próximo uso tenta de novo;
- 400 com corpo JSON cujo `error`, ou `error.type`, é `invalid_grant` remove o registro e exige novo login.

Qualquer outro desfecho deixa `renewing`, e a API falha fechada com `model_credential_renewal_unconfirmed` até um novo login. Entram aqui todo 401 e 403, mesmo com código `invalid_grant` ou outro código bem formado (nenhum deles prova que o token não foi consumido), 429, 5xx e outros status, redirecionamento, prazo esgotado ou conexão cortada depois do envio, corpo ilegível, e erro OAuth vazio ou fora do formato. Também entra um 200 com `access_token` que não é de assinatura (`sk-ant-oat` mais corpo plausível), com validade que não passa da margem de cinco minutos do Pi, ou com `refresh_token` presente mas inválido. Uma queda do processo em qualquer ponto depois da gravação de `renewing` tem o mesmo efeito. Um 200 sem `refresh_token` grava um login sem refresh: ele vale até vencer e depois exige novo login (`model_credential_login_required`), sem reutilizar o refresh antigo.

Um leitor só usa um registro `active` depois de confirmar sob a trava o fsync dele e do diretório. Se essa confirmação falhar, a leitura devolve `model_credential_persist_failed`, sem entregar o token. O que um leitor vê em cada corte:

| Corte                                                                                     | O que o próximo leitor vê                                                                                          |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Antes do rename de `renewing`                                                             | O `active` anterior; não houve POST                                                                                |
| `renewing` não pôde ser gravado ou sincronizado                                           | O `active` anterior, reposto antes do POST, ou `renewing` se até a reposição falhar                                |
| Queda ou erro depois de gravar `renewing`, inclusive durante o POST                       | `renewing` (`model_credential_renewal_unconfirmed`)                                                                |
| 200 recebido e falha antes do rename do `active` novo                                     | `renewing`                                                                                                         |
| Rename do `active` ok e SIGKILL antes do fsync do diretório                               | O `active` novo, usado só depois de o leitor confirmar o fsync; sem confirmação, `model_credential_persist_failed` |
| Rename do `active` ok, fsync falha e a reversão funciona                                  | `renewing`                                                                                                         |
| Rename do `active` ok, fsync falha, o rename da reversão funciona e só o fsync dela falha | `renewing`                                                                                                         |
| Rename do `active` ok, fsync falha e o rename da reversão também falha                    | O `active` novo, nas mesmas condições do SIGKILL acima                                                             |

Um refresh token que pode ter sido enviado nunca volta a ser utilizável. O `active` anterior só reaparece nos cortes em que o POST comprovadamente não aconteceu. Quando aparece um `active` novo, ele só traz o token novo, ainda não usado. Depois de uma queda de energia, o resultado depende de o volume honrar fsync. O `renewing` gravado antes do POST sobrevive, ou então o POST não aconteceu.

**Limitações.** Depois do `flock`, o store confere que o descritor travado é o diretório nomeado pelo caminho. A partir daí, leituras, gravações, renames e fsync passam só pelos descritores mantidos sob a trava (`/proc/self/fd`, no lugar do `openat` que o Node não oferece), e o diretório do store é aberto por esse descritor sem seguir link. Uma troca posterior do caminho não redireciona nenhuma operação. Condição operacional: o mount do diretório de credencial deve ficar estável enquanto a API ou a CLI de login estiverem em uso; não troque nem remonte o volume com escritores ativos. Janela residual: se o caminho for trocado por outro diretório que contenha uma cópia do registro, um processo que o abra depois trava outro inode e pode renovar o mesmo refresh token que um processo anterior. Isso equivale a restaurar um backup (veja «Backups»). A trava é o `flock` do diretório pai do store (`/data` no padrão). Por isso todos os processos que acessam o store, a API e a CLI de login, devem montar o mesmo volume no mesmo ponto (`/data`). Compartilhar só o subdiretório do store por bind mounts distintos dá a cada processo um diretório pai com outro inode, e portanto uma trava independente. Dois processos poderiam então ler o mesmo `active` e enviar o mesmo refresh token. O store exige Linux com `/proc` e `/usr/bin/flock`.

**Temporários.** Cada gravação prepara `oauth.json.<uuid>.tmp` (`0600`) no mesmo diretório e o remove em qualquer falha, inclusive ao fechar. Um desses arquivos pode ficar órfão, e pode conter a credencial, em dois casos. O primeiro é uma interrupção do processo (SIGKILL ou queda) entre a preparação e o rename. O segundo é com o processo vivo, quando o rename falha e o `unlink` de limpeza também falha (a API registra o erro de gravação). Só com a API e a CLI paradas (zero escritores), remova-os no diretório do `PI_ANTHROPIC_OAUTH_FILE` configurado e só com o nome `<arquivo>.<uuid>.tmp`, sem copiar nem exibir o conteúdo. No padrão: `find /data/anthropic-service -maxdepth 1 -type f -name 'oauth.json.*.tmp' -delete`. Nunca os renomeie para `oauth.json`.

**Backups.** O registro único protege contra a perda de qualquer arquivo auxiliar, porque não há nenhum. Ele não protege contra a restauração de um backup. Restaurar um `oauth.json` antigo pode reativar um refresh token já consumido ou revogado. Depois de qualquer restauração, faça novo login pela substituição abaixo em vez de usar o arquivo restaurado.

### Recuperar `model_credential_renewal_unconfirmed`

Nesse estado as DMs Anthropic não abrem e as mensagens ficam pendentes na fila; elas não drenam sozinhas. Não espere a fila esvaziar. Também não edite o registro à mão para voltar a `active`, não restaure um backup antigo e não apague mensagens, filas ou bancos (`agents.sqlite`, arquivos Pi). Não repita logins enquanto a API estiver ativa.

1. Suspenda novas solicitações no Element e registre em privado imagem, ambiente e mounts. Escale a API a zero e confirme **zero escritores** no volume. A fila e os bancos ficam como estão.
2. Faça o passo 2 da substituição abaixo, movendo o registro `oauth.json` (em `renewing`) para o backup.
3. Faça o login, conforme o passo 3 da substituição, num container auxiliar da mesma imagem, com a API parada.
4. Restaure **uma** réplica. Ela retoma a drenagem da fila preservada com a nova credencial. Turnos que estavam em execução seguem as regras de recuperação: só são concluídos com recibo comprovado e nunca são repetidos às cegas. Confira `node apps/agents/src/turnRecovery.ts status /data` e uma resposta numa DM autorizada. Descarte o backup com autorização.

### Login vencido (`model_credential_login_required`)

Um login sem refresh token venceu. Ele vem de um 200 sem `refresh_token` ou de um 200 que devolveu o mesmo refresh token enviado, que nunca é reenviado. As DMs Anthropic não abrem e as mensagens ficam pendentes; a fila não drena sozinha nem com reinícios. Não espere a fila esvaziar, não apague mensagens, filas ou bancos e não edite o registro.

1. Faça o passo 1 da recuperação acima: suspenda novas solicitações, escale a API a zero e confirme zero escritores, com fila e bancos intactos.
2. Mova o registro `oauth.json` vencido para o backup, como no passo 2 da substituição abaixo.
3. Faça o login num container auxiliar da mesma imagem, com a API parada (passo 3 da substituição).
4. Restaure **uma** réplica. Ela drena a fila preservada com o login novo.

**Quando a fila não drena** depois de qualquer uma dessas recuperações, rode `node apps/agents/src/turnRecovery.ts status /data` e leia a classificação:

- `resumable` é atendido sozinho.
- `result_recorded` é entregue pela recuperação, sem nova execução.
- `executing` indica um turno em curso; espere.
- `delivery_uncertain` indica um envio ao Matrix que pode ter ocorrido; ele nunca é reenviado automaticamente. Confira na sala se a resposta chegou e não force novo envio.
- `execution_unconfirmed` e `execution_lost` nunca são repetidos às cegas: siga [Recuperação de turnos após interrupção](#recuperação-de-turnos-após-interrupção).

Se as DMs continuarem sem abrir, o log mostra `Agent turn interrupted <código>`; aplique a recuperação desse código. `downgrade` e `factory-off` exigem fila drenada e não servem para esvaziá-la: não os use para destravar a fila.

**Contexto na troca de provedor.** Cada DM e cada revisão de sala compartilhada tem um arquivo Pi por provedor no mesmo diretório: `pi.sqlite` para OpenAI/Codex e `pi-anthropic.sqlite` para Anthropic. Na primeira troca para Anthropic, **cada DM recomeça com contexto vazio**: o modelo não vê o histórico Codex. Nome, descrição e ferramentas continuam; o histórico Matrix permanece na sala. Ao voltar para `openai-codex`, cada DM retoma o histórico Codex de antes da troca, sem os turnos atendidos pela Anthropic. Uma nova troca para Anthropic retoma o histórico Anthropic anterior, que não fica vazio de novo. Uma DM Anthropic nunca reabre uma raiz de outro provedor (`model_mismatch_existing_conversation`). Faça a troca com as filas vazias, como no passo 1 da substituição Codex. Um turno iniciado em um provedor e não concluído não é repetido no outro. Cada turno reservado registra em `agents.sqlite` o arquivo Pi que o executa. A recuperação após reinício e `turnRecovery.ts status` leem esse arquivo, mesmo que o provedor tenha mudado. A drenagem de `downgrade` e `factory-off` exige os dois arquivos ociosos em todas as DMs e revisões de sala.

**Voltar para `openai-codex` (somente configuração).** Com as filas vazias, restaure `PI_PROVIDER=openai-codex` e o `PI_MODEL` anterior; `PI_ANTHROPIC_AUTH` e `PI_ANTHROPIC_OAUTH_FILE` passam a ser ignorados. Reinicie **uma** réplica no mesmo volume. Não apague `/data/anthropic-service/`, os arquivos `pi-anthropic.sqlite` nem a credencial Codex. Confira uma resposta numa DM autorizada.

**Voltar ao binário anterior (`:7`).** O binário anterior não conhece `pi-anthropic.sqlite`. Um turno Anthropic com recibo terminal aparece como `result_recorded` nesta versão, mas como `execution_unconfirmed` no `:7`, que não o recupera. Antes de trocar a imagem, mantenha esta versão rodando até reconciliar e drenar esses turnos: `node apps/agents/src/turnRecovery.ts status /data` não deve mostrar `result_recorded`, `executing`, nem pendências. Só então volte ao `:7`.

### Substituir o login Anthropic instalado

A recusa «Credencial já instalada» preserva o login atual. Só faça a troca com autorização explícita para substituir essa credencial. Se o serviço registrou `anthropic_oauth_revoked`, o arquivo já foi removido: basta logar. Para `model_credential_renewal_unconfirmed`, siga a recuperação acima, que preserva a fila.

1. Com a API em Anthropic e a credencial funcionando, siga o passo 1 da substituição Codex: registre imagem, ambiente e mounts, confira as filas vazias, escale a zero e confirme **zero escritores** no volume. Com a API ainda em `openai-codex`, ela não usa este store e pode continuar ativa.
2. Como `node`, crie um diretório de backup novo `0700` **no mesmo volume** e mova o registro `oauth.json`, `active` ou `renewing`, sem sobrescrever (por exemplo, `mv -nT /data/anthropic-service/oauth.json <backup>/oauth.json`). Confirme que a origem ficou ausente e que o destino é arquivo regular de `node`, `0600`. Mantenha `/data/anthropic-service` com `0700`. Não há outros arquivos neste store. O backup serve só para auditoria: nunca o restaure (veja «Backups»).
3. Execute a CLI de login acima no TTY privado do operador. Se a API estiver parada, use um container temporário da **mesma imagem imutável**, com o mesmo volume em `/data` e o comando de entrada substituído para não iniciar a API. Confira em privado se a conta é a autorizada, se `expires` está no futuro e se dono e modos estão corretos. Não imprima tokens, JSON, códigos nem identificadores. Remova o auxiliar.
4. Restaure **uma** réplica com a mesma imagem, ambiente e mounts, sem mexer nas flags de delegação. Envie **uma única mensagem nova** com desafio único numa DM autorizada e cifrada. Confirme a resposta correta; a mensagem fixa de falha não conta. Depois de confirmar, descarte o backup com autorização; ele contém um refresh token.

Testes offline (sem TTY, rede ou credenciais reais; o store exige Linux com `/usr/bin/flock`): `cd apps/agents && node --test src/anthropic-oauth-login.test.ts src/ServiceAnthropicCredentials.test.ts src/pi.test.ts src/turnRecovery.test.ts src/store.test.ts`.

## Verificação

No startup, `direct_map M_NOT_FOUND` pode ser um GET de `m.direct` que retornou 404: esse mapa é opcional. O SDK usa um mapa vazio e continua; não refaz a consulta imediatamente. Três GETs desse tipo, seguidos de `joined_rooms` e `/sync` com sucesso e de uma aprovação respondida, indicam ausência do mapa, não falha da ativação ou da delegação. Uma linha antiga `Matrix client operation failed` sozinha não identifica a operação: confira as contagens e os códigos do homeserver sem expor URLs, usuários ou salas.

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

O [README do worker](./firecracker/README.md) descreve instalação, recursos, isolamento, persistência e aceite pelo navegador.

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

Na primeira timeline da DM, em timeline limitada ou quando o cursor não coincide com o último lote registrado, o serviço descarta os comandos históricos e guarda os IDs de evento **antes** de descriptografar. Só uma decisão identificada pelo tipo, remetente e conteúdo pode receber um tombstone. Um envelope do dono ainda indecifrável bloqueia o retorno; texto comum não ganha recibo de entrega pela classificação. Reenviar o mesmo comando não o torna válido; após restabelecer a continuidade, o dono precisa enviar uma nova mensagem. Uma falha local de admissão interrompe o sync sem avançar o cursor do SDK.

Decisão e fila de confirmação são gravadas na mesma transação SQLite. Aprovar ou recusar exige também uma conferência da audiência do lote de sincronização; se falhar, o dono precisa enviar um novo comando na DM privada. O serviço verifica a audiência antes de cifrar e antes de enviar cada aviso; uma falha antes da reserva do PUT deixa o aviso pendente. A reserva é durável antes do PUT. Sem confirmação, o aviso fica `delivery_uncertain`: nem replay nem reinício repetem a tentativa. Eventos repetidos não aplicam uma segunda decisão. Um envio já aceito pelo servidor não pode ser recolhido se a audiência mudar depois.

`!clawdia cancelar <id>` continua independente: também pode interromper um filho já em execução. Depois de cancelada, a delegação não produz resultado nem volta a ser aprovada. Uma chamada já enviada pode consumir tokens; o resultado é descartado. Não há retomada do scheduler de uma execução incerta. Com a delegação desligada, os comandos continuam no fluxo de ajuda anterior.

Limites desta etapa: o filho não tem ferramentas e vê só o encargo serializado pelo backend, nunca o histórico da DM; papéis persistentes e papéis que exigem isolamento (`container`, `microvm`) são sempre recusados; o filho usa o mesmo modelo configurado do serviço, e a faixa de modelo do papel fica só registrada.

### Integração sobre a API :5 (Fase 1 offline)

Base `f2519417db`; somente os diffs de `43cd1cf829`, `2b113a964e`, `0f849aaf94`, `dbcb59252f`, `1699587b1b`, `2f1cd6453d` e `f1f2dd0629`. Não é um merge da branch histórica. Em `matrix`, `pi`, `RoomSharing` e `store` prevalecem a abertura tardia, a autorização de sala, a reserva por evento, a precedência de respostas prontas, o isolamento de credenciais e as métricas da :5. Os testes de ambas as linhas foram mantidos. Não há alteração no worker ou no cliente web.

Ligada, a factory exige `PI_PROVIDER=openai-codex`; os quatro tiers apontam para o modelo do serviço (`PI_MODEL`), não para quatro provedores. Pai e filho usam o mesmo resolvedor `ServiceCodexCredentials`, exigindo o store OAuth próprio ativo tanto na abertura quanto ao resolver a credencial do transporte. Um arquivo de acesso legado não libera a factory; a flag OFF mantém a resolução de :5; não copie chave, OAuth, arquivos ou histórico do pai. O filho temporário requer exatamente `[text]`, sem ferramentas, recursão, máquina ou identidade Matrix. Cada filho usa `child-<id>.sqlite` no diretório privado do agente, com seu próprio contador `scope=child`; a ferramenta `delegate` conta no pai, nunca os tokens do filho. A cobrança OAuth permanece indisponível.

A aprovação não pede ao modelo para reconstruir argumentos. A transação registra evento do dono, ID e decisão; o executor relê a autorização antes de abrir Pi e no despacho, confere o hash do manifesto e o SHA-256 dos argumentos canônicos. O encargo fica no SQLite **privado**, nunca nos avisos, métricas ou `status`. O resultado aprovado é publicado pela outbox da DM. Uma reserva anterior ao despacho só é retomada quando existem o vínculo, o encargo e o recibo correspondentes, e não há trabalho Pi anterior. Na retomada comprova-se também o pedido, a geração e a tarefa `delegate` no Pi do pai. O mesmo teste de origem vale para `approved`. Após despacho só se importa a resposta terminal do Pi filho ligada à chave de submissão, evento, tarefa do pai, autoridade e encargo exatos. A conclusão e o outbox da aprovação são atômicos. Concluir o filho não inventa resposta final do pai. Uma execução iniciada sem conclusão comprovada é perdida: não repita para recuperar tokens ou para adivinhar a resposta. O status é agregado por escopo e classificação, não por ID.

**Drenagem e reversão.** A flag OFF preserva :5 em estado que nunca foi ativado; não desinstala uma factory usada. Interrompa novas entradas, mantenha a API candidata com o vínculo durante a drenagem de pedidos/decisões/avisos, e pare o único escritor. Não inicie :5 em paralelo. Sob cópia consistente e privada, verifique `node src/turnRecovery.ts status <estado>` e os bancos Pi de pais, filhos e salas. `node src/turnRecovery.ts factory-off <estado>` é uma operação offline com lock: exige drenagem e rejeita tarefas ou submissões não terminais. Preserva decisões, avisos, mensagens, recibos Pi e métricas. Acrescenta tombstones já entregues nas filas que :5 consulta antes de processar um replay. No Pi do pai, restaura a configuração persistida antes da ativação, incluindo instrução e seleção de ferramentas, sem reconstruí-la a partir do ambiente; arquiva a configuração substituída no próprio SQLite. Chamadas históricas `delegate` continuam no transcript; não são ferramentas disponíveis para novos turnos. A projeção é idempotente e o gate de escritores só abre no commit final. `status` vazio é necessário, não suficiente. Desligue a flag após o sucesso, valide a candidata OFF e só então volte a :5 no **mesmo volume**, sem restaurar snapshot antigo. A fase passada sob :5 também é preservada numa nova atualização. O gate de turnRecovery fica instalado. `downgrade` para antes de :4 é outro procedimento e exige as mesmas provas adicionais. Em caso de recusa ou interrupção, mantenha a candidata parada, preserve os bancos e investigue; nunca apague um marcador ou converta entrega incerta em pendência. Um trigger barra escritores antigos sobre agentes marcados, mas não substitui o gate operacional antes de expor a porta HTTP.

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
