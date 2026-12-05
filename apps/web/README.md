# Tokens OpenID do Matrix só para a API de agentes

Este fork entrega tokens OpenID do Matrix **somente à API de agentes** (`apps/agents`) e recusa qualquer outro destinatário. Nenhuma chave do `config.json` muda isso.

Um token OpenID prova a conta a quem o tiver, por uma hora, e não diz a quem se destina. A API de agentes aceita esse token como prova de quem é o dono (`Authorization: MatrixOpenID`, ver `apps/agents/README.md`). Um token entregue a outro serviço poderia, portanto, ser apresentado à API em nome da pessoa. O Element original entrega esses tokens ao gerenciador de integrações, a widgets e ao servidor de identidade. Ele também os entrega à transmissão ao vivo do Jitsi. O Element Call recebe sem pergunta, e quem participa da chamada escolhe para onde o token vai.

## Como funciona

O único ponto de controle é `src/OpenIdGate.ts`:

- `fetchAgentsApi` pede ao homeserver um token novo para um único pedido a uma rota da API de agentes que esteja na lista. A lista tem `POST /clawdia/agents` e `POST /clawdia/session`. O token vai no `Authorization` desse pedido e não volta para quem chamou.
- `guardOpenIdFetch` fica na frente do `fetch` do cliente Matrix da sessão (`src/utils/createMatrixClient.ts`). Um pedido a `…/openid/request_token` que não venha de `fetchAgentsApi` recebe `403 M_FORBIDDEN` sem chegar ao homeserver, qualquer que seja a grafia do caminho: maiúsculas, barras repetidas, `.` e `..`, e até três camadas de codificação `%`, mesmo com um `%` inválido em outro ponto do caminho. Isso vale para `MatrixClient.getOpenIdToken()` chamado de qualquer lugar: módulos, dependências e o Element Call como componente React (`feature_element_call_react`). A permissão é um cabeçalho com valor aleatório, que só existe enquanto o pedido de `fetchAgentsApi` está em andamento. O guarda o remove antes de o pedido sair.
- Os pontos que pediam token agora recusam com `refuseOpenIdToken`, sem contatar o homeserver:

| Quem pedia                                                                                                        | Onde                                              | Agora                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Gerenciador de integrações (Scalar ou outro; do `config.json`, do `.well-known` ou da conta)                      | `ScalarAuthClient.registerForToken`               | Recusa; o Element mostra "As integrações não estão permitidas"                                                 |
| Página do gerenciador (`get_open_id_token`)                                                                       | `ScalarMessaging`                                 | Resposta de erro do protocolo, nunca um token                                                                  |
| `scalar_token` dos widgets do gerenciador                                                                         | `WidgetMessaging.prepare`, via `ScalarAuthClient` | O widget carrega sem `scalar_token`                                                                            |
| Widgets, inclusive Element Call e Jitsi, mesmo com aprovação de módulo (`preapproveIdentity`) ou escolha lembrada | `ElementWidgetDriver.askOpenID`                   | Resposta `blocked` do protocolo e o aviso "Identidade não compartilhada", uma vez por widget e carga da página |
| Servidor de identidade                                                                                            | `IdentityAuthClient.registerForToken`             | Recusa com a mensagem do portão                                                                                |
| Transmissão ao vivo do Jitsi                                                                                      | `Livestream.startJitsiAudioLivestream`            | Recusa com a mensagem do portão                                                                                |

A mensagem do portão é "O <marca> só entrega a sua identidade Matrix ao serviço de agentes; por isso isto não funciona aqui." (`clawdia_openid|refused`, com o `brand` do `config.json`).

`src/OpenIdGate.test.ts` procura no código-fonte pedidos de token escritos por extenso (`getOpenIdToken`, `request_token`, `requestOpenIDConnectToken`) e falha se achar um fora do portão. Ele varre `apps/web/src`, o `src` de cada pacote em `packages/` (e o `lib` do `shared-types`, onde fica o código dele) e de cada módulo em `modules/`, com todas as subpastas menos `node_modules`, e arquivos `.js`, `.ts`, `.jsx`, `.tsx`, `.mjs`, `.cjs`, `.mts` e `.cts` que não sejam testes nem _stories_. Também confere o `matrix-js-sdk` e o pacote do Element Call em componente. Fora o portão, só duas linhas são permitidas, cada uma exatamente: a da página do Jitsi (`src/vector/jitsi/identity.ts`, que roda como widget e pede ao Element, que recusa) e a do cliente simulado dos testes (`src/test/test-utils/test-utils.ts`). É uma busca de texto: um nome ou caminho montado por concatenação, ou código fora dessas pastas, passa por ela. Nesses casos o guarda continua recusando no cliente da sessão. Há um teste por linha da tabela, e outro confere que a criação de agente continua recebendo o token.

