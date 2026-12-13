# Changelog

## 0.7.1 — por publicar

- **O aviso do alarme diz o que o disparou.** Com o Alarmo, o aviso leva o
  nome e a divisão do sensor que disparou o alarme (o primeiro de
  `open_sensors`), e o push passa a dizer «Porta da Entrada (Entrada)
  disparou o alarme.» em vez do nome do painel («Alarmo»). Sem sensor
  (outro alarme), a consola diz «O alarme da casa disparou.».

## 0.7.0 — por publicar

- **Os avisos da casa chegam ao telemóvel.** De 10 em 10 segundos, num
  processo à parte do batimento, o agente pergunta ao Home Assistant o que
  está a acontecer: fumo, gás, monóxido de carbono, fuga de água e um
  alarme disparado contam sempre; com a casa vazia (nenhuma pessoa em
  casa), também uma porta ou janela aberta e uma fechadura destrancada —
  só as que estão numa divisão, para as do carro não contarem. Cada aviso
  novo vai à consola (`POST /agent/<uuid>/avisos`), que manda o push a
  todos os telemóveis da casa. Enquanto dura não se repete, e o mesmo aviso
  não volta antes de 10 minutos. Baterias, aparelhos sem ligação e cópias
  ficam no sininho da app.
- O estado fica em `/data/avisos.json`: atualizar ou reiniciar o agente não
  repete o que já se mandou.
- Sem o Plus ativo a consola responde 402: uma linha no registo, e não se
  insiste.

## 0.6.0 — por publicar

