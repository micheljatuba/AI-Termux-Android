// "ia orquestrar": comparar, pipeline e maestro direto no terminal (somente leitura).
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { describeAgents, getAgent, supportsModel } from './agents.mjs';
import {
  checkJev,
  configureJev,
  describeGate,
  describeLateSecret,
  describeLateUnverified,
  enableJev,
  forgetJev,
  gateTask,
  loadJevConfig,
  localSecrets,
  saveJevConfig,
} from './jev.mjs';
import { clearModelPolicy, loadModelPolicy, updateModelPolicy, withAgentModels } from './models.mjs';
import { Orchestrator, TASK_BYTES, TASK_TOO_LARGE } from './orchestrator.mjs';
import { HubError, clampInt } from './util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Arquivos que o processo do painel carrega ao subir (a mesma lista de panel_code em webui.sh).
const PANEL_CODE = ['util.mjs', 'agents.mjs', 'jev.mjs', 'models.mjs', 'orchestrator.mjs', 'sessions.mjs', 'server.mjs', 'index.html'];
const PREFERENCE = ['claude', 'copilot', 'codex', 'agy', 'opencode', 'hermes'];
const MODE_ALIASES = { comparar: 'compare', compare: 'compare', pipeline: 'pipeline', maestro: 'maestro', auto: 'auto' };
const MODE_NAMES = { compare: 'comparar', pipeline: 'pipeline', maestro: 'maestro' };
// As opcoes de escolha manual que cada modo usa. Uma opcao de outro modo e recusada, nao ignorada: quem passa
// "-a claude" quer so o Claude, e seguir com os outros agentes mandaria a tarefa a provedores que a pessoa excluiu.
const MANUAL_OPTIONS = { agentes: '-a', juiz: '-j', etapas: '-e', coordenador: '-c', 'max-tarefas': '-n' };
const MODE_OPTIONS = {
  compare: ['agentes', 'juiz'],
  pipeline: ['etapas'],
  maestro: ['agentes', 'coordenador', 'max-tarefas'],
  auto: [],
  decide: [],
};
const MODE_HINT = {
  compare: 'O comparar aceita -a (agentes) e -j (juiz).',
  pipeline: 'O pipeline aceita -e (etapas, com o agente de cada uma: planejar:claude,revisar:codex).',
  maestro: 'O maestro aceita -a (agentes), -c (coordenador) e -n (máximo de subtarefas).',
  auto: 'No modo auto o Jev e o coordenador escolhem agentes e etapas; para escolher você mesmo, use comparar, pipeline ou maestro.',
  decide: 'O "decidir" só consulta o Jev e não executa agentes.',
};
const ROLE_ALIASES = {
  planejar: 'plan',
  plan: 'plan',
  implementar: 'implement',
  implement: 'implement',
  revisar: 'review',
  review: 'review',
};
const ROLE_ORDER = ['plan', 'implement', 'review'];
const STATUS_ICON = { queued: '…', running: '▶', done: '✓', error: '✗', cancelled: '■', skipped: '–' };
const STATUS_TEXT = {
  queued: 'na fila',
  running: 'executando',
  done: 'concluído',
  error: 'erro',
  cancelled: 'cancelado',
  skipped: 'ignorado',
};
const RUN_STATUS_TEXT = { running: 'em execução', done: 'concluída', error: 'com erro', cancelled: 'cancelada', queued: 'na fila' };

