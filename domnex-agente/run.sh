#!/usr/bin/with-contenv sh
# O agente da Domnex na casa, com três ofícios:
#
# — O batimento: de minuto em minuto diz ao relay "estou vivo, o HA é a
#   versão X" e pergunta se a consola deixou algum recado. Um "restart" ou
#   "update" levantado aqui executa-se pela API do Supervisor — é assim que
#   o operador reinicia ou atualiza uma casa sem lá ir, porque o relay
#   nunca consegue entrar: são as casas que vêm cá. Desde a 0.3.0 o
#   batimento traz também os comandos da fila da consola (atualizar um
#   componente, reiniciar o HA ou o Pi, iniciar/parar/reiniciar um add-on,
#   mandar o inventário), um de cada vez, e o agente devolve o resultado.
#
# — O inventário: ao arrancar, de 60 em 60 batimentos e depois de cada
#   comando, diz ao relay o que a casa tem — Core, SO, Supervisor, add-ons,
#   integrações, atualizações pendentes, pens USB. É o que a página Frota
#   da consola mostra, e é dele que a consola tira o que pode pedir.
#
# — O carteiro das cópias: de meia em meia hora (30 batimentos) espreita
#   /backup e, quando o HA tiver uma cópia nova, entrega-a ao cofre.
#
# — O painel (desde a 0.4.0; com as automações, scripts e cenários desde a
#   0.5.0): de minuto em minuto avalia no Core o molde do
#   painel (o estado de cada equipamento: ligação, pilha, sinal, temperatura
#   interna, firmware…, e os recursos do servidor) e manda-o ao relay quando
#   alguma coisa que conta mudou, e de 15 em 15 minutos de qualquer forma.
#   É o que a página assistentes.domnex.pt mostra.
#
# O registo (desde a 0.6.0) diz o que sai, o que chega e como está a
# ligação: uma linha por envio (inventário, painel com o que mudou, cópia),
# por comando, por mudança de estado da ligação à consola, ao Supervisor e
# ao Core, e um resumo de hora a hora. Os batimentos que passam não escrevem
# nada, a não ser com a opção log_level em "detalhado", que junta uma linha
# por pedido (método, destino, código, tempo, bytes — nunca cabeçalhos nem
# corpos, que é onde vão o segredo, o token e o código).
#
# O uuid lê-se do próprio HA. O segredo nasce na consola: numa casa nova o
# instalador escreve na configuração o código de instalação, e o agente
# troca-o sozinho pelo segredo da casa (guarda-o em /data/secret, onde só o
# add-on chega). Nas casas de antes da 0.3.0 o segredo foi colado à mão na
# configuração, e esse continua a valer. Sem segredo, o add-on fica quieto.

# Corre em sh (o ash do busybox), que existe em qualquer imagem-base — uma
# suposição a menos do que o bashio ou o bash. Não se liga modo estrito de
# propósito: um curl falhado não é razão para morrer, é razão para tentar no
# batimento seguinte. (O 'set +o pipefail' que aqui estava nem é válido em sh.)

# O domínio próprio da conta Domnex. O URL antigo (workers.dev da conta
# pessoal) continua a funcionar como proxy para aqui, e é o que as casas
# com add-on antigo usam — mas quem atualiza deixa de depender dele.
# `/agent` e `/backup` são públicos de propósito: a autoridade é o segredo
# desta casa, não um login. Só o `/admin` está atrás do Cloudflare Access.
#
# As DOMNEX_* existem só nos testes (test/ na raiz do repositório), para
# apontar o agente a um relay e a um Supervisor falsos e encurtar o
# batimento. Em produção nenhuma está definida e valem os valores de sempre.
RELAY="${DOMNEX_RELAY:-https://admin.domnex.pt}"
SUP="${DOMNEX_SUPERVISOR:-http://supervisor}"
DATA="${DOMNEX_DATA:-/data}"
CONF="${DOMNEX_CONFIG:-/homeassistant}"
BACKUP_DIR="${DOMNEX_BACKUP:-/backup}"
TICK_SECONDS="${DOMNEX_TICK:-60}"
# O carteiro passa de CARTEIRO_TICKS em CARTEIRO_TICKS batimentos (10 min).
CARTEIRO_TICKS="${DOMNEX_CARTEIRO:-10}"
# O painel (0.4.0): avalia-se de PAINEL_TICKS em PAINEL_TICKS batimentos
# (1 = cada minuto) e manda-se quando muda; de PAINEL_REFRESH em
# PAINEL_REFRESH batimentos (15 min) manda-se de qualquer forma.
PAINEL_TICKS="${DOMNEX_PAINEL:-1}"
PAINEL_REFRESH="${DOMNEX_PAINEL_REFRESH:-15}"
# O resumo no registo, de RESUMO_TICKS em RESUMO_TICKS batimentos (1 h).
RESUMO_TICKS="${DOMNEX_RESUMO:-60}"
# Os avisos da casa (0.7.0): de AVISOS_SECONDS em AVISOS_SECONDS segundos, à
# parte do batimento; o mesmo aviso não se repete antes de AVISOS_REPETIR
# segundos (10 min).
AVISOS_SECONDS="${DOMNEX_AVISOS:-10}"
AVISOS_REPETIR="${DOMNEX_AVISOS_REPETIR:-600}"
AGENT_VERSION="0.7.1"
STATE="$DATA/last_uploaded"

# O registo escreve no descritor 4, que o arranque abre como cópia do stdout
# do contentor: assim uma linha escrita de dentro de um $(...) (o pedir, no
# registo detalhado) vai para o registo e não para a variável de quem chama.
# A data vai em cada linha: o registo do add-on atravessa dias.
log() { echo "[$(date '+%d/%m %H:%M:%S')] $*" >&4; }

# Só no registo detalhado.
detalhe() {
  [ "$DETALHE" != detalhado ] || log "$@"
}

# ── Medidas, para o registo ───────────────────────────────────────────────
# Em sh puro, sem um processo por número: "0.212345" (segundos, do curl) →
# "212 ms" ou "1,4 s"; bytes → "850 B", "12 KB", "4,2 MB", "1,23 GB";
# segundos inteiros → "45 s", "3 min 12 s", "1 h 5 min". Nada de zeros à
# esquerda numa conta: no sh, 012 é octal.
duracao() {
  _ds=${1%%.*}
  case $_ds in '' | *[!0-9]*) echo "?"; return ;; esac
  _df=${1#"$_ds"}
  _df=${_df#.}000
  _df=${_df%"${_df#???}"}
  case $_df in *[!0-9]*) _df=000 ;; esac
  _df=${_df#0}
  _df=${_df#0}
  _dms=$((_ds * 1000 + _df))
  if [ "$_dms" -lt 1000 ]; then
    echo "$_dms ms"
  else
    _dd=$(((_dms + 50) / 100))
    echo "$((_dd / 10)),$((_dd % 10)) s"
  fi
}

tamanho() {
  case $1 in '' | *[!0-9]*) echo "?"; return ;; esac
  if [ "$1" -lt 1024 ]; then
    echo "$1 B"
  elif [ "$1" -lt 1048576 ]; then
    echo "$((($1 + 512) / 1024)) KB"
  elif [ "$1" -lt 1073741824 ]; then
    _tz=$((($1 * 10 + 524288) / 1048576))
    echo "$((_tz / 10)),$((_tz % 10)) MB"
  else
    _tz=$((($1 * 100 + 536870912) / 1073741824))
    printf '%d,%02d GB\n' $((_tz / 100)) $((_tz % 100))
  fi
}

tempo() {
  case $1 in '' | *[!0-9]*) echo "?"; return ;; esac
  if [ "$1" -lt 60 ]; then
    echo "$1 s"
  elif [ "$1" -lt 3600 ]; then
    echo "$(($1 / 60)) min $(($1 % 60)) s"
  else
    echo "$(($1 / 3600)) h $(($1 % 3600 / 60)) min"
  fi
}

# "1 comando", "3 comandos".
plural() {
  if [ "$1" = 1 ]; then echo "1 $2"; else echo "$1 $3"; fi
}

# ── Pedidos ────────────────────────────────────────────────────────────────
# O Supervisor responde 401/403 sem JSON, 502 enquanto o Core não está a
# correr, e às vezes 500 sem envelope; um jq sobre isso dava lixo, ou um
# "parse error" no registo. Por isso os pedidos passam por aqui: o corpo
# fica num ficheiro, o código HTTP sai à parte ("000" quando não houve
# resposta), e quem chama só lê o corpo com 2xx.
#
# O ficheiro ($CORPO) é de cada processo, feito com mktemp: o ciclo
# principal tem o seu e cada comando em background cria o dele ao começar.
# Com um nome fixo, um comando a meio lia a resposta do batimento.
#
# Esvazia-se com `true` e não com `:`: o `:` é um comando especial do sh, e
# um redirecionamento que falhe nele (um /tmp sem espaço) mata a shell
# inteira — aqui, o $(...) de quem chama, que ficava sem código nenhum.
#
# Desde a 0.6.0 o curl diz também o tempo, os bytes e, quando não houve
# resposta, porquê (o código de saída e a mensagem dele). Vai para
# $CORPO.w, ao lado do corpo: o motivo() lê-o para dizer "sem resposta: o
# nome não se resolve" em vez de só "sem resposta", e o batimento para
# dizer quanto demorou. (`{ …; } 2>/dev/null`: um /tmp cheio não pode
# escrever no stderr.)
pedir() {
  true > "$CORPO"
  _w=$(curl -s -o "$CORPO" -w '%{http_code} %{time_total} %{size_upload} %{size_download} %{exitcode} %{errormsg}' "$@" 2>/dev/null)
  _codigo=${_w%% *}
  case $_codigo in [0-9][0-9][0-9]) ;; *) _codigo=000 ;; esac
  { printf '%s\n' "$_w" > "$CORPO.w"; } 2>/dev/null
  [ "$DETALHE" != detalhado ] || detalhe_pedido "$_codigo" "$_w" "$@"
  echo "$_codigo"
}

# O n-ésimo campo do que o curl disse ($CORPO.w, ou o 2.º argumento): 1 o
# código HTTP, 2 o tempo, 3 os bytes enviados, 4 os recebidos, 5 o código de
# saída; 6 é a mensagem, até ao fim da linha.
campo_w() {
  _cw=${2-$(cat "$CORPO.w" 2>/dev/null)}
  if [ "$1" = 6 ]; then
    printf '%s' "$_cw" | cut -d' ' -f6- | tr -d '\r\n' | head -c 200
  else
    printf '%s' "$_cw" | cut -d' ' -f"$1"
  fi
}

# Porque é que um pedido ficou sem resposta, pelo código de saída do curl,
# com as causas que se veem numa casa: sem DNS, sem rede, demora, a hora
# do Pi errada (um Pi sem relógio próprio arranca no passado, e o
# certificado da consola ainda "não é válido").
erro_curl() {
  _ex=$(campo_w 5 "$@")
  _em=$(campo_w 6 "$@")
  case $_ex in
    '' | *[!0-9]* | 0) return 0 ;;
    5 | 6) _ep="o nome não se resolve (DNS)" ;;
    7) _ep="a ligação foi recusada ou a rede não chega lá" ;;
    28) _ep="não respondeu a tempo" ;;
    35 | 51 | 53 | 54 | 58 | 59 | 60 | 66 | 77 | 80 | 82 | 83 | 90 | 91)
      _ep="problema no TLS ou no certificado (a hora do Pi está certa?)" ;;
    52) _ep="a ligação fechou sem resposta" ;;
    55 | 56) _ep="a ligação caiu a meio" ;;
    *) _ep="" ;;
  esac
  if [ -n "$_ep" ]; then
    echo "$_ep — curl $_ex${_em:+: $_em}"
  else
    echo "curl $_ex${_em:+: $_em}"
  fi
}

# Uma linha por pedido, no registo detalhado: o método, a quem (consola,
# Supervisor, cofre), o caminho sem a query (o URL do cofre é assinado — a
# assinatura não vai para o registo) e com o uuid encurtado, o código, o
# tempo e os bytes. Nunca os cabeçalhos nem os corpos: é lá que vão o
# segredo, o token do Supervisor e o código de instalação. O URL é sempre o
# último argumento (relay, sup, registar e o PUT do carteiro põem-no lá).
detalhe_pedido() {
  _dc=$1
  _dw=$2
  shift 2
  _dm=GET
  _dant=""
  _du=""
  for _da in "$@"; do
    case $_dant in
      -X) _dm=$_da ;;
      -T) _dm=PUT ;;
      -d | --data-binary) [ "$_dm" != GET ] || _dm=POST ;;
    esac
    _dant=$_da
    _du=$_da
  done
  _du=${_du%%\?*}
  case $_du in
    "$RELAY"*) _dq="consola ${_du#"$RELAY"}" ;;
    "$SUP"*) _dq="Supervisor ${_du#"$SUP"}" ;;
    */*/*/*) _dq=${_du#*://}; _dq="cofre /${_dq#*/}" ;;
    *) _dq="cofre" ;;
  esac
  [ -z "$UUID" ] || _dq=$(printf '%s' "$_dq" | sed "s/$UUID/<casa>/g")
  if [ "$_dc" = 000 ]; then
    _dr="sem resposta: $(erro_curl "$_dw")"
  else
    _dr=$_dc
  fi
  log "  $_dm $_dq → $_dr ($(duracao "$(campo_w 2 "$_dw")"), ↑ $(tamanho "$(campo_w 3 "$_dw")"), ↓ $(tamanho "$(campo_w 4 "$_dw")"))"
}

