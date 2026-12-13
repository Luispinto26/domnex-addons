// Os cenários do Domnex Agente 0.3.1 (os 14 da secção G do plano da fase 1,
// os extra e os do carteiro da 0.3.1), corridos na imagem real do add-on,
// com Docker, contra um Supervisor + Core falso e um relay falso (os dois
// neste processo).
//
//   node test/cenarios.js              constrói a imagem e corre todos
//   node test/cenarios.js 6 8 10       só estes
//   node test/cenarios.js --sem-build  usa a imagem já construída
//   IMAGEM=… node test/cenarios.js --sem-build   outra imagem (uma versão antiga, para comparar)
//
// Cada cenário arranca um contentor novo da imagem com `sh /run.sh`, as
// DOMNEX_* a apontar para host.docker.internal e o batimento a 1 s, e uma
// pasta temporária montada em /data, /homeassistant e /backup. No fim diz
// PASSOU/FALHOU e as evidências (linhas do registo, pedidos gravados).

"use strict";

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { isDeepStrictEqual } = require("util");
const { criarSupervisor, TOKEN, painelExemplo } = require("./supervisor-falso");
const { criarRelay, UUID, SEGREDO } = require("./relay-falso");

const RAIZ = path.resolve(__dirname, "..");
const PASTA_ADDON = path.join(RAIZ, "domnex-agente");
// A versão do agente, como está no config.yaml (e no AGENT_VERSION do run.sh).
const VERSAO = /^version:\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(PASTA_ADDON, "config.yaml"), "utf8"))[1];
const IMAGEM = process.env.IMAGEM || "domnex-agente:" + VERSAO + "-teste";
const BASE = process.env.BUILD_FROM || "ghcr.io/home-assistant/amd64-base:latest";
const HOST = process.env.HOST_DOCKER || "host.docker.internal";
const CODIGO = "INST-ABCD-EFGH";
// Os contentores e as portas são desta corrida: duas corridas ao mesmo
// tempo não se apagam os contentores uma à outra nem disputam as portas
// (por omissão o sistema escolhe portas livres).
const PREFIXO = `domnex-agente-teste-${process.pid}-`;
let PORTA_RELAY = Number(process.env.PORTA_RELAY || 0);
let PORTA_SUP = Number(process.env.PORTA_SUP || 0);

const sup = criarSupervisor();
const relay = criarRelay();

// ---------------------------------------------------------------------------
// Utilitários
// ---------------------------------------------------------------------------

function docker(args, input) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, input });
  return { codigo: r.status, stdout: r.stdout || "", stderr: r.stderr || "", saida: (r.stdout || "") + (r.stderr || "") };
}

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

async function esperar(cond, ms, passo = 200) {
  const fim = Date.now() + ms;
  for (;;) {
    const v = cond();
    if (v || Date.now() >= fim) return v;
    await dormir(passo);
  }
}

const chaves = (o) => Object.keys(o || {}).sort().join(",");
const json = (texto) => {
  try { return JSON.parse(texto); } catch { return undefined; }
};

const naoCaiu = (p) => !p.caiu;
const batimentos = () => relay.pedidos.filter((p) => p.caminho === `/agent/${UUID}/heartbeat` && naoCaiu(p));
const inventarios = () => relay.pedidos.filter((p) => p.caminho === `/agent/${UUID}/inventory` && naoCaiu(p));
const resultados = (id) => relay.pedidos.filter((p) => p.caminho === `/agent/${UUID}/commands/${id}` && naoCaiu(p));
const pedidosSup = (metodo, caminho) => sup.pedidos.filter((p) => p.metodo === metodo && p.caminho === caminho);
// Os moldes que o agente manda ao Core: o do inventário e, desde a 0.4.0, o
// do painel (reconhece-se pelo comentário do topo).
const ehMoldePainel = (p) => ((json(p.corpo) || {}).template || "").includes("Painel DOMNEX");
// E desde a 0.7.0 o dos avisos da casa, de 10 em 10 s, à parte do batimento.
const ehMoldeAvisos = (p) => ((json(p.corpo) || {}).template || "").includes("'avisos': ns.a");
const moldesInventario = () => pedidosSup("POST", "/core/api/template").filter((p) => !ehMoldePainel(p) && !ehMoldeAvisos(p));
const moldesAvisos = () => pedidosSup("POST", "/core/api/template").filter(ehMoldeAvisos);
const avisosEnviados = () => relay.pedidos.filter((p) => p.caminho === `/agent/${UUID}/avisos` && naoCaiu(p));
const moldesPainel = () => pedidosSup("POST", "/core/api/template").filter(ehMoldePainel);
const paineis = () => relay.pedidos.filter((p) => p.caminho === `/agent/${UUID}/painel` && naoCaiu(p));
// O número do batimento (0, 1, …) em que saiu um pedido ao relay.
const noBatimento = (p) => batimentos().filter((b) => b.t <= p.t).length - 1;
const addonFalso = (slug) => sup.estado.addons.find((a) => a.slug === slug);
const doCofre = () => relay.pedidos.filter((p) => p.caminho.startsWith(`/backup/${UUID}/`) || p.metodo === "PUT");

// O carteiro passa no batimento 0 e depois de 30 em 30 (com o batimento a
// 1 s, de 30 em 30 s), logo a seguir ao batimento: quando chega o batimento
// 30·n + 1, a passagem n já acabou. Conta os batimentos de todas as casas do
// cenário: só serve com uma casa a correr.
const depoisDaPassagem = (n) => esperar(() => batimentos().length >= 30 * n + 2, 30000 * (n + 1), 500);

// Uma cópia em /backup: o conteúdo, ou {corpo, mtime} (em segundos) para
// fixar a data — é pela mtime que o carteiro escolhe e compara.
function poCopia(pasta, nome, c) {
  const f = path.join(pasta, nome);
  fs.writeFileSync(f, c && c.corpo !== undefined ? c.corpo : c);
  if (c && c.mtime) fs.utimesSync(f, c.mtime, c.mtime);
}
const seg = (iso) => Math.floor(Date.parse(iso) / 1000);

let contador = 0;
const casas = [];

/** Uma casa: uma pasta temporária com as opções e o core.uuid, e um
 * contentor da imagem a correr o run.sh. Com `semInodes`, o /data é um
 * tmpfs sem lugar para ficheiros novos (um disco cheio): os ficheiros de
 * `dados` e as opções são copiados para lá ao arrancar, e o que lá está lê-se
 * dentro do contentor. */
