# Workspace Firecracker por agente

Implementação da fatia 2 da [Element Agents #167](https://github.com/fmercurio/claw-tenant/issues/167), vinculada à [frente Firecracker #145](https://github.com/fmercurio/claw-tenant/issues/145).

Pi Durable, a identidade Matrix, as chaves E2EE e as credenciais do modelo continuam no serviço de agentes. O worker do host cria uma microVM por UUID de agente. O guest oferece arquivos UTF-8 em `/workspace`, sincronização de disco e, no protocolo 2, `run_command` por vsock. O Pi recebe `write_file`, `read_file` e `restart_machine`, vinculados ao cadastro do agente pelo backend. O modelo não escolhe UUID, socket ou caminho do host.

Cada VM tem 1 vCPU, 256 MiB de RAM e disco de trabalho ext4 de 256 MiB. O worker admite até quatro cadastros de máquina. O cgroup de cada VMM limita CPU a um núcleo, memória do processo a 384 MiB e tarefas a 64. O jailer usa chroot, namespace de PID e UID/GID numéricos distintos por agente. Seccomp permanece habilitado. O rootfs compartilhado é somente leitura. O disco de trabalho é exclusivo e conservado entre boots.

A microVM não tem interface de rede. O tráfego de ferramentas passa por seu socket vsock privado e inclui token e geração próprios daquele boot. O guest recusa outra geração. O socket do worker fica acessível apenas a root e ao UID do serviço de laboratório. A API pública continua autenticando o dono e a audiência Matrix antes de executar trabalho e publicar anexos.

## Arquivos e retomada

Os caminhos são relativos ao workspace, sem componentes ocultos, travessia ou symlinks. Arquivos UTF-8 são limitados a 64 KiB. Escritas usam arquivo temporário, rename e fsync. O guest persiste recibos por chamada Pi em SQLite no disco de trabalho. Uma repetição com o mesmo ID recupera seu recibo; argumentos diferentes são recusados.

O worker persiste o vínculo de máquina, o UID, o estado desejado/observado e o recibo do reinício. A geração do reinício é reservada antes da parada. Repetir a chamada não reinicia a máquina outra vez, mesmo após um reinício posterior. Na retomada do worker, o processo existente é reconciliado pelo PID, instante de início, UID e chroot. Saída inesperada cria outra geração na próxima recuperação.

Ao parar, o worker pede sincronização ao guest e encerra o VMM. O boot seguinte usa o mesmo disco ext4. Isso valida parada/início com persistência de disco. Snapshots e backup/restauração em destino novo seguem fora deste aceite.

`write_file` e `read_file` registram uma cópia verificada por SHA-256 na fila privada de anexos do serviço. O serviço criptografa o conteúdo, envia a mídia ao Matrix e publica `m.file` dentro do evento E2EE na DM. A fila guarda os metadados da mídia até confirmar a entrega e usa transação Matrix estável por chamada. Uma falha entre upload e persistência pode deixar uma mídia órfã, mas a repetição da publicação conserva o mesmo ID de transação. A cópia de conteúdo no outbox é apagada após a confirmação.

## Protocolo 2: `run_command`

O guest v2 executa um comando de shell por chamada, como o UID 1000 (`agent`), em `/workspace`, sem rede. O PID 1 continua root e só abre arquivos do rootfs e do diário. Leituras e escritas de arquivo também passam a um processo filho com o UID 1000. No primeiro boot v2 de cada disco de workspace, `/workspace` passa ao UID 1000 (`chown` sem seguir links), depois da cópia `pre-v2` do operador. O worker dá a cada disco uma época (`clawdia_workspace` na linha de comando do kernel), renovada quando cria ou restaura o disco; a marca de posse no diário guarda a época, então um upgrade depois de um rollback refaz o `chown` do disco restaurado.

- **Diário próprio:** `journal.ext4` de 256 MiB no diretório do jail, dono UID do jailer, `0600`, terceiro disco (`vdc`) montado em `/srv/journal` (root `0700`, `nodev,nosuid,noexec`). `workspace` e `journal` usam `cache_type: "Writeback"`. O SQLite do diário tem `auto_vacuum=INCREMENTAL` e `synchronous=FULL`. O v2 não abre `/workspace/.clawdia-receipts.sqlite`. Antes de abrir o diário, o guest confere que `/srv/journal` é root `0700` noutro dispositivo que o workspace e que os arquivos do SQLite são arquivos comuns do root, sem link. O worker grava o inode de cada disco que cria e recusa o boot com um `workspace.ext4` ou `journal.ext4` que não seja esse arquivo comum.
- **Recibo:** `started` é gravado antes de executar; `done` só depois da limpeza (SIGKILL e `waitpid` de todo processo do UID 1000). O comando mantém o prazo mesmo depois de fechar stdout e stderr; um fluxo que não chegou ao fim (um filho em segundo plano o segurava) volta marcado como incompleto. Sobra de processo vira `cleanup_pending`, que recusa `run`, `read` e `write` até a VM parar. `not_started` só antes do `started`; qualquer outra dúvida é `execution_uncertain`. Antes de cada `started`: orçamento lógico de 128 MiB (mais 40 KiB) e 32 MiB livres no disco, com poda só de recibos `done` que o serviço confirmou (`ack`); `started` e `done` sem confirmação nunca são podados.
- **Worker:** concessão única (`run_lease`) tomada na mesma transação do despacho; resultado conclusivo devolve a concessão na transação que o grava. O `release(agente, call_id)` disputa com a conclusão a mesma transição (`dispatched|uncertain → releasing` contra `dispatched → concluded`) antes de qualquer parada: se a conclusão venceu, termina sem efeito; se o `release` venceu, a conclusão atrasada não muda nada. A concessão só é liberada com o cgroup do jailer vazio. Quarentena e manutenção são conferidas sob a trava da VM em todos os caminhos de boot, e a concessão congela a geração do agente (`restart` recusa com `vm_busy`).
- **Resposta perdida:** se a resposta do guest some, o worker lê o `done` no diário da geração vinculada antes de qualquer liberação (na própria execução, no `run_status` e no `release`), pela mesma transição atômica que o `release` disputa. Uma VM com concessão ativa recusa `ensure` com `vm_busy` antes de consultar o guest.
- **Transporte de arquivos:** um arquivo de 64 KiB com todos os bytes escapados em JSON cabe nas linhas de 512.000 bytes; uma escrita cuja resposta não caberia não muda nada.
- **Protocolo por geração:** `run` só depois de um `status` autenticado com `protocol: 2` na geração atual. Uma VM v1 viva continua com `read` e `write`, e `run` responde `not_started:guest_outdated`.

### Troca do rootfs (só operador, UID 0)

Construir `rootfs-v2.ext4` com o `Dockerfile.guest` atual, colocá-lo em `/opt/firecracker-lab` e acrescentar o hash ao `assets.sha256` (o v1 é `rootfs-v1.ext4` ou, se ausente, `rootfs.ext4`). Depois, por VM, pelo socket do worker como root, uma operação por vez; cada uma exige a fase anterior gravada:

| Operação                       | Fase gravada                             | Efeito                                                                                                                                                                                                                                                                                      |
| ------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maintenance_begin`            | `stopped`                                | Confere os hashes dos dois rootfs. Antes da primeira cópia, ainda no v1, grava a sentinela descartável `clawdia-probe` no workspace (recusa com `probe_sentinel_conflict` se o agente já tiver um arquivo com esse nome e outro conteúdo). Grava a manutenção e para a VM com cgroup vazio. |
| `maintenance_snapshot`         | `snapshot`                               | Só a primeira vez e só com o rootfs v1 (pelo inode): cópia esparsa para `<estado>/pre-v2/<agente>/workspace.ext4.pre-v2` (fora do jail), `fsync` e hash em `pre_v2_snapshots`. Depois disso só confere a cópia existente; nunca a sobrescreve.                                              |
| `maintenance_journal`          | `journal`                                | Cria o `journal.ext4` vazio no jail.                                                                                                                                                                                                                                                        |
| `maintenance_swap`             | `swapped`                                | `link(rootfs-v2) + rename` sobre `rootfs.ext4`.                                                                                                                                                                                                                                             |
| `maintenance_probe`            | `probed`                                 | Boot pelo caminho de manutenção, `status` com `protocol: 2`, `true`, `read` obrigatório de um arquivo conhecido (`path`) e escrita de um arquivo-teste como UID 1000, removido em seguida por um comando.                                                                                   |
| `maintenance_rollback`         | `rollback_restore` → `rollback_restored` | Grava a intenção, troca o link para v1, restaura a cópia `pre-v2` e confere o hash.                                                                                                                                                                                                         |
| `maintenance_probe` (rollback) | `rollback_probed`                        | Só com o disco restaurado igual ao hash da primeira cópia; boot v1, `read` obrigatório (`path`) e escrita só na sentinela `clawdia-probe`, que o disco restaurado já tem. Os arquivos do agente são só lidos: o v1 escreve por temporário e `rename`, o que mudaria inode, modo e dono.     |
| `maintenance_end`              | —                                        | Só depois de `probed` ou `rollback_probed`; libera os caminhos comuns.                                                                                                                                                                                                                      |

Enquanto a linha de manutenção existir, inclusive depois de um reinício do worker, `ensure`, `restart`, `read`, `write` e `run` recusam com `vm_maintenance` antes de mudar a geração. O rollback perde o trabalho feito no workspace depois do upgrade. A cópia `pre-v2` e o hash ficam depois do `maintenance_end`, até o fim do piloto, e todo rollback reabre essa mesma cópia. A fase `journal` só recria um diário que ela mesma estava criando; um diário já usado por um boot v2 fica.

### Jails de rodadas anteriores desta branch

Um jail preparado por uma versão anterior desta branch (um `journal.ext4` sem o inode registrado pelo worker atual) **não é aceito**: o boot recusa com `disk_unverified`. Não há adoção. O código das rodadas anteriores nunca rodou fora de testes; o staging começa do zero, com jails criados por esta versão. Para um jail desses num laboratório, recriar a VM.

### Só vale em staging

Os testes locais usam falsos para o VMM, o jailer, o cgroup e o vsock. Precisam de KVM, Firecracker 1.18, jailer e cgroup v2 reais, e ficam para o staging (`EA-STAGING-PLANO-01`), conforme o roteiro do desenho (`docs/desenhos/run-command.md`, "Testes de falha em staging"): boot com três discos e `cache_type`; troca e rollback reais; quedas em cada transição da concessão; espaço do diário; carga; e os casos da triagem final (worker caído com o VMM vivo sem PID, corrida entre conclusão e `release`, recibo protegido, queda no meio do rollback, sonda exclusiva e flush no host). Da segunda revisão: resposta do guest perdida com `done` no diário (cortar o vsock depois do `done`), segunda manutenção sem sobrescrever a primeira cópia, verificação de inode dos discos e do diário montado em `vdc`, comando que fecha stdout e stderr e continua, e arquivo de 64 KiB escapado de ponta a ponta até o serviço. Da terceira: o ciclo v2 → v1 → v2 com `write_file` como UID 1000 depois do segundo upgrade.

## Instalação no laboratório

`install-lab.sh` deve ser executado manualmente como root no Linux x86_64 autorizado. Ele instala o par oficial Firecracker/jailer 1.18.0, confere o SHA-256 publicado da distribuição e obtém o kernel 6.1.188 do artefato CI oficial datado de 05/11/2026. O guest é construído a partir de Alpine 3.23.2 com Python. Os hashes de kernel e rootfs resultantes são registrados em `assets.sha256`. O script recusa substituir ativos de uma instalação já inicializada.

O serviço host fica em `firecracker-lab.service`. Seu código e ativos ficam em `/opt/firecracker-lab`, o estado em `/var/lib/firecracker-lab` e o socket em `/run/firecracker-lab/worker.sock`. A instalação cria apenas o cgroup próprio do laboratório. Não configura interfaces, rotas, firewall ou serviços do restante do host. A ativação do serviço root no servidor compartilhado exige autorização explícita.

Após instalar o worker, ativar o override, de `apps/agents`.

```sh
docker compose -f compose.yaml -f compose.firecracker.yaml up -d --build agents
```

O container de agentes continua sem privilégios, sem acesso a KVM, ao Docker socket ou aos discos das VMs. Ele monta somente o diretório do socket de controle e conserva a autenticação do modelo em seu estado privado. Desativar o override devolve o serviço à configuração anterior. Para parar uma VM, usar a operação administrativa `stop` do worker com seu UUID. Os discos são conservados. Parar apenas o worker conserva VMMs em execução para reconciliação posterior.

## Testes

Testes de guest/worker que não exigem Linux/KVM.

```sh
python3 -m unittest discover -s apps/agents/firecracker -v
```

Os testes TypeScript do serviço cobrem o vínculo de máquina, validação do hash de conteúdo, integração das ferramentas com Pi e a fila persistente de anexos.

O teste Playwright existente aceita o cenário de máquina com `CLAWDIA_FIRECRACKER_TEST=1` e `CLAWDIA_REAL_MODEL_TEST=1`. Com laboratório ativo e as credenciais privadas de teste já configuradas, ele cria o agente pela interface, pede o arquivo por DM, baixa o anexo, solicita um reinício e recupera e baixa novamente o arquivo. Os bytes devem ser iguais e a sala deve ser a mesma.

```sh
BASE_URL=http://127.0.0.1:8088 CLAWDIA_MATRIX_TEST_CREDENTIALS=/caminho/privado/usuario-lab.json CLAWDIA_REAL_MODEL_TEST=1 CLAWDIA_FIRECRACKER_TEST=1 pnpm --filter element-web exec playwright test playwright/e2e/agents/live-onboarding.spec.ts --project=Chrome --ignore-snapshots
```

O verificador operacional `validate-lab.py` usa dois UUIDs de laboratório e o worker instalado para comprovar boot real, persistência por hash, recusa de leitura entre agentes e repetição idempotente do reinício. Ele mantém o disco do agente e para a máquina auxiliar ao final. Deve ser executado apenas no laboratório autorizado, após a instalação.

Registrar separadamente boot KVM real, UID/cgroup observados, hashes, boot IDs diferentes, isolamento entre dois agentes e o resultado do navegador. Testes locais com o worker simulado não comprovam execução em microVM.

Referências técnicas: [jailer 1.18.0](https://github.com/firecracker-microvm/firecracker/blob/v1.18.0/docs/jailer.md), [vsock 1.18.0](https://github.com/firecracker-microvm/firecracker/blob/v1.18.0/docs/vsock.md) e [getting started 1.18.0](https://github.com/firecracker-microvm/firecracker/blob/v1.18.0/docs/getting-started.md).

## Compatibilidade da renomeação

Os nomes canônicos são `firecracker-lab.service`, `/opt/firecracker-lab`, `/var/lib/firecracker-lab`, `/run/firecracker-lab` e `/sys/fs/cgroup/firecracker-lab`. Configuração explícita usa `FIRECRACKER_LAB_STATE`, `FIRECRACKER_LAB_ASSETS`, `FIRECRACKER_LAB_SOCKET`, `FIRECRACKER_LAB_CGROUP`, `FIRECRACKER_LAB_CLIENT_UID` e `FIRECRACKER_LAB_MAX_MACHINES`.

Se o estado anterior em `/var/lib/clawdia-fc-lab` existir sozinho, o worker conserva os caminhos antigos de estado, ativos, socket e cgroup. Se os dois estados padrão existirem, ele recusa escolher implicitamente: exigir `FIRECRACKER_LAB_STATE` explícito impede um registro vazio paralelo. As variáveis `CLAWDIA_FC_*` permanecem como fallback. Não se renomeiam IDs de máquinas, recibos persistidos ou o protocolo do rootfs existente.

O instalador recusa uma instalação anterior detectada; não executa migração, reinstalação ou substituição dos discos. Um ambiente já instalado conserva seu serviço e seus diretórios até uma migração operacional explicitamente autorizada. Para verificar esse ambiente, fornecer seu socket existente ao argumento `--socket` do verificador. Os testes de compatibilidade são locais e não abrem KVM.