# Ao Supervisor (e ao Core, pelo proxy /core/api dele), com o token do
# add-on. Um -m nos argumentos passa à frente dos 20 s por omissão.
sup() {
  _caminho=$1
  shift
  pedir -m 20 -H "Authorization: Bearer $SUPERVISOR_TOKEN" "$@" "$SUP$_caminho"
}

# O .data de um GET ao Supervisor, numa linha — ou nada, e 1, quando a
# resposta não é 2xx com um objeto lá dentro.
sup_dados() {
  case $(sup "$1") in
    2??) jq -ce '.data | objects' "$CORPO" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

# Ao relay, com o segredo desta casa.
relay() {
  _caminho=$1
  shift
  pedir -H "x-backup-secret: $SECRET" "$@" "$RELAY$_caminho"
}

# A mensagem de erro que veio no corpo — o Core e o Supervisor mandam
# {"message": …}, o relay {"error", "errorMessage"}; um 500 genérico ou um
# proxy mandam texto —, numa linha e curta, para caber no registo e na
# consola.
mensagem_erro() {
  _m=$(jq -r '.message // .errorMessage // .error // empty' "$CORPO" 2>/dev/null)
  [ -n "$_m" ] || _m=$(head -c 2000 "$CORPO" 2>/dev/null)
  printf '%s' "$_m" | tr '\r\n\t' '   ' | head -c 300 | sed 's/  */ /g; s/^ //; s/ $//'
}

# O porquê de uma falha, para as mensagens: "502: Bad Gateway", "sem
# resposta: o nome não se resolve (DNS) — curl 6: …".
motivo() {
  _m=$(mensagem_erro)
  if [ "$1" = "000" ]; then
    _mc=$(erro_curl)
    echo "sem resposta${_mc:+: $_mc}"
  elif [ -n "$_m" ]; then
    # O proxy do Supervisor já escreve "502: Bad Gateway" no corpo.
    case $_m in
      "$1"*) echo "$_m" ;;
      *) echo "$1: $_m" ;;
    esac
  else
    echo "$1"
  fi
}

# ── Segredo e registo ─────────────────────────────────────────────────────
# O segredo das opções ganha sempre: é o que o operador escreveu à mão, e
# escrevê-lo é também a forma de o substituir. Sem ele, vale o que o registo
# guardou em $DATA/secret.
# SEGREDO_ORIGEM diz no arranque de onde veio — nunca o segredo em si.
ler_segredo() {
  SECRET=$(jq -r '.secret // empty' "$DATA/options.json" 2>/dev/null)
  SEGREDO_ORIGEM="o das opções do add-on"
  if [ -z "$SECRET" ]; then
    SECRET=$(cat "$DATA/secret" 2>/dev/null)
    SEGREDO_ORIGEM="o que o registo guardou em $DATA/secret"
  fi
}

# Troca o código de instalação pelo segredo da casa. O relay trava ao fim de
# 5 falhas por hora e por IP; por isso um código que o relay recusa (400,
# 404, 409) diz-se uma vez no registo e não se volta a tentar até o add-on
# reiniciar — tentar de minuto a minuto gastava as tentativas da casa (e do
# IP dela) em vão. O resto (sem rede, 429, 5xx, um 403 de uma firewall ou
# de um portal de hotel) não é culpa do código: tenta-se no batimento
# seguinte.
registar() {
  _rcorpo=$(jq -nc --arg code "$CODIGO_INST" --arg uuid "$UUID" '{code: $code, uuid: $uuid}')
  _rh=$(pedir -m 30 -X POST -H "content-type: application/json" -d "$_rcorpo" "$RELAY/agent/register")
  case $_rh in
    2??)
      _rs=$(jq -r '.secret // empty' "$CORPO" 2>/dev/null)
      case $_rs in
        '' | *[!0-9A-Za-z]*)
          log "O relay aceitou o registo mas não mandou um segredo válido — tenta no batimento seguinte."
          REGISTO_INCERTO=1
          return 1
          ;;
      esac
      # umask 077: o segredo fica legível só por quem o escreveu. Escreve-se
      # ao lado e muda-se de nome, para nunca ficar meio ficheiro.
      if ! (umask 077 && printf '%s\n' "$_rs" > "$DATA/secret.tmp" && mv "$DATA/secret.tmp" "$DATA/secret"); then
        log "Não consegui guardar o segredo em $DATA/secret — vale até o add-on reiniciar."
      fi
      SECRET=$_rs
      _rnota=$(jq -r '.note // empty | tostring | gsub("[[:cntrl:]]"; " ")' "$CORPO" 2>/dev/null)
      if [ -n "$_rnota" ]; then
        log "Casa registada na consola ($_rnota)."
      else
        log "Casa registada na consola."
      fi
      ;;
    400 | 404 | 409)
      _rm=$(jq -r '.errorMessage // empty | tostring | gsub("[[:cntrl:]]"; " ")' "$CORPO" 2>/dev/null)
      [ -n "$_rm" ] || _rm="o relay respondeu $_rh."
      # Um pedido anterior que ficou sem resposta pode ter chegado ao relay e
      # gastado o código: o 409 de agora é o eco disso, e um código de casa
      # nova também seria recusado (a casa já tem segredo lá). Só o código
      # para reinstalar, gerado na ficha da casa, a desbloqueia.
      _rdica=""
      if [ "$_rh" = 409 ] && [ -n "$REGISTO_INCERTO" ]; then
        _rdica=" Um pedido anterior ficou sem resposta e pode ter gastado o código: se a casa já aparece na consola, gera na ficha dela o Código para reinstalar o agente e usa-o aqui."
      fi
      log "Registo recusado: $_rm Corrige o código na configuração e reinicia o add-on.$_rdica"
      REGISTO_PARADO=1
      ;;
    *)
      [ "$_rh" = "$REGISTO_ERRO" ] || log "O registo não passou ($(motivo "$_rh")) — tenta no batimento seguinte."
      REGISTO_ERRO=$_rh
      [ "$_rh" != 000 ] || REGISTO_INCERTO=1
      ;;
  esac
}

# ── Comandos da consola ───────────────────────────────────────────────────
# Cada comando corre em background (uma atualização do Core leva minutos e o
# batimento não pode parar — é ele que diz à consola que a casa está viva),
# e um de cada vez: o $DATA/command.json é o comando em curso, gravado antes
# de começar e apagado quando o resultado está escrito. Vive em /data de
# propósito: se o contentor morrer a meio (reiniciar o Pi, o agente a
# atualizar-se a si próprio), o agente que arranca encontra-o e retoma.

# Uma linha para o registo: o que a consola pediu, em português.
descrever() {
  jq -r 'def nome(k): (.title | strings | select(. != "")) // .[k] // "?";
    (if .type == "update" then "atualizar \(nome("entity_id")) para \(.to // "?")"
     elif .type == "restart" then "reiniciar o Home Assistant"
     elif .type == "reboot" then "reiniciar o Pi"
     elif .type == "addon_start" then "iniciar o add-on \(nome("slug"))"
     elif .type == "addon_stop" then "parar o add-on \(nome("slug"))"
     elif .type == "addon_restart" then "reiniciar o add-on \(nome("slug"))"
     elif .type == "inventory" then "mandar o inventário"
     else "tipo \(.type)" end) | gsub("[[:cntrl:]]"; " ")' "$1" 2>/dev/null
}

# Responde já a um comando, sem passar pelo result.json: é o caso do "outro
# comando em curso", que nem chega a começar, do comando cujo trabalho
# morreu a meio, e do resultado que não coube em /data.
responder() {
  _pcorpo=$(jq -nc --argjson ok "$2" --arg m "$3" --arg v "${4:-}" \
    '{ok: $ok, message: $m, installed_version: (if $v == "" then null else $v end)}')
  _ph=$(relay "/agent/$UUID/commands/$1" -m 15 -X POST -H "content-type: application/json" -d "$_pcorpo")
  case $_ph in
    2?? | 404 | 409) ;;
    *) log "A resposta ao comando #$1 não foi entregue ($(motivo "$_ph"))." ;;
  esac
}

# O trabalho do comando em curso ainda corre? ($TRABALHO é o $! de quem o
# lançou: o executar, ou a retoma ao arrancar.)
a_correr() {
  [ -n "$TRABALHO" ] && kill -0 "$TRABALHO" 2>/dev/null
}

# Um comando que chega no batimento: regista-se, recusa-se se já há outro,
# grava-se e arranca em background.
receber() {
  _cf=$(mktemp)
  printf '%s\n' "$1" > "$_cf"
  _cid=$(jq -r '.id // empty' "$_cf" 2>/dev/null)
  case $_cid in
    '' | *[!0-9]*)
      log "Chegou um comando sem id válido — ignorado."
      rm -f "$_cf"
      return
      ;;
  esac
  log "Comando #$_cid recebido: $(descrever "$_cf")."
  N_CMD=$((N_CMD + 1))
  # Um trabalho acaba sempre por apagar o command.json antes de sair; se já
  # não corre e o ficheiro está lá, morreu a meio (o sistema matou-o, por
  # falta de memória, por exemplo). Sem isto a fila ficava presa em "outro
  # comando em curso" até o add-on reiniciar. (Ver primeiro se corre, e só
  # depois o ficheiro: ao contrário, um trabalho a acabar nesse instante
  # parecia morto.)
  if ! a_correr && [ -f "$DATA/command.json" ]; then
    _corfao=$(jq -r '.id // empty' "$DATA/command.json" 2>/dev/null)
    log "O comando #${_corfao:-?} ficou a meio sem resultado (o trabalho parou) — dado por falhado."
    case $_corfao in
      '' | *[!0-9]*) ;;
      *) responder "$_corfao" false "O trabalho do agente parou a meio deste comando, sem resultado; vê no inventário se chegou a acontecer." ;;
    esac
    rm -f "$DATA/command.json"
  fi
  if [ -f "$DATA/command.json" ]; then
    _coutro=$(jq -r '.id // "?"' "$DATA/command.json" 2>/dev/null)
    responder "$_cid" false "Outro comando em curso (#$_coutro); este não foi executado."
    log "Comando #$_cid recusado: outro comando em curso (#$_coutro)."
  elif jq -c --argjson agora "$(date +%s)" '. + {started_at: $agora}' "$_cf" > "$DATA/command.json.tmp" \
    && mv "$DATA/command.json.tmp" "$DATA/command.json"; then
    executar &
    TRABALHO=$!
  else
    rm -f "$DATA/command.json.tmp"
    responder "$_cid" false "O agente não conseguiu gravar o comando em $DATA; não foi executado."
    log "Comando #$_cid recusado: não consegui gravar $DATA/command.json."
  fi
  rm -f "$_cf"
}

# Um campo do comando em curso, numa linha (um título com uma quebra de
# linha não parte o registo).
campo() {
  jq -r --arg k "$1" '.[$k] // empty | tostring | gsub("[[:cntrl:]]"; " ")' "$DATA/command.json" 2>/dev/null
}

ler_comando() {
  ID=$(campo id)
  TIPO=$(campo type)
  INICIO=$(campo started_at)
  ENTIDADE=$(campo entity_id)
  PARA=$(campo to)
  HID=$(campo hassio_id)
  SLUG=$(campo slug)
  COPIA=$(campo backup)
  NOME=$(campo title)
  case $INICIO in '' | *[!0-9]*) INICIO=$(date +%s) ;; esac
}

# O fim de um comando. O resultado vai para $DATA/result.json (um
# temporário e mv: o ciclo principal nunca lê meio ficheiro) e é o ciclo
# principal que o entrega, em cada batimento até o relay o aceitar. Só
# depois se apaga o command.json: se o agente morrer entre os dois, a
# retoma encontra o resultado já gravado e não o refaz.
#
# Se o resultado não se consegue gravar (/data cheio — a base de dados do
# HA a encher o cartão é o caso típico), vai já direto ao relay, em vez de
# se perder em silêncio. O command.json apaga-se na mesma: preso, a fila
# ficava em "outro comando em curso".
terminar() {
  _tt=$(mktemp "$DATA/result.XXXXXX" 2>/dev/null)
  # O tipo fica só cá dentro (para o registo dizer porque sai o inventário a
  # seguir); à consola vão só ok, message e installed_version.
  if [ -z "$_tt" ] || ! jq -nc --argjson id "$ID" --argjson ok "$1" --arg m "$2" --arg v "${3:-}" --arg tipo "$TIPO" \
    '{id: $id, ok: $ok, message: $m, installed_version: (if $v == "" then null else $v end), tipo: $tipo}' > "$_tt" 2>/dev/null \
    || ! mv "$_tt" "$DATA/result.json"; then
    [ -z "$_tt" ] || rm -f "$_tt"
    log "Não consegui gravar o resultado do comando #$ID em $DATA — vai direto à consola."
    responder "$ID" "$1" "$2" "${3:-}"
  fi
  rm -f "$DATA/command.json"
  if [ "$1" = true ]; then
    log "Comando #$ID concluído: $2"
  else
    log "Comando #$ID falhou: $2"
  fi
}