## O que deixa de funcionar

- **Entrar numa chamada do Element Call.** O Element recusa e avisa uma vez ("Identidade não compartilhada"). O Element Call tenta de novo por uns 30 s e mostra "Something went wrong" com "An unexpected error occurred (Error Code: OPEN_ID_ERROR)". Sem transporte de MatrixRTC no servidor, ele mostra antes o erro `MISSING_MATRIX_RTC_TRANSPORT`. No componente React (labs), o erro vem na hora e sem o aviso. As ligações 1:1 legadas, que não usam o Element Call, continuam funcionando.
- **Jitsi com autenticação `openidtoken-jwt`.** No lugar do botão de entrar, a página mostra "This conference needs to verify your Matrix identity, which this app does not share with Jitsi." Servidores Jitsi sem essa autenticação continuam funcionando.
- **Gerenciador de integrações** (widgets, bots, pontes e pacotes de figurinhas): "As integrações não estão permitidas". Um `scalar_token` guardado antes continua valendo até o gerenciador recusá-lo, mas nenhum novo é obtido.
- **Widgets que pedem para verificar a identidade.** Recebem `blocked`, como quando a pessoa recusa, e o que mostram depende de cada widget. O Element avisa uma vez por widget, com o endereço dele.
- **Servidor de identidade:** convidar por e-mail, achar contatos por e-mail ou telefone, e a descoberta. Definir um servidor em Configurações > Segurança e privacidade ("Como encontrar você") mostra a mensagem do portão. Com um servidor já definido e um e-mail ou telefone na conta, essa tela mostra "Identidade não compartilhada" com a mesma mensagem no lugar das listas. Um convite por e-mail falha com ela ("Falha ao convidar usuários para …"), e iniciar uma conversa direta com um endereço de e-mail também a mostra. Sem servidor de identidade definido, vale o aviso de sempre, que manda definir um. Um token de servidor de identidade guardado antes continua valendo até o servidor recusá-lo.
- **Transmissão ao vivo do Jitsi:** um diálogo de erro com a mensagem do portão.

## Chaves do `config.json` (só para esconder)

Estas chaves escondem parte do que deixou de funcionar. Elas não fazem parte da proteção: sem elas, o portão recusa do mesmo jeito.

```json
{
    "integrations_ui_url": null,
    "integrations_rest_url": null,
    "element_call": { "disable": true },
    "setting_defaults": {
        "UIFeature.widgets": false,
        "UIFeature.identityServer": false,
        "UIFeature.thirdPartyId": false
    }
}
```

- `integrations_ui_url` e `integrations_rest_url` em `null` tiram o Scalar padrão. Gerenciadores vindos do `.well-known` ou da conta continuam aparecendo, e são recusados. `integrationProvisioning` em `setting_defaults` não serve: essa configuração só existe no nível da conta, e a chave é ignorada.
- `element_call.disable` tira só a opção de **iniciar** uma chamada. Uma chamada aberta na sala por outro cliente continua aparecendo para entrar, inclusive no aviso de chamada.
- `UIFeature.widgets` tira a gaveta de widgets da sala e o botão de chamada em grupo (Jitsi, em salas com mais de duas pessoas). Também tira o comando `/addwidget`, o botão de figurinhas e a opção de gerenciar integrações. Não tira "Extensões" no painel direito nem o widget maximizado.
- `UIFeature.thirdPartyId` tira e-mails, telefones e a descoberta das configurações, e desliga junto `UIFeature.identityServer`, que tira o convite por e-mail.

## Implantação

Este patch é o web da ativação descrita em `apps/agents/README.md` ("Ativação em três passos"), com a mesma numeração. As chaves acima entram no `config.json` da mesma imagem. Antes, a API pode ir para produção com a variável desligada: responde como a imagem anterior.

1. Implantar este web. As abas carregadas a partir daí não entregam mais tokens a ninguém além da API e mandam só token OpenID na criação de agentes.
2. Logo em seguida, ligar `ELEMENT_AGENTS_OPENID=1` na API. Entre o passo 1 e o 2, a criação de agente numa aba nova responde `401` e mostra o erro; o pedido fica guardado, e basta tentar de novo depois do passo 2.
3. Ao mesmo tempo, pedir às pessoas de `ELEMENT_AGENTS_ALLOWED_USERS` que recarreguem todas as abas do Element, em todos os navegadores. A versão é nova, então as abas abertas também mostram o aviso de atualização (conferem a versão a cada 10 minutos), mas a recarga fica a cargo da pessoa.

Nada espera pela recarga do passo 3: o servidor não tem como saber se todas as abas recarregaram (uma aba antiga só aparece quando tenta criar um agente, pela linha do token da sessão no log da API; aberta e parada, não aparece). Por isso a variável liga junto com o web, e não depois de uma espera. Uma aba antiga continua criando agentes pelo token da sessão, que a API ainda aceita, e continua entregando tokens a widgets, ao Element Call, ao gerenciador e ao servidor de identidade até recarregar.