function novaCasa({ secret = SEGREDO, code = "", opcoes = {}, backups = {}, dados = {}, semInodes = false, env = [] } = {}) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tmp, PREFIXO));
  const data = path.join(dir, "data");
  const conf = path.join(dir, "config");
  const backup = path.join(dir, "backup");
  fs.mkdirSync(path.join(conf, ".storage"), { recursive: true });
  fs.mkdirSync(data);
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(data, "options.json"), JSON.stringify({ secret, code, ...opcoes }));
  fs.writeFileSync(
    path.join(conf, ".storage", "core.uuid"),
    JSON.stringify({ version: 1, minor_version: 1, key: "core.uuid", data: { uuid: UUID } }),
  );
  for (const [nome, c] of Object.entries(backups)) poCopia(backup, nome, c);
  for (const [nome, conteudo] of Object.entries(dados)) fs.writeFileSync(path.join(data, nome), conteudo);

  const nome = `${PREFIXO}${++contador}`;
  // O tmpfs conta a raiz e cada ficheiro copiado: não sobra nenhum.
  const inodes = Object.keys(dados).length + 2;
  const r = docker([
    "run", "-d", "--init", "--name", nome,
    "-e", `DOMNEX_RELAY=http://${HOST}:${PORTA_RELAY}`,
    "-e", `DOMNEX_SUPERVISOR=http://${HOST}:${PORTA_SUP}`,
    "-e", "DOMNEX_TICK=1",
    "-e", "DOMNEX_CARTEIRO=30",
    "-e", `SUPERVISOR_TOKEN=${TOKEN}`,
    ...env.flatMap((e) => ["-e", e]),
    ...(semInodes
      ? ["--tmpfs", `/data:rw,size=1m,nr_inodes=${inodes}`, "-v", `${data}:/semente:ro`]
      : ["-v", `${data}:/data`]),
    "-v", `${conf}:/homeassistant:ro`,
    "-v", `${backup}:/backup:ro`,
    "--entrypoint", "sh", IMAGEM,
    ...(semInodes ? ["-c", "cp /semente/* /data/ && exec sh /run.sh"] : ["/run.sh"]),
  ]);
  if (r.codigo !== 0) throw new Error(`docker run falhou: ${r.saida}`);

  const casa = {
    nome,
    dir,
    registo: () => docker(["logs", nome]),
    linhas: () => docker(["logs", nome]).stdout.split("\n").filter(Boolean),
    ler: semInodes
      ? (f) => { const x = docker(["exec", nome, "cat", `/data/${f}`]); return x.codigo === 0 ? x.stdout : null; }
      : (f) => {
        try { return fs.readFileSync(path.join(data, f), "utf8"); } catch { return null; }
      },
    existe: semInodes
      ? (f) => docker(["exec", nome, "test", "-e", `/data/${f}`]).codigo === 0
      : (f) => fs.existsSync(path.join(data, f)),
    // O /backup está só de leitura no contentor: muda-se daqui, como outro add-on.
    poeCopias: (bs) => Object.entries(bs).forEach(([f, c]) => poCopia(backup, f, c)),
    tiraCopia: (f) => fs.rmSync(path.join(backup, f)),
    parar: () => docker(["stop", "-t", "2", nome]),
    arrancar: () => docker(["start", nome]),
    exec: (...cmd) => docker(["exec", nome, ...cmd]),
    remover: () => {
      docker(["rm", "-f", nome]);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  casas.push(casa);
  return casa;
}

function verificador() {
  const v = { falhas: [], evidencias: [] };
  v.ok = (cond, descricao) => {
    if (!cond) v.falhas.push(descricao);
    return !!cond;
  };
  v.ev = (texto) => v.evidencias.push(texto);
  // As linhas do registo que casam com um padrão, como evidência.
  v.linhas = (casa, re) => casa.linhas().filter((l) => re.test(l)).forEach((l) => v.ev(`registo: ${l}`));
  return v;
}

const rel = (t, t0) => `+${((t - t0) / 1000).toFixed(1)} s`;

// ---------------------------------------------------------------------------
// Os comandos usados nos cenários (o formato achatado que o relay entrega)
// ---------------------------------------------------------------------------

const UPDATE_MOSQUITTO = (id) => ({
  id, type: "update", entity_id: "update.mosquitto_broker_update", backup: true, to: "7.1.2",
  title: "Mosquitto broker", hassio_id: "core_mosquitto",
});

// ---------------------------------------------------------------------------
// As cópias dos cenários do carteiro (29 em diante), com os nomes que o HA
// lhes dá em /backup (o nome da cópia em slug, a data, um sufixo), a mtime
// e um tamanho diferente cada uma, para se saber pelo PUT qual foi entregue
// ---------------------------------------------------------------------------

const COPIAS = {
  // A parcial que o HA fez antes de atualizar o Cloudflared, e que a 0.3.0
  // entregou ao cofre na casa-piloto a 29 set 2026 (20 KB).
  parcialPiloto: { nome: "cloudflared_7_0_14_2026-09-14_11.33_25684919.tar", bytes: 20480, mtime: seg("2026-09-14T11:33:25Z") },
  // Outra parcial, feita depois da automática de hoje: o tar mais recente.
  parcialHoje: { nome: "mosquitto_broker_7_1_2_2026-09-29_11.33_99887766.tar", bytes: 10240, mtime: seg("2026-09-29T11:33:59Z") },
  auto28: { nome: "automatic_backup_2026_9_3_2026-09-28_03.00_11223344.tar", bytes: 3000, mtime: seg("2026-09-28T03:00:11Z") },
  auto29: { nome: "automatic_backup_2026_9_3_2026-09-29_03.00_44556677.tar", bytes: 4096, mtime: seg("2026-09-29T03:00:44Z") },
  auto30: { nome: "automatic_backup_2026_9_4_2026-09-30_03.00_22334455.tar", bytes: 5120, mtime: seg("2026-09-30T03:00:22Z") },
  // O nome antes do HA 2026.8: "A" grande e a versão com pontos.
  autoAntiga: { nome: "Automatic_backup_2026.7.3_2026-09-28_04.45_12345678.tar", bytes: 6144, mtime: seg("2026-09-28T03:45:12Z") },
  // Uma cópia entregue com o relógio da casa adiantado (já saiu de /backup).
  autoFutura: { nome: "automatic_backup_2027_3_1_2027-03-01_03.00_99999999.tar", bytes: 8192, mtime: seg("2027-03-01T03:00:00Z") },
  // A que o Supervisor está a escrever: a mtime dá-a o cenário.
  autoFresca: { nome: "automatic_backup_2026_9_4_2026-09-29_21.30_55667788.tar", bytes: 7168 },
};
// Para novaCasa({ backups }) e casa.poeCopias().
const emBackup = (...cs) => Object.fromEntries(cs.map((c) => [c.nome, { corpo: Buffer.alloc(c.bytes, 1), mtime: c.mtime }]));
// A marca que o carteiro grava em $DATA/last_uploaded (a mesma desde a 0.2).
const marca = (c) => `/backup/${c.nome} ${c.mtime}`;
// Qual das cópias é, pelo tamanho do PUT.
const qual = (bytes) => (Object.values(COPIAS).find((c) => c.bytes === bytes) || { nome: `${bytes} bytes` }).nome;

// ---------------------------------------------------------------------------
// Os cenários (1–14 os obrigatórios, 15–28 os extra, 29 em diante os do
// carteiro da 0.3.1)
// ---------------------------------------------------------------------------

const cenarios = [
  {
    n: 1,
    nome: "Sem segredo, com código → regista, grava $DATA/secret, bate com esse segredo",
    async correr(v) {
      const novo = crypto.randomBytes(32).toString("hex");
      relay.estado.registo = { status: 200, corpo: { secret: novo, id: UUID, note: "Casa de Teste" } };
      relay.estado.segredo = novo;
      const casa = novaCasa({ secret: "", code: CODIGO });
      v.segredosProibidos = [novo, CODIGO];

      const bat = await esperar(() => batimentos()[0], 20000);
      v.ok(bat && bat.segredo === novo, "o primeiro batimento leva o segredo que o registo devolveu");
      const regs = relay.pedidos.filter((p) => p.caminho === "/agent/register");
      v.ok(regs.length === 1, `um só pedido de registo (houve ${regs.length})`);
      v.ok(regs[0] && isDeepStrictEqual(json(regs[0].corpo), { code: CODIGO, uuid: UUID }), "o corpo do registo é {code, uuid}");
      v.ok(regs[0] && regs[0].tipo === "application/json", "o registo vai como application/json");
      v.ok((casa.ler("secret") || "").trim() === novo, "$DATA/secret tem o segredo devolvido");
      const perm = casa.exec("stat", "-c", "%a", "/data/secret").stdout.trim();
      v.ok(perm === "600", `$DATA/secret com permissões 600 (tem ${perm})`);
      v.ok(casa.linhas().some((l) => l.endsWith("Casa registada na consola (Casa de Teste).")), "linha de registo no log");
      v.ev(`registo pedido: ${regs[0] && regs[0].corpo}`);
      v.ev(`primeiro batimento: x-backup-secret = ${bat ? bat.segredo.slice(0, 8) + "…" : "—"} (o devolvido: ${novo.slice(0, 8)}…), corpo ${bat && bat.corpo}`);
      v.ev(`$DATA/secret: ${perm}, ${((casa.ler("secret") || "").trim() === novo) ? "igual ao devolvido" : "DIFERENTE"}`);

      // Reiniciado, o agente lê o segredo de /data e não volta a registar.
      casa.parar();
      const n = batimentos().length;
      casa.arrancar();
      await esperar(() => batimentos().length >= n + 3, 20000);
      const depois = batimentos().slice(n);
      v.ok(depois.length >= 3 && depois.every((p) => p.segredo === novo), "depois de reiniciar continua a bater com o segredo de /data");
      v.ok(relay.pedidos.filter((p) => p.caminho === "/agent/register").length === 1, "não volta a registar depois de reiniciar");
      v.ok(batimentos().every((p) => p.segredo === novo), "nenhum batimento sem segredo ou com outro segredo");
      v.ev(`depois de reiniciar: ${depois.length} batimentos com o segredo de /data, 0 registos novos`);
      v.linhas(casa, /registada|a registar|arrancar/);
    },
  },
  {
    n: 2,
    nome: "Registo com 409 → uma linha no log e nenhuma tentativa a seguir",
    async correr(v) {
      const msg = "Este código de instalação já foi usado. Gera outro na consola Domnex.";
      relay.estado.registo = { status: 409, corpo: { error: "code_used", errorMessage: msg } };
      const casa = novaCasa({ secret: "", code: CODIGO });
      v.segredosProibidos = [CODIGO];
      await dormir(8000);
      const regs = relay.pedidos.filter((p) => p.caminho === "/agent/register");
      v.ok(regs.length === 1, `um só pedido de registo em 8 s de batimentos de 1 s (houve ${regs.length})`);
      const vezes = casa.linhas().filter((l) => l.includes(msg)).length;
      v.ok(vezes === 1, `o errorMessage aparece uma vez no log (${vezes})`);
      v.ok(batimentos().length === 0, "sem segredo, não há batimentos");
      v.ok(!casa.existe("secret"), "não há $DATA/secret");
      v.ev(`pedidos ao relay em 8 s: ${relay.pedidos.map((p) => `${p.metodo} ${p.caminho} → ${p.status}`).join("; ")}`);
      v.linhas(casa, /./);
    },
  },
  {
    n: 3,
    nome: "Batimento 0.3 com o corpo certo; o recado antigo restart (e update) ainda funciona",
    async correr(v) {
      relay.estado.recados = ["restart", null, null, "update"];
      // Um segredo antigo em /data/secret não pode ganhar ao das opções.
      const velho = "0".repeat(64);
      const casa = novaCasa({ dados: { secret: `${velho}\n` } });
      v.segredosProibidos = [velho];
      await esperar(() => pedidosSup("POST", "/core/update").length && batimentos().length >= 6, 20000);
      // Desde a 0.6.0 o arranque, a ligação, o inventário e o painel têm
      // cada um a sua linha; os batimentos seguintes, sem nada a mudar, não
      // juntam nenhuma.
      const assente = casa.linhas().length;
      const b6 = batimentos().length;
      await esperar(() => batimentos().length >= b6 + 5, 10000);
      v.ok(relay.pedidos.every((p) => p.segredo !== velho), "com segredo nas opções e em /data/secret, ganha o das opções");
      const b = batimentos()[0];
      v.ok(b && isDeepStrictEqual(json(b.corpo), { version: "2026.9.3", latest: "2026.9.4", agent: VERSAO }),
        "corpo do batimento = {version, latest, agent}");
      v.ok(b && chaves(json(b.corpo)) === "agent,latest,version", "sem campos a mais no batimento");
      v.ok(b && b.segredo === SEGREDO && b.tipo === "application/json", "x-backup-secret e content-type certos");
      const rs = pedidosSup("POST", "/core/restart");
      v.ok(rs.length === 1 && rs[0].auth === `Bearer ${TOKEN}`, "o recado restart chegou ao Supervisor (POST /core/restart com o token)");
      v.ok(pedidosSup("POST", "/core/update").length === 1, "o recado update chegou ao Supervisor (POST /core/update)");
      const linhas = casa.linhas();
      v.ok(linhas.some((l) => l.endsWith("Reinício do Home Assistant pedido pela consola.")), "linha do recado restart");
      v.ok(linhas.length === assente, `batimentos que passam não escrevem nada: ${assente} linhas ao 6.º batimento, ${linhas.length} ao ${batimentos().length}.º`);
      v.ok(linhas.filter((l) => l.includes("Nenhuma cópia automática em /backup")).length === 1, "a linha do carteiro, uma vez");
      v.ok(linhas.filter((l) => l.includes("Ligado à consola")).length === 1, "uma linha de ligação, a do primeiro batimento");
      v.ev(`batimento: ${b && b.corpo} (x-backup-secret ${b && b.segredo === SEGREDO ? "certo" : "ERRADO"})`);
      v.ev(`resposta do relay ao 1.º batimento: ${JSON.stringify(b && b.resposta)}`);
      v.ev(`Supervisor: POST /core/restart ${rs.length}×, POST /core/update ${pedidosSup("POST", "/core/update").length}×`);
      v.ev(`${batimentos().length} batimentos, ${linhas.length} linhas no registo:`);
      linhas.forEach((l) => v.ev(`registo: ${l}`));
    },
  },
  {
    n: 4,
    nome: "Inventário: chega, é JSON válido, tem a forma da §3.1 (+ version_pending), sem opções nem títulos",
    async correr(v) {
      const casa = novaCasa();
      const inv = await esperar(() => inventarios()[0], 15000);
      v.ok(inv, "o inventário chegou ao relay");
      if (!inv) return;
      const j = json(inv.corpo);
      v.ok(j !== undefined, "é JSON válido");
      if (!j) return;
      v.ok(inv.segredo === SEGREDO && inv.tipo === "application/json", "com o segredo e como application/json");
      v.ok(chaves(j) === "addons,agent,collected_at,integrations,system,updates,usb", `chaves de topo: ${chaves(j)}`);
      v.ok(j.agent === VERSAO && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(j.collected_at), "agent e collected_at");
      const s = j.system || {};
      v.ok(chaves(s) === "arch,core,host,ipv4,machine,os,supervisor", `chaves de system: ${chaves(s)}`);
      v.ok(isDeepStrictEqual(s.core, { version: "2026.9.3", version_latest: "2026.9.4" }), "system.core");
      v.ok(isDeepStrictEqual(s.supervisor, { version: "2026.09.2", version_latest: "2026.09.2", channel: "stable", healthy: true, supported: true }), "system.supervisor");
      v.ok(isDeepStrictEqual(s.os, { version: "18.2", version_latest: "18.3", version_pending: null, board: "rpi5-64" }), "system.os com version_pending");
      v.ok(isDeepStrictEqual(s.host, { hostname: "homeassistant", disk_total: 28.6, disk_used: 11.7, disk_free: 16.9,
        kernel: "6.12.47-haos-raspi", operating_system: "Home Assistant OS 18.2" }), "system.host (sem boot_timestamp nem o resto)");
      v.ok(s.machine === "raspberrypi5-64" && s.arch === "aarch64", "machine e arch de /info");
      v.ok(isDeepStrictEqual(s.ipv4, ["192.168.1.84/24"]), "ipv4 só da interface primária (a wlan0 tem ipv4 null)");
      const A = "name,repository,slug,state,update_available,version,version_latest";
      v.ok(Array.isArray(j.addons) && j.addons.length === 4 && j.addons.every((a) => chaves(a) === A), "addons: 4, só os 7 campos");
      v.ok(Array.isArray(j.integrations) && j.integrations.length === 5 && j.integrations.every((i) => chaves(i) === "disabled_by,domain,source,state"),
        "integrations: 5, só domain/state/source/disabled_by");
      const U = "entity_id,hassio_id,in_progress,installed_version,latest_version,platform,release_url,skipped_version,state,supported_features,title";
      v.ok(Array.isArray(j.updates) && j.updates.length === 6 && j.updates.every((u) => chaves(u) === U), "updates: 6, os 11 campos do molde");
      const core = (j.updates || []).find((u) => u.hassio_id === "core");
      v.ok(core && core.state === "on" && core.installed_version === "2026.9.3" && core.platform === "hassio", "o update do Core, do molde");
      v.ok(isDeepStrictEqual(j.usb, [
        { by_id: "/dev/serial/by-id/usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_4c1f3b0f7a2bed11-if00-port0", dev_path: "/dev/ttyUSB0",
          vendor_id: "10c4", model_id: "ea60", vendor: "ITead", model: "Sonoff_Zigbee_3.0_USB_Dongle_Plus" },
        { by_id: "/dev/serial/by-id/usb-SONOFF_SONOFF_Dongle_Plus_MG24_9a8b7c6d-if00-port0", dev_path: "/dev/ttyACM0",
          vendor_id: "10c4", model_id: "ea60", vendor: "SONOFF", model: "SONOFF_Dongle_Plus_MG24" },
      ]), "usb: as duas tty com by_id (a 2.ª pelos ID_USB_*), sem a UART nem o disco");
      // O que não pode sair da casa.
      v.ok(!inv.corpo.includes("segredo-do-mosquitto") && !inv.corpo.includes('"options"'), "sem opções de add-ons (a armadilha no /addons ficou de fora)");
      v.ok(!inv.corpo.includes("cliente.privado@exemplo.pt") && !inv.corpo.includes("Shelly da sala"), "sem títulos das integrações");
      const infos = sup.pedidos.filter((p) => /^\/addons\/[^/]+\/info$/.test(p.caminho));
      v.ok(infos.length === 0, "nunca pediu /addons/<slug>/info");
      const molde = moldesInventario()[0];
      v.ok(molde && (json(molde.corpo) || {}).template && json(molde.corpo).template.includes("device_attr(dev, 'identifiers')"), "o molde da §6.1 foi ao /core/api/template");
      v.ev(`inventário: ${inv.bytes} bytes; system = ${JSON.stringify(s)}`);
      v.ev(`addons[0] = ${JSON.stringify(j.addons[0])}`);
      v.ev(`integrations[3] = ${JSON.stringify(j.integrations[3])} (o título com o email ficou em casa)`);
      v.ev(`updates[0] = ${JSON.stringify(j.updates[0])}`);
      v.ev(`usb = ${JSON.stringify(j.usb)}`);
      v.ev(`pedidos ao Supervisor: ${[...new Set(sup.pedidos.map((p) => `${p.metodo} ${p.caminho}`))].join(", ")}`);
    },
  },
  {
    n: 5,
    nome: "Inventário com o Core a responder 502 → nulls ao 3.º falhanço, não antes",
    async correr(v) {
      sup.estado.coreEmBaixo = true;
      const casa = novaCasa();
      const inv = await esperar(() => inventarios()[0], 40000);
      v.ok(inv, "o inventário acabou por chegar");
      if (!inv) return;
      const j = json(inv.corpo) || {};
      const tent = pedidosSup("GET", "/core/api/config/config_entries/entry");
      const antes = tent.filter((p) => p.t <= inv.t);
      v.ok(antes.length === 3, `3 tentativas ao Core antes de mandar (${antes.length})`);
      v.ok(antes.every((p) => p.status === 502), "as três deram 502");
      v.ok(inventarios().filter((p) => antes[2] && p.t < antes[2].t).length === 0, "nenhum inventário antes da 3.ª falha");
      v.ok(j.integrations === null && j.updates === null, "integrations e updates a null");
      v.ok(j.system && j.system.core && j.system.core.version === "2026.9.3" && Array.isArray(j.addons) && j.addons.length === 4,
        "o resto do inventário vai inteiro");
      const bats = batimentos();
      const entre = (a, b) => bats.filter((p) => p.t > a.t && p.t < b.t).length;
      if (antes.length === 3) {
        v.ok(entre(antes[0], antes[1]) >= 4 && entre(antes[1], antes[2]) >= 4, "as tentativas vêm de 5 em 5 batimentos");
        v.ev(`tentativas ao Core (502): ${antes.map((p) => rel(p.t, antes[0].t)).join(", ")}; batimentos entre elas: ${entre(antes[0], antes[1])}, ${entre(antes[1], antes[2])}`);
      }
      v.ev(`inventário entregue a ${rel(inv.t, antes[0] ? antes[0].t : inv.t)}: integrations=${JSON.stringify(j.integrations)}, updates=${JSON.stringify(j.updates)}, system.core=${JSON.stringify(j.system && j.system.core)}`);
      v.ok(casa.linhas().some((l) => l.includes("O Core não respondeu (3 vezes seguidas)")), "uma linha no log a dizer que vai sem o Core");
      v.linhas(casa, /Core não respondeu/);
    },
  },
  {
    n: 6,
    nome: "update de um add-on: pré-verificação, install, confirmação pelo /addons, resultado, inventário a seguir",
    async correr(v) {
      sup.estado.aoInstalar = async (corpo) => {
        if (corpo.entity_id === "update.mosquitto_broker_update") {
          await dormir(1500);
          addonFalso("core_mosquitto").version = "7.1.2";
        }
        return null;
      };
      relay.estado.fila = [null, UPDATE_MOSQUITTO(21)];
      const casa = novaCasa();
      const res = await esperar(() => resultados(21)[0], 30000);
      v.ok(res, "o resultado chegou ao relay");
      if (!res) return;
      const invDepois = await esperar(() => inventarios().find((p) => p.t > res.t), 10000);
      const estado = pedidosSup("GET", "/core/api/states/update.mosquitto_broker_update")[0];
      const install = pedidosSup("POST", "/core/api/services/update/install")[0];
      const addons = sup.pedidos.find((p) => p.metodo === "GET" && p.caminho === "/addons" && install && p.t >= install.t);
      v.ok(estado && install && estado.t <= install.t, "leu o estado da entidade antes do install");
      v.ok(install && isDeepStrictEqual(json(install.corpo), { entity_id: "update.mosquitto_broker_update", backup: true }), "install com {entity_id, backup: true}");
      v.ok(addons && addons.t <= res.t, "confirmou pelo GET /addons depois do install");
      v.ok(isDeepStrictEqual(json(res.corpo), { ok: true, message: "Instalado 7.1.2.", installed_version: "7.1.2" }), "resultado ok com a versão");
      const ji = invDepois && json(invDepois.corpo);
      v.ok(ji && ji.addons.find((a) => a.slug === "core_mosquitto").version === "7.1.2", "inventário a seguir ao resultado, já com 7.1.2");
      v.ok(!casa.existe("command.json") && !casa.existe("result.json"), "command.json e result.json apagados");
      const t0 = estado ? estado.t : res.t;
      v.ev(`Supervisor: GET states ${rel(estado.t, t0)} → POST install ${rel(install.t, t0)} ${install.corpo} → GET /addons ${rel(addons.t, t0)}`);
      v.ev(`relay: resultado ${rel(res.t, t0)} ${res.corpo}; inventário ${invDepois ? rel(invDepois.t, t0) : "—"} (core_mosquitto ${ji ? ji.addons.find((a) => a.slug === "core_mosquitto").version : "—"})`);
      v.linhas(casa, /Comando #21/);
    },
  },
  {
    n: 7,
    nome: "update com a entidade unavailable → falha sem chamar o install",
    async correr(v) {
      sup.estado.indisponiveis.add("update.shelly_sala_firmware");
      relay.estado.fila = [null, { id: 31, type: "update", entity_id: "update.shelly_sala_firmware", backup: false, to: "1.7.6", title: "Shelly Sala" }];
      const casa = novaCasa();
      const res = await esperar(() => resultados(31)[0], 20000);
      const r = res && json(res.corpo);
      v.ok(r && r.ok === false && /indisponível/.test(r.message) && r.installed_version === null, "falhou a dizer que está indisponível");
      v.ok(pedidosSup("GET", "/core/api/states/update.shelly_sala_firmware").length === 1, "leu o estado da entidade");
      v.ok(pedidosSup("POST", "/core/api/services/update/install").length === 0, "não chamou o install");
      v.ev(`resultado: ${res && res.corpo}`);
      v.ev(`POST /core/api/services/update/install: ${pedidosSup("POST", "/core/api/services/update/install").length} pedidos`);
      v.linhas(casa, /Comando #31/);
    },
  },
  {
    n: 8,
    nome: "update do Core com 502 no install e a versão nova a correr 30 s depois → ok, só quando o Supervisor acabou",
    async correr(v) {
      const tempos = [];
      sup.estado.aoInstalar = async (corpo) => {
        if (corpo.entity_id !== "update.home_assistant_core_update") return null;
        const s = sup.estado;
        // A ordem do Supervisor (homeassistant/core.py, update()): puxa a
        // imagem, pára o Core antigo e regista logo a versão nova — o
        // /core/info já diz 2026.9.4 com o Core em baixo —, arranca o novo,
        // espera que fique RUNNING, verifica-o (e volta à anterior se falhar),
        // e só então acaba o trabalho home_assistant_core_update. O Core que
        // atendia o install morre a meio: 502.
        const trabalho = sup.novoTrabalho("home_assistant_core_update");
        s.coreEmBaixo = true;
        s.core.version = "2026.9.4";
        tempos.push(setTimeout(() => { s.coreEmBaixo = false; }, 30000));
        tempos.push(setTimeout(() => { trabalho.done = true; trabalho.progress = 100; }, 45000));
        return { status: 502, tipo: "text/plain; charset=utf-8", corpo: "502: Bad Gateway" };
      };
      relay.estado.fila = [null, { id: 41, type: "update", entity_id: "update.home_assistant_core_update", backup: true, to: "2026.9.4",
        title: "Home Assistant Core", hassio_id: "core" }];
      const casa = novaCasa();
      const res = await esperar(() => resultados(41)[0], 120000, 500);
      tempos.forEach(clearTimeout);
      v.ok(res, "o resultado chegou ao relay");
      if (!res) return;
      const install = pedidosSup("POST", "/core/api/services/update/install");
      v.ok(install.length === 1 && install[0].status === 502, "um só install, respondido com 502");
      v.ok(install[0] && isDeepStrictEqual(json(install[0].corpo), { entity_id: "update.home_assistant_core_update", backup: true }), "install com backup");
      v.ok(isDeepStrictEqual(json(res.corpo), { ok: true, message: "Instalado 2026.9.4.", installed_version: "2026.9.4" }), "resultado ok na 2026.9.4");
      v.ok(resultados(41).length === 1, "um só resultado");
      v.ok(res.t - install[0].t >= 45000,
        `o ok só chegou com o Core novo a correr e o trabalho do Supervisor acabado (≥ 45 s; foi a ${rel(res.t, install[0].t)})`);
      const t0 = install[0].t;
      const cfg = pedidosSup("GET", "/core/api/config").filter((p) => p.t >= t0 && p.t <= res.t);
      const trab = pedidosSup("GET", "/jobs/info").filter((p) => p.t >= t0 && p.t <= res.t);
      v.ev(`install +0.0 s → 502 (o /core/info já diz 2026.9.4); Core novo a correr a +30.0 s; trabalho do Supervisor acabado a +45.0 s; resultado a ${rel(res.t, t0)}: ${res.corpo}`);
      v.ev(`confirmação: GET /core/api/config ${cfg.map((p) => `${rel(p.t, t0)}→${p.status}`).join(", ") || "—"}; GET /jobs/info ${trab.map((p) => rel(p.t, t0)).join(", ") || "—"}`);
      v.linhas(casa, /Comando #41/);
    },
  },
  {
    n: 9,
    nome: "update do OS → ok com a mensagem de reinício pendente (via version_pending)",
    async correr(v) {
      sup.estado.aoInstalar = async (corpo) => {
        if (corpo.entity_id === "update.home_assistant_operating_system_update") sup.estado.os.version_pending = "18.3";
        return null;
      };
      relay.estado.fila = [null, { id: 51, type: "update", entity_id: "update.home_assistant_operating_system_update", backup: false,
        to: "18.3", title: "Home Assistant Operating System", hassio_id: "OS" }];
      const casa = novaCasa();
      const res = await esperar(() => resultados(51)[0], 30000);
      v.ok(res && isDeepStrictEqual(json(res.corpo), {
        ok: true,
        message: "Instalado 18.3 — o Pi precisa de reiniciar para ficar nessa versão (usa Reiniciar o Pi).",
        installed_version: "18.3",
      }), "ok com a mensagem de reinício pendente");
      const install = pedidosSup("POST", "/core/api/services/update/install")[0];
      v.ok(install && isDeepStrictEqual(json(install.corpo), { entity_id: "update.home_assistant_operating_system_update" }), "install sem backup (backup: false)");
      v.ok(pedidosSup("POST", "/host/reboot").length === 0, "o agente não reiniciou o Pi por iniciativa própria");
      v.ev(`resultado: ${res && res.corpo}`);
      v.ev(`POST /host/reboot: ${pedidosSup("POST", "/host/reboot").length} pedidos; /os/info depois do install: version ${sup.estado.os.version}, version_pending ${sup.estado.os.version_pending}`);
      v.linhas(casa, /Comando #51/);
    },
  },
  {
    n: 10,
    nome: "reboot + retoma: o contentor pára a meio e volta; o resultado sai com o boot_timestamp posterior",
    async correr(v) {
      relay.estado.fila = [null, { id: 61, type: "reboot" }];
      const casa = novaCasa();
      const reboot = await esperar(() => pedidosSup("POST", "/host/reboot")[0], 20000);
      v.ok(reboot, "pediu POST /host/reboot");
      if (!reboot) return;
      await dormir(1000);
      const emCurso = json(casa.ler("command.json") || "");
      v.ok(emCurso && emCurso.id === 61 && emCurso.type === "reboot" && Number.isInteger(emCurso.started_at), "command.json gravado com started_at");
      v.ok(resultados(61).length === 0, "sem resultado enquanto o arranque é o de antes do pedido");
      v.ev(`command.json antes de parar: ${(casa.ler("command.json") || "").trim()}`);
      // O Pi "reinicia": o contentor morre, o arranque passa a ser 2 s depois
      // do pedido (no relógio do contentor), e o contentor volta.
      casa.parar();
      sup.estado.host.boot_timestamp = ((emCurso ? emCurso.started_at : 0) + 2) * 1e6;
      casa.arrancar();
      const res = await esperar(() => resultados(61)[0], 30000);
      v.ok(res && isDeepStrictEqual(json(res.corpo), { ok: true, message: "O Pi reiniciou.", installed_version: null }), "resultado ok: O Pi reiniciou.");
      v.ok(pedidosSup("POST", "/host/reboot").length === 1, "a retoma não voltou a pedir o reboot");
      v.ok(casa.linhas().some((l) => l.includes("A retomar o comando #61 (reboot)")), "linha da retoma no log");
      v.ok(!casa.existe("command.json"), "command.json apagado");
      v.ev(`boot_timestamp novo: ${sup.estado.host.boot_timestamp} µs > started_at × 10⁶ = ${emCurso && emCurso.started_at * 1e6}`);
      v.ev(`resultado: ${res && res.corpo}; POST /host/reboot: ${pedidosSup("POST", "/host/reboot").length}×`);
      v.linhas(casa, /#61|arrancar/);
    },
  },
  {
    n: 11,
    nome: "Um segundo comando enquanto um corre → \"outro comando em curso\"",
    async correr(v) {
      sup.estado.aoInstalar = async (corpo) => {
        if (corpo.entity_id === "update.mosquitto_broker_update") {
          // O proxy do Supervisor desiste com 502 (aos 300 s; aqui aos 8 s) e
          // o add-on só acaba de atualizar 4 s depois: o agente tem de o ver
          // numa volta seguinte da confirmação pelo /addons, de 20 em 20 s.
          await dormir(8000);
          setTimeout(() => { addonFalso("core_mosquitto").version = "7.1.2"; }, 4000);
          return { status: 502, tipo: "text/plain; charset=utf-8", corpo: "502: Bad Gateway" };
        }
        return null;
      };
      relay.estado.fila = [null, UPDATE_MOSQUITTO(71), null, { id: 72, type: "restart" }];
      const casa = novaCasa();
      const b = await esperar(() => resultados(72)[0], 20000);
      const a = await esperar(() => resultados(71)[0], 50000, 500);
      const rb = b && json(b.corpo);
      v.ok(rb && rb.ok === false && rb.message === "Outro comando em curso (#71); este não foi executado.", "o segundo foi recusado");
      v.ok(a && b && b.t < a.t, "a recusa chegou antes do fim do primeiro");
      v.ok(a && isDeepStrictEqual(json(a.corpo), { ok: true, message: "Instalado 7.1.2.", installed_version: "7.1.2" }), "o primeiro acabou bem");
      v.ok(pedidosSup("POST", "/core/restart").length === 0, "o restart recusado não chegou ao Supervisor");
      const install = pedidosSup("POST", "/core/api/services/update/install")[0];
      const voltas = sup.pedidos.filter((p) => p.metodo === "GET" && p.caminho === "/addons" && install && a && p.t > install.t && p.t <= a.t);
      v.ok(voltas.length >= 2 && voltas[voltas.length - 1].t - voltas[voltas.length - 2].t >= 19000,
        `confirmou pelo /addons em mais de uma volta, de 20 em 20 s (${voltas.length} voltas)`);
      v.ev(`#72: ${b && b.corpo}`);
      v.ev(`#71: ${a && a.corpo} (${a && b ? rel(a.t, b.t) : "—"} depois da recusa); GET /addons depois do install: ${install ? voltas.map((p) => rel(p.t, install.t)).join(", ") : "—"}`);
      v.linhas(casa, /Comando #7[12]/);
    },
  },
  {
    n: 12,
    nome: "O resultado não entregue (relay em baixo) fica em $DATA/result.json e sai no batimento seguinte",
    async correr(v) {
      sup.estado.atrasoAddonMs = 2000;
      relay.estado.fila = [null, {
        comandos: [{ id: 81, type: "addon_restart", slug: "core_nginx_proxy", title: "NGINX Home Assistant SSL proxy" }],
        // O relay cai logo a seguir a entregar o comando.
        depois() { relay.estado.emBaixo = true; },
      }];
      const casa = novaCasa();
      const guardado = await esperar(() => casa.ler("result.json"), 20000);
      v.ok(guardado, "o resultado ficou em $DATA/result.json");
      const caidos = () => relay.pedidos.filter((p) => p.caminho === `/agent/${UUID}/commands/81` && p.caiu);
      await esperar(() => caidos().length >= 3, 15000);
      v.ok(caidos().length >= 3 && casa.existe("result.json"), `tentou entregar ${caidos().length}× sem resposta e o ficheiro continua lá`);
      v.ok(resultados(81).length === 0, "nada entregue enquanto o relay está em baixo");
      v.ev(`$DATA/result.json com o relay em baixo: ${(guardado || "").trim()}`);
      v.ev(`tentativas sem resposta: ${caidos().length}`);
      relay.estado.emBaixo = false;
      const tVolta = Date.now();
      const res = await esperar(() => resultados(81)[0], 10000);
      v.ok(res && isDeepStrictEqual(json(res.corpo), { ok: true, message: "Add-on NGINX Home Assistant SSL proxy reiniciado.", installed_version: null }),
        "entregue quando o relay voltou");
      await esperar(() => !casa.existe("result.json"), 5000);
      v.ok(!casa.existe("result.json"), "result.json apagado depois do 200");
      v.ok(pedidosSup("POST", "/addons/core_nginx_proxy/restart").length === 1, "o add-on foi reiniciado uma vez");
      const avisos = casa.linhas().filter((l) => l.includes("O resultado do comando #81 não foi entregue")).length;
      v.ok(avisos === 1, `o aviso de não entregue aparece uma vez, não a cada batimento (${avisos})`);
      v.ev(`relay de volta; resultado entregue ${res ? rel(res.t, tVolta) : "—"} depois: ${res && res.corpo}`);
      v.linhas(casa, /#81/);
    },
  },
  {
    n: 13,
    nome: "O carteiro das cópias continua a entregar uma cópia (url → PUT → done), uma vez só",
    async correr(v) {
      const nome = "automatic_backup_2026_09_28_03_00.tar";
      const casa = novaCasa({ backups: { "5a1b2c3d.tar": Buffer.alloc(100, 1), [nome]: { corpo: Buffer.alloc(4096, 7), mtime: Math.floor(Date.now() / 1000) - 3600 } } });
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 20000);
      const url = relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/url`);
      const put = relay.pedidos.find((p) => p.metodo === "PUT");
      v.ok(url && url.segredo === SEGREDO, "pediu o URL com o segredo");
      v.ok(put && put.bytes === 4096 && put.caminho.startsWith("/r2/"), "PUT da cópia automática (4096 bytes), não do parcial");
      v.ok(done && isDeepStrictEqual(json(done.corpo), { key: `${UUID}/2026-09-28.tar` }) && done.segredo === SEGREDO, "confirmou com {key}");
      v.ok(casa.linhas().some((l) => l.includes(`Cópia entregue: ${nome} (`)), "linha \"Cópia entregue\" no log");
      v.ok((casa.ler("last_uploaded") || "").startsWith(`/backup/${nome} `), "a marca ficou em $DATA/last_uploaded");
      v.ev(`relay: POST /backup/<uuid>/url → PUT ${put && put.caminho} (${put && put.bytes} bytes) → POST /done ${done && done.corpo}`);
      v.ev(`$DATA/last_uploaded: ${(casa.ler("last_uploaded") || "").trim()}`);
      // A passagem seguinte (batimento 30) vê a mesma marca e não reenvia.
      await esperar(() => batimentos().length >= 33, 60000, 500);
      const puts = relay.pedidos.filter((p) => p.metodo === "PUT").length;
      v.ok(batimentos().length >= 33 && puts === 1, `na passagem seguinte (batimento 30) não reenvia (${puts} PUT em ${batimentos().length} batimentos)`);
      v.linhas(casa, /Cópia/);
    },
  },
  {
    n: 14,
    nome: "sh -n e dash -n limpos; nenhum \\r nos ficheiros do add-on",
    async correr(v) {
      const sh = docker(["run", "--rm", "--entrypoint", "sh", IMAGEM, "-c", "sh -n /run.sh && echo sh-n-ok"]);
      v.ok(sh.codigo === 0 && sh.stdout.includes("sh-n-ok") && !sh.stderr.trim(), `sh -n /run.sh (busybox ash da imagem): ${sh.saida.trim()}`);
      const dash = docker(["run", "--rm", "--entrypoint", "sh", IMAGEM, "-c",
        "apk add --no-cache dash >/dev/null 2>&1 || { echo sem-rede-para-o-dash; exit 3; }; dash -n /run.sh && echo dash-n-ok"]);
      v.ok(dash.codigo === 0 && dash.stdout.includes("dash-n-ok") && !dash.stderr.trim(), `dash -n /run.sh: ${dash.saida.trim()}`);
      const ficheiros = [];
      (function andar(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) andar(p);
          else if (!/\.png$/.test(e.name)) ficheiros.push(p);
        }
      })(PASTA_ADDON);
      const comCR = ficheiros.filter((f) => fs.readFileSync(f).includes(13));
      v.ok(comCR.length === 0, `sem \\r: ${comCR.length ? comCR.join(", ") : "nenhum ficheiro com \\r"}`);
      v.ev(`ficheiros verificados: ${ficheiros.map((f) => path.relative(RAIZ, f).replace(/\\/g, "/")).join(", ")}`);
      const naImagem = docker(["run", "--rm", "--entrypoint", "sh", IMAGEM, "-c", "grep -c \"$(printf '\\r')\" /run.sh; head -1 /run.sh"]);
      v.ev(`na imagem: grep -c '\\r' /run.sh → ${naImagem.stdout.trim().replace(/\n/, "; shebang ")}`);
      v.ok(naImagem.stdout.trim().startsWith("0"), "o /run.sh da imagem também não tem \\r");
    },
  },

  // Extras: caminhos do plano que os 14 não cobrem.
  {
    n: 15,
    nome: "(extra) Registo com 503, 429 e 403 (de um proxy) → tenta no batimento seguinte, uma linha por tipo de falha; depois regista",
    async correr(v) {
      const novo = crypto.randomBytes(32).toString("hex");
      relay.estado.registo = [
        { status: 503, corpo: { error: "unavailable", errorMessage: "Serviço indisponível." } },
        { status: 429, corpo: { error: "too_many_attempts", errorMessage: "Demasiadas tentativas falhadas. O agente volta a tentar mais tarde." } },
        { status: 429, corpo: { error: "too_many_attempts", errorMessage: "Demasiadas tentativas falhadas. O agente volta a tentar mais tarde." } },
        // Um 403 que não é do relay (uma firewall, um portal de hotel): o
        // código não tem culpa, e não se desiste dele.
        { status: 403, corpo: { error: "forbidden" } },
        { status: 200, corpo: { secret: novo, id: UUID, note: null } },
      ];
      relay.estado.segredo = novo;
      const casa = novaCasa({ secret: "", code: CODIGO });
      v.segredosProibidos = [novo, CODIGO];
      const bat = await esperar(() => batimentos()[0], 20000);
      const regs = relay.pedidos.filter((p) => p.caminho === "/agent/register");
      v.ok(regs.length === 5, `5 pedidos de registo, um por batimento (${regs.length})`);
      v.ok(regs.length >= 2 && regs[1].t - regs[0].t >= 800, "um por batimento, não em rajada");
      v.ok(bat && bat.segredo === novo, "registou à 5.ª e bate com o segredo novo");
      const linhas = casa.linhas();
      v.ok(linhas.filter((l) => l.includes("O registo não passou (503")).length === 1, "uma linha para o 503");
      v.ok(linhas.filter((l) => l.includes("O registo não passou (429")).length === 1, "uma linha para os dois 429");
      v.ok(linhas.filter((l) => l.includes("O registo não passou (403")).length === 1, "uma linha para o 403, que não pára o registo");
      v.ok(!linhas.some((l) => l.includes("Registo recusado")), "nenhum \"Registo recusado\"");
      v.ok(linhas.some((l) => l.endsWith("Casa registada na consola.")), "registada (sem nome)");
      v.ev(`registo: ${regs.map((p) => `${rel(p.t, regs[0].t)} → ${p.status}`).join(", ")}`);
      v.linhas(casa, /regist/);
    },
  },
  {
    n: 16,
    nome: "(extra) update sem hassio_id (firmware) → confirma pelo estado da entidade, de 20 em 20 s",
    async correr(v) {
      sup.estado.aoInstalar = async (corpo) => {
        if (corpo.entity_id === "update.shelly_sala_firmware") {
          // O firmware só aparece instalado 5 s depois de o serviço acabar.
          const u = sup.estado.updates["update.shelly_sala_firmware"];
          setTimeout(() => { u.installed_version = "1.7.6"; }, 5000);
        }
        return null;
      };
      relay.estado.fila = [null, { id: 91, type: "update", entity_id: "update.shelly_sala_firmware", backup: false, to: "1.7.6", title: "Shelly Sala" }];
      const casa = novaCasa();
      const res = await esperar(() => resultados(91)[0], 40000, 500);
      const install = pedidosSup("POST", "/core/api/services/update/install")[0];
      const leituras = pedidosSup("GET", "/core/api/states/update.shelly_sala_firmware");
      v.ok(res && isDeepStrictEqual(json(res.corpo), { ok: true, message: "Instalado 1.7.6.", installed_version: "1.7.6" }), "ok pela entidade");
      const depois = leituras.filter((p) => install && p.t >= install.t);
      v.ok(depois.length === 2 && depois[1].t - depois[0].t >= 19000, `confirmou pela entidade: ${depois.length} leituras depois do install, 20 s entre elas`);
      v.ok(!sup.pedidos.some((p) => p.caminho === "/addons" && install && p.t > install.t && res && p.t < res.t), "sem hassio_id, não foi ao /addons");
      v.ev(`install ${install ? "+0.0 s" : "—"}; leituras da entidade depois: ${depois.map((p) => rel(p.t, install.t)).join(", ")}; resultado ${res ? rel(res.t, install.t) : "—"}: ${res && res.corpo}`);
      v.linhas(casa, /#91/);
    },
  },
  {
    n: 17,
    nome: "(extra) install recusado com 500 e mensagem → falha já, com a mensagem",
    async correr(v) {
      const msg = "Backup is not supported for update.home_assistant_supervisor_update.";
      sup.estado.supervisor.version_latest = "2026.09.3";
      sup.estado.aoInstalar = async () => ({ status: 500, tipo: "application/json", corpo: JSON.stringify({ message: msg }) });
      relay.estado.fila = [null, { id: 95, type: "update", entity_id: "update.home_assistant_supervisor_update", backup: true, to: "2026.09.3",
        title: "Home Assistant Supervisor", hassio_id: "supervisor" }];
      const casa = novaCasa();
      const res = await esperar(() => resultados(95)[0], 20000);
      const install = pedidosSup("POST", "/core/api/services/update/install")[0];
      v.ok(res && isDeepStrictEqual(json(res.corpo), { ok: false, message: `O Home Assistant recusou atualizar Home Assistant Supervisor (500: ${msg}).`, installed_version: null }),
        "falhou com a mensagem do Core");
      v.ok(res && install && res.t - install.t < 5000, "sem esperar pela confirmação");
      v.ev(`resultado ${res && install ? rel(res.t, install.t) : "—"} depois do install: ${res && res.corpo}`);
      v.linhas(casa, /#95/);
    },
  },
  {
    n: 18,
    nome: "(extra) update do Core que o Supervisor desfaz (a nova arranca, falha a verificação, volta à anterior) → nunca dá ok; no fim do prazo falha com a versão em que ficou",
    async correr(v) {
      const s = sup.estado;
      // O agente reiniciou a meio do update (retoma) e faltam 70 s para os
      // 45 min: o cenário chega ao fim do prazo em pouco mais de um minuto.
      const agora = Math.floor(Date.now() / 1000);
      const cmd = { id: 42, type: "update", entity_id: "update.home_assistant_core_update", backup: true, to: "2026.9.4",
        title: "Home Assistant Core", hassio_id: "core", started_at: agora - 2700 + 70 };
      // O Supervisor já parou o Core antigo e registou a versão nova.
      const trabalho = sup.novoTrabalho("home_assistant_core_update");
      s.core.version = "2026.9.4";
      s.coreEmBaixo = true;
      const t0 = Date.now();
      const tempos = [
        // +5 s: o Core novo arranca e responde; o Supervisor verifica-o.
        setTimeout(() => { s.coreEmBaixo = false; }, 5000),
        // +45 s: a verificação falhou — volta à 2026.9.3 (o Core pára outra vez).
        setTimeout(() => { s.coreEmBaixo = true; s.core.version = "2026.9.3"; }, 45000),
        // +55 s: o Core antigo de volta; o trabalho acaba.
        setTimeout(() => { s.coreEmBaixo = false; trabalho.done = true; trabalho.progress = 100; }, 55000),
      ];
      const casa = novaCasa({ dados: { "command.json": JSON.stringify(cmd) } });
      const res = await esperar(() => resultados(42)[0], 120000, 500);
      tempos.forEach(clearTimeout);
      v.ok(res, "o resultado chegou ao relay");
      if (!res) return;
      v.ok(resultados(42).every((p) => (json(p.corpo) || {}).ok === false), "nunca houve um ok");
      v.ok(isDeepStrictEqual(json(res.corpo), {
        ok: false, message: "O Core não voltou na versão 2026.9.4 ao fim de 45 min — ficou na 2026.9.3.", installed_version: "2026.9.3",
      }), "falhou a dizer em que versão ficou");
      v.ok(res.t - t0 >= 60000, `só no fim do prazo (${rel(res.t, t0)})`);
      v.ok(pedidosSup("POST", "/core/api/services/update/install").length === 0, "a retoma não voltou a pedir o install");
      v.ok(casa.linhas().some((l) => l.includes("A retomar o comando #42 (update)")), "linha da retoma no log");
      const novo = pedidosSup("GET", "/core/api/config").filter((p) => p.status === 200 && p.t - t0 < 45000);
      v.ev(`o Core novo (2026.9.4) respondeu ao /core/api/config ${novo.length}× (${novo.map((p) => rel(p.t, t0)).join(", ")}) com o trabalho do Supervisor por acabar — sem ok`);
      v.ev(`resultado a ${rel(res.t, t0)}: ${res.corpo}`);
      v.linhas(casa, /#42/);
    },
  },
  {
    n: 19,
    nome: "(extra) Relay em baixo desde o arranque → o inventário não se recolhe a cada batimento falhado; sai quando o relay volta",
    async correr(v) {
      relay.estado.emBaixo = true;
      const casa = novaCasa();
      const caidos = () => relay.pedidos.filter((p) => p.caiu && p.caminho === `/agent/${UUID}/heartbeat`).length;
      await esperar(() => caidos() >= 6, 20000);
      // Nenhum: nem o do inventário, nem o do painel (o dos avisos é à parte
      // do batimento, e esse corre).
      const moldes = pedidosSup("POST", "/core/api/template").filter((p) => !ehMoldeAvisos(p)).length;
      const hw = pedidosSup("GET", "/hardware/info").length;
      v.ok(moldes === 0 && hw === 0, `sem batimento, nenhuma recolha (${moldes} moldes e ${hw} GET /hardware/info em ${caidos()} batimentos falhados)`);
      relay.estado.emBaixo = false;
      const inv = await esperar(() => inventarios()[0], 10000);
      v.ok(inv, "o inventário saiu quando o relay voltou");
      v.ok(moldesInventario().length === 1, "recolhido uma vez só");
      v.ev(`relay em baixo: ${caidos()} batimentos falhados, ${moldes} recolhas; relay de volta: inventário ${inv ? "entregue" : "—"}, ${moldesInventario().length} recolha`);
    },
  },
  {
    n: 20,
    nome: "(extra) install respondido com 503 (o Core estava a parar e não o aceitou) → falha já, sem 45 min de espera",
    async correr(v) {
      sup.estado.aoInstalar = async () => ({ status: 503, tipo: "text/plain; charset=utf-8", corpo: "" });
      relay.estado.fila = [null, UPDATE_MOSQUITTO(96)];
      const casa = novaCasa();
      const res = await esperar(() => resultados(96)[0], 20000);
      const install = pedidosSup("POST", "/core/api/services/update/install")[0];
      v.ok(res && isDeepStrictEqual(json(res.corpo), {
        ok: false, message: "O Home Assistant estava a parar e não aceitou o pedido (503); a atualização de Mosquitto broker não foi pedida.",
        installed_version: null,
      }), "falhou a dizer que não foi pedida");
      v.ok(res && install && res.t - install.t < 5000, "sem esperar pela confirmação");
      v.ok(!casa.existe("command.json"), "o comando não ficou em curso");
      v.ev(`resultado ${res && install ? rel(res.t, install.t) : "—"} depois do install: ${res && res.corpo}`);
      v.linhas(casa, /#96/);
    },
  },
  {
    n: 21,
    nome: "(extra) update pedido para uma versão que já não é a disponível (inventário antigo) → falha sem chamar o install",
    async correr(v) {
      addonFalso("core_mosquitto").version_latest = "7.1.3";
      relay.estado.fila = [null, UPDATE_MOSQUITTO(97)];
      const casa = novaCasa();
      const res = await esperar(() => resultados(97)[0], 20000);
      v.ok(res && isDeepStrictEqual(json(res.corpo), {
        ok: false, message: "A versão disponível de Mosquitto broker mudou para 7.1.3 (o pedido era a 7.1.2); a atualização não foi pedida — pede outra vez.",
        installed_version: null,
      }), "falhou a dizer a versão disponível");
      v.ok(pedidosSup("POST", "/core/api/services/update/install").length === 0, "não chamou o install");
      v.ok(!casa.existe("command.json"), "o comando não ficou em curso");
      v.ev(`resultado: ${res && res.corpo}`);
      v.linhas(casa, /#97/);
    },
  },
  {
    n: 22,
    nome: "(extra) O agente parou entre gravar o resultado e apagar o command.json → entrega esse resultado, sem o reescrever nem repetir",
    async correr(v) {
      const agora = Math.floor(Date.now() / 1000);
      const msg = "Não consegui reiniciar o add-on NGINX Home Assistant SSL proxy (400: App core_nginx_proxy is not running).";
      const casa = novaCasa({ dados: {
        "command.json": JSON.stringify({ id: 83, type: "addon_restart", slug: "core_nginx_proxy", title: "NGINX Home Assistant SSL proxy", started_at: agora - 30 }),
        "result.json": JSON.stringify({ id: 83, ok: false, message: msg, installed_version: null }),
      } });
      await esperar(() => resultados(83).length >= 1, 15000);
      await dormir(4000); // tempo para um segundo envio, se o houvesse
      const rs = resultados(83);
      v.ok(rs.length === 1, `um só resultado entregue (${rs.length})`);
      v.ok(rs[0] && isDeepStrictEqual(json(rs[0].corpo), { ok: false, message: msg, installed_version: null }), "é o resultado que estava gravado (ok:false), não um \"Concluído\"");
      v.ok(!casa.existe("command.json") && !casa.existe("result.json"), "command.json e result.json apagados");
      v.ok(pedidosSup("POST", "/addons/core_nginx_proxy/restart").length === 0, "não repetiu o comando");
      rs.forEach((p) => v.ev(`resultado #83 entregue: ${p.corpo}`));
      v.linhas(casa, /#83/);
    },
  },
  {
    n: 23,
    nome: "(extra) Sem espaço em /data para o result.json → o resultado vai direto ao relay, o registo diz porquê, e a fila não fica presa",
    async correr(v) {
      const agora = Math.floor(Date.now() / 1000);
      const casa = novaCasa({ semInodes: true, dados: {
        "command.json": JSON.stringify({ id: 85, type: "addon_restart", slug: "core_nginx_proxy", title: "NGINX Home Assistant SSL proxy", started_at: agora - 30 }),
      } });
      const res = await esperar(() => resultados(85)[0], 15000);
      v.ok(res && isDeepStrictEqual(json(res.corpo), { ok: true, message: "Concluído; o agente reiniciou entretanto.", installed_version: null }), "o resultado chegou ao relay");
      v.ok(casa.linhas().some((l) => l.includes("Não consegui gravar o resultado do comando #85")), "uma linha no registo a dizer que não gravou");
      v.ok(!casa.existe("command.json"), "command.json apagado");
      v.ev(`resultado: ${res && res.corpo}`);
      v.linhas(casa, /#85/);
    },
  },
  {
    n: 24,
    nome: "(extra) O trabalho de um comando morre sem resultado → o comando seguinte corre; o que morreu é dado por falhado",
    async correr(v) {
      sup.estado.aoInstalar = async () => { await dormir(120000); return null; };
      relay.estado.fila = [null, UPDATE_MOSQUITTO(101)];
      const casa = novaCasa();
      const install = await esperar(() => pedidosSup("POST", "/core/api/services/update/install")[0], 20000);
      v.ok(install, "o install do #101 começou");
      if (!install) return;
      await dormir(500);
      // Mata o trabalho em background, e o curl dele, como o OOM killer:
      // curl ← subshell do $(...) ← trabalho.
      const ps = casa.exec("ps", "-o", "pid,ppid,args").stdout.split("\n").map((l) => l.trim().split(/\s+/));
      const pai = (pid) => (ps.find((c) => c[0] === pid) || [])[1];
      const curl = ps.find((c) => c.includes("curl") && c.join(" ").includes("services/update/install"));
      const alvos = curl ? [curl[0], pai(curl[0]), pai(pai(curl[0]))].filter(Boolean) : [];
      const k = casa.exec("kill", "-9", ...alvos);
      v.ok(alvos.length === 3 && k.codigo === 0, `trabalho morto (${alvos.join(", ")})`);
      await dormir(1500);
      v.ok(casa.existe("command.json"), "o command.json ficou para trás");
      relay.estado.fila.push({ id: 102, type: "restart" });
      const r102 = await esperar(() => resultados(102)[0], 15000);
      const r101 = resultados(101)[0];
      v.ok(r101 && isDeepStrictEqual(json(r101.corpo), {
        ok: false, message: "O trabalho do agente parou a meio deste comando, sem resultado; vê no inventário se chegou a acontecer.", installed_version: null,
      }), "o #101 foi dado por falhado");
      v.ok(r102 && isDeepStrictEqual(json(r102.corpo), { ok: true, message: "O Home Assistant reiniciou.", installed_version: null }), "o #102 correu");
      v.ok(pedidosSup("POST", "/core/restart").length === 1, "o restart chegou ao Supervisor");
      v.ev(`#101: ${r101 && r101.corpo}`);
      v.ev(`#102: ${r102 && r102.corpo}`);
      v.linhas(casa, /#10[12]/);
    },
  },
  {
    n: 25,
    nome: "(extra) Registo sem resposta e depois 409 (o código gastou-se no pedido perdido) → a linha aponta o código para reinstalar, e pára",
    async correr(v) {
      const msg = "Este código de instalação já foi usado. Gera outro na consola Domnex.";
      relay.estado.registo = [{ status: 0 }, { status: 409, corpo: { error: "code_used", errorMessage: msg } }];
      const casa = novaCasa({ secret: "", code: CODIGO });
      v.segredosProibidos = [CODIGO];
      await dormir(8000);
      const regs = relay.pedidos.filter((p) => p.caminho === "/agent/register");
      v.ok(regs.length === 2, `dois pedidos de registo e mais nenhum (${regs.length})`);
      const recusa = casa.linhas().filter((l) => l.includes("Registo recusado"));
      v.ok(recusa.length === 1 && recusa[0].includes(msg) && recusa[0].includes("Código para reinstalar o agente"),
        "uma linha com o motivo e a indicação do código para reinstalar");
      v.linhas(casa, /regist/i);
    },
  },
  {
    n: 26,
    nome: "(extra) reboot num Pi que arranca com o relógio atrasado (boot_timestamp novo anterior ao pedido) → ok; o add-on reiniciado sem o Pi reiniciar → não",
    async correr(v) {
      relay.estado.fila = [null, { id: 62, type: "reboot" }];
      const casa = novaCasa();
      const reboot = await esperar(() => pedidosSup("POST", "/host/reboot")[0], 20000);
      v.ok(reboot, "pediu POST /host/reboot");
      if (!reboot) return;
      await dormir(1000);
      const emCurso = json(casa.ler("command.json") || "") || {};
      const antes = sup.estado.host.boot_timestamp;
      v.ok(emCurso.boot_before === antes, `o command.json guardou o arranque de antes do pedido (boot_before ${emCurso.boot_before}, o do Supervisor ${antes})`);
      // Só o add-on reinicia (o Pi não): o arranque continua o mesmo.
      casa.parar();
      casa.arrancar();
      await dormir(4000);
      v.ok(resultados(62).length === 0, "o add-on reiniciado com o mesmo arranque não conta como o Pi reiniciado");
      // Agora o Pi reinicia; sem RTC arranca com a hora da imagem (um mês
      // antes) até o NTP a acertar, e o FinishTimestamp fica dessa hora.
      casa.parar();
      sup.estado.host.boot_timestamp = ((emCurso.started_at || 0) - 30 * 86400) * 1e6;
      casa.arrancar();
      const res = await esperar(() => resultados(62)[0], 30000);
      v.ok(res && isDeepStrictEqual(json(res.corpo), { ok: true, message: "O Pi reiniciou.", installed_version: null }), "resultado ok: O Pi reiniciou.");
      v.ok(pedidosSup("POST", "/host/reboot").length === 1, "a retoma não voltou a pedir o reboot");
      v.ev(`command.json antes de parar: ${JSON.stringify(emCurso)}`);
      v.ev(`boot_timestamp novo: ${sup.estado.host.boot_timestamp} µs (anterior ao pedido, started_at × 10⁶ = ${emCurso.started_at * 1e6})`);
      v.ev(`resultado: ${res && res.corpo}`);
      v.linhas(casa, /#62/);
    },
  },
  {
    n: 27,
    nome: "(extra) Resultado recusado com 409 (comando cancelado ou já terminado) → apagado, uma linha, sem repetir",
    async correr(v) {
      relay.estado.statusResultado = 409;
      relay.estado.fila = [null, { id: 98, type: "inventory" }];
      const casa = novaCasa();
      await esperar(() => resultados(98).length >= 1, 15000);
      await dormir(4000);
      v.ok(resultados(98).length === 1, `entregue uma vez (${resultados(98).length})`);
      v.ok(!casa.existe("result.json"), "result.json apagado");
      v.ok(casa.linhas().some((l) => l.endsWith("O relay já não esperava o resultado do comando #98 (409).")), "uma linha no registo");
      v.linhas(casa, /#98/);
    },
  },
  {
    n: 28,
    nome: "(extra) O batimento com o ficheiro dos comandos impossível de abrir (/tmp cheio) → erro no registo, mas o agente não morre",
    async correr(v) {
      // A função batimento() do /run.sh da imagem, com o relay e o resto a
      // fingir e o $NOVOS num sítio que não abre. Um redirecionamento que
      // falha num `:` (comando especial do sh) matava a shell inteira.
      const t = [
        "eval \"$(sed -n '/^log() {/,/^# ── Arranque/p' /run.sh)\"",
        "log() { echo \"log: $*\"; }",
        "sup_dados() { return 1; }",
        "relay() { echo '{\"command\":null,\"commands\":[]}' > \"$CORPO\"; echo 200; }",
        "receber() { echo \"receber $1\"; }",
        "CORPO=$(mktemp); NOVOS=/nao/existe/novos; AGENT_VERSION=0.3.0; BAT_FALHAS=0; N_BAT_OK=0",
        "batimento",
        "echo \"sobreviveu (rc=$?)\"",
      ].join("\n");
      const r = docker(["run", "--rm", "-i", "--entrypoint", "sh", IMAGEM, "-s"], `${t}\n`);
      v.ok(r.codigo === 0 && r.stdout.includes("sobreviveu (rc=0)"), `a shell sobreviveu (saída ${r.codigo}: ${r.stdout.trim() || "nada"})`);
      v.ev(`stderr (esperado, o ficheiro não abre): ${r.stderr.trim().replace(/\n/g, " | ")}`);
    },
  },

  // 0.3.1: o carteiro só entrega cópias automáticas, e nunca uma que não
  // seja mais nova do que a última entregue — o incidente de 29 set 2026 na
  // casa-piloto, em que uma parcial de 20 KB ficou no cofre no lugar da
  // cópia do dia.
  {
    n: 29,
    nome: "(0.3.1) Em /backup só há cópias parciais de add-ons → não se entrega nenhuma; uma linha no registo, que não se repete na passagem seguinte",
    async correr(v) {
      const casa = novaCasa({ backups: emBackup(COPIAS.parcialPiloto, COPIAS.parcialHoje) });
      const chegou = await depoisDaPassagem(1);
      v.ok(chegou, `o carteiro passou duas vezes, nos batimentos 0 e 30 (${batimentos().length} batimentos)`);
      const cofre = doCofre();
      v.ok(cofre.length === 0, `nenhum pedido ao cofre (${cofre.map((p) => `${p.metodo} ${p.caminho}`).join("; ") || "nenhum"})`);
      const nenhuma = casa.linhas().filter((l) => l.includes("Nenhuma cópia automática em /backup"));
      v.ok(nenhuma.length === 1, `uma linha a dizer que não há cópia automática, não uma por passagem (${nenhuma.length})`);
      v.ok(!casa.existe("last_uploaded"), "$DATA/last_uploaded não foi escrito");
      v.ev(`/backup: ${COPIAS.parcialPiloto.nome} (${COPIAS.parcialPiloto.bytes} bytes), ${COPIAS.parcialHoje.nome} (${COPIAS.parcialHoje.bytes} bytes)`);
      v.ev(`${batimentos().length} batimentos (2 passagens do carteiro), ${cofre.length} pedidos ao cofre`);
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  {
    n: 30,
    nome: "(0.3.1) O incidente: a automática entregue sai de /backup e ficam uma parcial e uma automática mais antiga → não se entrega nenhuma; uma linha no registo",
    async correr(v) {
      const casa = novaCasa({ backups: emBackup(COPIAS.auto28, COPIAS.auto29, COPIAS.parcialHoje) });
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 20000);
      const put = relay.pedidos.find((p) => p.metodo === "PUT");
      v.ok(done && put && put.bytes === COPIAS.auto29.bytes,
        `na passagem 0 entregou a automática de hoje, não a parcial, que é o tar mais recente (PUT de ${put ? qual(put.bytes) : "—"})`);
      await esperar(() => (casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), 5000);
      v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), "a marca da de hoje ficou em $DATA/last_uploaded");
      v.ev(`passagem 0: PUT ${put ? qual(put.bytes) : "—"}; $DATA/last_uploaded: ${(casa.ler("last_uploaded") || "").trim()}`);
      // Outro add-on (na casa-piloto, o Google Drive Backup) tira-a do /backup.
      casa.tiraCopia(COPIAS.auto29.nome);
      const chegou = await depoisDaPassagem(2);
      v.ok(chegou, `o carteiro passou mais duas vezes, nos batimentos 30 e 60 (${batimentos().length} batimentos)`);
      const cofre = doCofre();
      v.ok(cofre.length === 3, `nas passagens 30 e 60 não houve pedidos ao cofre (${cofre.length} ao todo; os 3 da entrega da passagem 0)`);
      const velha = casa.linhas().filter((l) => l.includes("não é mais nova do que a última entregue"));
      v.ok(velha.length === 1 && velha[0].includes(`(${COPIAS.auto28.nome})`),
        `uma linha a dizer que a automática de ontem não é mais nova, não uma por passagem (${velha.length})`);
      v.ok(!casa.linhas().some((l) => l.includes("Nenhuma cópia automática")), "sem a linha de não haver automática (a de ontem está lá)");
      v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), "a marca continua a da cópia de hoje");
      v.ev(`/backup depois: ${COPIAS.auto28.nome}, ${COPIAS.parcialHoje.nome}`);
      v.ev(`pedidos ao cofre: ${cofre.map((p) => `${p.metodo} ${p.caminho.replace(UUID, "<uuid>")} ${rel(p.t, cofre[0].t)}`).join(", ") || "nenhum"}; ${batimentos().length} batimentos`);
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  {
    n: 31,
    nome: "(0.3.1) Depois disso aparece uma automática nova → entrega-se",
    async correr(v) {
      // Onde o cenário 30 acaba: a de hoje foi entregue e saiu de /backup.
      const casa = novaCasa({
        backups: emBackup(COPIAS.auto28, COPIAS.parcialHoje),
        dados: { last_uploaded: `${marca(COPIAS.auto29)}\n` },
      });
      const velha = await esperar(() => casa.linhas().find((l) => l.includes("não é mais nova do que a última entregue")), 20000);
      v.ok(velha && velha.includes(`(${COPIAS.auto28.nome})`), "na passagem 0 não entregou a automática de ontem");
      v.ok(doCofre().length === 0, "e não pediu nada ao cofre");
      // A automática da noite seguinte.
      casa.poeCopias(emBackup(COPIAS.auto30));
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 45000, 500);
      const puts = relay.pedidos.filter((p) => p.metodo === "PUT");
      const noBatimento = done ? batimentos().filter((b) => b.t <= done.t).length - 1 : null;
      v.ok(done && puts.length === 1 && puts[0].bytes === COPIAS.auto30.bytes,
        `entregou a nova (${puts.map((p) => qual(p.bytes)).join(", ") || "nenhum PUT"})`);
      v.ok(noBatimento === 30, `na passagem seguinte, a do batimento 30 (${noBatimento})`);
      await esperar(() => (casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto30), 5000);
      v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto30), "a marca passou para a nova");
      v.ok(casa.linhas().some((l) => l.includes(`Cópia entregue: ${COPIAS.auto30.nome} (`)), "linha \"Cópia entregue\" no registo");
      v.ok(casa.linhas().filter((l) => l.includes("não é mais nova")).length === 1, "a linha da de ontem apareceu uma vez só");
      v.ev(`passagem 30: PUT ${puts.map((p) => qual(p.bytes)).join(", ") || "—"}; $DATA/last_uploaded: ${(casa.ler("last_uploaded") || "").trim()}`);
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  {
    n: 32,
    nome: "(0.3.1) Vinda da 0.3.0: com a marca que ela deixou (na casa-piloto, a da parcial), vazia ou com lixo → entrega a automática mais recente",
    async correr(v) {
      const casos = [
        ["com a marca da 0.3.0 na parcial (o estado real da casa-piloto)", `${marca(COPIAS.parcialPiloto)}\n`],
        ["com $DATA/last_uploaded vazio", ""],
        ["com $DATA/last_uploaded com lixo", "isto não é uma marca\n"],
      ];
      for (const [como, conteudo] of casos) {
        const i = relay.pedidos.length;
        const casa = novaCasa({
          backups: emBackup(COPIAS.parcialPiloto, COPIAS.auto28, COPIAS.auto29),
          dados: { last_uploaded: conteudo },
        });
        await esperar(() => relay.pedidos.slice(i).find((p) => p.caminho === `/backup/${UUID}/done`), 20000);
        const puts = relay.pedidos.slice(i).filter((p) => p.metodo === "PUT");
        v.ok(puts.length === 1 && puts[0].bytes === COPIAS.auto29.bytes,
          `${como}: entregou a automática mais recente (${puts.map((p) => qual(p.bytes)).join(", ") || "nenhum PUT"})`);
        await esperar(() => (casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), 5000);
        v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), `${como}: a marca passou para a automática`);
        v.ok(!casa.linhas().some((l) => l.includes("não é mais nova")), `${como}: sem a linha de não ser mais nova`);
        v.ev(`${como} (${JSON.stringify(conteudo)}) → PUT ${puts.map((p) => qual(p.bytes)).join(", ") || "—"}; $DATA/last_uploaded: ${(casa.ler("last_uploaded") || "").trim()}`);
        casa.parar();
      }
    },
  },
  {
    n: 33,
    nome: "(0.3.1) HA antes da 2026.8: a automática chama-se Automatic_backup_2026.7.3_… (A grande, versão com pontos) → entrega-se",
    async correr(v) {
      const casa = novaCasa({ backups: emBackup(COPIAS.parcialPiloto, COPIAS.autoAntiga, COPIAS.parcialHoje) });
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 20000);
      const puts = relay.pedidos.filter((p) => p.metodo === "PUT");
      v.ok(done && puts.length === 1 && puts[0].bytes === COPIAS.autoAntiga.bytes,
        `entregou a automática, não uma parcial (${puts.map((p) => qual(p.bytes)).join(", ") || "nenhum PUT"})`);
      await esperar(() => (casa.ler("last_uploaded") || "").trim() === marca(COPIAS.autoAntiga), 5000);
      v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.autoAntiga), "a marca ficou na automática");
      v.ok(!casa.linhas().some((l) => l.includes("Nenhuma cópia automática")), "sem a linha de não haver automática");
      v.ev(`/backup: ${COPIAS.parcialPiloto.nome}, ${COPIAS.autoAntiga.nome}, ${COPIAS.parcialHoje.nome}`);
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  {
    n: 34,
    nome: "(0.3.1) A última entregue tinha a mtime no futuro (relógio adiantado) → não trava as seguintes",
    async correr(v) {
      const casa = novaCasa({
        backups: emBackup(COPIAS.auto28, COPIAS.auto29),
        dados: { last_uploaded: `${marca(COPIAS.autoFutura)}
` },
      });
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 20000);
      const puts = relay.pedidos.filter((p) => p.metodo === "PUT");
      v.ok(done && puts.length === 1 && puts[0].bytes === COPIAS.auto29.bytes,
        `entregou a automática de hoje (${puts.map((p) => qual(p.bytes)).join(", ") || "nenhum PUT"})`);
      await esperar(() => (casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), 5000);
      v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), "a marca passou para a de hoje");
      v.ok(!casa.linhas().some((l) => l.includes("não é mais nova")), "sem a linha de não ser mais nova");
      v.ev(`marca de partida: ${marca(COPIAS.autoFutura)}`);
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  {
    n: 35,
    nome: "(0.3.1) Vinda da 0.3.0 com a marca numa parcial mais nova do que a automática do dia → entrega a automática",
    async correr(v) {
      const casa = novaCasa({
        backups: emBackup(COPIAS.auto29, COPIAS.parcialHoje),
        dados: { last_uploaded: `${marca(COPIAS.parcialHoje)}
` },
      });
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 20000);
      const puts = relay.pedidos.filter((p) => p.metodo === "PUT");
      v.ok(done && puts.length === 1 && puts[0].bytes === COPIAS.auto29.bytes,
        `entregou a automática de hoje (${puts.map((p) => qual(p.bytes)).join(", ") || "nenhum PUT"})`);
      await esperar(() => (casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), 5000);
      v.ok((casa.ler("last_uploaded") || "").trim() === marca(COPIAS.auto29), "a marca passou para a automática");
      v.ok(!casa.linhas().some((l) => l.includes("não é mais nova")), "sem a linha de não ser mais nova");
      v.ev(`marca de partida: ${marca(COPIAS.parcialHoje)} (11:33, a automática é das 03:00)`);
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  {
    n: 36,
    nome: "(0.3.1) Automática mexida há menos de 5 minutos (o Supervisor ainda a escrever) → fica para a passagem seguinte",
    async correr(v) {
      const agora = Math.floor(Date.now() / 1000);
      const corpo = Buffer.alloc(COPIAS.autoFresca.bytes, 1);
      const casa = novaCasa({ backups: { [COPIAS.autoFresca.nome]: { corpo, mtime: agora - 60 } } });
      const passou = await depoisDaPassagem(0);
      v.ok(passou && doCofre().length === 0, `na passagem 0 (a cópia com 1 minuto) não pediu nada ao cofre (${doCofre().length})`);
      // Acabou de ser escrita: a mtime fica a da última escrita.
      casa.poeCopias({ [COPIAS.autoFresca.nome]: { corpo, mtime: agora - 600 } });
      const done = await esperar(() => relay.pedidos.find((p) => p.caminho === `/backup/${UUID}/done`), 45000, 500);
      const puts = relay.pedidos.filter((p) => p.metodo === "PUT");
      const noBatimento = done ? batimentos().filter((b) => b.t <= done.t).length - 1 : null;
      v.ok(done && puts.length === 1 && puts[0].bytes === COPIAS.autoFresca.bytes, `entregou-a (${puts.map((p) => qual(p.bytes)).join(", ") || "nenhum PUT"})`);
      v.ok(noBatimento === 30, `na passagem seguinte, a do batimento 30 (${noBatimento})`);
      v.ok(!casa.linhas().some((l) => l.includes("Nenhuma cópia automática") || l.includes("não é mais nova")), "a espera não deixa linhas no registo");
      v.linhas(casa, /[Cc]ópia/);
    },
  },
  // -------------------------------------------------------------------------
  // 0.4.0 — o painel
  // -------------------------------------------------------------------------
  {
    n: 37,
    nome: "(0.4.0) O painel chega: com o segredo, {agent, collected_at, painel}, o painel tal como o Core o devolveu",
    async correr(v) {
      const casa = novaCasa();
      const p = await esperar(() => paineis()[0], 15000);
      v.ok(p, "o painel chegou ao relay");
      if (!p) return;
      const j = json(p.corpo);
      v.ok(j !== undefined, "é JSON válido");
      if (!j) return;
      v.ok(p.segredo === SEGREDO && p.tipo === "application/json", "com o segredo e como application/json");
      v.ok(chaves(j) === "agent,collected_at,painel", `chaves de topo: ${chaves(j)}`);
      v.ok(j.agent === VERSAO && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(j.collected_at), "agent e collected_at");
      v.ok(isDeepStrictEqual(j.painel, painelExemplo()), "o painel é o objeto que o Core devolveu, sem tirar nem pôr");
      const molde = moldesPainel()[0];
      v.ok(molde && json(molde.corpo).template.includes("tojson") && json(molde.corpo).template.includes("'mobile_app'"),
        "o molde do painel foi ao /core/api/template (e deixa os telemóveis de fora)");
      v.ok(inventarios().length >= 1 && inventarios()[0].t <= p.t, "o inventário sai primeiro, no mesmo batimento");
      v.ev(`painel: ${p.bytes} bytes no batimento ${noBatimento(p)}; disp[1] = ${JSON.stringify(j.painel.disp[1])}`);
    },
  },
  {
    n: 38,
    nome: "(0.4.0) Sem mudanças não volta a mandar; CPU, memória, sinal e temperaturas não contam; o envio completo sai ao 15.º batimento",
    async correr(v) {
      const casa = novaCasa();
      const p1 = await esperar(() => paineis()[0], 15000);
      v.ok(p1, "o primeiro painel chegou");
      if (!p1) return;
      // Só valores que mexem a cada minuto.
      sup.estado.painel.sistema.cpu_core = 55.5;
      sup.estado.painel.sistema.mem_core = 61.0;
      sup.estado.painel.disp[0].rssi = -91;
      sup.estado.painel.disp[0].lqi = 40;
      sup.estado.painel.disp[1].t = 49.1;
      sup.estado.painel.disp[1].up = 3.3;
      sup.estado.painel.gerado_ha = "2026-10-30T22:05:00+00:00";
      const b1 = noBatimento(p1);
      await esperar(() => batimentos().length >= b1 + 12, 20000);
      v.ok(paineis().length === 1, `nos 10 batimentos seguintes não mandou outro (${paineis().length} painéis)`);
      v.ok(moldesPainel().length >= 10, `mas avaliou o molde a cada batimento (${moldesPainel().length} vezes)`);
      const p2 = await esperar(() => paineis()[1], 15000);
      v.ok(p2 && noBatimento(p2) - b1 === 15, `o envio completo saiu 15 batimentos depois (${p2 ? noBatimento(p2) - b1 : "—"})`);
      const j2 = p2 ? json(p2.corpo) : {};
      v.ok(j2.painel && j2.painel.sistema.cpu_core === 55.5 && j2.painel.disp[0].rssi === -91, "e leva os valores de agora");
      v.ev(`painéis nos batimentos ${paineis().map(noBatimento).join(", ")}; moldes avaliados: ${moldesPainel().length}`);
    },
  },
  {
    n: 39,
    nome: "(0.4.0) Um equipamento cai (ou uma pilha muda) → o painel sai logo no batimento seguinte",
    async correr(v) {
      const casa = novaCasa();
      const p1 = await esperar(() => paineis()[0], 15000);
      v.ok(p1, "o primeiro painel chegou");
      if (!p1) return;
      await esperar(() => batimentos().length >= noBatimento(p1) + 4, 10000);
      const antes = batimentos().length;
      sup.estado.painel.disp[0].e = "off";
      sup.estado.painel.disp[0].un = 4;
      sup.estado.painel.disp[0].desde = "30/10 22:07";
      const p2 = await esperar(() => paineis()[1], 10000);
      v.ok(p2 && noBatimento(p2) - (antes - 1) <= 2, `saiu logo (${p2 ? noBatimento(p2) - (antes - 1) : "—"} batimento(s) depois da mudança)`);
      v.ok(p2 && json(p2.corpo).painel.disp[0].e === "off", "com o equipamento sem ligação");
      sup.estado.painel.disp[2].bat = 15;
      const p3 = await esperar(() => paineis()[2], 10000);
      v.ok(p3 && json(p3.corpo).painel.disp[2].bat === 15, "a pilha a 15 % também sai logo");
      v.ev(`painéis nos batimentos ${paineis().map(noBatimento).join(", ")}`);
    },
  },
  {
    n: 40,
    nome: "(0.4.0) Relay sem a rota do painel (400) → uma linha no registo e só tenta outra vez no envio completo; o resto continua",
    async correr(v) {
      relay.estado.statusPainel = 400;
      const casa = novaCasa();
      const p1 = await esperar(() => paineis()[0], 15000);
      v.ok(p1, "tentou mandar o painel");
      if (!p1) return;
      const b1 = noBatimento(p1);
      await esperar(() => batimentos().length >= b1 + 12, 20000);
      v.ok(paineis().length === 1, `nos 10 batimentos seguintes não insistiu (${paineis().length} tentativas)`);
      const p2 = await esperar(() => paineis()[1], 15000);
      v.ok(p2 && noBatimento(p2) - b1 === 15, `tentou outra vez 15 batimentos depois (${p2 ? noBatimento(p2) - b1 : "—"})`);
      const linhas = casa.linhas().filter((l) => l.includes("Painel não entregue"));
      v.ok(linhas.length === 1 && linhas[0].includes("400") && linhas[0].includes("próximo envio completo"), `uma linha só no registo (${linhas.length})`);
      v.ok(inventarios().length >= 1 && batimentos().length > b1 + 12, "o inventário e o batimento seguem normalmente");
      v.linhas(casa, /[Pp]ainel/);
    },
  },
  {
    n: 41,
    nome: "(0.4.0) O Core em baixo (502) → não manda painel; tenta o molde de 5 em 5 batimentos; manda quando o Core volta",
    async correr(v) {
      sup.estado.coreEmBaixo = true;
      const casa = novaCasa();
      await esperar(() => moldesPainel().length >= 3, 30000);
      const t = moldesPainel();
      v.ok(paineis().length === 0, `nenhum painel enquanto o Core está em baixo (${paineis().length})`);
      const bt = (p) => batimentos().filter((b) => b.t <= p.t).length - 1;
      if (t.length >= 3) v.ok(bt(t[1]) - bt(t[0]) === 5 && bt(t[2]) - bt(t[1]) === 5, `moldes nos batimentos ${t.slice(0, 3).map(bt).join(", ")}`);
      sup.estado.coreEmBaixo = false;
      const p = await esperar(() => paineis()[0], 15000);
      v.ok(p, "o painel saiu quando o Core voltou");
      v.ok(!casa.linhas().some((l) => l.includes("molde do painel")), "sem linhas de erro do molde (Core em baixo não é erro do molde)");
    },
  },
  {
    n: 42,
    nome: "(0.4.0) O relay responde 503 ao painel → tenta no batimento seguinte, uma linha só; quando passa, entrega",
    async correr(v) {
      relay.estado.statusPainel = 503;
      const casa = novaCasa();
      await esperar(() => paineis().length >= 4, 15000);
      const ps = paineis();
      v.ok(ps.length >= 4 && noBatimento(ps[3]) - noBatimento(ps[0]) === 3, `tentou a cada batimento (${ps.slice(0, 4).map(noBatimento).join(", ")})`);
      relay.estado.statusPainel = 200;
      const n = paineis().length;
      await esperar(() => paineis().length > n, 5000);
      await esperar(() => batimentos().length >= noBatimento(paineis()[paineis().length - 1]) + 6, 10000);
      const depois = paineis().length;
      v.ok(depois === n + 1, `entregou e parou de mandar (${depois - n} depois de voltar)`);
      const linhas = casa.linhas().filter((l) => l.includes("Painel não entregue"));
      v.ok(linhas.length === 1 && linhas[0].includes("503") && linhas[0].includes("batimento seguinte"), `uma linha só no registo (${linhas.length})`);
      v.linhas(casa, /[Pp]ainel/);
    },
  },
  {
    n: 43,
    nome: "(0.4.0) O molde do painel recusado pelo Core (400) ou com outra forma → uma linha, o resto do agente continua",
    async correr(v) {
      sup.estado.painelErro = { status: 400, message: "Error rendering template: UndefinedError: 'device_attr' is undefined" };
      const casa = novaCasa();
      await esperar(() => moldesPainel().length >= 1 && batimentos().length >= 8, 15000);
      v.ok(paineis().length === 0, "não mandou painel");
      v.ok(moldesPainel().length === 1, `não repetiu o molde a cada batimento (${moldesPainel().length})`);
      const l1 = casa.linhas().filter((l) => l.includes("O molde do painel falhou no Core"));
      v.ok(l1.length === 1 && l1[0].includes("400"), "uma linha com o 400 e a mensagem do Core");
      // Outra forma: um array em vez do objeto.
      sup.estado.painelErro = null;
      sup.estado.painel = "[1,2,3]";
      await esperar(() => moldesPainel().length >= 2, 25000);
      await esperar(() => casa.linhas().some((l) => l.includes("não devolveu o objeto esperado")), 3000);
      v.ok(casa.linhas().some((l) => l.includes("não devolveu o objeto esperado")) && paineis().length === 0, "um array não é painel: não sai, uma linha");
      v.ok(inventarios().length >= 1, "o inventário saiu na mesma");
      v.linhas(casa, /[Pp]ainel/);
    },
  },

  // -------------------------------------------------------------------------
  // 0.5.0 — automações, scripts e cenários; o painel completo depois de cada comando
  // -------------------------------------------------------------------------
  {
    n: 44,
    nome: "(0.5.0) Automações no painel: a última vez que correu e as execuções em curso não contam; desligar uma sai logo",
    async correr(v) {
      const casa = novaCasa();
      const p1 = await esperar(() => paineis()[0], 15000);
      v.ok(p1, "o primeiro painel chegou");
      if (!p1) return;
      const j1 = json(p1.corpo);
      v.ok(isDeepStrictEqual(j1.painel.auto, painelExemplo().auto) && isDeepStrictEqual(j1.painel.scripts, painelExemplo().scripts)
        && isDeepStrictEqual(j1.painel.cenas, painelExemplo().cenas), "leva as automações, os scripts e os cenários tal como o Core os devolveu");
      // Só o que mexe sempre: a última vez que correram e as execuções em curso.
      sup.estado.painel.auto[0].ult = "2026-10-30T22:03:00+00:00";
      sup.estado.painel.auto[0].cor = 1;
      sup.estado.painel.scripts[0].ult = "2026-10-30T22:03:30+00:00";
      sup.estado.painel.cenas[0].ult = "2026-10-30T22:04:00+00:00";
      const b1 = noBatimento(p1);
      await esperar(() => batimentos().length >= b1 + 7, 15000);
      v.ok(paineis().length === 1, `com só a última vez/em curso a mudar, não mandou outro (${paineis().length} painéis)`);
      // Desligar uma automação conta.
      const antes = batimentos().length;
      sup.estado.painel.auto[0].e = "off";
      const p2 = await esperar(() => paineis()[1], 10000);
      v.ok(p2 && noBatimento(p2) - (antes - 1) <= 2, `desligar uma automação saiu logo (${p2 ? noBatimento(p2) - (antes - 1) : "—"} batimento(s) depois)`);
      const j2 = p2 ? json(p2.corpo) : {};
      v.ok(j2.painel && j2.painel.auto[0].e === "off" && j2.painel.auto[0].ult === "2026-10-30T22:03:00+00:00",
        "com a automação desligada e a última vez de agora");
      v.ev(`painéis nos batimentos ${paineis().map(noBatimento).join(", ")}`);
    },
  },
  {
    n: 45,
    nome: "(0.5.0) Um inventory da fila (o \"Pedir dados à casa\") → depois do resultado saem o inventário e o painel completo, mesmo sem mudanças",
    async correr(v) {
      const casa = novaCasa();
      const p1 = await esperar(() => paineis()[0], 15000);
      v.ok(p1, "o primeiro painel chegou");
      if (!p1) return;
      await esperar(() => batimentos().length >= noBatimento(p1) + 4, 10000);
      const nInv = inventarios().length;
      v.ok(paineis().length === 1, "sem mudanças, ainda só um painel");
      relay.estado.fila.push({ id: 77, type: "inventory" });
      const r = await esperar(() => resultados(77)[0], 15000);
      v.ok(r && json(r.corpo).ok === true, "o resultado do comando chegou (ok)");
      const p2 = await esperar(() => paineis()[1], 10000);
      v.ok(p2, "o painel completo saiu sem nenhuma mudança na casa");
      v.ok(p2 && r && noBatimento(p2) - noBatimento(r) <= 1, `logo a seguir ao resultado (${p2 && r ? noBatimento(p2) - noBatimento(r) : "—"} batimento(s))`);
      v.ok(inventarios().length > nInv, "e o inventário também");
      // E depois volta ao ritmo normal: sem mudanças, nada até ao envio completo.
      const b2 = p2 ? noBatimento(p2) : 0;
      await esperar(() => batimentos().length >= b2 + 6, 12000);
      v.ok(paineis().length === 2, `depois, sem mudanças, não manda mais (${paineis().length} painéis)`);
      v.ev(`resultado no batimento ${r ? noBatimento(r) : "—"}; painéis nos batimentos ${paineis().map(noBatimento).join(", ")}`);
      // 0.6.0: o registo conta a história toda.
      await esperar(() => casa.linhas().some((l) => l.includes("Painel completo enviado (pedido pela consola, comando #77)")), 3000);
      const ls = casa.linhas();
      v.ok(ls.some((l) => l.endsWith("Resultado do comando #77 entregue à consola.")), "linha do resultado entregue");
      v.ok(ls.some((l) => l.includes("Inventário enviado (pedido pela consola, comando #77): HA 2026.9.3")), "o inventário diz que foi a consola que o pediu");
      v.ok(ls.some((l) => l.includes("Painel completo enviado (pedido pela consola, comando #77), sem mudanças: 3 equipamentos")), "e o painel também");
      v.linhas(casa, /#77|[Pp]ainel/);
    },
  },

  // -------------------------------------------------------------------------
  // 0.6.0 — o registo: o que sai, o que chega, como está a ligação
  // -------------------------------------------------------------------------
  {
    n: 46,
    nome: "(0.6.0) A ligação à consola cai e volta → uma linha a dizer porquê (do curl), nada a cada batimento falhado, uma linha quando volta",
    async correr(v) {
      const casa = novaCasa();
      await esperar(() => paineis()[0], 15000);
      relay.estado.emBaixo = true;
      const t0 = relay.pedidos.length;
      await esperar(() => relay.pedidos.slice(t0).filter((p) => p.caiu && p.caminho.endsWith("/heartbeat")).length >= 4, 15000);
      relay.estado.emBaixo = false;
      await esperar(() => casa.linhas().some((l) => l.includes("Ligação à consola reposta")), 10000);
      const ls = casa.linhas();
      const sem = ls.filter((l) => l.includes("Sem ligação à consola"));
      v.ok(sem.length === 1, `uma só linha "Sem ligação" em ${relay.pedidos.slice(t0).filter((p) => p.caiu).length} pedidos falhados (${sem.length})`);
      v.ok(sem[0] && sem[0].includes("sem resposta: a ligação fechou sem resposta — curl 52"), "com o porquê, pelo código de saída do curl");
      const rep = ls.filter((l) => l.includes("Ligação à consola reposta ao fim de"));
      v.ok(rep.length === 1 && /\(\d+ batimentos falhados\)\.$/.test(rep[0]), "uma linha quando volta, com quantos falharam");
      v.ok(!ls.some((l) => l.includes("Continua sem ligação")), "o motivo não mudou: nada mais");
      v.linhas(casa, /ligação|Ligado/);
    },
  },
  {
    n: 47,
    nome: "(0.6.0) Sem DNS para a consola, e um 403 → a linha diz o porquê em português (e no 403 o que fazer)",
    async correr(v) {
      const dns = novaCasa({ env: ["DOMNEX_RELAY=http://consola-que-nao-existe.invalid"] });
      relay.estado.segredo = "outro".padEnd(64, "0");
      const recusada = novaCasa();
      await esperar(() => dns.linhas().some((l) => l.includes("Sem ligação")) && recusada.linhas().some((l) => l.includes("Sem ligação")), 15000);
      const l1 = dns.linhas().filter((l) => l.includes("Sem ligação à consola"));
      v.ok(l1.length === 1 && l1[0].includes("o nome não se resolve (DNS) — curl 6"), `DNS: ${l1[0] || "—"}`);
      const l2 = recusada.linhas().filter((l) => l.includes("Sem ligação à consola"));
      v.ok(l2.length === 1 && l2[0].includes("403") && l2[0].includes("não aceita o segredo desta casa"), `403: ${l2[0] || "—"}`);
      v.ok(!recusada.linhas().some((l) => l.includes("Inventário enviado") || l.includes("Painel enviado")), "sem batimento aceite, nem inventário nem painel");
    },
  },
  {
    n: 48,
    nome: "(0.6.0) O painel muda → uma linha com o porquê e uma por mudança; a temperatura do hub não conta (nem manda painel)",
    async correr(v) {
      const casa = novaCasa();
      const p1 = await esperar(() => paineis()[0], 15000);
      v.ok(p1, "o primeiro painel chegou");
      if (!p1) return;
      // A temperatura do hub, sozinha, não manda painel (na 0.5.0 mandava).
      sup.estado.painel.sistema.hub_temp = 61.3;
      const b1 = noBatimento(p1);
      await esperar(() => batimentos().length >= b1 + 5, 10000);
      v.ok(paineis().length === 1, `a temperatura do hub não conta (${paineis().length} painéis)`);
      sup.estado.painel.disp[0].e = "off";
      sup.estado.painel.disp[0].un = 4;
      sup.estado.painel.disp[0].desde = "30/10 22:07";
      sup.estado.painel.disp[2].bat = 15;
      sup.estado.painel.auto[0].e = "off";
      sup.estado.painel.atualizacoes = [];
      await esperar(() => paineis()[1] && casa.linhas().some((l) => l.includes("Atualização já não pendente")), 10000);
      const ls = casa.linhas();
      v.ok(ls.some((l) => l.includes("Painel enviado (mudou): 3 equipamentos (1 sem ligação, 1 com pilha fraca)")), "a linha do envio, com o resumo");
      for (const m of [
        "   · Luz Sala (Sala): ligado → sem ligação desde 30/10 22:07",
        "   · Sensor Porta (Entrada): pilha 100 → 15 %",
        "   · Automação [Sala] Luz ao pôr do sol: ligada → desligada",
        "   · Atualização já não pendente (instalada ou ignorada): Home Assistant Core Update",
      ]) v.ok(ls.some((l) => l.endsWith(m)), `linha "${m.trim()}"`);
      v.ok(!ls.some((l) => l.includes("hub") || l.includes("61.3")), "nada sobre a temperatura do hub");
      v.linhas(casa, /[Pp]ainel|   · /);
    },
  },
  {
    n: 49,
    nome: "(0.6.0) Registo detalhado → uma linha por pedido (método, destino, código, tempo, bytes), sem segredo, token nem query do cofre; o normal não as tem",
    async correr(v) {
      const casa = novaCasa({ opcoes: { log_level: "detalhado" }, backups: emBackup(COPIAS.auto28) });
      await esperar(() => casa.linhas().some((l) => l.includes("Cópia entregue")) && batimentos().length >= 4, 15000);
      const ls = casa.linhas();
      v.ok(ls.some((l) => l.includes("Registo detalhado")), "o arranque diz o nível");
      v.ok(ls.some((l) => /  POST consola \/agent\/<casa>\/heartbeat → 200 \(\d+ ms, ↑ \d+ B, ↓ \d+ B\)$/.test(l)), "o batimento: POST, consola, caminho com o uuid encurtado, código, tempo e bytes");
      v.ok(ls.some((l) => l.includes("  GET Supervisor /core/info → 200")), "os pedidos ao Supervisor");
      v.ok(ls.some((l) => l.includes("  POST Supervisor /core/api/template → 200")), "o molde no Core");
      v.ok(ls.some((l) => /  PUT consola \/r2\/<casa>%2F2026-09-28\.tar → 200 \(/.test(l)), "o PUT da cópia, sem a query assinada");
      v.ok(!ls.some((l) => l.includes("assinatura") || l.includes(TOKEN)), "nem a assinatura do URL nem o token do Supervisor");
      v.ok(ls.some((l) => l.includes("Painel avaliado: sem mudanças, não vai")), "as avaliações do painel sem mudanças");
      v.ok(ls.some((l) => l.includes("A entregar ao cofre a cópia nova: ") && l.includes("(3 KB)")), "a cópia, antes de subir, com o tamanho");
      // O normal, na mesma casa: nenhuma linha de pedido.
      const normal = novaCasa();
      await esperar(() => paineis().length >= 2 && batimentos().length >= 10, 15000);
      v.ok(!normal.linhas().some((l) => /\]   (GET|POST|PUT) /.test(l)), "no registo normal não há linhas de pedido");
      v.ev(`${ls.length} linhas no detalhado; ex.: ${ls.filter((l) => l.includes("  POST consola")).slice(0, 2).join(" | ")}`);
    },
  },
  {
    n: 50,
    nome: "(0.6.0) O resumo de hora a hora (aqui de 5 em 5 batimentos) conta batimentos, painéis, inventários, comandos e cópias",
    async correr(v) {
      const casa = novaCasa({ env: ["DOMNEX_RESUMO=5"] });
      await esperar(() => casa.linhas().filter((l) => l.includes("Nos últimos 5 batimentos")).length >= 2, 20000);
      const r = casa.linhas().filter((l) => l.includes("Nos últimos 5 batimentos"));
      v.ok(r[0] && r[0].includes("5 de 5 batimentos aceites · painel enviado 1× (0 com mudanças) · 1 inventário · 0 comandos · 0 cópias entregues."), `o primeiro: ${r[0] || "—"}`);
      v.ok(r[1] && r[1].includes("5 de 5 batimentos aceites · painel enviado 0× (0 com mudanças) · 0 inventários"), `o segundo recomeça a contar: ${r[1] || "—"}`);
    },
  },
  // 0.7.0: os avisos da casa — o molde de 10 em 10 s (aqui de 1 em 1), um
  // pedido ao relay só quando um aviso aparece, nada enquanto dura, e outra
  // vez quando volta depois de passar a janela de repetição.
  {
    n: 51,
    nome: "(0.7.0) Avisos da casa: um aviso novo vai ao relay uma vez, com tipo, nome e divisão; enquanto dura não se repete; volta depois de passar e reaparecer",
    async correr(v) {
      const FUMO = { k: "binary_sensor.fumo_cozinha", c: "smoke", n: "Detetor de fumo", a: "Cozinha" };
      sup.estado.avisos = [];
      const casa = novaCasa({ env: ["DOMNEX_AVISOS=1", "DOMNEX_AVISOS_REPETIR=3"] });
      await esperar(() => moldesAvisos().length >= 3, 15000);
      v.ok(avisosEnviados().length === 0, `sem avisos, nada ao relay (${moldesAvisos().length} moldes)`);
      sup.estado.avisos = [FUMO];
      const p = await esperar(() => avisosEnviados()[0], 10000);
      const j = p ? json(p.corpo) : null;
      v.ok(j && j.agent === VERSAO && isDeepStrictEqual(j.avisos, [FUMO]), `o aviso foi ao relay tal como o Core o deu (${p ? p.corpo : "—"})`);
      v.ok(p && p.segredo === SEGREDO, "com o segredo da casa");
      const m = moldesAvisos().length;
      await esperar(() => moldesAvisos().length >= m + 4, 15000);
      v.ok(avisosEnviados().length === 1, `enquanto dura, não se repete (${avisosEnviados().length} pedidos em ${moldesAvisos().length - m} passagens)`);
      const estado = json(casa.ler("avisos.json") || "null");
      v.ok(estado && isDeepStrictEqual(estado.ativos, [FUMO.k]), `o estado fica em $DATA/avisos.json (${casa.ler("avisos.json")})`);
      sup.estado.avisos = [];
      await new Promise((r) => setTimeout(r, 4500));
      sup.estado.avisos = [FUMO];
      await esperar(() => avisosEnviados().length >= 2, 10000);
      v.ok(avisosEnviados().length === 2, `passou e voltou depois da janela de repetição: outro aviso (${avisosEnviados().length})`);
      v.ok(casa.linhas().some((l) => l.includes("Aviso da casa enviado a 2 telemóveis: Detetor de fumo (smoke).")), "uma linha no registo por aviso enviado");
      v.linhas(casa, /[Aa]viso/);
    },
  },
  {
    n: 52,
    nome: "(0.7.0) Avisos da casa com o relay em baixo → tenta de novo na passagem seguinte; casa sem Plus (402) → uma linha e não insiste",
    async correr(v) {
      const JANELA = { k: "binary_sensor.janela_sala", c: "open", n: "Janela da sala", a: "Sala" };
      sup.estado.avisos = [JANELA];
      relay.estado.statusAvisos = 503;
      const casa = novaCasa({ env: ["DOMNEX_AVISOS=1"] });
      await esperar(() => avisosEnviados().length >= 3, 15000);
      v.ok(avisosEnviados().length >= 3, `com 503, volta a tentar a cada passagem (${avisosEnviados().length} tentativas)`);
      relay.estado.statusAvisos = 402;
      const n = avisosEnviados().length;
      await esperar(() => avisosEnviados().length > n, 5000);
      const m = moldesAvisos().length;
      await esperar(() => moldesAvisos().length >= m + 3, 10000);
      v.ok(avisosEnviados().length === n + 1, `com 402, não insiste (${avisosEnviados().length - n} pedido depois do 503)`);
      const plano = casa.linhas().filter((l) => l.includes("não tem o Plus ativo"));
      v.ok(plano.length === 1, `uma linha a dizer que a casa não tem o Plus (${plano.length})`);
      v.linhas(casa, /[Aa]viso/);
    },
  },
  // 0.7.1: no alarme vai também o sensor que o disparou (o open_sensors do
  // Alarmo), para o push não dizer só o nome do painel.
  {
    n: 53,
    nome: "(0.7.1) Alarme disparado → o molde lê o open_sensors do Alarmo, e o sensor e a sua divisão vão ao relay em s e sa",
    async correr(v) {
      const ALARME = { k: "alarm_control_panel.alarmo", c: "alarm", n: "Alarmo", a: "", s: "Porta da Entrada", sa: "Entrada" };
      sup.estado.avisos = [ALARME];
      const casa = novaCasa({ env: ["DOMNEX_AVISOS=1"] });
      const p = await esperar(() => avisosEnviados()[0], 15000);
      const j = p && json(p.corpo);
      v.ok(j && j.agent === VERSAO && isDeepStrictEqual(j.avisos, [ALARME]), `o alarme foi ao relay com o sensor (${p ? p.corpo : "—"})`);
      const molde = (json((moldesAvisos()[0] || {}).corpo) || {}).template || "";
      v.ok(molde.includes("open_sensors") && molde.includes("'s':") && molde.includes("'sa':"), "o molde lê o open_sensors e manda s e sa");
      v.linhas(casa, /[Aa]viso/);
    },
  },
  {
    n: 51,
    nome: "(0.6.0) O Core e o Supervisor deixam de responder e voltam → uma linha para cada coisa, nada a cada tentativa",
    async correr(v) {
      const casa = novaCasa();
      await esperar(() => paineis()[0], 15000);
      sup.estado.coreEmBaixo = true;
      await esperar(() => moldesPainel().length >= 3, 20000);
      sup.estado.coreEmBaixo = false;
      await esperar(() => casa.linhas().some((l) => l.includes("Core do Home Assistant voltou")), 15000);
      sup.estado.token = "outro-token";
      const b = batimentos().length;
      await esperar(() => batimentos().length >= b + 3, 10000);
      sup.estado.token = TOKEN;
      await esperar(() => casa.linhas().some((l) => l.includes("O Supervisor voltou a responder")), 10000);
      const ls = casa.linhas();
      v.ok(ls.filter((l) => l.includes("O Core do Home Assistant não responde (502")).length === 1, "uma linha quando o Core cai");
      v.ok(ls.filter((l) => l.includes("O Core do Home Assistant voltou a responder, ao fim de")).length === 1, "uma quando volta");
      v.ok(ls.filter((l) => l.includes("O Supervisor não deu a versão do HA (401")).length === 1, "uma linha quando o Supervisor recusa");
      v.ok(ls.filter((l) => l.includes("O Supervisor voltou a responder (HA 2026.9.3)")).length === 1, "uma quando volta");
      v.ok(!ls.some((l) => l.includes(TOKEN) || l.includes("outro-token")), "o token nunca aparece");
      v.linhas(casa, /Core|Supervisor/);
    },
  },
];

// ---------------------------------------------------------------------------
// Correr
// ---------------------------------------------------------------------------

// Só os contentores desta corrida (o nome leva o pid deste processo).
function limparContentores() {
  const r = docker(["ps", "-aq", "--filter", `name=${PREFIXO}`]);
  const ids = r.stdout.split(/\s+/).filter(Boolean);
  if (ids.length) docker(["rm", "-f", ...ids]);
}

async function main() {
  const args = process.argv.slice(2);
  const escolhidos = args.filter((a) => /^\d+$/.test(a)).map(Number);
  const lista = escolhidos.length ? cenarios.filter((c) => escolhidos.includes(c.n)) : cenarios;

  if (!args.includes("--sem-build")) {
    console.log(`A construir ${IMAGEM} a partir de ${path.relative(process.cwd(), PASTA_ADDON) || PASTA_ADDON} …`);
    const b = docker(["build", "--build-arg", `BUILD_FROM=${BASE}`, "-t", IMAGEM, PASTA_ADDON]);
    if (b.codigo !== 0) {
      console.error(b.saida);
      process.exit(2);
    }
  }
  process.on("SIGINT", () => {
    limparContentores();
    process.exit(130);
  });

  await new Promise((r) => relay.servidor.listen(PORTA_RELAY, "0.0.0.0", r));
  await new Promise((r) => sup.servidor.listen(PORTA_SUP, "0.0.0.0", r));
  PORTA_RELAY = relay.servidor.address().port;
  PORTA_SUP = sup.servidor.address().port;
  relay.publico = `http://${HOST}:${PORTA_RELAY}`;
  console.log(`Relay falso em :${PORTA_RELAY}, Supervisor falso em :${PORTA_SUP}, imagem ${IMAGEM}.`);

  const resumo = [];
  for (const c of lista) {
    relay.reiniciar();
    sup.reiniciar();
    casas.length = 0;
    const v = verificador();
    const t0 = Date.now();
    try {
      await c.correr(v);
    } catch (e) {
      v.falhas.push(`exceção: ${e.stack || e}`);
    }
    // Em todos os cenários: o registo nunca mostra o segredo nem o código, e
    // o stderr do agente fica vazio (nenhum jq a engasgar-se num corpo que
    // não é JSON).
    for (const casa of casas) {
      const r = casa.registo();
      for (const s of [SEGREDO, ...(v.segredosProibidos || [])]) {
        v.ok(!r.saida.includes(s), `o registo não mostra ${s === CODIGO ? "o código" : "o segredo"}`);
      }
      v.ok(!r.stderr.trim(), `stderr do agente vazio${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ""}`);
    }
    const passou = v.falhas.length === 0;
    console.log(`\n[${passou ? "PASSOU" : "FALHOU"}] ${c.n}. ${c.nome} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    for (const e of v.evidencias) console.log(`    · ${e}`);
    for (const f of v.falhas) console.log(`    ✗ ${f}`);
    if (!passou) {
      for (const casa of casas) {
        console.log(`    --- registo de ${casa.nome} ---`);
        casa.registo().saida.split("\n").forEach((l) => console.log(`    | ${l}`));
      }
    }
    for (const casa of casas) casa.remover();
    resumo.push({ n: c.n, passou });
  }

  relay.servidor.close();
  sup.servidor.close();
  const falhados = resumo.filter((r) => !r.passou).map((r) => r.n);
  console.log(`\n${resumo.length - falhados.length}/${resumo.length} cenários passaram${falhados.length ? ` — falharam: ${falhados.join(", ")}` : "."}`);
  process.exit(falhados.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  limparContentores();
  process.exit(2);
});