# A entity_id vai parar a um URL: só a forma update.<letras, números, _>.
validar_update() {
  case $ENTIDADE in
    update.*) ;;
    *) terminar false "Entidade inválida: $ENTIDADE."; return 1 ;;
  esac
  case ${ENTIDADE#update.} in
    '' | *[!a-z0-9_]*) terminar false "Entidade inválida: $ENTIDADE."; return 1 ;;
  esac
  if [ -z "$PARA" ]; then
    terminar false "O comando não diz para que versão atualizar."
    return 1
  fi
  [ -n "$NOME" ] || NOME=$ENTIDADE
}

# E1. Atualizar pela entidade update.* do Core — o mesmo botão "Instalar"
# do HA. É pelo Core, e não pelo Supervisor, porque só assim o agente se
# consegue atualizar a si próprio (o Supervisor recusa a um add-on
# atualizar-se pela API dele) e porque é o Core que sabe atualizar o que
# não é do Supervisor (HACS, firmware).
atualizar() {
  validar_update || return
  # O update.install numa entidade indisponível não faz nada e responde
  # 200 — por isso olha-se primeiro, em vez de confiar na resposta.
  _uh=$(sup "/core/api/states/$ENTIDADE")
  case $_uh in
    2??) ;;
    404) terminar false "O Home Assistant não conhece a entidade $ENTIDADE."; return ;;
    *) terminar false "Não consegui ler o estado de $NOME no Home Assistant ($(motivo "$_uh"))."; return ;;
  esac
  _uestado=$(jq -r '.state // empty' "$CORPO" 2>/dev/null)
  _uinstalada=$(jq -r '.attributes.installed_version // empty' "$CORPO" 2>/dev/null)
  _udisponivel=$(jq -r '.attributes.latest_version // empty | tostring | gsub("[[:cntrl:]]"; " ")' "$CORPO" 2>/dev/null)
  if [ "$_uestado" = unavailable ]; then
    terminar false "$NOME está indisponível no Home Assistant; a atualização não foi pedida."
    return
  fi
  if [ "$_uinstalada" = "$PARA" ]; then
    terminar true "Já estava na versão $PARA." "$PARA"
    return
  fi
  # O install instala a versão disponível agora, e a consola tirou o "to" do
  # último inventário (até uma hora antes): se a loja mudou entretanto, a
  # confirmação ficava 45 min à espera de uma versão que não vem, e dava por
  # falhada uma atualização que correu bem.
  if [ -n "$_udisponivel" ] && [ "$_udisponivel" != "$PARA" ]; then
    terminar false "A versão disponível de $NOME mudou para $_udisponivel (o pedido era a $PARA); a atualização não foi pedida — pede outra vez."
    return
  fi

  # A chamada bloqueia até o serviço acabar, e o Core não desiste a meio;
  # quem corta é o proxy do Supervisor, aos 300 s, com 502 — e no update do
  # Core a ligação cai quando o Core é parado. Nada disso quer dizer que
  # falhou: 2xx, 502/504 ou sem resposta seguem para a confirmação. O 503 é
  # outra coisa: vem do próprio Core, que o dá aos pedidos novos enquanto
  # está a parar, antes de chamar o serviço (com o Core em baixo o proxy
  # responde 502 sem lhe chegar) — não foi pedido nada, não há o que
  # confirmar. Um erro com corpo (400, 404, 500 "Backup is not supported…")
  # é recusa, e recusa já.
  _ucorpo=$(jq -nc --arg e "$ENTIDADE" --arg b "$COPIA" '{entity_id: $e} + (if $b == "true" then {backup: true} else {} end)')
  _uh=$(sup /core/api/services/update/install -m 3600 -X POST -H "content-type: application/json" -d "$_ucorpo")
  case $_uh in
    2?? | 502 | 504 | 000) ;;
    503) terminar false "O Home Assistant estava a parar e não aceitou o pedido (503); a atualização de $NOME não foi pedida."; return ;;
    *) terminar false "O Home Assistant recusou atualizar $NOME ($(motivo "$_uh"))."; return ;;
  esac
  confirmar_update
}

# O Core novo está mesmo a correr, e o Supervisor já acabou com ele? O
# /core/info passa à versão nova logo que o Supervisor pára o Core antigo —
# antes de o novo arrancar, e antes da verificação (API, interface) que o
# desfaz e volta à versão anterior se ele não servir. Por isso: o proxy
# /core/api só responde com o Core a correr, e o /api/config diz a versão de
# quem responde; e a volta atrás acontece dentro do trabalho
# home_assistant_core_update do Supervisor — enquanto ele não acabar, nada
# está decidido.
core_pronto() {
  case $(sup /core/api/config) in
    2??) [ "$(jq -r '.version // empty' "$CORPO" 2>/dev/null)" = "$PARA" ] || return 1 ;;
    *) return 1 ;;
  esac
  sup_dados /jobs/info \
    | jq -e '[.. | objects | select(.name? == "home_assistant_core_update" and .done != true)] == []' >/dev/null 2>&1
}

# De 20 em 20 s, até 45 min desde o início, pergunta a versão a quem a sabe
# de facto: o Supervisor para o Core, o SO, o próprio Supervisor e os
# add-ons (o Core pode estar em baixo a meio, e o Supervisor volta à versão
# anterior se a nova não arrancar); a entidade só para o resto (HACS,
# firmware), que só o Core conhece.
confirmar_update() {
  _ufim=$((INICIO + 2700))
  _uultima=""
  while :; do
    _uatual=""
    _upendente=""
    _uespera=""
    case $HID in
      core)
        _uatual=$(sup_dados /core/info | jq -r '.version // empty')
        [ "$_uatual" != "$PARA" ] || core_pronto || _uespera=1
        ;;
      OS)
        # O Supervisor não reinicia o Pi depois de instalar o SO: a versão
        # nova fica pendente até alguém reiniciar. Não é o agente que o
        # decide — diz-se ao operador, que tem o comando "Reiniciar o Pi".
        _uos=$(sup_dados /os/info)
        _uatual=$(printf '%s' "$_uos" | jq -r '.version // empty' 2>/dev/null)
        _upendente=$(printf '%s' "$_uos" | jq -r '.version_pending // empty' 2>/dev/null)
        ;;
      supervisor)
        _uatual=$(sup_dados /supervisor/info | jq -r '.version // empty')
        ;;
      '')
        case $(sup "/core/api/states/$ENTIDADE") in
          2??) _uatual=$(jq -r '.attributes.installed_version // empty' "$CORPO" 2>/dev/null) ;;
        esac
        ;;
      *)
        _uatual=$(sup_dados /addons | jq -r --arg s "$HID" '.addons[]? | objects | select(.slug == $s) | .version // empty')
        ;;
    esac
    if [ -n "$_upendente" ] && [ "$_upendente" = "$PARA" ]; then
      terminar true "Instalado $PARA — o Pi precisa de reiniciar para ficar nessa versão (usa Reiniciar o Pi)." "$PARA"
      return
    fi
    if [ "$_uatual" = "$PARA" ] && [ -z "$_uespera" ]; then
      terminar true "Instalado $PARA." "$PARA"
      return
    fi
    [ -z "$_uatual" ] || _uultima=$_uatual
    [ "$(date +%s)" -lt "$_ufim" ] || break
    sleep 20
  done
  if [ "$HID" = core ]; then
    _uquem="O Core não voltou"
  else
    _uquem="$NOME não ficou"
  fi
  if [ "$HID" = core ] && [ "$_uultima" = "$PARA" ]; then
    terminar false "O Core $PARA ficou instalado, mas ao fim de 45 min ainda não estava a correr (ou o Supervisor ainda o verificava)." "$PARA"
  elif [ -n "$_uultima" ]; then
    terminar false "$_uquem na versão $PARA ao fim de 45 min — ficou na $_uultima." "$_uultima"
  else
    terminar false "$_uquem na versão $PARA ao fim de 45 min — não consegui ler a versão atual."
  fi
}

# E2. O mesmo que o recado antigo, mas com resultado: o Supervisor só
# responde depois de o Core voltar — e espera por isso até 10 min pela API
# e mais 15 até o Core estar a correr (mais ainda durante uma migração da
# base de dados). Um -m mais curto dava "não reiniciou" a um Pi que só
# estava a demorar.
reiniciar_ha() {
  _hh=$(sup /core/restart -m 3600 -X POST)
  case $_hh in
    2??) terminar true "O Home Assistant reiniciou." ;;
    *) terminar false "O Supervisor não reiniciou o Home Assistant ($(motivo "$_hh"))." ;;
  esac
}

# E3. O contentor morre com o Pi: o command.json já está gravado (o ciclo
# principal grava-o antes de lançar o comando), e é a retoma, no arranque
# seguinte, que confirma. Sem resposta é o normal aqui — a ligação cai com
# o Pi.
reiniciar_pi() {
  # O arranque de agora (boot_timestamp) fica no command.json antes do
  # pedido, para a confirmação ver que mudou. Compará-lo com a hora do
  # pedido não chega: um Pi sem RTC arranca com a hora errada até o NTP a
  # acertar, e o arranque novo podia sair "anterior" ao pedido.
  _pantes=$(sup_dados /host/info | jq -r '.boot_timestamp | numbers | select(. > 0)' 2>/dev/null)
  _pt=$(mktemp "$DATA/command.XXXXXX" 2>/dev/null)
  if [ -n "$_pantes" ] && [ -n "$_pt" ] \
    && jq -c --argjson b "$_pantes" '. + {boot_before: $b}' "$DATA/command.json" > "$_pt" 2>/dev/null; then
    mv "$_pt" "$DATA/command.json"
  fi
  [ -z "$_pt" ] || rm -f "$_pt"
  _ph2=$(sup /host/reboot -m 300 -X POST)
  case $_ph2 in
    2?? | 000) confirmar_reboot ;;
    *) terminar false "O Supervisor recusou reiniciar o Pi ($(motivo "$_ph2"))." ;;
  esac
}

# O Pi reiniciou se o último arranque (boot_timestamp, em microssegundos)
# já não é o de antes do pedido. Sem esse (a leitura falhou antes do
# pedido), vale ser posterior à hora do pedido. As contas fazem-se no jq:
# são números de 16 algarismos.
confirmar_reboot() {
  _pfim=$((INICIO + 2700))
  _pantes=$(campo boot_before)
  case $_pantes in '' | *[!0-9]*) _pantes=0 ;; esac
  while :; do
    if sup_dados /host/info | jq -e --argjson t "$INICIO" --argjson a "$_pantes" \
      'if $a > 0 then (.boot_timestamp | numbers) as $b | $b > 0 and $b != $a else .boot_timestamp > $t * 1000000 end' \
      >/dev/null 2>&1; then
      terminar true "O Pi reiniciou."
      return
    fi
    [ "$(date +%s)" -lt "$_pfim" ] || break
    sleep 20
  done
  terminar false "O Pi não reiniciou: ao fim de 45 min o último arranque ainda é anterior ao pedido."
}

# E5. Iniciar, parar ou reiniciar um add-on, pelo Supervisor.
addon() {
  _aacao=${TIPO#addon_}
  case $SLUG in
    '' | *[!a-z0-9_]*) terminar false "Add-on inválido: $SLUG."; return ;;
  esac
  [ -n "$NOME" ] || NOME=$SLUG
  case $_aacao in
    start) _afeito="iniciado"; _afazer="iniciar" ;;
    stop) _afeito="parado"; _afazer="parar" ;;
    *) _afeito="reiniciado"; _afazer="reiniciar" ;;
  esac
  _ah=$(sup "/addons/$SLUG/$_aacao" -m 600 -X POST)
  case $_ah in
    2??) terminar true "Add-on $NOME $_afeito." ;;
    *) terminar false "Não consegui $_afazer o add-on $NOME ($(motivo "$_ah"))." ;;
  esac
}

# O trabalho de um comando, em background. É um subshell: as variáveis
# daqui não tocam nas do ciclo principal, e o $CORPO passa a ser outro.
executar() {
  CORPO=$(mktemp)
  ler_comando
  case $TIPO in
    update) atualizar ;;
    restart) reiniciar_ha ;;
    reboot) reiniciar_pi ;;
    addon_start | addon_stop | addon_restart) addon ;;
    # O inventário manda-o o ciclo principal logo a seguir a entregar este
    # resultado, como depois de qualquer comando — uma só entrega, e com as
    # mesmas regras de quando o Core está em baixo.
    inventory) terminar true "Inventário pedido; segue logo a seguir a esta resposta." ;;
    *) terminar false "Tipo de comando desconhecido: $TIPO." ;;
  esac
  rm -f "$CORPO" "$CORPO.w"
}