export const HELP = `Uso: ia orquestrar <modo> [opções] [tarefa | -]

Executa vários agentes em modo SOMENTE LEITURA (nada é editado ou executado
no seu projeto) e imprime o resultado final. O progresso vai para o stderr.

Modos:
  comparar     Os agentes respondem à mesma tarefa; um juiz compara (opcional)
  pipeline     Planejar → implementar → revisar, cada etapa com um agente
  maestro      Um coordenador divide a tarefa, os agentes trabalham em paralelo
               e o coordenador integra os resultados
  auto         O Jev decide (risco, clareza e modo); o Hermes, se instalado,
               coordena e escolhe o agente e o modelo de cada subtarefa
               (no pipeline as etapas são fixas, sem coordenador).
               Mostra o plano e pede confirmação (--sim sem terminal)

Outros comandos:
  agentes      Lista os agentes e o que cada um consegue fazer
  historico    Lista as últimas execuções
  ver ID       Mostra o resultado de uma execução (--tudo mostra cada etapa)
  decidir      Pergunta ao TypeSafe Jev o risco, a clareza e o melhor agente/modo
  modelos      Modelos permitidos por agente: "modelos claude opus,sonnet"
               Vale em todos os modos. No maestro o coordenador escolhe na
               lista; onde ninguém escolhe (comparar, pipeline, juiz,
               coordenador) vale o primeiro.
               "modelos claude limpar" volta ao padrão da conta;
               "modelos limpar" apaga todas as listas. Lista ilegível
               interrompe a execução até ser refeita.
  typesafe     status | configurar | testar | ativar | desativar | esquecer

Frente de decisão (TypeSafe Jev, opcional): com "ia typesafe configurar", toda
orquestração passa antes pelo Jev. Bloqueio para a tarefa; confirmação, tarefa
pouco clara ou Jev indisponível param e perguntam. Só o texto da tarefa e os
NOMES dos arquivos da pasta vão ao TypeSafe (nunca o conteúdo); segredos na
tarefa impedem o envio.

Opções:
  -a, --agentes LISTA       Agentes separados por vírgula (comparar e maestro)
                            As opções -a, -j, -e, -c e -n valem só no modo indicado;
                            em outro modo (ou no auto) o comando para, em vez de ignorá-las
  -j, --juiz AGENTE         Juiz do comparar ("auto" escolhe o melhor disponível)
  -e, --etapas LISTA        Etapas do pipeline, ex.: planejar:claude,implementar:copilot,revisar:codex
  -c, --coordenador AGENTE  Coordenador do maestro
  -n, --max-tarefas N       Máximo de subtarefas do maestro (1 a 6, padrão 4)
  -d, --pasta DIR           Pasta de trabalho (padrão: a pasta atual)
  -t, --tempo SEGUNDOS      Tempo limite por etapa (30 a 1800, padrão 600)
      --confirmar           Segue quando o Jev pede confirmação ou mais detalhes
      --sem-jev             Segue quando o Jev está indisponível (nunca ignora um bloqueio;
                            não vale no modo auto, que depende da decisão do Jev)
      --sim                 Com "auto": executa o plano sem perguntar
      --json                Imprime a execução completa em JSON
      --tudo                Com "ver": inclui a saída de cada etapa
  -h, --ajuda               Mostra esta ajuda

A tarefa pode vir como argumentos ou pela entrada padrão ("-").

Exemplos:
  ia orquestrar comparar -a claude,copilot -j auto "Onde fica a validação de login?"
  ia orquestrar pipeline -e planejar:claude,implementar:copilot,revisar:agy "Adicionar cache ao cliente HTTP"
  ia orquestrar maestro -a claude,copilot,opencode "Mapear o projeto e listar riscos"
  ia orquestrar auto "Revisar a segurança do login e propor correções"
  git diff | ia orquestrar comparar -a claude,copilot -j auto -`;

const OPTIONS = {
  agentes: { type: 'string', short: 'a' },
  juiz: { type: 'string', short: 'j' },
  etapas: { type: 'string', short: 'e' },
  coordenador: { type: 'string', short: 'c' },
  'max-tarefas': { type: 'string', short: 'n' },
  pasta: { type: 'string', short: 'd' },
  tempo: { type: 'string', short: 't' },
  json: { type: 'boolean' },
  tudo: { type: 'boolean' },
  confirmar: { type: 'boolean' },
  'sem-jev': { type: 'boolean' },
  sim: { type: 'boolean' },
  ajuda: { type: 'boolean', short: 'h' },
  help: { type: 'boolean' },
};

// A entrada padrao e lida ate um teto: um arquivo enorme mandado por engano (ia orquestrar ... < dump.sql) nao e
// carregado inteiro na memoria. O teto fica bem acima do limite da tarefa, que e conferido depois, sem os espacos das
// pontas.
const STDIN_BYTES = 1024 * 1024;
export async function readStdin(input = process.stdin, limit = STDIN_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > limit) throw new HubError(413, `A entrada padrão é grande demais (máximo ${Math.round(limit / 1024)} KB)`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map((chunk) => (typeof chunk === 'string' ? Buffer.from(chunk) : chunk))).toString('utf8');
}

async function askYesNo(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^(s|sim|y|yes)$/i.test((await rl.question(`${question} [s/N] `)).trim());
  } finally {
    rl.close();
  }
}

// Le a chave sem eco no terminal; pela entrada padrao quando nao ha terminal.
async function readSecretInput({ stdinIsTTY }) {
  if (!stdinIsTTY || typeof process.stdin.setRawMode !== 'function') return (await readStdin()).trim();
  process.stderr.write('Cole a chave de API do TypeSafe (ela nao aparece na tela) e tecle Enter: ');
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
    };
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup();
          resolve(value.trim());
          return;
        }
        if (char === '\u0003') {
          cleanup();
          reject(new HubError(400, 'Cancelado'));
          return;
        }
        value = char === '\u007f' || char === '\b' ? value.slice(0, -1) : value + char;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.resume();
  });
}