A janela de exposição vai do passo 2 até a última aba antiga ser recarregada, mais uma hora (a validade do último token entregue). O **Element Desktop** oficial e o **Element X** não têm este patch: para quem da lista os usa, a janela existe de qualquer jeito nesses clientes (ver "Resíduos"). Um token desses, apresentado à API enquanto vale, permite uma única coisa, em nome do dono e só se ele estiver na lista:

- criar um agente, dentro dos limites da API (cinco seguidas, depois uma a cada 10 minutos). O agente conversa com o dono, e quem apresentou o token não entra na conversa;
- ou trocar o token por uma sessão de leitura de 15 minutos. Na fatia 0, essa sessão só serve para consultar e encerrar a si mesma. A partir da fatia 1, ela lê as rotas da central de agentes.

Ligar a variável antes do passo 1 abriria a janela para todas as abas, sem nenhuma fechada. O passo 4 (remover da API o caminho do token da sessão) vem depois e está no README da API; a partir dele, uma aba antiga que ainda reste dá erro ao criar até recarregar.

## Resíduos

- **Outros clientes da mesma conta** (Element Desktop oficial, Element X, apps móveis, outros clientes web) continuam entregando tokens OpenID a widgets, ao Element Call, a gerenciadores e a servidores de identidade. O patch só cobre este web.
- **Controle no servidor.** O Synapse não tem configuração nem gancho de módulo que restrinja quem recebe tokens OpenID: o endpoint só confere que a pessoa pede para si mesma. Uma opção seria o proxy na frente do Synapse responder `403` a `POST /_matrix/client/{r0,v3,unstable}/user/{id}/openid/request_token` quando o `Origin` não for este web. O caminho traz o ID da pessoa, então a regra pode valer só para as pessoas da lista. Navegadores sempre mandam o `Origin` e uma página não consegue falsificá-lo, então a regra também barra outros clientes web. Clientes nativos e scripts mandam o que quiserem, mas o legítimo não falsifica. O que quebraria, para as pessoas da lista e em todos os outros clientes delas: Element Call (o Element X usa o Element Call em toda chamada), gerenciador de integrações, servidor de identidade, Jitsi com `openidtoken-jwt` e widgets que pedem identidade. A regra também precisaria cobrir todas as grafias que o Synapse aceita (ID codificado com `%40`, barras repetidas). Não está implementado; a decisão é de quem opera o servidor.
- **Abas antigas**, até recarregarem (ver "Implantação"; o servidor não vê quando isso acontece).
- **Tokens já entregues** antes do patch, por este web ou por outros clientes, valem até uma hora depois de emitidos.
- **Código que roda nesta origem** pode ler o token de acesso e chamar o endpoint direto com `fetch`, sem passar pelo guarda. Isso inclui os próprios pacotes do Element e as páginas do Element Call embutido e do Jitsi, que são iframes da mesma origem. Também inclui um módulo declarado em `modules` no `config.json` e qualquer XSS. O patch é uma regra das funções do Element, não uma caixa de areia. Quem tem o token de acesso já age como a pessoa em tudo.
- **Clientes temporários com o token de acesso** (`Lifecycle.ts`: `getUserIdFromAccessToken` e `mxLoginWithAccessToken`) não passam pelo guarda. Hoje eles só chamam `whoami`, e o teste de varredura falha se aparecer um `getOpenIdToken` neles.
- **Tokens de outros serviços guardados antes** (`mx_scalar_token_at_*`, `mx_is_access_token`) continuam valendo com o respectivo serviço até ele os recusar. Não são tokens OpenID e não provam nada à API de agentes.
- `WidgetLifecycleApi.preapproveIdentity` continua na API de módulos, mas o Element não a consulta mais.

# Important Security Notes

## Separate domains

We do not recommend running Element from the same domain name as your Matrix
homeserver. The reason is the risk of XSS (cross-site-scripting)
vulnerabilities that could occur if someone caused Element to load and render
malicious user generated content from a Matrix API which then had trusted
access to Element (or other apps) due to sharing the same domain.

We have put some coarse mitigations into place to try to protect against this
situation, but it's still not good practice to do it in the first place. See
<https://github.com/element-hq/element-web/issues/1977> for more details.

## Configuration best practices

Unless you have special requirements, you will want to add the following to
your web server configuration when hosting Element Web:

- The `X-Frame-Options: SAMEORIGIN` header, to prevent Element Web from being
  framed and protect from [clickjacking][owasp-clickjacking].
- The `frame-ancestors 'self'` directive to your `Content-Security-Policy`
  header, as the modern replacement for `X-Frame-Options` (though both should be
  included since not all browsers support it yet, see
  [this][owasp-clickjacking-csp]).