# E4. Havia um comando em curso quando o agente parou. Um update retoma só
# a confirmação (o install já foi pedido — pedi-lo outra vez podia instalar
# duas vezes); um reboot confirma pelo arranque; o resto já tinha acabado
# ou morreu com o agente, e não se repete.
retomar() {
  CORPO=$(mktemp)
  ler_comando
  case $ID in
    '' | *[!0-9]*)
      log "O comando em curso em $DATA/command.json não tem id válido — apagado."
      rm -f "$DATA/command.json" "$CORPO" "$CORPO.w"
      return
      ;;
  esac
  # O agente parou entre gravar o resultado e apagar o command.json: o
  # comando acabou, e o resultado segue no batimento. Retomá-lo escrevia
  # por cima dele (um "Concluído" no lugar de uma falha, por exemplo).
  if [ "$(jq -r '.id // empty' "$DATA/result.json" 2>/dev/null)" = "$ID" ]; then
    rm -f "$DATA/command.json" "$CORPO" "$CORPO.w"
    return
  fi
  log "A retomar o comando #$ID ($TIPO), que estava em curso quando o agente parou."
  case $TIPO in
    update) validar_update && confirmar_update ;;
    reboot) confirmar_reboot ;;
    *) terminar true "Concluído; o agente reiniciou entretanto." ;;
  esac
  rm -f "$CORPO" "$CORPO.w"
}

# Entrega o resultado do último comando. O ficheiro só se apaga quando o
# relay o registou (200) ou já não o quer (404: não conhece o comando; 409:
# já terminou ou foi cancelado); até lá tenta em cada batimento — é o que
# sobrevive a um relay em baixo ou ao agente reiniciar.
entregar_resultado() {
  [ -f "$DATA/result.json" ] || return 0
  _eid=$(jq -r '.id // empty' "$DATA/result.json" 2>/dev/null)
  case $_eid in
    '' | *[!0-9]*)
      log "O $DATA/result.json não se lê — apagado."
      rm -f "$DATA/result.json"
      return 0
      ;;
  esac
  _ecorpo=$(jq -c '{ok: (.ok == true), message, installed_version}' "$DATA/result.json" 2>/dev/null)
  _etipo=$(jq -r '.tipo // empty' "$DATA/result.json" 2>/dev/null)
  _eh=$(relay "/agent/$UUID/commands/$_eid" -m 15 -X POST -H "content-type: application/json" -d "$_ecorpo")
  case $_eh in
    2?? | 404 | 409)
      # Só se apaga se ainda for o mesmo resultado (um comando novo pode ter
      # acabado entretanto).
      [ "$(jq -r '.id // empty' "$DATA/result.json" 2>/dev/null)" != "$_eid" ] || rm -f "$DATA/result.json"
      case $_eh in
        404 | 409) log "O relay já não esperava o resultado do comando #$_eid ($_eh)." ;;
        *) log "Resultado do comando #$_eid entregue à consola." ;;
      esac
      RESULTADO_ERRO=""
      # Depois de qualquer comando, o inventário: é assim que a consola vê
      # a versão nova, o add-on parado, o Pi que voltou. Desde a 0.5.0
      # também o painel completo (com sinal, temperaturas e a última vez que
      # as automações correram), mesmo sem mudanças: é o "Pedir dados à
      # casa" da página de atendimento, que põe na fila um "inventory".
      INV_AT=$TICK
      PAINEL_AT=$TICK
      PAINEL_COMPLETO=0
      if [ "$_etipo" = inventory ]; then
        INV_MOTIVO="pedido pela consola, comando #$_eid"
      else
        INV_MOTIVO="depois do comando #$_eid"
      fi
      PAINEL_MOTIVO=$INV_MOTIVO
      ;;
    *)
      [ "$_eh" = "$RESULTADO_ERRO" ] || log "O resultado do comando #$_eid não foi entregue ($(motivo "$_eh")) — fica guardado e tenta no batimento seguinte."
      N_FALHAS=$((N_FALHAS + 1))
      RESULTADO_ERRO=$_eh
      ;;
  esac
}

# ── O inventário ──────────────────────────────────────────────────────────
# Sai da casa só o que está escolhido aqui, campo a campo. Duas exclusões de
# propósito:
# — as opções dos add-ons. A lista vem de GET /addons, que não as traz;
#   o /addons/<slug>/info, para um add-on com papel manager, mostra as
#   opções dos outros add-ons, palavras-passe incluídas — nunca se usa aqui.
# — o título das integrações, que pode ter o email do cliente: das config
#   entries só saem domain, state, source e disabled_by.

# As atualizações pendentes, com o que o Supervisor não diz: de onde vem
# cada uma (o identificador hassio do aparelho: core, OS, supervisor, ou o
# slug do add-on) e a plataforma (hassio, hacs, shelly…). Testado na casa
# do Luís; o Core devolve-o como texto que é JSON.
molde() {
  cat <<'EOF'
{%- set ns = namespace(out=[]) -%}
{%- for s in states.update -%}
{%- set dev = device_id(s.entity_id) -%}
{%- set h = namespace(id=none) -%}
{%- if dev -%}{%- for i in (device_attr(dev, 'identifiers') or []) -%}{%- if i[0] == 'hassio' -%}{%- set h.id = i[1] -%}{%- endif -%}{%- endfor -%}{%- endif -%}
{%- set entry = config_entry_id(s.entity_id) -%}
{%- set ns.out = ns.out + [{'entity_id': s.entity_id, 'title': s.attributes.title or s.name, 'installed_version': s.attributes.installed_version, 'latest_version': s.attributes.latest_version, 'supported_features': s.attributes.supported_features, 'platform': (config_entry_attr(entry, 'domain') if entry else none), 'hassio_id': h.id, 'in_progress': s.attributes.in_progress, 'release_url': s.attributes.release_url, 'state': s.state, 'skipped_version': s.attributes.skipped_version}] -%}
{%- endfor -%}
{{ ns.out | tojson }}
EOF
}