const pad = (value, width) => String(value).padEnd(width);
const clock = (ms) => {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};
const seconds = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s` : `${Math.round(ms / 1000)} s`);
const stamp = (ms) => {
  const date = new Date(ms);
  const two = (n) => String(n).padStart(2, '0');
  return `${two(date.getDate())}/${two(date.getMonth() + 1)} ${two(date.getHours())}:${two(date.getMinutes())}`;
};

function splitList(text) {
  return String(text ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function readableAgents(installed) {
  const ready = installed.filter((agent) => agent.installed && agent.orchestrable && agent.reads).map((agent) => agent.id);
  return PREFERENCE.filter((id) => ready.includes(id));
}

function parseSteps(text, fallback) {
  const items = splitList(text);
  if (items.length === 0) return null;
  return items.map((item, index) => {
    const [role, agent] = item.includes(':') ? item.split(':') : [ROLE_ORDER[Math.min(index, 2)], item];
    const mapped = ROLE_ALIASES[role];
    if (!mapped) throw new HubError(400, `Etapa inválida "${item}": use planejar, implementar ou revisar`);
    return { role: mapped, agent: agent || fallback[index % fallback.length] };
  });
}

function fallbackText(run) {
  return run.steps
    .filter((step) => step.status === 'done' && ['agent', 'worker', 'stage', 'coordinator'].includes(step.kind))
    .map((step) => `## ${step.title}\n\n${step.output}`)
    .join('\n\n');
}

function describeRun(run) {
  return `${run.id} · ${MODE_NAMES[run.mode] ?? run.mode} · ${RUN_STATUS_TEXT[run.status] ?? run.status}`;
}

async function findRun(orchestrator, query) {
  await orchestrator.refresh();
  const needle = String(query ?? '').trim();
  if (!needle) throw new HubError(400, 'Informe o ID da execução (veja "ia orquestrar historico")');
  const matches = orchestrator.list().filter((item) => item.id === needle || item.id.includes(needle));
  if (matches.length === 0) throw new HubError(404, `Execução não encontrada: ${needle}`);
  const exact = matches.find((item) => item.id === needle);
  if (!exact && matches.length > 1) throw new HubError(400, `ID ambíguo: ${matches.slice(0, 5).map((item) => item.id).join(', ')}`);
  return orchestrator.get((exact ?? matches[0]).id);
}

// Plano do modo auto: o Jev escolhe o modo; o Hermes (se instalado) coordena e escolhe agente e modelo
// de cada subtarefa. Os agentes que executam sao os que leem arquivos (o Hermes so planeja e integra).
export function autoPlan({ route, installed, readers, policy }) {
  if (readers.length === 0) throw new HubError(400, 'Nenhum agente que lê arquivos está instalado (veja "ia orquestrar agentes")');
  const hermes = installed.some((agent) => agent.id === 'hermes' && agent.installed && agent.orchestrable);
  const lead = readers.includes(route.agent) ? route.agent : readers[0];
  const order = [lead, ...readers.filter((id) => id !== lead)];
  const coordinator = hermes ? 'hermes' : lead;
  const label = (id) => getAgent(id)?.label ?? id;
  const allowedFor = (ids) => Object.fromEntries(Object.entries(policy).filter(([agent]) => ids.includes(agent)));
  // Com coordenador escolhendo, mostra a lista; onde ninguem escolhe, mostra o modelo que vai rodar (o primeiro da lista).
  const modelsText = (allowed, { chosen }) => {
    if (Object.keys(allowed).length === 0) return ' · modelos: padrão de cada conta';
    const each = Object.entries(allowed).map(([agent, names]) => `${agent} (${chosen ? names.join(', ') : names[0]})`);
    return chosen ? ` · modelos: ${each.join(', ')}` : ` · modelo fixo: ${each.join(', ')}; os demais, padrão da conta`;
  };
  const notes = [];
  let spec;
  let text;
  if (route.mode === 'compare' && order.length >= 2) {
    const agents = order.slice(0, 3);
    const models = allowedFor([...agents, coordinator]);
    spec = { mode: 'compare', agents, judge: coordinator, models };
    text = `comparar · ${agents.map(label).join(', ')} · juiz ${label(coordinator)}${modelsText(models, { chosen: false })}`;
  } else if (route.mode === 'pipeline') {
    const steps = ROLE_ORDER.map((role, index) => ({ role, agent: order[index % order.length] }));
    const models = allowedFor(steps.map((step) => step.agent));
    spec = { mode: 'pipeline', steps, models };
    // O pipeline segue em etapas fixas: nao ha coordenador nem escolha de modelo, e o resumo diz isso.
    text = `pipeline · ${steps.map((step) => `${step.role === 'plan' ? 'planejar' : step.role === 'implement' ? 'implementar' : 'revisar'}: ${label(step.agent)}`).join(' → ')} · sem coordenador${modelsText(models, { chosen: false })}`;
  } else if (route.mode === 'direct') {
    // Direto: a subtarefa unica vai para o agente que o Jev indicou; o coordenador so escreve o pedido e escolhe o modelo.
    const models = allowedFor([lead, coordinator]);
    spec = { mode: 'maestro', agents: [lead], coordinator, maxTasks: 1, models };
    text = `direto · agente ${label(lead)} · coordenador ${label(coordinator)} · 1 subtarefa${modelsText(allowedFor([lead]), { chosen: true })}`;
  } else {
    const models = allowedFor([...order, coordinator]);
    spec = { mode: 'maestro', agents: order, coordinator, maxTasks: 4, models };
    text = `maestro · coordenador ${label(coordinator)} · agentes ${order.map(label).join(', ')} · até 4 subtarefas${modelsText(allowedFor(order), { chosen: true })}`;
    if (route.mode === 'compare') notes.push('o Jev sugeriu comparar, que pede 2 agentes que leem arquivos; aqui só há 1');
  }
  // O plano executado pode diferir do que o Jev indicou; quando difere, a linha do plano diz por que. O agente
  // indicado que nao le arquivos (o Hermes) pode ate estar no plano, mas coordenando ou julgando: quem executa e outro,
  // e a linha diz quem.
  if (route.agent && route.agent !== lead) {
    const role = spec.coordinator === route.agent ? 'coordena' : spec.judge === route.agent ? 'julga' : null;
    const executors = (spec.agents ?? []).map(label).join(', ');
    notes.push(
      role
        ? `o Jev indicou ${route.agent} para executar, mas ele não lê arquivos: aqui ele só ${role}, e quem executa é ${executors}`
        : `o Jev indicou ${route.agent}, que não está disponível para ler arquivos aqui`,
    );
  }
  return { spec, summary: `Plano do Jev: ${text} (somente leitura)${notes.length ? ` · atenção: ${notes.join('; ')}` : ''}` };
}