- The `X-Content-Type-Options: nosniff` header, to [disable MIME
  sniffing][mime-sniffing].
- The `X-XSS-Protection: 1; mode=block;` header, for basic XSS protection in
  legacy browsers.

[mime-sniffing]: https://developer.mozilla.org/en-US/docs/Web/HTTP/Basics_of_HTTP/MIME_types#mime_sniffing
[owasp-clickjacking-csp]: https://cheatsheetseries.owasp.org/cheatsheets/Clickjacking_Defense_Cheat_Sheet.html#content-security-policy-frame-ancestors-examples
[owasp-clickjacking]: https://cheatsheetseries.owasp.org/cheatsheets/Clickjacking_Defense_Cheat_Sheet.html

If you are using nginx, this would look something like the following:

```
add_header X-Frame-Options SAMEORIGIN;
add_header X-Content-Type-Options nosniff;
add_header X-XSS-Protection "1; mode=block";
add_header Content-Security-Policy "frame-ancestors 'self'";
```

For Apache, the configuration looks like:

```
Header set X-Frame-Options SAMEORIGIN
Header set X-Content-Type-Options nosniff
Header set X-XSS-Protection "1; mode=block"
Header set Content-Security-Policy "frame-ancestors 'self'"
```

Note: In case you are already setting a `Content-Security-Policy` header
elsewhere, you should modify it to include the `frame-ancestors` directive
instead of adding that last line.

# Building From Source

Element is a modular webapp built with modern ES6 and uses a Node.js build system.
Ensure you have the latest LTS version of Node.js installed.

Using `pnpm` instead of `npm` is recommended. Please see the pnpm [install
guide](https://pnpm.io/installation#using-corepack) if you do not have it already.

1. Install or update `node.js` so that your `node` is at least the current recommended LTS.
1. Install `pnpm` if not present already.
1. Clone the repo: `git clone https://github.com/element-hq/element-web.git`.
1. Switch to the element-web directory: `cd element-web/apps/web`.
1. Install the prerequisites: `pnpm install`.
    - If you're using the `develop` branch, then it is recommended to set up a
      proper development environment (see [Setting up a dev
      environment](../../developer_guide.md#setting-up-a-dev-environment) below). Alternatively, you
      can use <https://develop.element.io> - the continuous integration release of
      the develop branch.
1. Configure the app by copying `config.sample.json` to `config.json` and
   modifying it. See the [configuration docs](../../docs/config.md) for details.
1. `pnpm dist` to build a tarball to deploy. Untaring this file will give
   a version-specific directory containing all the files that need to go on your
   web server.

Note that `pnpm dist` is not supported on Windows, so Windows users can run `pnpm build`,
which will build all the necessary files into the `webapp` directory. The version of Element
will not appear in Settings without using the dist script. You can then mount the
`webapp` directory on your web server to actually serve up the app, which is
entirely static content.

# config.json

Element supports a variety of settings to configure default servers, behaviour, themes, etc.
See the [configuration docs](../../docs/config.md) for more details.

# Labs Features

Some features of Element may be enabled by flags in the `Labs` section of the settings.
Some of these features are described in [labs.md](https://github.com/element-hq/element-web/blob/develop/docs/labs.md).

# Caching requirements

Element requires the following URLs not to be cached, when/if you are serving Element from your own webserver:

```
/config.*.json
/i18n
/version
/index.html
```

We also recommend that you force browsers to re-validate any cached copy of Element on page load by configuring your
webserver to return `Cache-Control: no-cache` for `/`. This ensures the browser will fetch a new version of Element on
the next page load after it's been deployed. Note that this is already configured for you in the nginx config of our
Dockerfile.

# Development

Please read through the following:

1. [Developer guide](../../developer_guide.md)
2. [Code style](../../code_style.md)
3. [Contribution guide](../../CONTRIBUTING.md)

# Extending Element Web with Modules

Element Web supports a module system that allows you to extend or modify functionality at runtime. Modules are loaded dynamically and provide a safe, predictable API for customization.

## What are modules?

Modules are extensions that can add or modify Element Web's functionality. They are:

- Built using the [`@element-hq/element-web-module-api`](https://github.com/element-hq/element-web/tree/develop/packages/module-api)
- Loaded in EW via [config.json](../../docs/config.md#modules)

## Central de agentes

`clawdia_agents_center: true` no `config.json` mostra a Central de agentes no menu do usuário.
O padrão é desligado. A central abre na área principal e usa a sessão curta da API, renovada por uma
nova troca OpenID quando expira ou o serviço reinicia. A prova da troca é assinada pela sessão Matrix
quando o SDK oferece o assinante do dispositivo. O formulário de criação continua usando um token
OpenID por pedido com a chave de idempotência.