# Recolhe e manda. Um pedaço que falhe vira null e não impede o resto.
# O Core é o único que se espera: enquanto arranca, o proxy responde 502 a
# tudo — e um inventário sem integrações nem atualizações só porque o Core
# estava a meio de reiniciar enganava a consola. Tenta-se outra vez 5
# batimentos depois; à 3.ª falha seguida manda-se na mesma, com null nesses
# dois (null é "o Core não respondeu", diferente de [] "não há").
# Devolve 0 entregue; 1 não entregue, tenta no batimento seguinte; 2 o Core
# em baixo, não mandou; 3 recusado pelo relay, tenta no próximo inventário.
enviar_inventario() {
  _d=$(mktemp -d)
  sup_dados /info > "$_d/info" || echo null > "$_d/info"
  sup_dados /core/info > "$_d/core" || echo null > "$_d/core"
  sup_dados /os/info > "$_d/os" || echo null > "$_d/os"
  sup_dados /supervisor/info > "$_d/sup" || echo null > "$_d/sup"
  sup_dados /host/info > "$_d/host" || echo null > "$_d/host"
  sup_dados /network/info > "$_d/net" || echo null > "$_d/net"
  sup_dados /hardware/info > "$_d/hw" || echo null > "$_d/hw"
  sup_dados /addons > "$_d/addons" || echo null > "$_d/addons"

  _core_em_baixo=""
  _ih=$(sup /core/api/config/config_entries/entry -m 30)
  case $_ih in
    2??)
      core_voltou
      jq -c 'if type == "array" then [.[] | objects | {domain, state, source, disabled_by}] else null end' \
        "$CORPO" > "$_d/entries" 2>/dev/null || echo null > "$_d/entries"
      ;;
    502 | 503 | 504 | 000) core_em_baixo "$_ih"; _core_em_baixo=1; echo null > "$_d/entries" ;;
    *) echo null > "$_d/entries" ;;
  esac
  echo null > "$_d/updates"
  if [ -z "$_core_em_baixo" ]; then
    molde | jq -Rsc '{template: .}' > "$_d/molde"
    _ih=$(sup /core/api/template -m 60 -X POST -H "content-type: application/json" --data-binary "@$_d/molde")
    case $_ih in
      2??)
        jq -c 'if type == "array" then [.[] | objects | {entity_id, title, installed_version, latest_version,
          supported_features, platform, hassio_id, in_progress, release_url, state, skipped_version}] else null end' \
          "$CORPO" > "$_d/updates" 2>/dev/null || echo null > "$_d/updates"
        ;;
      502 | 503 | 504 | 000) _core_em_baixo=1 ;;
    esac
  fi
  if [ -n "$_core_em_baixo" ]; then
    CORE_FALHAS=$((CORE_FALHAS + 1))
    if [ "$CORE_FALHAS" -lt 3 ]; then
      rm -rf "$_d"
      return 2
    fi
    echo null > "$_d/entries"
    echo null > "$_d/updates"
    log "O Core não respondeu ($CORE_FALHAS vezes seguidas) — o inventário vai sem integrações nem atualizações."
  else
    CORE_FALHAS=0
  fi

  jq -n --arg agent "$AGENT_VERSION" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --slurpfile info "$_d/info" --slurpfile core "$_d/core" --slurpfile os "$_d/os" \
    --slurpfile sup "$_d/sup" --slurpfile host "$_d/host" --slurpfile net "$_d/net" \
    --slurpfile hw "$_d/hw" --slurpfile addons "$_d/addons" \
    --slurpfile entries "$_d/entries" --slurpfile updates "$_d/updates" '
    def talvez(f): if . == null then null else f end;
    def obj: if type == "object" then . else {} end;
    {
      agent: $agent,
      collected_at: $at,
      system: {
        core: ($core[0] | talvez({version, version_latest})),
        supervisor: ($sup[0] | talvez({version, version_latest, channel, healthy, supported})),
        os: ($os[0] | talvez({version, version_latest, version_pending, board})),
        host: ($host[0] | talvez({hostname, disk_total, disk_used, disk_free, kernel, operating_system})),
        machine: ($info[0] | talvez(.machine)),
        arch: ($info[0] | talvez(.arch)),
        ipv4: ($net[0] | talvez([.interfaces[]? | objects | select(.primary == true) | (.ipv4 | obj | .address[]?) | strings]))
      },
      addons: ($addons[0] | talvez([.addons[]? | objects | {slug, name, version, version_latest, update_available, state, repository}])),
      integrations: $entries[0],
      updates: $updates[0],
      usb: ($hw[0] | talvez([.devices[]? | objects | select(.subsystem == "tty" and .by_id != null)
        | (.attributes | obj) as $a
        | {by_id, dev_path,
           vendor_id: ($a.ID_VENDOR_ID // $a.ID_USB_VENDOR_ID),
           model_id: ($a.ID_MODEL_ID // $a.ID_USB_MODEL_ID),
           vendor: ($a.ID_VENDOR // $a.ID_USB_VENDOR),
           model: ($a.ID_MODEL // $a.ID_USB_MODEL)}]))
    }' > "$_d/inventario" 2>/dev/null
  if [ ! -s "$_d/inventario" ]; then
    log "Não consegui montar o inventário — tenta no próximo."
    rm -rf "$_d"
    return 3
  fi

  # O que vai, numa linha, para o registo: as versões e as contagens.
  _iresumo=$(jq -r 'def n(f): (f | if type == "array" then length else "?" end);
    "HA \(.system.core.version // "?"), SO \(.system.os.version // "?"), Supervisor \(.system.supervisor.version // "?")"
    + " · \(n(.addons)) add-ons · \(n(.integrations)) integrações"
    + " · \(n(.updates | if type == "array" then map(select(.state == "on")) else . end)) atualizações pendentes"
    + " · \(n(.usb)) USB"' "$_d/inventario" 2>/dev/null)
  _ibytes=$({ wc -c < "$_d/inventario"; } 2>/dev/null | tr -d ' ')
  _ih=$(relay "/agent/$UUID/inventory" -m 60 -X POST -H "content-type: application/json" --data-binary "@$_d/inventario")
  rm -rf "$_d"
  case $_ih in
    2??)
      INV_ERRO=""
      N_INV=$((N_INV + 1))
      log "Inventário enviado ($INV_MOTIVO): $_iresumo · $(tamanho "$_ibytes")."
      return 0
      ;;
    429 | 5?? | 000)
      [ "$_ih" = "$INV_ERRO" ] || log "Inventário não entregue ($(motivo "$_ih")) — tenta no batimento seguinte."
      INV_ERRO=$_ih
      N_FALHAS=$((N_FALHAS + 1))
      return 1
      ;;
    *)
      # Um 400 ou 413 repete-se igual no minuto seguinte: espera-se pelo
      # próximo inventário, em vez de mandar o mesmo de minuto a minuto.
      [ "$_ih" = "$INV_ERRO" ] || log "Inventário não entregue ($(motivo "$_ih")) — tenta no próximo inventário."
      INV_ERRO=$_ih
      N_FALHAS=$((N_FALHAS + 1))
      return 3
      ;;
  esac
}

# O Core em baixo (o proxy /core/api do Supervisor responde 502 enquanto o
# Core não corre: a arrancar, a atualizar, parado) diz-se uma vez, e outra
# vez quando volta — o inventário e o painel esperam os dois por ele, não
# precisam de uma linha cada um a cada tentativa.
core_em_baixo() {
  [ -z "$CORE_EM_BAIXO" ] || return 0
  CORE_EM_BAIXO=$(date +%s)
  log "O Core do Home Assistant não responde ($(motivo "$1")) — o inventário e o painel esperam por ele e tentam de 5 em 5 batimentos."
}

core_voltou() {
  [ -n "$CORE_EM_BAIXO" ] || return 0
  log "O Core do Home Assistant voltou a responder, ao fim de $(tempo $(($(date +%s) - CORE_EM_BAIXO)))."
  CORE_EM_BAIXO=""
}

# ── O painel ──────────────────────────────────────────────────────────────
# O molde devolve um objeto JSON (v = 1) com o sistema, o backup, as
# atualizações e um item por equipamento. Sai da casa só o que o molde
# escolhe: nomes, divisões, modelos, firmware, estado, pilha, sinal,
# temperatura interna do próprio aparelho, tempo a funcionar, reinício
# necessário, sobreaquecimento, Shelly cloud, filtro do AC. Desde a 0.5.0
# também as automações, os scripts e os cenários: nome, estado, a última
# vez que correram, quantas execuções correm agora e o modo — o que fazem
# (gatilhos, condições, ações) não sai. Os telemóveis (mobile_app) e os
# serviços ficam de fora; IPs, MACs e tokens nunca entram.
# O relay volta a escolher campo a campo — nunca confia no que vem da casa.
molde_painel() {
  cat <<'EOF'
{#- Painel DOMNEX (assistentes.domnex.pt) — devolve UM objeto JSON com o estado da casa. Só leitura. -#}
{%- set ns = namespace(devs=[], out=[]) -%}
{%- for s in states -%}{%- set d = device_id(s.entity_id) -%}{%- if d and d not in ns.devs -%}{%- set ns.devs = ns.devs + [d] -%}{%- endif -%}{%- endfor -%}
{%- for d in ns.devs -%}
{%- if 'service' not in (device_attr(d,'entry_type')|string|lower) -%}
{%- set ids = device_attr(d,'identifiers')|list -%}
{%- set rede = (ids|first)[0] if ids else '' -%}
{%- if rede == 'mqtt' and 'zigbee2mqtt' in ((ids|first)[1]|string) -%}{%- set rede = 'zigbee2mqtt' -%}{%- endif -%}
{%- if rede not in ['mobile_app'] -%}
{%- set e = namespace(un=0, n=0, since=none, bat=none, lqi=none, rssi=none, t=none, fwn=none, up=none, rr=none, sa=[], cl=none, fil=none, ue=false) -%}
{%- for x in device_entities(d) -%}
{%- set dom = x.split('.')[0] -%}
{%- set st = states(x) -%}
{%- set dc = state_attr(x,'device_class') -%}
{%- if dom not in ['update','button','event','scene','notify','image','text','select','number'] -%}
{%- set e.n = e.n + 1 -%}
{%- if st == 'unavailable' -%}{%- set e.un = e.un + 1 -%}{%- if not e.since -%}{%- set e.since = (states[x].last_changed|as_local).strftime('%d/%m %H:%M') -%}{%- endif -%}{%- endif -%}
{%- endif -%}
{%- if st not in ['unavailable','unknown'] -%}
{%- if dom == 'sensor' -%}
{%- if dc == 'battery' and st|is_number -%}{%- set e.bat = st|float -%}{%- endif -%}
{%- if ('linkquality' in x or x.endswith('_lqi')) and st|is_number -%}{%- set e.lqi = st|float -%}
{%- elif (dc == 'signal_strength' or x.endswith('_rssi')) and st|is_number and e.rssi is none -%}{%- set e.rssi = st|float -%}{%- endif -%}
{%- if dc == 'temperature' and st|is_number and ('device' in x or 'internal' in x or 'cpu' in x or 'chip' in x or 'processor' in x or 'mcu' in x or 'dispositivo' in x or (rede in ['shelly','esphome'] and 'h&t' not in (device_attr(d,'model')|string|lower))) -%}{%- set e.t = st|float -%}{%- endif -%}
{%- if 'uptime' in x and dc == 'timestamp' and as_datetime(st) -%}{%- set e.up = ((now() - as_datetime(st)).total_seconds() / 86400)|round(1) -%}{%- endif -%}
{%- if 'filter' in x or 'filtro' in x -%}{%- set e.fil = st -%}{%- endif -%}
{%- endif -%}
{%- if dom == 'binary_sensor' -%}
{%- if 'restart_required' in x -%}{%- set e.rr = (st == 'on') -%}{%- endif -%}
{%- if 'overheat' in x or 'overtemp' in x -%}{%- set e.sa = e.sa + [st == 'on'] -%}{%- endif -%}
{%- if x.endswith('_cloud') -%}{%- set e.cl = (st == 'on') -%}{%- endif -%}
{%- if 'filter' in x or 'filtro' in x -%}{%- set e.fil = ('limpar' if st == 'on' else 'ok') -%}{%- endif -%}
{%- endif -%}
{%- endif -%}
{%- if dom == 'update' -%}{%- set e.ue = true -%}{%- if st == 'on' -%}{%- set e.fwn = state_attr(x,'latest_version') -%}{%- endif -%}{%- endif -%}
{%- endfor -%}
{%- set estado = 'off' if (e.n > 0 and e.un == e.n) else ('parcial' if e.un > 0 else 'ok') -%}
{%- set ns.out = ns.out + [{'n': device_attr(d,'name_by_user') or device_attr(d,'name'), 'a': area_name(d) or '', 'r': rede, 'm': device_attr(d,'model') or '', 'e': estado, 'un': e.un, 'tot': e.n, 'desde': e.since, 'bat': e.bat, 'lqi': e.lqi, 'rssi': e.rssi, 't': e.t, 'fw': device_attr(d,'sw_version') or '', 'fwn': e.fwn, 'ue': e.ue, 'up': e.up, 'rr': e.rr, 'sa': (e.sa|select|list|count > 0) if e.sa else none, 'cl': e.cl, 'fil': e.fil}] -%}
{%- endif -%}
{%- endif -%}
{%- endfor -%}
{%- set sis = namespace(cpu_core=none, mem_core=none, cpu_sup=none, mem_sup=none, disco_livre=none, disco_pct=none, hub_t=none, alim=none) -%}
{%- for s in states.sensor -%}
{%- set x = s.entity_id -%}{%- set ok = s.state|is_number -%}
{%- if ok and 'core_cpu_percent' in x -%}{%- set sis.cpu_core = s.state|float -%}{%- endif -%}
{%- if ok and 'core_memory_percent' in x -%}{%- set sis.mem_core = s.state|float -%}{%- endif -%}
{%- if ok and 'supervisor_cpu_percent' in x -%}{%- set sis.cpu_sup = s.state|float -%}{%- endif -%}
{%- if ok and 'supervisor_memory_percent' in x -%}{%- set sis.mem_sup = s.state|float -%}{%- endif -%}
{%- if ok and x.endswith('disk_free') -%}{%- set sis.disco_livre = s.state|float -%}{%- endif -%}
{%- if ok and (x.endswith('disk_use') or x.endswith('disk_usage') or x.endswith('disk_use_percent')) -%}{%- set sis.disco_pct = s.state|float -%}{%- endif -%}
{%- if ok and s.attributes.device_class == 'temperature' and ('cpu' in x or 'processor' in x) -%}{%- set sis.hub_t = s.state|float -%}{%- endif -%}
{%- endfor -%}
{%- for s in states.binary_sensor if 'rpi_power' in s.entity_id or 'power_status' in s.entity_id -%}{%- set sis.alim = ('problema' if s.state == 'on' else 'ok') -%}{%- endfor -%}
{%- set ver = namespace(core=none, core_n=none, os=none, os_n=none, sup=none, sup_n=none) -%}
{%- for s in states.update -%}
{%- set x = s.entity_id -%}{%- set nova = s.attributes.latest_version if s.state == 'on' else none -%}
{%- if 'home_assistant_core' in x -%}{%- set ver.core = s.attributes.installed_version -%}{%- set ver.core_n = nova -%}{%- endif -%}
{%- if 'home_assistant_operating_system' in x -%}{%- set ver.os = s.attributes.installed_version -%}{%- set ver.os_n = nova -%}{%- endif -%}
{%- if 'home_assistant_supervisor' in x -%}{%- set ver.sup = s.attributes.installed_version -%}{%- set ver.sup_n = nova -%}{%- endif -%}
{%- endfor -%}
{%- set up = namespace(l=[]) -%}
{%- for s in states.update | selectattr('state','eq','on') -%}{%- set up.l = up.l + [{'n': s.name, 'de': s.attributes.installed_version, 'para': s.attributes.latest_version}] -%}{%- endfor -%}
{#- Automações, scripts e cenários (0.5.0): só o nome, o estado, a última vez que correram, quantas correm agora e o modo. O conteúdo (gatilhos, condições, ações) não sai. -#}
{%- set au = namespace(l=[], s=[], c=[]) -%}
{%- for s in states.automation -%}{%- set lt = s.attributes.last_triggered -%}{%- set lt = as_datetime(lt|string) if lt else none -%}{%- set au.l = au.l + [{'n': s.name, 'e': s.state if s.state in ['on','off'] else 'unavailable', 'ult': (lt|as_local).isoformat() if lt else none, 'cor': s.attributes.current|int(0), 'modo': s.attributes.mode|default(none)}] -%}{%- endfor -%}
{%- for s in states.script -%}{%- set lt = s.attributes.last_triggered -%}{%- set lt = as_datetime(lt|string) if lt else none -%}{%- set au.s = au.s + [{'n': s.name, 'e': s.state if s.state in ['on','off'] else 'unavailable', 'ult': (lt|as_local).isoformat() if lt else none, 'cor': s.attributes.current|int(0), 'modo': s.attributes.mode|default(none)}] -%}{%- endfor -%}
{%- for s in states.scene -%}{%- set lt = as_datetime(s.state) if s.state not in ['unknown','unavailable'] else none -%}{%- set au.c = au.c + [{'n': s.name, 'e': 'unavailable' if s.state == 'unavailable' else 'ok', 'ult': (lt|as_local).isoformat() if lt else none}] -%}{%- endfor -%}
{%- set bk = namespace(ok=none, tent=none) -%}
{%- for x in integration_entities('backup') -%}
{%- if 'last_successful' in x and as_datetime(states(x)) -%}{%- set bk.ok = (as_datetime(states(x))|as_local).isoformat() -%}{%- endif -%}
{%- if 'last_attempted' in x and as_datetime(states(x)) -%}{%- set bk.tent = (as_datetime(states(x))|as_local).isoformat() -%}{%- endif -%}
{%- endfor -%}
{{ {'v': 1, 'gerado_ha': now().isoformat(), 'sistema': {'ha': ver.core, 'ha_nova': ver.core_n, 'os': ver.os, 'os_nova': ver.os_n, 'sup': ver.sup, 'sup_nova': ver.sup_n, 'cpu_core': sis.cpu_core, 'mem_core': sis.mem_core, 'cpu_sup': sis.cpu_sup, 'mem_sup': sis.mem_sup, 'disco_livre_gb': sis.disco_livre, 'disco_pct': sis.disco_pct, 'hub_temp': sis.hub_t, 'alimentacao': sis.alim}, 'backup': {'ultimo_ok': bk.ok, 'ultima_tentativa': bk.tent}, 'atualizacoes': up.l, 'disp': ns.out, 'auto': au.l, 'scripts': au.s, 'cenas': au.c} | tojson }}
EOF
}

# Avalia e, se for caso disso, manda. Os valores que mexem a cada minuto
# (CPU, memória, sinal, temperaturas, tempo a funcionar e, desde a 0.5.0, a
# última vez que cada automação, script ou cenário correu e as execuções em
# curso) ficam de fora da comparação — com eles, mandava-se tudo de minuto a minuto; chegam no envio
# completo, de PAINEL_REFRESH em PAINEL_REFRESH batimentos.
# Devolve 0 tratado (mandado, ou sem mudanças); 1 não entregue, tenta no
# batimento seguinte; 2 o Core em baixo, tenta 5 batimentos depois; 3 o
# molde ou o relay recusaram, tenta no próximo envio completo. Um relay
# anterior à rota /painel responde 400: é o 3, e o agente não insiste de
# minuto a minuto.
enviar_painel() {
  _d=$(mktemp -d)
  molde_painel | jq -Rsc '{template: .}' > "$_d/molde"
  _ph=$(sup /core/api/template -m 30 -X POST -H "content-type: application/json" --data-binary "@$_d/molde")
  case $_ph in
    2??) core_voltou ;;
    502 | 503 | 504 | 000)
      core_em_baixo "$_ph"
      rm -rf "$_d"
      return 2
      ;;
    *)
      [ "$_ph" = "$PAINEL_ERRO" ] || log "O molde do painel falhou no Core ($(motivo "$_ph")) — tenta no próximo envio completo."
      PAINEL_ERRO=$_ph
      rm -rf "$_d"
      return 3
      ;;
  esac
  if ! jq -ce 'objects | select(.v == 1)' "$CORPO" > "$_d/painel" 2>/dev/null; then
    [ "$PAINEL_ERRO" = "forma" ] || log "O molde do painel não devolveu o objeto esperado — tenta no próximo envio completo."
    PAINEL_ERRO=forma
    rm -rf "$_d"
    return 3
  fi
  _phash=$(jq -c 'del(.gerado_ha)
    | .sistema |= (if type == "object" then del(.cpu_core, .mem_core, .cpu_sup, .mem_sup, .hub_temp) else . end)
    | .disp |= (if type == "array" then map(if type == "object" then del(.lqi, .rssi, .t, .up) else . end) else . end)
    | (.auto, .scripts, .cenas) |= (if type == "array" then map(if type == "object" then del(.ult, .cor) else . end) else . end)' \
    "$_d/painel" 2>/dev/null | sha256sum | cut -c1-64)
  if [ "$_phash" = "$PAINEL_HASH" ] && [ "$TICK" -lt "$PAINEL_COMPLETO" ]; then
    detalhe "Painel avaliado: sem mudanças, não vai (o completo vai daqui a $((PAINEL_COMPLETO - TICK)) batimentos)."
    rm -rf "$_d"
    return 0
  fi
  jq -c --arg agent "$AGENT_VERSION" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{agent: $agent, collected_at: $at, painel: .}' "$_d/painel" > "$_d/corpo" 2>/dev/null
  _pbytes=$({ wc -c < "$_d/corpo"; } 2>/dev/null | tr -d ' ')
  _ph=$(relay "/agent/$UUID/painel" -m 30 -X POST -H "content-type: application/json" --data-binary "@$_d/corpo")
  case $_ph in
    2??)
      # O registo compara com o último entregue, que fica guardado para a
      # vez seguinte (em /tmp: muda-se a cada envio, não vale gastar o cartão).
      painel_registo "$_d/painel" "$_phash" "$_pbytes"
      { mv -f "$_d/painel" "$PAINEL_ULTIMO"; } 2>/dev/null
      PAINEL_HASH=$_phash
      PAINEL_COMPLETO=$((TICK + PAINEL_REFRESH))
      PAINEL_ERRO=""
      PAINEL_MOTIVO=""
      _pr=0
      ;;
    429 | 5?? | 000)
      [ "$_ph" = "$PAINEL_ERRO" ] || log "Painel não entregue ($(motivo "$_ph")) — tenta no batimento seguinte."
      PAINEL_ERRO=$_ph
      N_FALHAS=$((N_FALHAS + 1))
      _pr=1
      ;;
    *)
      [ "$_ph" = "$PAINEL_ERRO" ] || log "Painel não entregue ($(motivo "$_ph")) — tenta no próximo envio completo."
      PAINEL_ERRO=$_ph
      N_FALHAS=$((N_FALHAS + 1))
      _pr=3
      ;;
  esac
  rm -rf "$_d"
  return $_pr
}

# Uma linha por painel entregue: porquê (o primeiro, mudou, pedido pela
# consola) e o que leva, em contagens. Quando mudou, a seguir uma linha por
# mudança (até 12), comparada com o último entregue e só no que conta para
# "mudou". O envio completo de 15 em 15 batimentos, sem mudanças, só aparece
# no registo detalhado (no normal conta no resumo de hora a hora).
painel_registo() {
  _gresumo=$(jq -r "$(jq_painel_resumo)" "$1" 2>/dev/null)
  _gq=$(tamanho "$3")
  if [ -z "$PAINEL_HASH" ]; then
    N_PAINEL_COMPLETO=$((N_PAINEL_COMPLETO + 1))
    log "Painel enviado (o primeiro desde o arranque${PAINEL_MOTIVO:+; $PAINEL_MOTIVO}): $_gresumo · $_gq."
  elif [ "$2" != "$PAINEL_HASH" ]; then
    N_PAINEL_MUDOU=$((N_PAINEL_MUDOU + 1))
    log "Painel enviado (mudou${PAINEL_MOTIVO:+; $PAINEL_MOTIVO}): $_gresumo · $_gq."
    jq -rn --slurpfile a "$PAINEL_ULTIMO" --slurpfile b "$1" "$(jq_painel_mudancas)" 2>/dev/null \
      | while IFS= read -r _gl; do log "   · $_gl"; done
  elif [ -n "$PAINEL_MOTIVO" ]; then
    N_PAINEL_COMPLETO=$((N_PAINEL_COMPLETO + 1))
    log "Painel completo enviado ($PAINEL_MOTIVO), sem mudanças: $_gresumo · $_gq."
  else
    N_PAINEL_COMPLETO=$((N_PAINEL_COMPLETO + 1))
    detalhe "Painel completo enviado (de $PAINEL_REFRESH em $PAINEL_REFRESH batimentos), sem mudanças: $_gresumo · $_gq."
  fi
}

# O resumo de um painel: quantos equipamentos (e quantos pedem atenção — os
# mesmos limites da ficha da casa na consola: pilha fraca abaixo de 20 %),
# automações, scripts, cenários e atualizações pendentes.
jq_painel_resumo() {
  cat <<'EOF'
def arr(f): (f | if type == "array" then map(objects) else [] end);
def pl(n; s; p): "\(n) \(if n == 1 then s else p end)";
arr(.disp) as $d
| [ ($d | map(select(.e == "off")) | length | select(. > 0) | "\(.) sem ligação"),
    ($d | map(select(.e == "parcial")) | length | select(. > 0) | "\(.) com entidades indisponíveis"),
    ($d | map(select((.bat | numbers) < 20)) | length | select(. > 0) | "\(.) com pilha fraca"),
    ($d | map(select(.fwn != null)) | length | select(. > 0) | "\(.) com firmware novo"),
    ($d | map(select(.rr == true)) | length | select(. > 0) | "\(.) a pedir reinício"),
    ($d | map(select(.sa == true)) | length | select(. > 0) | "\(.) em sobreaquecimento") ] as $x
| pl($d | length; "equipamento"; "equipamentos")
  + (if $x == [] then "" else " (" + ($x | join(", ")) + ")" end)
  + " · " + pl(arr(.auto) | length; "automação"; "automações")
  + ", " + pl(arr(.scripts) | length; "script"; "scripts")
  + ", " + pl(arr(.cenas) | length; "cenário"; "cenários")
  + (arr(.atualizacoes) | length | if . > 0 then " · " + pl(.; "atualização pendente"; "atualizações pendentes") else "" end)
| gsub("[[:cntrl:]]"; " ")
EOF
}

# O que mudou entre o último painel entregue ($a) e este ($b), uma mudança
# por linha, só nos campos que contam (os mesmos do hash: nada de CPU,
# memória, sinal, temperaturas, tempo a funcionar, nem da última vez que as
# automações correram). Os equipamentos reconhecem-se por nome, divisão,
# rede e modelo; as atualizações, automações, scripts e cenários pelo nome.
# Até 12 linhas, e quantas ficaram de fora.
jq_painel_mudancas() {
  cat <<'EOF'
def arr(f): (f | if type == "array" then map(objects) else [] end);
def obj(f): (f | if type == "object" then . else {} end);
def v(x): if x == null then "—" elif x == true then "sim" elif x == false then "não" else (x | tostring) end;
def quando(x): if (x | type) == "string" and (x | length) >= 16 then x[8:10] + "/" + x[5:7] + " " + x[11:16] else v(x) end;
def estado(d): if d.e == "off" then "sem ligação" + (if d.desde then " desde \(d.desde)" else "" end)
  elif d.e == "parcial" then "parcial (\(d.un) de \(d.tot) indisponíveis)"
  elif d.e == "ok" then "ligado" else v(d.e) end;
def rotulo: (.n // "?" | tostring) + (if (.a // "") != "" then " (\(.a))" else "" end);
def chave: "\(.n)|\(.a)|\(.r)|\(.m)";
def porchave(l; k): reduce l[] as $i ({}; .[$i | k] = $i);
def est(t; e):
  if e == "unavailable" then "indisponível"
  elif t == "a" then (if e == "on" then "ligada" elif e == "off" then "desligada" else v(e) end)
  elif t == "s" then (if e == "on" then "a correr" elif e == "off" then "parado" else v(e) end)
  else (if e == "ok" then "disponível" else v(e) end) end;
def grupo(nome; novo; apagado; t; a; b):
  porchave(arr(a); .n | tostring) as $x | porchave(arr(b); .n | tostring) as $y
  | [ $x | keys[] | select($y[.] == null) | "\(nome) \(apagado): \(.)" ]
  + [ $y | keys[] | select($x[.] == null) | "\(nome) \(novo): \(.) (\(est(t; $y[.].e)))" ]
  + [ $y | keys[] | select($x[.] != null) | . as $n | $x[$n] as $p | $y[$n] as $q
      | [ (select($p.e != $q.e) | "\(est(t; $p.e)) → \(est(t; $q.e))"),
          (select($p.modo != $q.modo) | "modo \(v($p.modo)) → \(v($q.modo))") ]
      | select(length > 0) | "\(nome) \($n): \(join("; "))" ];
$a[0] as $A | $b[0] as $B
| obj($A.sistema) as $sa | obj($B.sistema) as $sb
| obj($A.backup) as $ka | obj($B.backup) as $kb
| porchave(arr($A.disp); chave) as $da | porchave(arr($B.disp); chave) as $db
| porchave(arr($A.atualizacoes); .n | tostring) as $ua | porchave(arr($B.atualizacoes); .n | tostring) as $ub
| ( [ (["ha", "HA"], ["os", "SO"], ["sup", "Supervisor"]) as [$k, $nome]
      | select($sa[$k] != $sb[$k]) | "\($nome): \(v($sa[$k])) → \(v($sb[$k]))" ]
  + [ (select($sa.alimentacao != $sb.alimentacao) | "Alimentação do Pi: \(v($sa.alimentacao)) → \(v($sb.alimentacao))"),
      (select($sa.disco_livre_gb != $sb.disco_livre_gb) | "Disco livre: \(v($sa.disco_livre_gb)) → \(v($sb.disco_livre_gb)) GB"),
      (select($sa.disco_pct != $sb.disco_pct) | "Disco usado: \(v($sa.disco_pct)) → \(v($sb.disco_pct)) %"),
      (if $ka.ultimo_ok != $kb.ultimo_ok then "Cópia do HA concluída: \(quando($kb.ultimo_ok))"
       elif $ka.ultima_tentativa != $kb.ultima_tentativa then "Cópia do HA tentada às \(quando($kb.ultima_tentativa)) (a última bem-sucedida continua a de \(quando($kb.ultimo_ok)))"
       else empty end) ]
  + [ $da | keys[] | select($db[.] == null) | "Equipamento retirado: \($da[.] | rotulo)" ]
  + [ $db | keys[] | select($da[.] == null) | "Equipamento novo: \($db[.] | rotulo) — \(estado($db[.]))" ]
  + [ $db | keys[] | select($da[.] != null) | $da[.] as $x | $db[.] as $y
      | [ (select($x.e != $y.e or $x.un != $y.un or $x.tot != $y.tot or $x.desde != $y.desde) | "\(estado($x)) → \(estado($y))"),
          (select($x.bat != $y.bat) | "pilha \(v($x.bat)) → \(v($y.bat)) %"),
          (select($x.fw != $y.fw) | "firmware \(v($x.fw)) → \(v($y.fw))"),
          (select($x.fwn != $y.fwn) | if $y.fwn != null then "firmware novo disponível: \($y.fwn)" else "já sem firmware novo pendente" end),
          (select($x.ue != $y.ue) | if $y.ue == true then "passou a ter atualizações pelo HA" else "deixou de ter atualizações pelo HA" end),
          (select($x.rr != $y.rr) | if $y.rr == true then "pede reinício" else "já não pede reinício" end),
          (select($x.sa != $y.sa) | if $y.sa == true then "em SOBREAQUECIMENTO" else "já sem sobreaquecimento" end),
          (select($x.cl != $y.cl) | "Shelly Cloud " + (if $y.cl == true then "ligado" elif $y.cl == false then "desligado" else "—" end)),
          (select($x.fil != $y.fil) | "filtro \(v($x.fil)) → \(v($y.fil))") ]
      | select(length > 0) | "\($y | rotulo): \(join("; "))" ]
  + [ $ub | keys[] | select($ua[.] == null) | $ub[.] as $y | "Atualização disponível: \($y.n) \(v($y.de)) → \(v($y.para))" ]
  + [ $ua | keys[] | select($ub[.] == null) | "Atualização já não pendente (instalada ou ignorada): \(.)" ]
  + [ $ub | keys[] | select($ua[.] != null) | $ua[.] as $x | $ub[.] as $y
      | select($x.de != $y.de or $x.para != $y.para) | "Atualização de \($y.n): agora \(v($y.de)) → \(v($y.para))" ]
  + grupo("Automação"; "nova"; "apagada"; "a"; $A.auto; $B.auto)
  + grupo("Script"; "novo"; "apagado"; "s"; $A.scripts; $B.scripts)
  + grupo("Cenário"; "novo"; "apagado"; "c"; $A.cenas; $B.cenas)
  ) as $linhas
| if $linhas == [] then "mudaram dados que este resumo não detalha"
  else ($linhas[0:12][]), (if ($linhas | length) > 12 then "… e mais \(($linhas | length) - 12)" else empty end) end
| gsub("[[:cntrl:]]"; " ")
EOF
}

# ── O batimento ───────────────────────────────────────────────────────────
# O estado da ligação à consola diz-se quando muda, e não a cada batimento:
# "Ligado" no primeiro que passa, "Sem ligação (porquê)" no primeiro que
# falha (e outra vez se o porquê mudar), "reposta ao fim de …" quando volta.
# O resumo de hora a hora diz quantos passaram.
ligacao_ok() {
  N_BAT_OK=$((N_BAT_OK + 1))
  if [ "$BAT_FALHAS" -gt 0 ]; then
    _lp=$(plural "$BAT_FALHAS" "batimento falhado" "batimentos falhados")
    _lt=$(tempo $(($(date +%s) - FALHA_DESDE)))
    if [ -n "$LIGADO" ]; then
      log "Ligação à consola reposta ao fim de $_lt ($_lp)."
    else
      log "Ligado à consola ao fim de $_lt ($_lp): batimento aceite em $(duracao "$(campo_w 2)")."
    fi
  elif [ -z "$LIGADO" ]; then
    log "Ligado à consola: batimento aceite em $(duracao "$(campo_w 2)")."
  fi
  LIGADO=1
  BAT_FALHAS=0
  LIGACAO_ERRO=""
}

ligacao_falhou() {
  N_BAT_FALHA=$((N_BAT_FALHA + 1))
  BAT_FALHAS=$((BAT_FALHAS + 1))
  [ "$BAT_FALHAS" -gt 1 ] || FALHA_DESDE=$(date +%s)
  # O mesmo motivo é o mesmo código HTTP e o mesmo erro do curl (a mensagem
  # do curl traz milissegundos, muda sempre).
  _lk="$1/$(campo_w 5)"
  [ "$_lk" != "$LIGACAO_ERRO" ] || return 0
  _lm=$(motivo "$1")
  case $1 in
    403) _ld=" O relay não aceita o segredo desta casa: foi revogado ou substituído na consola (vê a ficha da casa)." ;;
    429) _ld=" A consola está a travar pedidos desta casa." ;;
    5??) _ld=" O problema é do lado da consola, não da casa." ;;
    *) _ld="" ;;
  esac
  if [ "$BAT_FALHAS" = 1 ]; then
    log "Sem ligação à consola ($_lm) — tenta a cada batimento.$_ld"
  else
    log "Continua sem ligação à consola, agora por outro motivo ($_lm).$_ld"
  fi
  LIGACAO_ERRO=$_lk
}