async function modelsCommand(rest, { state, say }) {
  // Vem antes da leitura: e o reparo de uma lista ilegivel.
  if (rest.length === 1 && rest[0].toLowerCase() === 'limpar') {
    await clearModelPolicy(state);
    say('Listas de modelos apagadas: todos os agentes voltam ao modelo padrão da conta.');
    return 0;
  }
  if (rest.length === 0) {
    const policy = await loadModelPolicy(state);
    say('Modelos permitidos por agente na orquestração (o coordenador escolhe dentro da lista; sem escolha, vale o primeiro):');
    for (const agent of describeAgents('').filter((item) => supportsModel(item.id))) {
      say(`  ${pad(agent.id, 9)} ${policy[agent.id]?.join(', ') ?? '(padrão da conta)'}`);
    }
    say('Defina com: ia orquestrar modelos claude opus,sonnet  ·  limpe com: ia orquestrar modelos claude limpar  ·  apague todas com: ia orquestrar modelos limpar');
    return 0;
  }
  const [agent, list = '', ...extra] = rest;
  if (extra.length > 0 || !list) throw new HubError(400, 'Uso: ia orquestrar modelos <agente> <modelo1,modelo2|limpar>  ou  ia orquestrar modelos limpar');
  const id = String(agent).toLowerCase();
  const names = list.toLowerCase() === 'limpar' ? [] : list.split(',');
  // Le, troca a lista deste agente e grava sob a mesma trava: outro terminal alterando ao mesmo tempo nao se perde.
  const next = await updateModelPolicy(state, (current) => withAgentModels(current, id, names));
  say(next[id] ? `${id}: ${next[id].join(', ')}` : `${id}: padrão da conta`);
  return 0;
}

/** Identidade do codigo do painel instalado; o webui.sh grava a mesma conta em web/painel.build quando o painel sobe. */
export async function panelBuild(hubDir = HERE) {
  const hash = createHash('sha256');
  for (const file of PANEL_CODE) hash.update(await readFile(path.join(hubDir, file)));
  return hash.digest('hex');
}

/**
 * true quando ha um painel aberto que subiu com um codigo diferente do instalado. O processo carrega o codigo ao
 * subir: um painel aberto antes de uma atualizacao segue com o antigo, sem a frente de decisao, ate ser reiniciado.
 */
export async function panelOutdated(state, { hubDir = HERE, procDir = '/proc' } = {}) {
  const web = path.join(state, 'web');
  try {
    const pid = (await readFile(path.join(web, 'painel.pid'), 'utf8')).trim();
    if (!/^[1-9][0-9]*$/.test(pid)) return false;
    const cmdline = (await readFile(path.join(procDir, pid, 'cmdline'), 'utf8')).replaceAll('\0', ' ');
    if (!cmdline.includes('termux-ai/hub/server.mjs')) return false;
  } catch {
    return false; // nao ha painel aberto
  }
  const recorded = await readFile(path.join(web, 'painel.build'), 'utf8').then((text) => text.trim(), () => '');
  const current = await panelBuild(hubDir).catch(() => null);
  return recorded !== current;
}