- **O registo diz o que se passa.** O que saiu (o inventário, com as
  versões e as contagens; o painel, com o resumo dos equipamentos e, quando
  mudou, uma linha por mudança — "Luz Sala: ligado → sem ligação", "Sensor
  Porta: pilha 100 → 15 %"; a cópia, com o tamanho e quanto demorou), o que
  a consola pediu (comandos, e a entrega de cada resultado) e como está a
  ligação — "Ligado à consola", "Sem ligação à consola (porquê)", "Ligação
  reposta ao fim de …" —, só quando muda, nunca a cada batimento.
- **O porquê de uma falha de rede, em português.** Sem resposta, a linha
  diz a causa que o curl deu: sem DNS, ligação recusada, demora, TLS (com a
  pista da hora do Pi). Um 403 diz que o relay não aceita o segredo da casa.
- **O Supervisor e o Core em baixo** dizem-se uma vez, e outra quando
  voltam, em vez de silêncio (ou de uma linha por tentativa).
- **Um resumo de hora a hora**: batimentos aceites, painéis, inventários,
  comandos, cópias e entregas falhadas. Também serve de sinal de vida.
- **Opção `log_level`** (Registo): `normal` por omissão; `detalhado` junta
  uma linha por pedido (método, destino, código, tempo, bytes). O segredo,
  o token e o código nunca aparecem, nem a parte assinada do URL do cofre.
- **O arranque diz o que esperar**: a consola, o uuid da casa, de onde veio
  o segredo, o nível do registo e os ritmos. Cada linha leva a data.
- **Correção:** a temperatura do processador do hub (`sistema.hub_temp`)
  contava para "o painel mudou", ao contrário do que a 0.4.0 dizia; numa
  casa com esse sensor o painel saía quase de minuto a minuto. Já não conta
  (segue no envio completo, como as outras temperaturas).
- **Correção:** ao arrancar com um comando a meio cujo resultado já estava
  gravado, a retoma podia correr depois de o ciclo entregar e apagar o
  resultado, e refazia o comando (com um segundo resultado por cima). O
  arranque passa a ver isso antes de começar.

## 0.5.0 — por publicar

- **Automações, scripts e cenários no painel.** De cada um sai o nome, se
  está ligado, desligado ou indisponível, a última vez que correu, quantas
  execuções correm agora e o modo (single, restart, queued, parallel). O
  que fazem — gatilhos, condições, ações — não sai.
- **Só quando muda, como o resto.** Ligar, desligar, criar, apagar ou
  mudar o nome conta; a última vez que correram e as execuções em curso
  não contam e seguem no envio completo, de 15 em 15 minutos.
- **Depois de cada comando, o painel completo.** Além do inventário, o
  agente manda logo o painel inteiro (com sinal e temperaturas). É o que
  faz o botão "Pedir dados à casa" da página de atendimento, que põe um
  `inventory` na fila.
- **Compatível com o relay antigo.** O relay escolhe campo a campo: um
  relay sem estes campos guarda o painel na mesma, só sem eles.

## 0.4.0 — por publicar

- **O painel.** De minuto em minuto o agente avalia no Core o estado dos
  equipamentos (ligação, pilha, sinal, temperatura interna, firmware, tempo
  a funcionar, reinício necessário, sobreaquecimento, Shelly cloud, filtro
  do AC) e os recursos do servidor, e manda-o à consola em
  `/agent/<uuid>/painel`, para a página assistentes.domnex.pt.
- **Só quando muda.** Manda quando alguma coisa que conta mudou e, de
  qualquer forma, de 15 em 15 minutos; CPU, memória, sinal, temperaturas e
  tempo a funcionar não contam para a comparação.
- **Compatível com o relay antigo.** Sem a rota nova o relay responde 400:
  o agente escreve uma linha e não insiste de minuto a minuto.
- Não precisa de permissões novas (`homeassistant_api` já cobre o
  `/core/api/template`).

## 0.3.2 — 2026-10-29

- **Logótipos novos da Domnex** no ícone e no logo do add-on.
- **O carteiro passa de 10 em 10 minutos** (era de 30 em 30): a cópia
  automática do dia chega ao cofre mais cedo. Ler o `/backup` não custa
  quase nada.

## 0.3.1 — 2026-09-29

- **O carteiro só entrega cópias automáticas.** Na casa-piloto, a 29 de
  setembro, outro add-on (o Google Drive Backup) tirou do `/backup` as
  cópias automáticas do Home Assistant. Sem nenhuma, o carteiro da 0.3.0
  entregava o tar mais recente que lá houvesse — uma cópia parcial de
  20 KB, feita pelo HA antes de atualizar o Cloudflared — e, como o cofre
  guarda uma cópia por dia (`<uuid>/<dia>.tar`), a parcial ficou no lugar
  da cópia completa desse dia. Agora só vão as `automatic_backup_*.tar`
  (`Automatic_backup_*.tar`, com A grande, no HA antes da 2026.8); as
  parciais dos add-ons nunca vão.
- **E só uma mais nova do que a última entregue.** Se a automática mais
  recente sair do `/backup`, a que fica à frente é mais antiga, e
  entregá-la punha uma cópia velha por cima da de hoje. Agora fica onde
  está, e vai a próxima automática nova. A marca da última entrega só
  serve de medida se for de uma automática e não estiver no futuro (uma
  cópia feita com o relógio da casa adiantado travava as seguintes).
- **Uma cópia mexida há menos de 5 minutos fica para a passagem seguinte.**
  O Supervisor escreve o tar no sítio final: apanhá-la a meio entregava-a
  cortada.
- Duas linhas novas no registo, cada uma dita uma vez e não a cada
  passagem: `Nenhuma cópia automática em /backup — …` e `A cópia automática
  em /backup (<ficheiro>) não é mais nova do que a última entregue — …`.
- A marca da última entrega (`/data/last_uploaded`) tem a forma de sempre:
  quem vem da 0.3.0 — mesmo com a marca de uma parcial, como a casa-piloto
  — entrega a automática mais recente normalmente. O batimento, o inventário e
  os comandos não mudam.

## 0.3.0 — 2026-09-28

- **Código de instalação.** Uma casa nova já não precisa de segredo colado
  à mão: gera-se um código na consola (Frota → Nova casa), escreve-se na
  opção *Código de instalação*, e o agente troca-o sozinho pelo segredo da
  casa, que guarda em `/data/secret`. Um código recusado diz-se uma vez no
  registo e não se repete até o add-on reiniciar. As casas com o segredo
  nas opções continuam como estão (e o das opções ganha sempre).
- **Inventário.** Ao arrancar, de hora a hora e depois de cada comando, o
  agente manda à consola o que a casa tem: versões do Core, SO e
  Supervisor (e a versão do SO à espera de reinício), disco, rede, add-ons,
  integrações, atualizações pendentes e pens USB. Não saem as opções dos
  add-ons nem o nome das integrações (que pode ter o email do cliente).
  Com o Core a arrancar, espera; à terceira tentativa manda sem as
  integrações e as atualizações.
- **Comandos da consola**, um de cada vez e com resultado: atualizar um
  componente (Core, SO, Supervisor, add-on, HACS, firmware — pela entidade
  de atualização do HA, com cópia antes quando se pede), reiniciar o Home
  Assistant, reiniciar o Pi, iniciar/parar/reiniciar um add-on, mandar o
  inventário. Uma atualização só é pedida se a versão disponível ainda é a
  que a consola viu, e só conta como feita quando a versão nova está mesmo
  a correr (até 45 min) — no Core, quando o Core novo responde e o
  Supervisor acabou de o verificar; se o Supervisor voltar à versão
  anterior, o resultado diz em que versão ficou. A do SO fica à espera de
  reiniciar o Pi, que o agente nunca faz sozinho. Se o agente parar a meio
  (o Pi a reiniciar, o próprio agente a atualizar-se), retoma ao arrancar;
  um comando cujo trabalho morra a meio não prende a fila, e um resultado
  que não caiba em `/data` vai direto à consola.
- Uma permissão nova, `homeassistant_api`: o inventário e as atualizações
  falam com o Core pela API do Supervisor.
- O batimento diz a versão do agente; a consola só manda comandos a quem
  tem a 0.3.0. O batimento, os recados antigos (reiniciar/atualizar o HA)
  e a entrega das cópias portam-se como na 0.2.4.

## 0.2.4 — 2026-09-28

- O agente passa a instalar-se e a atualizar-se pela loja de add-ons, a
  partir do repositório `Luispinto26/domnex-addons`. Até aqui copiava-se a
  pasta para `/addons` em cada casa e cada versão nova era uma visita.
- Sem mudanças de comportamento: o batimento, os recados e a entrega das
  cópias são os da 0.2.3.
- Uma casa que vinha da instalação local muda uma vez, à mão, para este
  add-on (o Home Assistant vê-o como outro add-on, porque o prefixo do slug
  muda de `local_` para o deste repositório). O passo a passo está no
  DOCS.md. A primeira cópia do dia é reenviada uma vez — escreve por cima
  da mesma chave no cofre, não duplica.

## 0.2.3 — 2026-08-24

- O Dockerfile tira um eventual `\r` do fim das linhas do `run.sh` antes de
  o tornar executável: um ficheiro copiado a partir do Windows chegava com
  `sh\r` no shebang e o add-on morria em ciclo no arranque.
- O relay passa a `https://admin.domnex.pt` (o domínio da conta Domnex).
- O nome visível passa a "Domnex Agente"; o slug fica `omnex_backup`.

## 0.2.2 — 2026-08-24

- O script corre em `sh` (o ash do busybox), que existe em qualquer
  imagem-base, e é POSIX: deixa de assumir `bash` ou `bashio` na base.

## 0.2.1 — 2026-08-24

- Deixa de depender do `bashio`, que a imagem-base do HA já não traz: lê as
  opções em `/data/options.json` com `jq`. O `apk add` garante `curl`, `jq`
  e `coreutils`.

## 0.2.0 — 2026-08-21

- O batimento: de minuto em minuto diz ao relay a versão do HA (e a mais
  recente disponível) e levanta os recados da consola — reiniciar ou
  atualizar o Home Assistant à distância, pela API do Supervisor.

## 0.1.0 — 2026-08-18

- O carteiro das cópias: de meia em meia hora espreita `/backup` e entrega
  cada cópia nova ao cofre da Domnex (URL pré-assinado, PUT direto,
  confirmação no fim). Cada cópia é entregue uma vez só.