# Uma linha de hora a hora com o que se passou: batimentos aceites, painéis
# e inventários enviados, comandos, cópias e entregas falhadas. Serve também
# de sinal de vida no registo de uma casa onde não acontece nada.
resumo() {
  [ -n "$SECRET" ] || return 0
  if [ $((RESUMO_TICKS * TICK_SECONDS)) = 3600 ]; then
    _rq="Na última hora"
  else
    _rq="Nos últimos $RESUMO_TICKS batimentos"
  fi
  _rp=$((N_PAINEL_MUDOU + N_PAINEL_COMPLETO))
  _rf=""
  [ "$N_FALHAS" = 0 ] || _rf=" · $(plural "$N_FALHAS" "entrega falhada" "entregas falhadas")"
  log "$_rq: $N_BAT_OK de $((N_BAT_OK + N_BAT_FALHA)) batimentos aceites · painel enviado ${_rp}× ($N_PAINEL_MUDOU com mudanças) · $(plural "$N_INV" inventário inventários) · $(plural "$N_CMD" comando comandos) · $(plural "$N_COPIAS" "cópia entregue" "cópias entregues")$_rf."
  N_BAT_OK=0
  N_BAT_FALHA=0
  N_PAINEL_MUDOU=0
  N_PAINEL_COMPLETO=0
  N_INV=0
  N_CMD=0
  N_COPIAS=0
  N_FALHAS=0
}