const PANEL_OUTDATED_NOTICE = [
  'Aviso: o painel aberto ainda roda o código de antes da última atualização e NÃO consulta o Jev.',
  'Reiniciar encerra as sessões de agente abertas nele. Quando puder, no Termux: ia web stop && ia web start',
];

// Comando que executa a sugestao do Jev. Cada modo escolhe o agente por uma opcao diferente: -a troca a equipe
// inteira (e um unico agente nao compara nem executa por todos), entao o agente sugerido entra como juiz ou coordenador.
function followUp(route) {
  switch (route.mode) {
    case 'direct':
      return `ia ${route.agent ?? 'claude'}`;
    case 'compare':
      return `ia orquestrar comparar${route.agent ? ` -j ${route.agent}` : ''} "<tarefa>"`;
    case 'pipeline':
      return 'ia orquestrar pipeline "<tarefa>"';
    default:
      return `ia orquestrar maestro${route.agent ? ` -c ${route.agent}` : ''} "<tarefa>"`;
  }
}

// Frente de decisao: true quando a tarefa pode seguir para os agentes.
async function passGate({ result, values, canAsk, ask, warn }) {
  if (result.status === 'disabled') return true;
  warn(describeGate(result));
  if (result.status === 'secret') return false;
  if (result.status === 'unavailable') {
    // Sao dois riscos, e cada um pede o seu aceite: seguir sem a decisao do Jev (--sem-jev) e seguir com a verificacao
    // local dos nomes de arquivos incompleta (--confirmar). No terminal, a pergunta nomeia o que falta aceitar.
    const missing = [
      ...(values['sem-jev'] ? [] : [{ what: 'sem a decisão do Jev', flag: '--sem-jev' }]),
      ...(result.unverified && !values.confirmar ? [{ what: 'com a verificação local incompleta', flag: '--confirmar' }] : []),
    ];
    if (values['sem-jev']) warn('Seguindo sem a decisão do Jev, a pedido (--sem-jev).');
    if (missing.length === 0) return true;
    if (canAsk) return ask(`Seguir ${missing.map((item) => item.what).join(' e ')}?`);
    warn(`Parado. Para seguir ${missing.map((item) => item.what).join(' e ')}, repita com ${missing.map((item) => item.flag).join(' e ')}.`);
    return false;
  }
  const { verdict } = result.decision;
  if (verdict === 'allow') return true;
  if (verdict === 'block') {
    warn('Nada foi executado. Reformule a tarefa: o bloqueio do Jev não tem atalho para ignorar.');
    return false;
  }
  if (values.confirmar) return true;
  if (canAsk) return ask('Seguir mesmo assim?');
  warn('Parado. Para seguir, repita com --confirmar.');
  return false;
}

async function typesafeCommand(action = 'status', { state, env, say, warn, readSecret, stdinIsTTY, fetchImpl, panelCheck }) {
  // Ativar o Jev com um painel antigo aberto daria a impressao de protecao onde ela ainda nao existe.
  const warnOutdatedPanel = async () => {
    if (await panelCheck(state)) for (const line of PANEL_OUTDATED_NOTICE) warn(line);
  };
  if (action === 'status') {
    const config = await loadJevConfig({ state, env });
    say(`TypeSafe Jev: ${config.enabled ? 'ativo (toda orquestração passa antes pelo Jev)' : 'desativado'}`);
    say(`Chave: ${{ arquivo: 'salva em arquivo privado', ambiente: 'da variável TYPESAFE_API_KEY', invalida: 'inválida', ausente: 'não configurada' }[config.keySource]}`);
    say(`Modelo: ${config.model}`);
    if (config.configError) say(`Atenção: ${config.configError}. Até lá, toda orquestração pede confirmação.`);
    if (config.enabled) await warnOutdatedPanel();
    if (!config.key) say('Crie uma chave em https://console.typesafe.ai e execute: ia typesafe configurar');
    return 0;
  }
  if (action === 'configurar') {
    // Chave e ativacao numa alteracao so: outro terminal em "esquecer" entra antes ou depois, nunca no meio.
    await configureJev(state, await readSecret({ stdinIsTTY }));
    say('Chave salva em arquivo privado e frente de decisão ativada.');
    say('Confira a conexão com: ia typesafe testar');
    await warnOutdatedPanel();
    return 0;
  }
  if (action === 'ativar') {
    await enableJev(state, { env });
    say('Frente de decisão ativada.');
    await warnOutdatedPanel();
    return 0;
  }
  if (action === 'desativar') {
    await saveJevConfig(state, { enabled: false });
    say('Frente de decisão desativada: as orquestrações seguem sem o Jev.');
    return 0;
  }
  if (action === 'esquecer') {
    await forgetJev(state);
    say('Chave apagada e frente de decisão desativada.');
    return 0;
  }
  if (action === 'testar') {
    try {
      const { models } = await checkJev(await loadJevConfig({ state, env }), { fetchImpl });
      say(`Conexão com o TypeSafe ok${models.length ? `; modelos: ${models.join(', ')}` : ''}.`);
      return 0;
    } catch (error) {
      warn(`Erro: ${error.message}`);
      return 4;
    }
  }
  warn('Uso: ia typesafe status | configurar | testar | ativar | desativar | esquecer');
  return 2;
}