batimento() {
  # A versão vem do Supervisor a cada batimento — é ele que sabe também
  # qual é a mais recente disponível, e é isso que acende o "→ nova" na
  # consola. Se o Supervisor não responder, bate-se na mesma sem versão:
  # o relay guarda a última conhecida e o sinal de vida continua.
  # Que o Supervisor deixou de responder (e quando volta) diz-se uma vez.
  VER=""
  LATEST=""
  _bsh=$(sup /core/info)
  _binfo=""
  case $_bsh in
    2??) _binfo=$(jq -ce '.data | objects' "$CORPO" 2>/dev/null) ;;
  esac
  if [ -n "$_binfo" ]; then
    VER=$(printf '%s' "$_binfo" | jq -r '.version // empty' 2>/dev/null)
    LATEST=$(printf '%s' "$_binfo" | jq -r '.version_latest // empty' 2>/dev/null)
    if [ -n "$SUP_ERRO" ]; then
      log "O Supervisor voltou a responder (HA ${VER:-?})."
      SUP_ERRO=""
    fi
  else
    [ -n "$SUP_ERRO" ] || log "O Supervisor não deu a versão do HA ($(motivo "$_bsh")) — o batimento vai sem ela, e o resto que depende dele espera."
    SUP_ERRO=1
  fi
  # O "agent" diz ao relay que este agente executa comandos da fila; sem
  # ele, o relay responde como aos agentes 0.2 (só o recado antigo).
  _bcorpo=$(jq -nc --arg version "$VER" --arg latest "$LATEST" --arg agent "$AGENT_VERSION" \
    '{version: $version, latest: $latest, agent: $agent}')
  _bh=$(relay "/agent/$UUID/heartbeat" -m 15 -X POST -H "content-type: application/json" -d "$_bcorpo")
  case $_bh in
    2??) ligacao_ok ;;
    *)
      ligacao_falhou "$_bh"
      return 1
      ;;
  esac
  CMD=$(jq -r '.command // empty' "$CORPO" 2>/dev/null)
  # Os comandos novos copiam-se já para um ficheiro à parte: a resposta a
  # um deles ("outro comando em curso") reutiliza o $CORPO. (`true` e não
  # `:`, como no pedir: aqui um `:` que não abrisse o ficheiro matava o
  # agente.)
  jq -c '.commands[]? | objects' "$CORPO" > "$NOVOS" 2>/dev/null || true > "$NOVOS"

  # Os recados executam em background: o update pode demorar minutos e o
  # batimento não pode parar — é ele que diz à consola que a casa está
  # viva enquanto o trabalho decorre.
  case "$CMD" in
    restart)
      log "Reinício do Home Assistant pedido pela consola."
      curl -s -m 300 -X POST -H "Authorization: Bearer $SUPERVISOR_TOKEN" "$SUP/core/restart" >/dev/null &
      ;;
    update)
      log "Atualização do Home Assistant pedida pela consola."
      curl -s -m 1800 -X POST -H "Authorization: Bearer $SUPERVISOR_TOKEN" "$SUP/core/update" >/dev/null &
      ;;
  esac

  # A lista lê-se pelo descritor 3, para nada dentro do ciclo lhe comer
  # linhas pelo stdin.
  while IFS= read -r _bc <&3; do
    receber "$_bc"
  done 3< "$NOVOS"
  return 0
}

# ── Os avisos da casa (0.7.0) ─────────────────────────────────────────────
# O que tem de chegar ao telemóvel mesmo com a app fechada. Sempre: fumo,
# gás, monóxido de carbono, fuga de água (binary_sensor ligado com essa
# device_class) e um alarme disparado (alarm_control_panel "triggered").
# Só com a casa vazia (há pessoas no HA e nenhuma está "home"): uma porta ou
# janela aberta e uma fechadura destrancada — é o "saíram todos e a janela
# da sala ficou aberta". Estas só contam numa divisão: as portas e janelas
# do carro (a integração do carro também as dá, sem divisão) não são da
# casa, e com toda a gente fora o carro vai com eles. O que está escondido
# no HA não conta, como no sininho da app. Baterias, aparelhos sem ligação e cópias não: são
# do sininho da app, não de acordar ninguém.
#
# No alarme (0.7.1) vai também o sensor que o disparou: o Alarmo põe-no em
# open_sensors ({entity_id: "open"}) quando dispara; vai o nome e a divisão
# do primeiro em `s` e `sa`, vazios quando não há (outro alarme que não o
# Alarmo). O nome do painel («Alarmo») não diz nada a quem recebe o push.
#
# O molde devolve os avisos ativos agora; o agente compara com os da passagem
# anterior e só manda os que apareceram. O texto não sai daqui: vai o tipo,
# o nome e a divisão, e a frase faz-se no relay (src/avisos.ts no
# domnex-relay), para se poder corrigir sem atualizar todas as casas.
molde_avisos() {
  cat <<'EOF'
{%- set ns = namespace(a=[]) -%}
{%- set perigos = ['smoke', 'gas', 'carbon_monoxide', 'moisture'] -%}
{%- set aberturas = ['door', 'window', 'garage_door', 'opening'] -%}
{%- set pessoas = states.person | list -%}
{%- set vazia = (pessoas | count > 0) and (pessoas | selectattr('state', 'eq', 'home') | list | count == 0) -%}
{%- for s in states.binary_sensor | selectattr('state', 'eq', 'on') if not is_hidden_entity(s.entity_id) -%}
{%- set dc = s.attributes.device_class | default('', true) -%}
{%- set divisao = area_name(s.entity_id) or '' -%}
{%- if dc in perigos or (vazia and dc in aberturas and divisao) -%}
{%- set ns.a = ns.a + [{'k': s.entity_id, 'c': dc if dc in perigos else 'open', 'n': s.name, 'a': divisao}] -%}
{%- endif -%}
{%- endfor -%}
{%- for s in states.alarm_control_panel | selectattr('state', 'eq', 'triggered') if not is_hidden_entity(s.entity_id) -%}
{%- set os = s.attributes.open_sensors if s.attributes.open_sensors is mapping else {} -%}
{%- set e = (os | list | first) if os else '' -%}
{%- set ns.a = ns.a + [{'k': s.entity_id, 'c': 'alarm', 'n': s.name, 'a': area_name(s.entity_id) or '', 's': (state_attr(e, 'friendly_name') or '') if e else '', 'sa': (area_name(e) or '') if e else ''}] -%}
{%- endfor -%}
{%- if vazia -%}
{%- for s in states.lock | selectattr('state', 'in', ['unlocked', 'open']) if not is_hidden_entity(s.entity_id) and area_name(s.entity_id) -%}
{%- set ns.a = ns.a + [{'k': s.entity_id, 'c': 'unlocked', 'n': s.name, 'a': area_name(s.entity_id)}] -%}
{%- endfor -%}
{%- endif -%}
{{ {'v': 1, 'avisos': ns.a} | to_json }}
EOF
}

# Uma passagem. O estado fica em $DATA/avisos.json — { ativos: [chaves],
# enviados: { chave: epoch } } —, para um reinício do agente (uma
# atualização) não repetir o que já se mandou. Um aviso novo é um que não
# estava ativo na passagem anterior e que não se mandou há menos de
# AVISOS_REPETIR segundos (uma porta que abre e fecha não manda 30 pushes).
# Se a entrega falha (sem rede, relay em baixo), esses avisos não entram nos
# ativos e voltam a tentar-se na passagem seguinte.
vigiar_avisos() {
  _va=$(mktemp -d)
  molde_avisos | jq -Rsc '{template: .}' > "$_va/molde"
  _vh=$(sup /core/api/template -m 8 -X POST -H "content-type: application/json" --data-binary "@$_va/molde")
  case $_vh in
    2??) ;;
    *)
      # O Core em baixo (a reiniciar) é do batimento dizer; aqui só se espera.
      rm -rf "$_va"
      return 1
      ;;
  esac
  if ! jq -ce 'objects | select(.v == 1) | .avisos | arrays' "$CORPO" > "$_va/agora" 2>/dev/null; then
    rm -rf "$_va"
    return 1
  fi
  _vt=$(date +%s)
  jq -ce 'objects' "$DATA/avisos.json" > "$_va/antes" 2>/dev/null || echo '{}' > "$_va/antes"
  jq -c --argjson t "$_vt" --argjson r "$AVISOS_REPETIR" --slurpfile antes "$_va/antes" '
    ($antes[0].ativos // []) as $at | ($antes[0].enviados // {}) as $env
    | map(select((.k as $k | $at | index($k)) == null)
          | select(($t - ($env[.k] // 0)) >= $r))
  ' "$_va/agora" > "$_va/novos"

  _vfalhou=""
  if [ "$(jq 'length' "$_va/novos")" -gt 0 ]; then
    jq -c --arg agent "$AGENT_VERSION" '{agent: $agent, avisos: .}' "$_va/novos" > "$_va/corpo"
    _vr=$(relay "/agent/$UUID/avisos" -m 20 -X POST -H "content-type: application/json" --data-binary "@$_va/corpo")
    _vlista=$(jq -r 'map(.n + " (" + .c + ")") | join(", ")' "$_va/novos" | tr -d '\r\n' | head -c 300)
    case $_vr in
      2??)
        _vs=$(jq -r '.push.sent // 0' "$CORPO" 2>/dev/null)
        log "Aviso da casa enviado a $(plural "${_vs:-0}" telemóvel telemóveis): $_vlista."
        AVISOS_PLANO=""
        ;;
      402)
        [ -n "$AVISOS_PLANO" ] || log "Aviso da casa por enviar: esta casa não tem o Plus ativo ($_vlista)."
        AVISOS_PLANO=1
        ;;
      400)
        # Um relay anterior à rota dos avisos. Não se insiste no mesmo aviso.
        log "A consola não aceitou o aviso ($(motivo "$_vr")): $_vlista."
        ;;
      *)
        log "O aviso da casa não chegou à consola ($(motivo "$_vr")) — tenta daqui a ${AVISOS_SECONDS} s: $_vlista."
        _vfalhou=1
        ;;
    esac
  fi

  # Os ativos são os de agora, menos os que falharam (para voltarem a ser
  # novos); os enviados ganham os novos que passaram e perdem os que já não
  # contam para a repetição.
  if [ -n "$_vfalhou" ]; then
    echo '[]' > "$_va/feitos"
  else
    cp "$_va/novos" "$_va/feitos"
  fi
  jq -c --argjson t "$_vt" --argjson r "$AVISOS_REPETIR" \
    --slurpfile antes "$_va/antes" --slurpfile novos "$_va/novos" --slurpfile feitos "$_va/feitos" '
    ($novos[0] | map(.k)) as $nk | ($feitos[0] | map(.k)) as $fk
    | { ativos: (map(.k) | map(select(. as $k | ($nk | index($k)) == null or ($fk | index($k)) != null))),
        enviados: ((($antes[0].enviados // {}) | with_entries(select(($t - .value) < $r)))
                   + ($fk | map({key: ., value: $t}) | from_entries)) }
  ' "$_va/agora" > "$_va/estado" 2>/dev/null && { mv -f "$_va/estado" "$DATA/avisos.json"; } 2>/dev/null
  rm -rf "$_va"
  return 0
}

# O ciclo dos avisos, num processo à parte: o batimento dorme 60 s e pode
# ficar preso minutos numa cópia a subir, e um alarme de fumo não espera.
# Tem o seu próprio $CORPO (ver pedir). Arranca do ciclo principal quando
# há segredo, e volta a arrancar se morrer.
vigia() {
  CORPO=$(mktemp)
  AVISOS_PLANO=""
  while :; do
    vigiar_avisos
    sleep "$AVISOS_SECONDS"
  done
}

# ── Arranque ──────────────────────────────────────────────────────────────
exec 4>&1
log "Domnex Agente $AGENT_VERSION a arrancar."
CORPO=$(mktemp)
NOVOS=$(mktemp)
PAINEL_ULTIMO=$(mktemp)

# As opções do add-on chegam sempre em /data/options.json — era daí que o
# bashio as lia. Lê-se com jq, que já é preciso para o resto, e assim o
# agente não depende de o bashio existir na imagem-base (não existe).
ler_segredo
CODIGO_INST=$(jq -r '.code // empty' "$DATA/options.json" 2>/dev/null)
UUID=$(jq -r '.data.uuid // empty' "$CONF/.storage/core.uuid" 2>/dev/null)
DETALHE=$(jq -r '.log_level // empty' "$DATA/options.json" 2>/dev/null)
[ "$DETALHE" = detalhado ] || DETALHE=normal

# O que o agente vai fazer, para quem lê o registo saber o que esperar: a
# que consola fala, que casa é (o uuid é o da ficha /admin/casa/<uuid>), de
# onde veio o segredo (nunca o segredo), o nível do registo e os ritmos.
log "Consola: $RELAY · casa ${UUID:-?}."
if [ -n "$SECRET" ]; then
  log "Segredo: $SEGREDO_ORIGEM."
elif [ -n "$CODIGO_INST" ]; then
  log "Sem segredo: a registar a casa na consola com o código de instalação."
else
  log "Sem segredo nem código de instalação — gera um código na consola (Frota → Nova casa) e escreve-o na configuração."
fi
if [ -z "$UUID" ]; then
  log "Não consegui ler o uuid da casa em $CONF/.storage/core.uuid."
fi
if [ "$DETALHE" = detalhado ]; then
  log "Registo detalhado: além do normal, uma linha por pedido à consola, ao Supervisor e ao cofre, e cada avaliação do painel."
else
  log "Registo normal: uma linha por envio, comando, mudança na ligação e problema, e um resumo de hora a hora. Para ver cada pedido, muda a opção Registo para detalhado."
fi
log "Ritmo: avisos da casa a cada ${AVISOS_SECONDS} s; batimento a cada ${TICK_SECONDS} s; painel avaliado a cada $(plural "$PAINEL_TICKS" batimento batimentos) e enviado quando muda (completo a cada $PAINEL_REFRESH); inventário a cada 60; cópias a cada $CARTEIRO_TICKS."

# Havia um comando em curso quando o agente parou. Se o resultado dele já
# está gravado, acabou: só falta entregá-lo, e o command.json apaga-se já,
# antes de o ciclo arrancar — feito na retoma, em background, o ciclo podia
# entregar e apagar o result.json antes de a retoma o ver, e a retoma
# refazia o comando (com outro resultado por cima).
TRABALHO=""
if [ -f "$DATA/command.json" ]; then
  _aid=$(jq -r '.id // empty' "$DATA/command.json" 2>/dev/null)
  if [ -n "$_aid" ] && [ "$(jq -r '.id // empty' "$DATA/result.json" 2>/dev/null)" = "$_aid" ]; then
    rm -f "$DATA/command.json"
  else
    retomar &
    TRABALHO=$!
  fi
fi

TICK=0
INV_AT=0
CORE_FALHAS=0
REGISTO_PARADO=""
REGISTO_ERRO=""
REGISTO_INCERTO=""
RESULTADO_ERRO=""
INV_ERRO=""
PAINEL_AT=0
PAINEL_HASH=""
PAINEL_COMPLETO=0
PAINEL_ERRO=""
# Para o registo: o estado das ligações, o porquê do próximo inventário e
# painel, e as contagens do resumo de hora a hora.
LIGADO=""
BAT_FALHAS=0
FALHA_DESDE=0
LIGACAO_ERRO=""
SUP_ERRO=""
CORE_EM_BAIXO=""
INV_MOTIVO="ao arrancar"
PAINEL_MOTIVO=""
N_BAT_OK=0
N_BAT_FALHA=0
N_PAINEL_MUDOU=0
N_PAINEL_COMPLETO=0
N_INV=0
N_CMD=0
N_COPIAS=0
N_FALHAS=0
VIGIA=""
while true; do
  # Os avisos da casa: o processo à parte arranca quando há segredo e uuid
  # (numa casa nova, logo a seguir ao registo) e volta se tiver morrido.
  if [ -n "$SECRET" ] && [ -n "$UUID" ] && { [ -z "$VIGIA" ] || ! kill -0 "$VIGIA" 2>/dev/null; }; then
    vigia &
    VIGIA=$!
  fi
  if [ -z "$SECRET" ] && [ -n "$CODIGO_INST" ] && [ -n "$UUID" ] && [ -z "$REGISTO_PARADO" ]; then
    registar
  fi

  if [ -n "$SECRET" ]; then
    # O resultado pendente vai antes do batimento: o relay só entrega o
    # comando seguinte depois de registar este.
    entregar_resultado

    # O batimento, e a seguir o inventário: ao arrancar (INV_AT começa em
    # 0), de 60 em 60 batimentos, e depois de cada comando
    # (entregar_resultado põe-no para já). Não depois de um batimento que
    # falhou (relay em baixo, sem internet): a entrega falhava na mesma, e
    # recolhê-lo custa ao Pi uma dúzia de pedidos ao Supervisor e um molde
    # no Core — de minuto a minuto, numa falha de horas. Fica para o
    # primeiro batimento que passe.
    # O painel vem a seguir, com a mesma regra: só depois de um batimento
    # que passou.
    if batimento; then
      if [ "$TICK" -ge "$INV_AT" ]; then
        enviar_inventario
        case $? in
          0 | 3) INV_AT=$((TICK + 60)); INV_MOTIVO="de hora a hora" ;;
          1) INV_AT=$((TICK + 1)) ;;
          2) INV_AT=$((TICK + 5)) ;;
        esac
      fi
      if [ "$TICK" -ge "$PAINEL_AT" ]; then
        enviar_painel
        case $? in
          0) PAINEL_AT=$((TICK + PAINEL_TICKS)) ;;
          1) PAINEL_AT=$((TICK + 1)) ;;
          2) PAINEL_AT=$((TICK + 5)) ;;
          3) PAINEL_AT=$((TICK + PAINEL_REFRESH)) ;;
        esac
      fi
    fi
  fi

  # ── O carteiro das cópias, a cada $CARTEIRO_TICKS batimentos (10 min) ───
  if [ $((TICK % CARTEIRO_TICKS)) -eq 0 ]; then
    # Só as cópias automáticas da casa ("Automatic backup …"). Os outros tar
    # em /backup são parciais que o HA faz antes de atualizar add-ons — não
    # são a casa. Até à 0.3.0, sem automática nenhuma, entregava-se o tar
    # mais recente que houvesse; a 29 set 2026 outro add-on (Google Drive
    # Backup) tirou as automáticas do /backup e uma parcial de 20 KB ficou no
    # cofre no lugar da cópia do dia — a chave lá é uma por dia. Sem
    # automática, não se entrega nada. O "A" grande é o nome do HA antes da
    # 2026.8 (Automatic_backup_2026.7.3_…); da 2026.8 em diante vem em slug.
    FILE=$(ls -t "$BACKUP_DIR"/[Aa]utomatic_backup_*.tar 2>/dev/null | head -n 1)
    MTIME=""
    [ -n "$FILE" ] && MTIME=$(date -r "$FILE" +%s 2>/dev/null)
    case $MTIME in
      '' | *[!0-9]*) FILE="" ;;
    esac
    if [ -z "$FILE" ]; then
      [ -n "$SEM_AUTOMATICA" ] || log "Nenhuma cópia automática em /backup — nada para entregar ao cofre (as cópias parciais dos add-ons não vão)."
      SEM_AUTOMATICA=1
    else
      SEM_AUTOMATICA=""
    fi
    if [ -n "$FILE" ] && [ -n "$SECRET" ]; then
      # A marca é nome+mtime: só se entrega cada cópia uma vez, seja qual for
      # a hora a que o HA a fizer. E só uma mais nova do que a última
      # entregue: se a automática mais recente desaparecer do /backup, a que
      # fica à frente é mais antiga, e entregá-la punha uma cópia velha por
      # cima da de hoje no cofre.
      MARK="$FILE $MTIME"
      ULTIMA=$(cat "$STATE" 2>/dev/null)
      ULTIMA_T=${ULTIMA##* }
      case $ULTIMA_T in
        '' | *[!0-9]*) ULTIMA_T=0 ;;
      esac
      # A marca só serve de medida se for de uma automática (a 0.3.0 pode ter
      # entregue uma parcial, até mais nova do que a automática do dia) e se
      # não vier do futuro (uma cópia feita com o relógio adiantado travava
      # todas as seguintes até o relógio lá chegar).
      case ${ULTIMA% *} in
        */[Aa]utomatic_backup_*.tar) ;;
        *) ULTIMA_T=0 ;;
      esac
      AGORA=$(date +%s)
      [ "$ULTIMA_T" -le "$AGORA" ] || ULTIMA_T=0
      IDADE=$((AGORA - MTIME))
      if [ "$MARK" != "$ULTIMA" ] && [ "$MTIME" -le "$ULTIMA_T" ]; then
        [ "$VELHA_DITA" = "$MARK" ] || log "A cópia automática em /backup ($(basename "$FILE")) não é mais nova do que a última entregue — não se entrega."
        VELHA_DITA=$MARK
      elif [ "$MARK" != "$ULTIMA" ] && [ "$IDADE" -ge 0 ] && [ "$IDADE" -lt 300 ]; then
        # Mexida há menos de 5 minutos: o Supervisor escreve o tar no sítio
        # final, e pode ainda ir a meio. Fica para a passagem seguinte.
        :
      elif [ "$MARK" != "$ULTIMA" ]; then
        # Uma casa real passa dos 100 MB que o worker aceita, por isso a
        # entrega é direta ao cofre: pede-se um URL assinado ao relay, faz-se
        # o PUT ao R2, e confirma-se no fim para a entrega ficar registada.
        # Uma cópia grande leva minutos a subir: diz-se quando começa.
        NOME_COPIA=$(basename "$FILE")
        BYTES_COPIA=$(stat -c %s "$FILE" 2>/dev/null)
        log "A entregar ao cofre a cópia nova: $NOME_COPIA ($(tamanho "$BYTES_COPIA"))…"
        CODE=$(relay "/backup/$UUID/url" -X POST)
        URL=""
        KEY=""
        case $CODE in
          2??)
            URL=$(jq -r '.url // empty' "$CORPO" 2>/dev/null)
            KEY=$(jq -r '.key // empty' "$CORPO" 2>/dev/null)
            ;;
        esac
        if [ -z "$URL" ]; then
          log "O relay não deu URL de entrega ($(motivo "$CODE")) — tenta na próxima passagem."
          N_FALHAS=$((N_FALHAS + 1))
        else
          INICIO_COPIA=$(date +%s)
          ETAPA="no envio ao cofre"
          CODE=$(pedir -T "$FILE" "$URL")
          if [ "$CODE" = "200" ]; then
            ETAPA="na confirmação ao relay"
            CODE=$(relay "/backup/$UUID/done" -X POST -H "content-type: application/json" \
              -d "{\"key\":\"$KEY\"}")
          fi
          if [ "$CODE" = "200" ]; then
            echo "$MARK" > "$STATE"
            N_COPIAS=$((N_COPIAS + 1))
            log "Cópia entregue: $NOME_COPIA ($(tamanho "$BYTES_COPIA") em $(tempo $(($(date +%s) - INICIO_COPIA))))."
          else
            log "A entrega falhou $ETAPA ($(motivo "$CODE")) — tenta na próxima passagem."
            N_FALHAS=$((N_FALHAS + 1))
          fi
        fi
      fi
    fi
  fi

  TICK=$((TICK + 1))
  [ $((TICK % RESUMO_TICKS)) -ne 0 ] || resumo
  sleep "$TICK_SECONDS"
done