export async function run(
  argv,
  {
    out = process.stdout,
    err = process.stderr,
    readInput = readStdin,
    stdinIsTTY = Boolean(process.stdin.isTTY),
    env = process.env,
    cwd = process.cwd(),
    orchestrator = null,
    describe = describeAgents,
    signals = process,
    gate = gateTask,
    recheck = localSecrets,
    ask = askYesNo,
    readSecret = readSecretInput,
    fetchImpl = fetch,
    panelCheck = panelOutdated,
  } = {},
) {
  const say = (text = '') => out.write(`${text}\n`);
  const warn = (text = '') => err.write(`${text}\n`);

  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    warn(`Erro: ${error.message}`);
    warn('Veja "ia orquestrar --ajuda".');
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.ajuda || values.help || !command || command === 'ajuda' || command === 'help') {
    say(HELP);
    return 0;
  }

  const state = env.TERMUX_AI_HUB_STATE || path.join(os.homedir(), '.local', 'share', 'termux-ai');
  if (command === 'modelos') {
    try {
      return await modelsCommand(rest, { state, say });
    } catch (error) {
      warn(`Erro: ${error.message}`);
      return 2;
    }
  }
  if (command === 'typesafe') {
    try {
      return await typesafeCommand(rest[0], { state, env, say, warn, readSecret, stdinIsTTY, fetchImpl, panelCheck });
    } catch (error) {
      warn(`Erro: ${error.message}`);
      return 2;
    }
  }
  const orch =
    orchestrator ??
    new Orchestrator({
      dir: path.join(state, 'runs'),
      maxParallel: clampInt(env.TERMUX_AI_HUB_MAX_PARALLEL, 1, 8, 4),
    });
  const installed = describe();

  try {
    await orch.init();

    if (command === 'agentes') {
      say('Agentes para orquestração (todos em modo somente leitura):');
      for (const agent of installed.filter((item) => item.orchestrable)) {
        const status = agent.installed ? 'instalado' : 'não instalado';
        const files = agent.reads ? 'lê arquivos' : 'sem acesso a arquivos';
        say(`  ${pad(agent.id, 9)} ${pad(agent.label, 15)} ${pad(status, 14)} ${pad(files, 22)} ${agent.guard}`);
      }
      return 0;
    }

    if (command === 'historico' || command === 'histórico') {
      await orch.refresh();
      const runs = orch.list().slice(0, 20);
      if (runs.length === 0) {
        say('Nenhuma execução ainda.');
        return 0;
      }
      say(`${pad('ID', 23)} ${pad('MODO', 9)} ${pad('STATUS', 12)} ${pad('QUANDO', 12)} TAREFA`);
      for (const item of runs) {
        const task = item.prompt.replace(/\s+/g, ' ').slice(0, 50);
        say(`${pad(item.id, 23)} ${pad(MODE_NAMES[item.mode] ?? item.mode, 9)} ${pad(RUN_STATUS_TEXT[item.status] ?? item.status, 12)} ${pad(stamp(item.createdAt), 12)} ${task}`);
      }
      return 0;
    }

    if (command === 'ver') {
      const found = await findRun(orch, rest[0]);
      if (values.json) {
        say(JSON.stringify(found, null, 2));
        return 0;
      }
      warn(describeRun(found));
      if (values.tudo) {
        for (const step of found.steps) {
          say(`=== ${step.title} (${STATUS_TEXT[step.status] ?? step.status}${step.durationMs ? `, ${seconds(step.durationMs)}` : ''}) ===`);
          say(step.output || step.error || '(sem saída)');
          say();
        }
      } else {
        say(found.result || fallbackText(found) || found.error || '(sem resultado)');
      }
      return found.status === 'done' ? 0 : 1;
    }

    const mode = command === 'decidir' ? 'decide' : MODE_ALIASES[command];
    if (!mode) {
      warn(`Comando desconhecido: ${command}`);
      warn('Use comparar, pipeline, maestro, agentes, historico ou ver. Veja "ia orquestrar --ajuda".');
      return 2;
    }
    // Antes de ler a tarefa e de consultar o Jev: com uma opcao que nao vale no modo, nada sai do aparelho.
    const stray = Object.keys(MANUAL_OPTIONS).filter((name) => values[name] !== undefined && !MODE_OPTIONS[mode].includes(name));
    if (stray.length > 0) {
      const flags = stray.map((name) => `${MANUAL_OPTIONS[name]}/--${name}`).join(', ');
      warn(`Erro: ${flags} não ${stray.length > 1 ? 'valem' : 'vale'} em "${command}" e não ${stray.length > 1 ? 'seriam respeitadas' : 'seria respeitada'}; nada foi executado.`);
      warn(MODE_HINT[mode]);
      return 2;
    }

    let prompt = rest.join(' ').trim();
    let fromStdin = false;
    if (rest.length === 1 && rest[0] === '-') {
      prompt = (await readInput()).trim();
      fromStdin = true;
    } else if (rest.length === 0 && !stdinIsTTY) {
      prompt = (await readInput()).trim();
      fromStdin = true;
    }
    if (!prompt) {
      warn('Erro: informe a tarefa (argumentos ou entrada padrão com "-").');
      return 2;
    }
    // Antes da verificacao de segredos e da consulta ao Jev, em todos os comandos (o modo auto e o "decidir" nao
    // montam o pedido antes): uma tarefa acima do limite nao rodaria, e conferir um texto enorme so faria esperar.
    if (Buffer.byteLength(prompt) > TASK_BYTES) throw new HubError(400, TASK_TOO_LARGE);

    const dir = path.resolve(cwd, values.pasta ?? '.');
    if (!(await stat(dir).then((info) => info.isDirectory(), () => false))) {
      warn(`Erro: pasta não encontrada: ${dir}`);
      return 2;
    }

    const installedIds = installed.filter((agent) => agent.installed && agent.orchestrable).map((agent) => agent.id);
    if (mode === 'decide') {
      const result = await gate({ task: prompt, dir, agents: installedIds, state, env, fetchImpl, force: true });
      say(describeGate(result));
      if (result.status === 'decided') {
        const { route, verdict } = result.decision;
        if (verdict !== 'block') {
          say(`Para seguir: ${followUp(route)}`);
          say('Ou deixe o Jev decidir e o coordenador conduzir: ia orquestrar auto "<tarefa>"');
        }
        return { allow: 0, confirm: 1, unclear: 1, block: 3 }[verdict];
      }
      return result.status === 'secret' ? 3 : 4;
    }

    // Lida antes da consulta ao Jev: com a lista ilegivel a execucao nao segue, entao a tarefa nem sai do aparelho.
    const policy = await loadModelPolicy(state);
    const canAsk = stdinIsTTY && !fromStdin;
    const defaults = readableAgents(installed);
    if (defaults.length === 0 && !values.agentes && !values.etapas) {
      throw new HubError(400, 'Nenhum agente instalado para orquestrar (veja "ia orquestrar agentes")');
    }
    let spec = { mode, prompt, dir, timeoutSec: clampInt(values.tempo, 30, 1800, 600) };
    if (mode !== 'auto') {
      // Pedido escolhido a mao: montado e validado antes da consulta ao Jev. O que nao pode rodar (um agente so para
      // comparar, agente desconhecido ou nao instalado) para aqui, sem enviar a tarefa nem os nomes de arquivos e sem
      // pedir confirmacao de uma execucao que nao aconteceria.
      if (values.agentes && !splitList(values.agentes).length) throw new HubError(400, 'A lista de agentes está vazia');
      const chosen = values.agentes ? splitList(values.agentes) : defaults;
      // Mesma regra do painel e do modo auto, em todos os modos: agente com lista so roda com um modelo dela.
      spec.models = policy;
      if (mode === 'compare') {
        spec.agents = chosen;
        if (values.juiz) spec.judge = values.juiz.toLowerCase() === 'auto' ? defaults[0] : values.juiz.toLowerCase();
      } else if (mode === 'maestro') {
        spec.agents = chosen;
        if (values.coordenador) spec.coordinator = values.coordenador.toLowerCase();
        if (values['max-tarefas']) spec.maxTasks = clampInt(values['max-tarefas'], 1, 6, 4);
      } else {
        const pool = defaults.length ? defaults : chosen;
        spec.steps = parseSteps(values.etapas, pool) ?? ROLE_ORDER.map((role, index) => ({ role, agent: pool[index % Math.max(1, pool.length)] }));
      }
      for (const agent of [...(spec.agents ?? []), ...(spec.steps ?? []).map((step) => step.agent)]) {
        if (!getAgent(agent)) throw new HubError(400, `Agente desconhecido: ${agent}`);
      }
      orch.plan(spec);
    }

    const verdict = await gate({ task: prompt, dir, agents: installedIds, state, env, fetchImpl });
    if (mode === 'auto' && verdict.status === 'disabled') {
      warn('O modo auto precisa do Jev como decisor. Ative com: ia typesafe configurar');
      return 2;
    }
    if (mode === 'auto' && verdict.status === 'unavailable') {
      // Sem decisao nao ha plano do Jev: o modo auto nao inventa um. --sem-jev vale so para os modos escolhidos a mao.
      warn(describeGate(verdict));
      warn('Parado: o modo auto depende da decisão do Jev. Tente de novo ou escolha o modo: comparar, pipeline ou maestro.');
      return 3;
    }
    if (!(await passGate({ result: verdict, values, canAsk, ask, warn }))) return 3;

    if (mode === 'auto') {
      // O plano do modo auto vem depois: e a decisao do Jev que escolhe o modo e o agente.
      const plan = autoPlan({ route: verdict.decision.route, installed, readers: defaults, policy });
      spec = { ...plan.spec, prompt, dir, timeoutSec: spec.timeoutSec };
      warn(plan.summary);
      if (!values.sim) {
        if (!canAsk) {
          warn('Parado. Para executar este plano sem terminal, repita com --sim.');
          return 3;
        }
        if (!(await ask('Executar este plano?'))) return 3;
      }
    }

    // Entre a decisao e a execucao houve espera (pergunta, plano): a pasta pode ter ganho um arquivo com segredo no
    // nome. Segredo nao tem atalho, entao a verificacao local e repetida aqui, sem nova consulta ao Jev. Vale a
    // decisao tomada com o Jev ativo, mesmo que ele tenha sido desligado em outro terminal durante a espera.
    if (verdict.status !== 'disabled') {
      const late = await recheck({ task: prompt, dir });
      if (late.secrets.length > 0) {
        warn(describeLateSecret(late.secrets));
        return 3;
      }
      // Incompleta sem que a pessoa tenha sido avisada na decisao, ou deixando sem conferir outras pastas: nada segue.
      // Na proxima tentativa ela e avisada. Sem identidade do que ficou sem conferir nao ha como comparar: tambem para.
      if (late.unverified && (!late.unverifiedId || late.unverifiedId !== verdict.unverifiedId)) {
        warn(describeLateUnverified(late.unverified));
        return 3;
      }
    }
    const run = orch.start(spec);
    const started = Date.now();
    const seen = new Map();
    const report = (current) => {
      if (current.id !== run.id) return;
      for (const step of current.steps) {
        if (seen.get(step.id) === step.status || step.status === 'pending') continue;
        seen.set(step.id, step.status);
        const icon = STATUS_ICON[step.status] ?? '•';
        const detail =
          step.status === 'done'
            ? ` (${seconds(step.durationMs ?? 0)})`
            : step.status === 'error' && step.error
              ? `: ${step.error}`
              : '';
        warn(`[${clock(Date.now() - started)}] ${icon} ${step.title} — ${STATUS_TEXT[step.status] ?? step.status}${detail}`);
      }
    };
    warn(`Execução ${run.id} (${MODE_NAMES[spec.mode]}, somente leitura) em ${dir}`);
    orch.on('update', report);
    report(run);
    const onInterrupt = () => {
      warn('Cancelando…');
      try {
        orch.cancel(run.id);
      } catch {
        // a execucao ja terminou
      }
    };
    signals.once?.('SIGINT', onInterrupt);
    signals.once?.('SIGTERM', onInterrupt);
    signals.once?.('SIGHUP', onInterrupt);
    await orch.wait(run.id);
    orch.off('update', report);
    signals.off?.('SIGINT', onInterrupt);
    signals.off?.('SIGTERM', onInterrupt);
    signals.off?.('SIGHUP', onInterrupt);
    report(run);

    if (values.json) {
      say(JSON.stringify(run, null, 2));
    } else if (run.status === 'done') {
      say(run.result || fallbackText(run));
    } else {
      warn(`Erro: ${run.error || 'a execução não terminou'}`);
      const partial = fallbackText(run);
      if (partial) {
        warn('Respostas parciais recebidas:');
        say(partial);
      }
    }
    warn(`Execução ${run.id}: ${RUN_STATUS_TEXT[run.status] ?? run.status} em ${seconds(Date.now() - started)}. Veja de novo com: ia orquestrar ver ${run.id}`);
    return run.status === 'done' ? 0 : run.status === 'cancelled' ? 130 : 1;
  } catch (error) {
    if (error instanceof HubError) {
      warn(`Erro: ${error.message}`);
      return 2;
    }
    throw error;
  } finally {
    await orch.shutdown?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`ia orquestrar: ${error?.stack ?? error}\n`);
      process.exit(1);
    },
  );
}
