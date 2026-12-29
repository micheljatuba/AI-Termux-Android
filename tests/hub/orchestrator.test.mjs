import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { READONLY_PREAMBLE } from '../../scripts/hub/agents.mjs';
import {
  Orchestrator,
  describeFailure,
  normalizeSpec,
  parseMaestroPlan,
  runHeadless,
} from '../../scripts/hub/orchestrator.mjs';
import { HubError } from '../../scripts/hub/util.mjs';
import { waitUntil } from './helpers.mjs';

const ALL = ['copilot', 'claude', 'codex', 'agy', 'opencode', 'hermes'];
const POSIX = process.platform !== 'win32';

const ok = (output, extra = {}) => ({ ok: true, output, error: '', code: 0, timedOut: false, cancelled: false, durationMs: 5, ...extra });
const bad = (error, extra = {}) => ({ ok: false, output: '', error, code: 1, timedOut: false, cancelled: false, durationMs: 5, ...extra });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const removeTree = (dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

async function setup(handlers = {}, options = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hub-orch-'));
  const work = path.join(base, 'work');
  await mkdir(work);
  const calls = [];
  const runAgent = async (call) => {
    calls.push(call);
    const handler = handlers[call.agent];
    return handler ? handler(call, calls) : bad('sem handler');
  };
  const runsDir = path.join(base, 'runs');
  const orchestrator = new Orchestrator({ dir: runsDir, runAgent, installedAgents: () => ALL, persistDelayMs: 5, ...options });
  await orchestrator.init();
  return {
    base,
    work,
    calls,
    runsDir,
    orchestrator,
    cleanup: async () => {
      await orchestrator.shutdown();
      await removeTree(base);
    },
  };
}

async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => child.on('close', resolve));
  return child.pid;
}

test('comparar: agentes respondem e o juiz recebe todas as respostas', async () => {
  const env = await setup({
    claude: () => ok('RESPOSTA-CLAUDE'),
    copilot: () => ok('RESPOSTA-COPILOT'),
    codex: ({ prompt }) => ok(`VEREDITO ${prompt.includes('RESPOSTA-CLAUDE') && prompt.includes('RESPOSTA-COPILOT')}`),
  });
  try {
    const events = [];
    env.orchestrator.on('update', (run) => events.push(run.rev));
    env.orchestrator.on('finish', (run) => events.push(`fim:${run.status}`));
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'Qual a capital?', dir: env.work, agents: ['claude', 'copilot'], judge: 'codex' });
    await env.orchestrator.wait(run.id);

    assert.equal(run.status, 'done');
    assert.deepEqual(run.steps.map((step) => [step.kind, step.agent, step.status]), [
      ['agent', 'claude', 'done'],
      ['agent', 'copilot', 'done'],
      ['judge', 'codex', 'done'],
    ]);
    assert.equal(run.result, 'VEREDITO true');
    for (const call of env.calls) {
      assert.ok(call.prompt.startsWith(READONLY_PREAMBLE), 'todo prompt começa com o aviso de somente leitura');
      assert.equal(call.dir, env.work);
      assert.equal(call.timeoutMs, 600000);
    }
    assert.ok(env.calls.find((call) => call.agent === 'claude').prompt.includes('Qual a capital?'));
    assert.equal(events.at(-1), 'fim:done');
    assert.ok(run.rev >= 6);

    const saved = JSON.parse(await readFile(path.join(env.runsDir, run.id, 'run.json'), 'utf8'));
    assert.equal(saved.status, 'done');
    assert.equal(saved.result, 'VEREDITO true');
    if (POSIX) assert.equal((await stat(path.join(env.runsDir, run.id, 'run.json'))).mode & 0o777, 0o600);
    assert.equal(env.orchestrator.list()[0].id, run.id);
    assert.deepEqual(env.orchestrator.list()[0].agents, ['claude', 'copilot', 'codex']);
  } finally {
    await env.cleanup();
  }
});

test('comparar: se só um agente responde, o juiz é ignorado', async () => {
  const env = await setup({ claude: () => ok('SO-EU'), copilot: () => bad('Saiu com código 1: ERROR boom'), codex: () => ok('NAO-DEVE-RODAR') });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'], judge: 'codex' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.deepEqual(run.steps.map((step) => step.status), ['done', 'error', 'skipped']);
    assert.equal(run.result, 'SO-EU');
    assert.ok(!env.calls.some((call) => call.agent === 'codex'));
  } finally {
    await env.cleanup();
  }
});

test('comparar: sem respostas é erro e sem juiz não há resultado único', async () => {
  const env = await setup({ claude: () => bad('falhou'), copilot: () => bad('falhou também'), codex: () => ok('A'), agy: () => ok('B') });
  try {
    const failed = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'], judge: 'codex' });
    await env.orchestrator.wait(failed.id);
    assert.equal(failed.status, 'error');
    assert.equal(failed.error, 'Nenhum agente respondeu');
    assert.equal(failed.steps.at(-1).status, 'skipped');

    const plain = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['codex', 'agy'] });
    await env.orchestrator.wait(plain.id);
    assert.equal(plain.status, 'done');
    assert.equal(plain.result, '');
    assert.deepEqual(plain.steps.map((step) => step.output), ['A', 'B']);
  } finally {
    await env.cleanup();
  }
});

test('comparar: se o juiz falha, a execução é erro mas as respostas ficam salvas', async () => {
  const env = await setup({ claude: () => ok('A'), copilot: () => ok('B'), codex: () => bad('cota esgotada') });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'], judge: 'codex' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'error');
    assert.match(run.error, /O juiz falhou: cota esgotada/);
    assert.equal(run.steps[0].output, 'A');
  } finally {
    await env.cleanup();
  }
});

test('pipeline: cada etapa recebe a saída da anterior', async () => {
  const env = await setup({
    claude: () => ok('PLANO-DO-CLAUDE'),
    copilot: ({ prompt }) => ok(`CODIGO[${prompt.includes('PLANO-DO-CLAUDE')}]`),
    agy: ({ prompt }) => ok(`REVISAO[${prompt.includes('CODIGO[true]')}]`),
  });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: 'Criar cache',
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'implement' },
        { agent: 'agy', role: 'review' },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.equal(run.result, 'REVISAO[true]');
    assert.deepEqual(run.steps.map((step) => step.title), [
      '1. Planejar · Claude Code',
      '2. Propor implementação · GitHub Copilot',
      '3. Revisar · Antigravity',
    ]);
    assert.ok(env.calls[0].prompt.includes('Criar cache'));
    assert.ok(!env.calls[0].prompt.includes('Resultado da etapa anterior'));
  } finally {
    await env.cleanup();
  }
});

test('pipeline: uma etapa que falha interrompe as seguintes', async () => {
  const env = await setup({ claude: () => ok('PLANO'), copilot: () => bad('Tempo esgotado (60 s)'), agy: () => ok('nunca') });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: 'x',
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'implement' },
        { agent: 'agy', role: 'review' },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'error');
    assert.match(run.error, /Etapa "2\. Propor implementação · GitHub Copilot" falhou: Tempo esgotado/);
    assert.deepEqual(run.steps.map((step) => step.status), ['done', 'error', 'skipped']);
    assert.equal(run.result, '');
    assert.ok(!env.calls.some((call) => call.agent === 'agy'));
  } finally {
    await env.cleanup();
  }
});

test('pipeline: etapa personalizada aceita {{tarefa}}, {{anterior}} e {{passo1}}', async () => {
  const env = await setup({ claude: () => ok('PLANO'), copilot: () => ok('FEITO'), codex: () => ok('REVISTO') });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: 'Criar cache',
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'custom', prompt: 'Resuma {{passo1}} para {{tarefa}} (anterior: {{anterior}})' },
        // Cada {{passoN}} traz o resultado da etapa N, que nem sempre e a anterior.
        { agent: 'codex', role: 'custom', prompt: 'P1={{passo1}} P2={{passo2}} A={{anterior}} P3={{passo3}}.' },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.ok(env.calls[1].prompt.includes('Resuma PLANO para Criar cache (anterior: PLANO)'));
    assert.ok(env.calls[2].prompt.endsWith('P1=PLANO P2=FEITO A=FEITO P3=.'), env.calls[2].prompt.slice(-80));
  } finally {
    await env.cleanup();
  }
});

const PLAN = '```json\n{"tarefas":[{"agente":"claude","titulo":"Mapear","prompt":"Liste os arquivos"},{"agente":"copilot","titulo":"Riscos","prompt":"Liste os riscos"}]}\n```';

test('etapa personalizada: "$&", "$\'" e marcadores dentro dos textos não são reinterpretados', async () => {
  const output = "SAIDA $& e $' e $` e $1 e {{tarefa}} e $$";
  const task = "Tarefa com $& e $' e $` e $$ e {{anterior}}";
  const env = await setup({ claude: () => ok(output), copilot: () => ok('FEITO') });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: task,
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'custom', prompt: 'T=<{{tarefa}}> A=<{{anterior}}> P=<{{passo1}}>' },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.ok(env.calls[1].prompt.includes(`T=<${task}> A=<${output}> P=<${output}>`), env.calls[1].prompt);
  } finally {
    await env.cleanup();
  }
});

test('pipeline: a instrucao personalizada no limite chega inteira ao agente', async () => {
  const instruction = `${'x'.repeat(3984)} NAO APAGUE NADA`;
  assert.equal(instruction.length, 4000);
  const env = await setup({ claude: () => ok('PLANO'), copilot: () => ok('FEITO') });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: 'tarefa',
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'custom', prompt: `  ${instruction}  ` },
      ],
    });
    assert.equal(run.options.steps[1].prompt, instruction);
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.ok(env.calls[1].prompt.includes(instruction), 'o agente recebe a instrucao ate o fim');
  } finally {
    await env.cleanup();
  }
});

test('pipeline: marcadores preenchidos nunca cortam o que o usuario escreveu; quem encolhe e o texto inserido', async () => {
  const KB = 1024;
  const big = 'P'.repeat(20 * KB);
  const instruction = '{{anterior}}{{anterior}}{{anterior}} NAO APAGUE NADA';
  const env = await setup({ claude: () => ok(big), copilot: () => ok('FEITO') });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: 'tarefa',
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'custom', prompt: instruction },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    const { prompt } = env.calls[1];
    assert.ok(prompt.endsWith(' NAO APAGUE NADA'), 'a restricao do fim da instrucao chega ao agente');
    const filled = prompt.slice(prompt.indexOf('## Sua etapa:')).split('\n').slice(1).join('\n');
    // O espaco da instrucao (40 KB) e dividido entre os tres marcadores; cada copia encolhe com aviso.
    assert.equal(Buffer.byteLength(filled), 40 * KB);
    assert.equal(filled.split('[... truncado ...]').length - 1, 3);
    // O resultado da etapa anterior tambem vai inteiro, na secao propria do pedido.
    assert.ok(prompt.includes(`\n${big}\n`));
  } finally {
    await env.cleanup();
  }
});

test('pipeline: com um marcador so, o texto inserido usa todo o espaco da instrucao', async () => {
  const KB = 1024;
  const plan = `${'P'.repeat(30 * KB - 3)}FIM`;
  const task = `${'T'.repeat(30 * KB - 3)}FIM`;
  const env = await setup({ claude: () => ok(plan), copilot: () => ok('FEITO'), codex: () => ok('FEITO') });
  try {
    const run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: task,
      dir: env.work,
      steps: [
        { agent: 'claude', role: 'plan' },
        { agent: 'copilot', role: 'custom', prompt: 'Resuma: {{passo1}} [fim da instrucao]' },
        { agent: 'codex', role: 'custom', prompt: 'Repita: {{tarefa}} [fim da instrucao]' },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.ok(env.calls[1].prompt.endsWith(`Resuma: ${plan} [fim da instrucao]`), 'o resultado de 30 KB entra inteiro');
    assert.ok(env.calls[2].prompt.endsWith(`Repita: ${task} [fim da instrucao]`), 'a tarefa de 30 KB entra inteira');
    // E um resultado maior que o espaco e cortado com aviso, sem tocar no texto da instrucao.
    assert.ok(Buffer.byteLength(env.calls[1].prompt) < 96 * KB);
  } finally {
    await env.cleanup();
  }
});

test('maestro: o coordenador divide, os agentes executam e ele integra', async () => {
  const env = await setup({
    claude: ({ prompt }) => {
      if (prompt.includes('maestro de uma equipe')) return ok(PLAN);
      if (prompt.includes('Liste os arquivos')) return ok('ARQUIVOS');
      return ok(`INTEGRADO[${prompt.includes('ARQUIVOS') && prompt.includes('RISCOS')}]`);
    },
    copilot: () => ok('RISCOS'),
  });
  try {
    const run = env.orchestrator.start({ mode: 'maestro', prompt: 'Analise o projeto', dir: env.work, agents: ['claude', 'copilot'], coordinator: 'claude' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.deepEqual(run.steps.map((step) => step.kind), ['coordinator', 'worker', 'worker', 'integrate']);
    assert.deepEqual(run.steps.map((step) => step.id), ['s1', 's2', 's3', 's4']);
    assert.deepEqual(run.steps.slice(1, 3).map((step) => step.subtask), ['Mapear', 'Riscos']);
    assert.equal(run.result, 'INTEGRADO[true]');
    assert.ok(env.calls.every((call) => call.prompt.startsWith(READONLY_PREAMBLE)));
    // O coordenador e avisado do limite de cada subtarefa: acima dele o plano e recusado, nao cortado.
    assert.match(env.calls[0].prompt, /com no máximo 4000 caracteres/);
  } finally {
    await env.cleanup();
  }
});

test('maestro: subtarefa escrita por coordenador que le arquivos chega sem rede a quem a recebe', async () => {
  const plan = '```json\n{"tarefas":[{"agente":"hermes","titulo":"Pesquisar","prompt":"Procure a documentacao"},{"agente":"copilot","titulo":"Riscos","prompt":"Liste os riscos"}]}\n```';
  const planner = ({ prompt }) => ok(prompt.includes('maestro de uma equipe') ? plan : 'INTEGRADO');
  const env = await setup({ claude: planner, hermes: planner, copilot: () => ok('RISCOS') });
  const offlineOf = () => env.calls.splice(0).map((call) => [call.agent, call.offline]);
  const spec = { mode: 'maestro', prompt: 'Analise o projeto', dir: env.work, agents: ['hermes', 'copilot'] };
  try {
    // Coordenador que le arquivos (Claude): o texto de cada subtarefa pode trazer o que estava no repositorio, e o
    // Hermes que a recebe roda sem rede, como o que recebe respostas de outros agentes.
    let run = env.orchestrator.start({ ...spec, coordinator: 'claude' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done', run.error);
    let calls = offlineOf();
    assert.deepEqual(calls[0], ['claude', false], 'plano: so a tarefa');
    assert.deepEqual(calls.slice(1, -1).sort(), [['copilot', true], ['hermes', true]], 'subtarefas escritas por quem leu o projeto');
    assert.deepEqual(calls.at(-1), ['claude', true], 'integracao');

    // Coordenador que nao le arquivos (Hermes): a subtarefa nao tem como trazer o que esta no projeto.
    run = env.orchestrator.start({ ...spec, coordinator: 'hermes' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done', run.error);
    calls = offlineOf();
    assert.deepEqual(calls[0], ['hermes', false], 'plano');
    assert.deepEqual(calls.slice(1, -1).sort(), [['copilot', false], ['hermes', false]], 'subtarefas escritas por quem nao leu o projeto');
    assert.deepEqual(calls.at(-1), ['hermes', true], 'integracao');
  } finally {
    await env.cleanup();
  }
});

test('respostas de outros agentes: a etapa que as recebe e marcada, para rodar sem rede', async () => {
  const env = await setup({
    claude: ({ prompt }) => ok(prompt.includes('maestro de uma equipe') ? PLAN : 'RESPOSTA-CLAUDE'),
    copilot: () => ok('RESPOSTA-COPILOT'),
    hermes: ({ prompt }) => ok(prompt.includes('maestro de uma equipe') ? PLAN : 'RESPOSTA-HERMES'),
  });
  const offlineOf = (run) => env.calls.splice(0).map((call) => [call.agent, call.offline, run.steps.length > 0]);
  try {
    // Comparar: quem responde a tarefa nao recebe texto de ninguem; o juiz recebe as respostas de quem leu o projeto.
    let run = env.orchestrator.start({ mode: 'compare', prompt: 'Explique', dir: env.work, agents: ['claude', 'copilot'], judge: 'hermes' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.deepEqual(offlineOf(run).sort(), [
      ['claude', false, true],
      ['copilot', false, true],
      ['hermes', true, true],
    ]);

    // Maestro: o plano sai so da tarefa; a integracao recebe o que as subtarefas devolveram.
    run = env.orchestrator.start({ mode: 'maestro', prompt: 'Analise o projeto', dir: env.work, agents: ['claude', 'copilot'], coordinator: 'hermes' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    const maestro = offlineOf(run);
    assert.deepEqual(maestro[0], ['hermes', false, true], 'plano');
    assert.deepEqual(maestro.at(-1), ['hermes', true, true], 'integracao');
    assert.deepEqual(maestro.slice(1, -1).map(([, offline]) => offline), [false, false], 'subtarefas');

    // Pipeline: a primeira etapa so tem a tarefa; as seguintes recebem as anteriores.
    run = env.orchestrator.start({
      mode: 'pipeline',
      prompt: 'Criar cache',
      dir: env.work,
      steps: [
        { agent: 'hermes', role: 'plan' },
        { agent: 'claude', role: 'implement' },
        { agent: 'hermes', role: 'review' },
      ],
    });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.deepEqual(offlineOf(run), [
      ['hermes', false, true],
      ['claude', true, true],
      ['hermes', true, true],
    ]);
  } finally {
    await env.cleanup();
  }
});

test('maestro: plano inválido é pedido de novo uma vez e depois vira erro', async () => {
  const env = await setup({ claude: () => ok('não sei dividir isso') });
  try {
    const run = env.orchestrator.start({ mode: 'maestro', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'error');
    assert.equal(run.error, 'O coordenador não devolveu um plano válido');
    assert.equal(env.calls.length, 2);
    assert.equal(run.steps.at(-1).status, 'skipped');
  } finally {
    await env.cleanup();
  }
});

test('modelos permitidos: valem em todos os modos, so para quem participa, e nomes invalidos nao entram', async () => {
  const answer = ({ prompt }) =>
    ok(prompt.includes('maestro de uma equipe') ? '{"tarefas":[{"agente":"copilot","titulo":"A","prompt":"faça A"}]}' : 'RESPOSTA');
  const env = await setup({ claude: answer, copilot: answer, codex: answer });
  // Entra uma lista suja: nome com cara de opcao, agente que nao aceita modelo, valor que nao e lista, agente de fora.
  const models = { claude: ['--evil', 'sonnet', 'opus'], copilot: ['gpt-5.4'], hermes: ['x'], codex: 'nao-e-lista', opencode: ['a/b'] };
  const finish = async (spec) => {
    env.calls.length = 0;
    const run = env.orchestrator.start({ prompt: 'TAREFA', dir: env.work, models, ...spec });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done', run.error);
    return run;
  };
  const used = (agent) => [...new Set(env.calls.filter((call) => call.agent === agent).map((call) => call.model ?? null))];
  try {
    // Comparar: agentes e juiz. O Claude so e juiz e mesmo assim fica na lista dele.
    let run = await finish({ mode: 'compare', agents: ['copilot', 'codex'], judge: 'claude' });
    assert.deepEqual(run.options.models, { claude: ['sonnet', 'opus'], copilot: ['gpt-5.4'] });
    assert.deepEqual(used('claude'), ['sonnet'], 'juiz com lista: o primeiro dela');
    assert.deepEqual(used('copilot'), ['gpt-5.4']);
    assert.deepEqual(used('codex'), [null], 'lista invalida e descartada: padrao da conta');
    assert.deepEqual(run.steps.map((step) => step.title), ['GitHub Copilot (gpt-5.4)', 'Codex', 'Juiz · Claude Code (sonnet)']);

    // Pipeline: cada etapa.
    run = await finish({ mode: 'pipeline', steps: [{ role: 'plan', agent: 'claude' }, { role: 'review', agent: 'codex' }] });
    assert.deepEqual(run.options.models, { claude: ['sonnet', 'opus'] }, 'a lista de quem nao participa fica de fora');
    assert.deepEqual(used('claude'), ['sonnet']);
    assert.deepEqual(used('codex'), [null]);

    // Maestro: o coordenador tambem roda com um modelo da lista, no plano e na integracao.
    run = await finish({ mode: 'maestro', agents: ['copilot'], coordinator: 'claude' });
    assert.deepEqual(run.options.models, { claude: ['sonnet', 'opus'], copilot: ['gpt-5.4'] });
    assert.deepEqual(used('claude'), ['sonnet']);
    assert.equal(env.calls.filter((call) => call.agent === 'claude').length, 2, 'plano e integracao');
    assert.deepEqual(used('copilot'), ['gpt-5.4']);
    assert.deepEqual(run.steps.map((step) => step.title), ['Plano · Claude Code (sonnet)', 'A · GitHub Copilot (gpt-5.4)', 'Integração · Claude Code (sonnet)']);

    // Sem lista nada muda: nenhum modelo e os titulos de sempre.
    env.calls.length = 0;
    const plain = env.orchestrator.start({ mode: 'compare', prompt: 'TAREFA', dir: env.work, agents: ['claude', 'copilot'] });
    await env.orchestrator.wait(plain.id);
    assert.deepEqual(plain.options.models, {});
    assert.ok(env.calls.every((call) => !call.model));
    assert.deepEqual(plain.steps.map((step) => step.title), ['Claude Code', 'GitHub Copilot']);
    assert.ok(plain.steps.every((step) => !('model' in step)), 'a etapa sem modelo nao ganha o campo');
  } finally {
    await env.cleanup();
  }
});

test('maestro: a nova tentativa repete o pedido inteiro, com a equipe e os modelos permitidos', async () => {
  let attempts = 0;
  const env = await setup({
    claude: ({ prompt }) => {
      if (!prompt.includes('maestro de uma equipe')) return ok(prompt.includes('Integre') ? 'INTEGRADO' : 'PARTE');
      attempts += 1;
      // Na segunda chamada o coordenador omite o modelo: sem a lista no pedido ele nem saberia que ela existe.
      return attempts === 1 ? ok('não sei dividir isso') : ok('{"tarefas":[{"agente":"claude","modelo":"haiku","titulo":"A","prompt":"faça A"}]}');
    },
  });
  try {
    const run = env.orchestrator.start({ mode: 'maestro', prompt: 'TAREFA-ORIGINAL', dir: env.work, agents: ['claude', 'copilot'], models: { claude: ['sonnet', 'haiku'] } });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done', run.error);
    const [first, retry] = env.calls.filter((call) => call.prompt.includes('maestro de uma equipe'));
    assert.match(retry.prompt, /^[\s\S]*Sua resposta anterior não era um JSON válido/);
    assert.ok(retry.prompt.startsWith(READONLY_PREAMBLE));
    for (const piece of ['modelos permitidos: sonnet, haiku', '"modelo":"<modelo permitido ou omitido>"', '- copilot:', 'TAREFA-ORIGINAL', 'no máximo 4 subtarefas']) {
      assert.ok(first.prompt.includes(piece), `primeiro pedido: ${piece}`);
      assert.ok(retry.prompt.includes(piece), `nova tentativa: ${piece}`);
    }
    assert.equal(env.calls.find((call) => call.prompt.includes('faça A')).model, 'haiku', 'o modelo escolhido na nova tentativa e respeitado');
  } finally {
    await env.cleanup();
  }
});

test('maestro: subtarefas que falham não impedem a integração', async () => {
  const env = await setup({
    claude: ({ prompt }) => (prompt.includes('maestro de uma equipe') ? ok(PLAN) : ok(prompt.includes('falhou') ? 'INTEGRADO-COM-FALHA' : 'ARQUIVOS')),
    copilot: () => bad('sem cota'),
  });
  try {
    const run = env.orchestrator.start({ mode: 'maestro', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.equal(run.result, 'INTEGRADO-COM-FALHA');
    assert.equal(run.steps.find((step) => step.agent === 'copilot').status, 'error');
  } finally {
    await env.cleanup();
  }
});

// Um unico argumento de linha de comando no Linux nao passa de 128 KB: o prompt do juiz/maestro tem de caber com folga.
const ARGUMENT_BUDGET = 96 * 1024;

test('o prompt do juiz cabe no limite de um argumento mesmo com 6 respostas enormes', async () => {
  const big = 'r'.repeat(300 * 1024);
  const answer = ({ prompt }) => ok(prompt.includes('Você é o juiz') ? 'VEREDITO' : big);
  const env = await setup(Object.fromEntries(ALL.map((agent) => [agent, answer])));
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 't'.repeat(30 * 1024), dir: env.work, agents: ALL, judge: 'claude' });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done', run.error);
    const judge = env.calls.find((call) => call.prompt.includes('Você é o juiz'));
    const size = Buffer.byteLength(judge.prompt);
    assert.ok(size <= ARGUMENT_BUDGET, `o prompt do juiz tem ${size} bytes`);
    assert.equal(judge.prompt.match(/### Resposta \d/g).length, 6, 'todas as respostas entram, cada uma resumida');
    assert.match(judge.prompt, /\[\.\.\. truncado \.\.\.\]/);
  } finally {
    await env.cleanup();
  }
});

test('o prompt da integração do maestro também cabe no limite de um argumento', async () => {
  const big = 'r'.repeat(300 * 1024);
  const plan = JSON.stringify({ tarefas: ALL.map((agent, index) => ({ agente: agent, titulo: `Parte${index + 1}`, prompt: `Faça a parte ${index + 1}` })) });
  const answer = ({ prompt }) => {
    if (prompt.includes('maestro de uma equipe')) return ok(plan);
    if (prompt.includes('Você é o maestro. Integre')) return ok('INTEGRADO');
    return ok(big);
  };
  const env = await setup(Object.fromEntries(ALL.map((agent) => [agent, answer])));
  try {
    const run = env.orchestrator.start({ mode: 'maestro', prompt: 't'.repeat(30 * 1024), dir: env.work, agents: ALL, coordinator: 'claude', maxTasks: 6 });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done', run.error);
    assert.equal(run.result, 'INTEGRADO');
    const integration = env.calls.find((call) => call.prompt.includes('Você é o maestro. Integre'));
    const size = Buffer.byteLength(integration.prompt);
    assert.ok(size <= ARGUMENT_BUDGET, `o prompt da integração tem ${size} bytes`);
    assert.equal(integration.prompt.match(/### Parte\d/g).length, 6);
  } finally {
    await env.cleanup();
  }
});

test('parseMaestroPlan valida agentes, limites e formatos', () => {
  const allowed = ['claude', 'copilot'];
  assert.deepEqual(parseMaestroPlan(PLAN, allowed, 4), [
    { agent: 'claude', title: 'Mapear', prompt: 'Liste os arquivos' },
    { agent: 'copilot', title: 'Riscos', prompt: 'Liste os riscos' },
  ]);
  const english = parseMaestroPlan('Aqui: {"tasks":[{"agent":"opencode","title":"T","prompt":"P"},{"agent":"claude","prompt":"Q"}]} fim', allowed, 4);
  assert.deepEqual(english.map((task) => task.agent), ['claude', 'claude']);
  assert.equal(english[1].title, 'Subtarefa 2');
  assert.equal(parseMaestroPlan(PLAN, allowed, 1).length, 1);
  assert.equal(parseMaestroPlan('{"tarefas":[{"agente":"claude","prompt":"  "}]}', allowed, 4), null);
  // Subtarefa longa demais invalida o plano (o coordenador e avisado do limite); no limite, segue inteira.
  const plan = (prompt) => JSON.stringify({ tarefas: [{ agente: 'claude', titulo: 'T', prompt }] });
  assert.equal(parseMaestroPlan(plan(`${'x'.repeat(3990)} NAO APAGUE NADA`), allowed, 4), null);
  assert.equal(parseMaestroPlan(plan(`${'x'.repeat(3984)} NAO APAGUE NADA`), allowed, 4)[0].prompt.length, 4000);
  assert.equal(parseMaestroPlan('{"tarefas":[]}', allowed, 4), null);
  assert.equal(parseMaestroPlan('nada de json', allowed, 4), null);
  assert.equal(parseMaestroPlan('{"tarefas": "x"}', allowed, 4), null);
});

test('cancelar interrompe os agentes e marca tudo como cancelado', async () => {
  const waiting = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(bad('Cancelado', { cancelled: true })), { once: true });
    });
  const env = await setup({ claude: waiting, copilot: waiting, codex: () => ok('nunca') });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'], judge: 'codex' });
    await sleep(30);
    assert.equal(run.status, 'running');
    env.orchestrator.cancel(run.id);
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'cancelled');
    assert.equal(run.error, 'Execução cancelada');
    assert.deepEqual(run.steps.map((step) => step.status), ['cancelled', 'cancelled', 'cancelled']);
    assert.throws(() => env.orchestrator.cancel(run.id), (error) => error instanceof HubError && error.status === 409);
  } finally {
    await env.cleanup();
  }
});

test('cancelar enquanto espera na fila não depende de uma vaga livre', { timeout: 10000 }, async () => {
  const env = await setup({ claude: () => ok('nunca'), copilot: () => ok('nunca') }, { maxParallel: 1 });
  try {
    await env.orchestrator.semaphore.acquire();
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await sleep(30);
    assert.deepEqual(run.steps.map((step) => step.status), ['queued', 'queued']);
    env.orchestrator.cancel(run.id);
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'cancelled');
    assert.deepEqual(run.steps.map((step) => step.status), ['cancelled', 'cancelled']);
    assert.equal(env.calls.length, 0, 'nenhum agente chegou a rodar');
    assert.equal(env.orchestrator.semaphore.active, 1, 'a vaga de quem a segurava continua dele');
    assert.equal(env.orchestrator.semaphore.waiters.length, 0, 'ninguém sobra na fila');
    env.orchestrator.semaphore.release();
    assert.equal(env.orchestrator.semaphore.active, 0);
  } finally {
    await env.cleanup();
  }
});

test('o limite global de execuções simultâneas é respeitado', async () => {
  let running = 0;
  let peak = 0;
  const slow = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await sleep(25);
    running -= 1;
    return ok('ok');
  };
  const env = await setup({ claude: slow, copilot: slow, codex: slow, agy: slow }, { maxParallel: 2 });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot', 'codex', 'agy'] });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.equal(peak, 2);
  } finally {
    await env.cleanup();
  }
});

test('uma exceção do executor vira erro da etapa, não derruba o painel', async () => {
  const env = await setup({
    claude: () => {
      throw new Error('quebrou');
    },
    copilot: () => ok('ok'),
  });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await env.orchestrator.wait(run.id);
    assert.equal(run.status, 'done');
    assert.equal(run.steps[0].status, 'error');
    assert.equal(run.steps[0].error, 'quebrou');
  } finally {
    await env.cleanup();
  }
});

test('histórico: remover, limites de ids e runs ativas protegidas', async () => {
  const hold = ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(bad('Cancelado', { cancelled: true }))));
  const env = await setup({ claude: hold, copilot: () => ok('ok') });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await assert.rejects(env.orchestrator.remove(run.id), (error) => error.status === 409);
    env.orchestrator.cancel(run.id);
    await env.orchestrator.wait(run.id);
    await env.orchestrator.remove(run.id);
    assert.equal(env.orchestrator.list().length, 0);
    assert.ok(!(await readdir(env.runsDir)).includes(run.id));
    await assert.rejects(env.orchestrator.get(run.id), (error) => error.status === 404);
    await assert.rejects(env.orchestrator.get('../../etc/passwd'), (error) => error.status === 404);
    await assert.rejects(env.orchestrator.remove('..'), (error) => error.status === 404);
  } finally {
    await env.cleanup();
  }
});

test('cancelar e apagar seguem o estado da execucao enquanto o resultado e gravado', async () => {
  // Gravacao lenta do resultado (armazenamento de celular): a execucao ja aparece como concluida, mas a gravacao
  // final so termina quando o teste deixa. Como a gravacao de verdade, esta le o estado quando comeca.
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const saved = [];
  const saveRun = async (folder, run) => {
    const snapshot = structuredClone(run);
    if (snapshot.status !== 'running') await gate;
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'run.json'), JSON.stringify(snapshot));
    saved.push(snapshot.status);
  };
  const env = await setup({ claude: () => ok('a'), copilot: () => ok('b') }, { saveRun });
  try {
    const finished = [];
    env.orchestrator.on('finish', (run) => finished.push(run.id));
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await assert.rejects(env.orchestrator.remove(run.id), (error) => error.status === 409 && /Cancele a execução/.test(error.message));
    await waitUntil(() => run.status === 'done', { message: 'a execução deveria terminar' });

    // Concluida, com o resultado ainda sendo gravado: nao ha mais o que cancelar.
    assert.equal((await env.orchestrator.get(run.id)).status, 'done', 'enquanto grava, a execucao e lida da memoria');
    assert.throws(() => env.orchestrator.cancel(run.id), (error) => error instanceof HubError && error.status === 409 && /já terminou/.test(error.message));
    assert.equal(run.status, 'done', 'o cancelamento recusado nao muda o resultado');

    // Apagar nao e recusado com "cancele antes": espera a gravacao terminar e so entao apaga.
    let removed = false;
    const removal = env.orchestrator.remove(run.id).then(() => {
      removed = true;
    });
    await sleep(30);
    assert.equal(removed, false, 'apagar espera a gravacao do resultado');
    assert.deepEqual(finished, []);
    assert.equal((await env.orchestrator.get(run.id)).status, 'done', 'e ate la a execucao continua la');
    release();
    await removal;
    assert.deepEqual(finished, [run.id], 'a execucao terminou de vez antes de ser apagada');
    assert.equal(saved.at(-1), 'done', 'o resultado foi gravado antes');
    assert.equal(env.orchestrator.list().length, 0);
    await assert.rejects(env.orchestrator.get(run.id), (error) => error.status === 404);
    await sleep(30);
    assert.ok(!(await readdir(env.runsDir)).includes(run.id), 'a pasta apagada nao reaparece');
  } finally {
    release();
    await env.cleanup();
  }
});

test('apagar uma execucao concluida nao depende de quem escuta o fim dela', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const saveRun = async (folder, run) => {
    const snapshot = structuredClone(run);
    if (snapshot.status !== 'running') await gate;
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'run.json'), JSON.stringify(snapshot));
  };
  const env = await setup({ claude: () => ok('a'), copilot: () => ok('b') }, { saveRun });
  try {
    // Um ouvinte com defeito faz o fim da execucao falhar depois de o resultado estar gravado.
    env.orchestrator.on('finish', () => {
      throw new Error('ouvinte com defeito');
    });
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await waitUntil(() => run.status === 'done', { message: 'a execução deveria terminar' });
    const removal = env.orchestrator.remove(run.id);
    release();
    await removal;
    assert.ok(!(await readdir(env.runsDir)).includes(run.id));
    assert.equal(env.orchestrator.list().length, 0);
  } finally {
    release();
    await env.cleanup();
  }
});

test('gravacoes da mesma execucao: uma por vez, na ordem, e o resultado nunca fica por baixo de um estado antigo', async () => {
  // As duas primeiras gravacoes (estado "em andamento") sao lentas, e cada uma so termina quando o teste deixa. Os
  // agentes respondem enquanto elas estao em curso, entao sempre ha um pedido novo chegando com uma gravacao aberta.
  const gates = [];
  const begun = [];
  for (let index = 0; index < 2; index += 1) {
    let release;
    let mark;
    gates.push({ done: new Promise((resolve) => (release = resolve)), release: () => release() });
    begun.push({ seen: new Promise((resolve) => (mark = resolve)), mark: () => mark() });
  }
  const calls = [];
  let inFlight = 0;
  let peak = 0;
  // Como a gravacao de verdade, esta le o estado quando comeca.
  const saveRun = async (folder, run) => {
    const snapshot = structuredClone(run);
    const order = calls.push(snapshot.status);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      if (order <= 2) {
        begun[order - 1].mark();
        await gates[order - 1].done;
      }
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'run.json'), JSON.stringify(snapshot));
    } finally {
      inFlight -= 1;
    }
  };
  const env = await setup(
    {
      // Responde com a primeira gravacao em curso: o progresso entra na fila, atras dela.
      claude: async () => {
        await begun[0].seen;
        return ok('a');
      },
      // Responde com a segunda em curso: outro pedido entra na fila.
      copilot: async () => {
        await begun[1].seen;
        return ok('b');
      },
      // Responde por ultimo: o pedido de gravar o resultado encontra essa fila ja formada.
      codex: async () => {
        await begun[1].seen;
        await sleep(20);
        return ok('c');
      },
    },
    { saveRun, persistDelayMs: 0 },
  );
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot', 'codex'] });
    // O temporizador da gravacao nao segura o processo sozinho; a espera abaixo e que o mantem rodando.
    await waitUntil(() => run.steps[0]?.status === 'done', { message: 'o primeiro agente deveria responder' });
    await sleep(20);
    assert.deepEqual(calls, ['running'], 'a segunda gravacao nao comeca enquanto a primeira nao termina');

    gates[0].release();
    await waitUntil(() => run.status === 'done', { message: 'a execução deveria terminar' });
    await sleep(20);
    assert.deepEqual(calls, ['running', 'running'], 'nem a terceira enquanto a segunda nao termina');
    assert.equal((await env.orchestrator.get(run.id)).status, 'done', 'o resultado ja existe, lido da memoria');

    gates[1].release();
    await env.orchestrator.wait(run.id);
    // Cinco pedidos (inicio, tres respostas e o resultado) e tres gravacoes: a que esperava na fila ja leva o resultado.
    assert.deepEqual(calls, ['running', 'running', 'done']);
    assert.equal(peak, 1, 'uma gravacao por vez');
    const onDisk = JSON.parse(await readFile(path.join(env.runsDir, run.id, 'run.json'), 'utf8'));
    assert.equal(onDisk.status, 'done', 'no disco fica o resultado, e nao o estado antigo');
    assert.deepEqual(onDisk.steps.map((step) => step.output), ['a', 'b', 'c']);
    assert.equal((await env.orchestrator.get(run.id)).status, 'done');
    assert.equal(env.orchestrator.writes.size, 0, 'a fila de gravacoes nao guarda execucoes terminadas');
  } finally {
    for (const gate of gates) gate.release();
    await env.cleanup();
  }
});

test('gravacao que falha nao trava as seguintes nem a execucao', async () => {
  let failures = 0;
  const saveRun = async (folder, run) => {
    if (run.status === 'running') {
      failures += 1;
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'run.json'), JSON.stringify(run));
  };
  const env = await setup({ claude: () => sleep(30).then(() => ok('a')), copilot: () => ok('b') }, { saveRun, persistDelayMs: 0 });
  try {
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await env.orchestrator.wait(run.id);
    assert.ok(failures >= 1, 'houve gravacao de progresso, e ela falhou');
    assert.equal(run.status, 'done');
    assert.equal(JSON.parse(await readFile(path.join(env.runsDir, run.id, 'run.json'), 'utf8')).status, 'done');
    await env.orchestrator.remove(run.id);
    assert.ok(!(await readdir(env.runsDir)).includes(run.id));
  } finally {
    await env.cleanup();
  }
});

function savedRun(id, extra = {}) {
  return {
    id,
    rev: 3,
    pid: process.pid,
    mode: 'compare',
    prompt: `tarefa ${id}`,
    dir: '/',
    options: {},
    status: 'done',
    createdAt: Date.parse('2026-01-01T00:00:00Z'),
    finishedAt: Date.parse('2026-01-01T00:01:00Z'),
    steps: [],
    result: '',
    error: '',
    ...extra,
  };
}

async function writeRun(runsDir, run) {
  await mkdir(path.join(runsDir, run.id), { recursive: true });
  await writeFile(path.join(runsDir, run.id, 'run.json'), JSON.stringify(run));
}

test('init e refresh reconciliam execuções de outros processos', async () => {
  const env = await setup();
  const live = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  try {
    const step = { id: 's1', agent: 'claude', status: 'running' };
    await writeRun(env.runsDir, savedRun('20260101-000000-aaaaaa', { status: 'running', pid: await deadPid(), steps: [step] }));
    await writeRun(env.runsDir, savedRun('20260101-000001-bbbbbb', { status: 'running', pid: live.pid, steps: [step] }));
    await writeRun(env.runsDir, savedRun('20260101-000002-cccccc', { status: 'running', pid: process.pid, steps: [step] }));

    const second = new Orchestrator({ dir: env.runsDir, installedAgents: () => ALL });
    await second.init();
    const byId = Object.fromEntries(second.list().map((item) => [item.id, item.status]));
    assert.equal(byId['20260101-000000-aaaaaa'], 'error');
    assert.equal(byId['20260101-000001-bbbbbb'], 'running', 'processo vivo de outra instância continua rodando');
    assert.equal(byId['20260101-000002-cccccc'], 'error', 'run do próprio pid que não está ativa é resto de execução antiga');
    const interrupted = await second.get('20260101-000000-aaaaaa');
    assert.match(interrupted.error, /Interrompido/);
    assert.equal(interrupted.steps[0].status, 'cancelled');

    await writeRun(env.runsDir, savedRun('20260101-000003-dddddd'));
    await second.refresh();
    assert.ok(second.list().some((item) => item.id === '20260101-000003-dddddd'));

    live.kill();
    await new Promise((resolve) => live.on('close', resolve));
    await second.refresh();
    assert.equal(second.list().find((item) => item.id === '20260101-000001-bbbbbb').status, 'error');

    await rm(path.join(env.runsDir, '20260101-000003-dddddd'), { recursive: true, force: true });
    await second.refresh();
    assert.ok(!second.list().some((item) => item.id === '20260101-000003-dddddd'));
  } finally {
    live.kill();
    await env.cleanup();
  }
});

test('init mantém só as 50 execuções mais recentes e ignora lixo', async () => {
  const env = await setup();
  try {
    for (let n = 0; n < 55; n += 1) {
      await writeRun(env.runsDir, savedRun(`20260101-${String(n).padStart(6, '0')}-aaaaaa`));
    }
    await mkdir(path.join(env.runsDir, 'nao-e-run'));
    await writeFile(path.join(env.runsDir, '20260101-999999-bbbbbb'), 'arquivo solto');
    const second = new Orchestrator({ dir: env.runsDir, installedAgents: () => ALL });
    await second.init();
    const ids = second.list().map((item) => item.id);
    assert.equal(ids.length, 50);
    assert.equal(ids[0], '20260101-000054-aaaaaa');
    assert.ok(!ids.includes('20260101-000000-aaaaaa'));
    assert.ok(!(await readdir(env.runsDir)).includes('20260101-000004-aaaaaa'));
  } finally {
    await env.cleanup();
  }
});

test('cada execução concluída apaga as mais antigas além das 50 guardadas, menos as que ainda rodam', async () => {
  const env = await setup({ claude: () => ok('ok'), copilot: () => ok('ok') });
  try {
    for (let n = 0; n < 50; n += 1) {
      await writeRun(env.runsDir, savedRun(`20200101-${String(n).padStart(6, '0')}-aaaaaa`));
    }
    await writeRun(env.runsDir, savedRun('20190101-000000-cccccc', { status: 'running', pid: process.pid }));
    const run = env.orchestrator.start({ mode: 'compare', prompt: 'x', dir: env.work, agents: ['claude', 'copilot'] });
    await env.orchestrator.wait(run.id);
    const names = await readdir(env.runsDir);
    assert.ok(!names.includes('20200101-000000-aaaaaa'), 'a mais antiga concluída foi apagada');
    assert.ok(names.includes('20200101-000001-aaaaaa'));
    assert.ok(names.includes(run.id));
    assert.ok(names.includes('20190101-000000-cccccc'), 'uma execução ainda marcada como em andamento nunca é apagada');
    assert.equal(names.length, 51);
  } finally {
    await env.cleanup();
  }
});

test('normalizeSpec recusa pedidos inválidos com mensagens claras', () => {
  const installed = ['claude', 'copilot', 'codex'];
  const reject = (spec, pattern) =>
    assert.throws(() => normalizeSpec(spec, installed), (error) => error instanceof HubError && error.status === 400 && pattern.test(error.message), JSON.stringify(spec));

  reject(null, /Pedido inválido/);
  reject({ mode: 'x', prompt: 'a' }, /Modo inválido/);
  reject({ mode: 'compare', prompt: '   ' }, /Escreva a tarefa/);
  reject({ mode: 'compare', prompt: 'x'.repeat(33 * 1024), agents: ['claude', 'copilot'] }, /grande demais/);
  reject({ mode: 'compare', prompt: 'a', agents: ['claude'] }, /pelo menos 2/);
  reject({ mode: 'compare', prompt: 'a', agents: ['claude', 'agy'] }, /Antigravity não está instalado/);
  reject({ mode: 'compare', prompt: 'a', agents: ['claude', 'shell'] }, /desconhecido/);
  reject({ mode: 'compare', prompt: 'a', agents: ['claude', 'nada'] }, /desconhecido/);
  reject({ mode: 'compare', prompt: 'a', agents: ['claude', 'copilot'], judge: 'hermes' }, /Hermes Agent não está instalado/);
  reject({ mode: 'pipeline', prompt: 'a', steps: [{ agent: 'claude' }] }, /2 a 6 etapas/);
  reject({ mode: 'pipeline', prompt: 'a', steps: [{ agent: 'claude', role: 'custom' }, { agent: 'copilot' }] }, /instrução da etapa personalizada/);
  // Instrucao longa demais e recusada, nao cortada: o corte tiraria o final dela.
  reject(
    { mode: 'pipeline', prompt: 'a', steps: [{ agent: 'claude' }, { agent: 'copilot', role: 'custom', prompt: `${'x'.repeat(3990)} NAO APAGUE NADA` }] },
    /Etapa 2: a instrução é longa demais \(máximo de 4000 caracteres\)/,
  );
  // Marcadores demais para o texto: cada um precisa de pelo menos 2048 bytes dos 40 KB da instrucao preenchida.
  const custom = (prompt) => ({ mode: 'pipeline', prompt: 'a', steps: [{ agent: 'claude' }, { agent: 'copilot', role: 'custom', prompt }] });
  const tooMany = /Etapa 2: a instrução usa marcadores demais/;
  reject(custom('{{anterior}}'.repeat(21)), tooMany);
  reject(custom('{{tarefa}}{{passo1}}{{anterior}}'.repeat(7)), tooMany);
  // O texto conta em bytes: 3800 caracteres de 3 bytes deixam espaco para 14 marcadores, nao para 15.
  reject(custom(`${'€'.repeat(3800)}${'{{passo1}}'.repeat(15)}`), tooMany);
  assert.equal(normalizeSpec(custom('{{anterior}}'.repeat(20)), ['claude', 'copilot']).options.steps[1].prompt, '{{anterior}}'.repeat(20));
  assert.equal(normalizeSpec(custom(`${'€'.repeat(3800)}${'{{passo1}}'.repeat(14)}`), ['claude', 'copilot']).options.steps.length, 2);
  // Sem marcador nao ha o que dividir: vale so o limite de caracteres.
  assert.equal(normalizeSpec(custom('€'.repeat(4000)), ['claude', 'copilot']).options.steps[1].prompt.length, 4000);
  reject({ mode: 'maestro', prompt: 'a', agents: [] }, /pelo menos 1 agente/);
  reject({ mode: 'maestro', prompt: 'a', agents: ['claude'], coordinator: 'codex2' }, /Coordenador/);
});

test('normalizeSpec aplica padrões e limites', () => {
  const installed = ['claude', 'copilot', 'codex'];
  const compare = normalizeSpec({ mode: 'compare', prompt: ' oi ', agents: ['Claude', 'claude', 'copilot'], judge: 'codex', timeoutSec: 5 }, installed);
  assert.equal(compare.prompt, 'oi');
  assert.deepEqual(compare.options.agents, ['claude', 'copilot']);
  assert.equal(compare.options.judge, 'codex');
  assert.equal(compare.options.timeoutSec, 30);

  const pipeline = normalizeSpec({ mode: 'pipeline', prompt: 'x', steps: [{ agent: 'claude' }, { agent: 'copilot' }, { agent: 'codex' }, { agent: 'claude' }], timeoutSec: 99999 }, installed);
  assert.deepEqual(pipeline.options.steps.map((step) => step.role), ['plan', 'implement', 'review', 'review']);
  assert.equal(pipeline.options.timeoutSec, 1800);

  const maestro = normalizeSpec({ mode: 'maestro', prompt: 'x', agents: ['copilot', 'claude'], maxTasks: 50 }, installed);
  assert.equal(maestro.options.coordinator, 'copilot');
  assert.equal(maestro.options.maxTasks, 6);
});

test('start exige a pasta de trabalho já validada', async () => {
  const env = await setup({ claude: () => ok('a'), copilot: () => ok('b') });
  try {
    assert.throws(() => env.orchestrator.start({ mode: 'compare', prompt: 'x', agents: ['claude', 'copilot'] }), /Pasta de trabalho ausente/);
  } finally {
    await env.cleanup();
  }
});

test('describeFailure destaca a linha de erro mais útil', () => {
  assert.match(describeFailure('', 'aviso\nERROR: cota esgotada\nfim', 1), /Saiu com código 1: ERROR: cota esgotada/);
  assert.match(describeFailure('só stdout\nlinha 2', '', 2), /só stdout · linha 2/);
  assert.equal(describeFailure('', '', 3), 'Saiu com código 3 sem mensagem');
});

function fakeSpawn(script) {
  const spawned = [];
  const spawnFn = (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 99999999;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.signals = [];
    child.input = '';
    child.stdin.on('data', (chunk) => {
      child.input += chunk;
    });
    child.kill = (signal) => {
      child.signals.push(signal);
      setImmediate(() => child.emit('close', null, signal));
      return true;
    };
    child.command = command;
    child.args = args;
    child.options = options;
    spawned.push(child);
    setImmediate(() => script?.(child));
    return child;
  };
  return { spawnFn, spawned };
}

test('runHeadless: sucesso, ambiente sem cores e entrada por stdin', async () => {
  const fake = fakeSpawn((child) => {
    child.stdout.write('\u001b[32molá\u001b[0m mundo\n');
    child.emit('close', 0, null);
  });
  const outputs = [];
  const result = await runHeadless({ agent: 'claude', prompt: 'PERGUNTA', dir: '/tmp/x', timeoutMs: 5000, spawnFn: fake.spawnFn, onOutput: (text) => outputs.push(text) });
  assert.equal(result.ok, true);
  assert.equal(result.output, 'olá mundo');
  const child = fake.spawned[0];
  assert.equal(child.command, 'claude');
  assert.equal(child.input, 'PERGUNTA');
  assert.equal(child.options.detached, true);
  assert.equal(child.options.cwd, '/tmp/x');
  assert.equal(child.options.env.NO_COLOR, '1');
  assert.ok(outputs.length >= 1);
});

test('runHeadless: quem nao le arquivos roda numa pasta vazia, fora do projeto, e sem rede quando recebe respostas', async () => {
  const seen = [];
  const fake = fakeSpawn(async (child) => {
    const cwd = child.options.cwd;
    seen.push({ cwd, entries: await readdir(cwd), mode: (await stat(cwd)).mode & 0o777 });
    child.stdout.write('ok\n');
    child.emit('close', 0, null);
  });
  const project = await mkdtemp(path.join(os.tmpdir(), 'hub-projeto-'));
  try {
    await writeFile(path.join(project, 'AGENTS.md'), 'instrucoes vindas do repositorio');
    let result = await runHeadless({ agent: 'hermes', prompt: 'PERGUNTA', dir: project, timeoutMs: 5000, spawnFn: fake.spawnFn });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(fake.spawned[0].args, ['-z', 'PERGUNTA', '-t', 'web,search']);
    result = await runHeadless({ agent: 'hermes', prompt: 'PERGUNTA', dir: project, offline: true, timeoutMs: 5000, spawnFn: fake.spawnFn });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(fake.spawned[1].args, ['-z', 'PERGUNTA', '-t', 'todo']);
    assert.equal(seen.length, 2);
    for (const { cwd, entries, mode } of seen) {
      // Dentro do projeto o Hermes carregaria o AGENTS.md dele: texto do repositorio num agente com ferramenta de rede.
      assert.notEqual(cwd, project);
      assert.ok(path.relative(project, cwd).startsWith('..'), 'fora da pasta do projeto');
      assert.equal(path.dirname(cwd), os.tmpdir());
      assert.deepEqual(entries, [], 'pasta vazia');
      if (POSIX) assert.equal(mode, 0o700);
      await assert.rejects(stat(cwd), { code: 'ENOENT' }, 'a pasta some quando o agente termina');
    }
    assert.notEqual(seen[0].cwd, seen[1].cwd, 'uma pasta por execucao');

    // Quem le arquivos continua na pasta do projeto, e o pedido de rodar sem rede nao muda o comando dele.
    await runHeadless({ agent: 'claude', prompt: 'PERGUNTA', dir: project, offline: true, timeoutMs: 5000, spawnFn: fake.spawnFn });
    assert.equal(fake.spawned[2].options.cwd, project);

    // A pasta tambem some quando o agente falha ou e cancelado.
    const failing = fakeSpawn((child) => child.emit('close', 3, null));
    assert.equal((await runHeadless({ agent: 'hermes', prompt: 'x', dir: project, timeoutMs: 5000, spawnFn: failing.spawnFn })).ok, false);
    await assert.rejects(stat(failing.spawned[0].options.cwd), { code: 'ENOENT' });
    const controller = new AbortController();
    const hanging = fakeSpawn(() => controller.abort());
    assert.equal((await runHeadless({ agent: 'hermes', prompt: 'x', dir: project, timeoutMs: 5000, signal: controller.signal, spawnFn: hanging.spawnFn })).cancelled, true);
    await assert.rejects(stat(hanging.spawned[0].options.cwd), { code: 'ENOENT' });

    // Sem conseguir criar a pasta, o agente nao roda: nunca cai de volta na pasta do projeto.
    const before = process.env.TMPDIR;
    process.env.TMPDIR = path.join(project, 'nao-existe');
    try {
      const blocked = fakeSpawn((child) => child.emit('close', 0, null));
      result = await runHeadless({ agent: 'hermes', prompt: 'x', dir: project, timeoutMs: 5000, spawnFn: blocked.spawnFn });
      assert.equal(result.ok, false);
      assert.match(result.error, /Não foi possível criar a pasta de trabalho de Hermes Agent/);
      assert.equal(blocked.spawned.length, 0);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  } finally {
    await removeTree(project);
  }
});

test('runHeadless: o Hermes nao roda se a pasta temporaria fica dentro do projeto ou de um repositorio', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hub-isolamento-'));
  const before = process.env.TMPDIR;
  const attempt = async (tmp, project, agent = 'hermes') => {
    const fake = fakeSpawn((child) => {
      child.stdout.write('ok\n');
      child.emit('close', 0, null);
    });
    process.env.TMPDIR = tmp;
    try {
      const result = await runHeadless({ agent, prompt: 'x', dir: project, timeoutMs: 5000, spawnFn: fake.spawnFn });
      return { result, spawned: fake.spawned, left: await readdir(tmp) };
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  };
  const refused = (out, reason, note) => {
    assert.equal(out.result.ok, false, note);
    assert.match(out.result.error, /^Hermes Agent não roda: a pasta temporária \(.+\) /, note);
    assert.match(out.result.error, reason, note);
    assert.match(out.result.error, /Aponte TMPDIR para uma pasta fora do projeto e de repositórios\.$/, note);
    assert.equal(out.spawned.length, 0, `${note}: o processo nem e iniciado`);
    assert.deepEqual(out.left, [], `${note}: a pasta criada some`);
  };
  try {
    const project = path.join(base, 'projeto');
    await mkdir(path.join(project, '.tmp'), { recursive: true });
    await writeFile(path.join(project, 'AGENTS.md'), 'instrucoes vindas do repositorio');
    const free = path.join(base, 'livre');
    await mkdir(free);

    // TMPDIR dentro do projeto: a pasta "vazia" ficaria abaixo do AGENTS.md, que o Hermes carrega da raiz ate ela.
    refused(await attempt(path.join(project, '.tmp'), project), /fica dentro da pasta do projeto/, 'dentro do projeto');
    // Uma pasta do projeto com nome comecado por ".." continua sendo do projeto.
    await mkdir(path.join(project, '..cache'));
    refused(await attempt(path.join(project, '..cache'), project), /fica dentro da pasta do projeto/, 'pasta "..cache" do projeto');
    // O projeto e a propria pasta temporaria.
    refused(await attempt(free, free), /fica dentro da pasta do projeto/, 'o projeto e a pasta temporaria');
    if (POSIX) {
      // Os caminhos sao comparados depois de resolvidos os atalhos, de um lado e do outro.
      await symlink(path.join(project, '.tmp'), path.join(base, 'atalho-tmp'));
      refused(await attempt(path.join(base, 'atalho-tmp'), project), /fica dentro da pasta do projeto/, 'TMPDIR por um atalho');
      await symlink(project, path.join(base, 'atalho-projeto'));
      refused(await attempt(path.join(project, '.tmp'), path.join(base, 'atalho-projeto')), /fica dentro da pasta do projeto/, 'projeto por um atalho');
    }

    // O projeto e uma subpasta de um repositorio e TMPDIR e outra: fora do projeto, mas abaixo da mesma raiz Git.
    const repo = path.join(base, 'repo');
    await mkdir(path.join(repo, '.git'), { recursive: true });
    await mkdir(path.join(repo, 'pacotes', 'app'), { recursive: true });
    await mkdir(path.join(repo, '.tmp'));
    refused(await attempt(path.join(repo, '.tmp'), path.join(repo, 'pacotes', 'app')), /fica dentro de um repositório Git \(.*repo\)/, 'no mesmo repositorio');
    // Um repositorio qualquer acima da pasta temporaria tambem conta, e ".git" pode ser um arquivo (worktree).
    const tree = path.join(base, 'worktree');
    await mkdir(path.join(tree, 'a', 'tmp'), { recursive: true });
    await writeFile(path.join(tree, '.git'), 'gitdir: /outro/lugar\n');
    refused(await attempt(path.join(tree, 'a', 'tmp'), project), /fica dentro de um repositório Git \(.*worktree\)/, 'em outro repositorio');

    // Fora do projeto e de repositorios: roda, na pasta vazia.
    const out = await attempt(free, project);
    assert.equal(out.result.ok, true, out.result.error);
    assert.equal(out.spawned.length, 1);
    assert.equal(await realpath(path.dirname(out.spawned[0].options.cwd)), await realpath(free), 'a pasta de trabalho fica na pasta temporaria');
    assert.deepEqual(out.left, []);
    // Uma pasta vizinha com nome parecido nao e "dentro do projeto".
    await mkdir(path.join(base, 'projeto-tmp'));
    assert.equal((await attempt(path.join(base, 'projeto-tmp'), project)).result.ok, true);

    // Quem le arquivos roda na pasta do projeto de qualquer jeito: a pasta temporaria nao entra na conta.
    const reader = await attempt(path.join(project, '.tmp'), project, 'claude');
    assert.equal(reader.result.ok, true, reader.result.error);
    assert.equal(reader.spawned[0].options.cwd, project);
  } finally {
    await removeTree(base);
  }
});

test('runHeadless com processo real: o Hermes nao enxerga a pasta do projeto', { skip: !POSIX }, async () => {
  const stub = await stubEnvironment({ hermes: 'pwd > "$STUB_DIR/cwd.txt"\nls -A | wc -l > "$STUB_DIR/count.txt"\necho "ARGS:$*"' });
  const project = path.join(stub.base, 'projeto');
  try {
    await mkdir(project);
    await writeFile(path.join(project, 'AGENTS.md'), 'instrucoes vindas do repositorio');
    const result = await runHeadless({ agent: 'hermes', prompt: 'olá', dir: project, offline: true, timeoutMs: 10000, env: stub.env });
    assert.equal(result.ok, true, result.error);
    assert.match(result.output, /ARGS:-z olá -t todo/);
    const cwd = (await readFile(path.join(stub.base, 'cwd.txt'), 'utf8')).trim();
    assert.ok(cwd.length > 0 && path.relative(project, cwd).startsWith('..'), `fora do projeto: ${cwd}`);
    assert.equal((await readFile(path.join(stub.base, 'count.txt'), 'utf8')).trim(), '0');
    await assert.rejects(stat(cwd), { code: 'ENOENT' });
  } finally {
    await stub.cleanup();
  }
});

test('runHeadless: o agente nao herda a chave do TypeSafe nem o token do painel', async () => {
  const fake = fakeSpawn((child) => {
    child.stdout.write('ok\n');
    child.emit('close', 0, null);
  });
  const env = { PATH: '/usr/bin', TYPESAFE_API_KEY: 'chave-do-hub', TERMUX_AI_HUB_TOKEN: 'token-do-painel', TYPESAFE_BASE_URL: 'https://api.exemplo.dev', OUTRA: 'fica' };
  const result = await runHeadless({ agent: 'claude', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: fake.spawnFn, env });
  assert.equal(result.ok, true);
  assert.deepEqual(fake.spawned[0].options.env, {
    PATH: '/usr/bin',
    TYPESAFE_BASE_URL: 'https://api.exemplo.dev',
    OUTRA: 'fica',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
  });
  // O ambiente do hub fica como estava: as consultas ao Jev continuam com a chave.
  assert.equal(env.TYPESAFE_API_KEY, 'chave-do-hub');
  assert.equal(env.TERMUX_AI_HUB_TOKEN, 'token-do-painel');
});

test('runHeadless: falhas explicam o motivo', async () => {
  const failed = fakeSpawn((child) => {
    child.stderr.write('ERROR: You\'ve hit your usage limit\n');
    child.emit('close', 1, null);
  });
  const result = await runHeadless({ agent: 'codex', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: failed.spawnFn });
  assert.equal(result.ok, false);
  assert.match(result.error, /código 1: ERROR: You've hit your usage limit/);

  const killed = fakeSpawn((child) => child.emit('close', null, 'SIGKILL'));
  assert.match((await runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: killed.spawnFn })).error, /sinal SIGKILL/);

  const empty = fakeSpawn((child) => child.emit('close', 0, null));
  assert.match((await runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: empty.spawnFn })).error, /sem resposta/);

  const missing = fakeSpawn((child) => child.emit('error', Object.assign(new Error('spawn hermes ENOENT'), { code: 'ENOENT' })));
  assert.match((await runHeadless({ agent: 'hermes', prompt: 'x', dir: path.join(os.tmpdir(), 'projeto-que-nao-existe'), timeoutMs: 5000, spawnFn: missing.spawnFn })).error, /hermes não encontrado no PATH/);

  const throwing = (() => {
    throw new Error('EACCES');
  });
  assert.match((await runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: throwing })).error, /Não foi possível iniciar agy: EACCES/);

  const unsupported = await runHeadless({ agent: 'shell', prompt: 'x', dir: '/tmp', timeoutMs: 5000 });
  assert.match(unsupported.error, /não suporta execução automática/);
});

test('runHeadless: tempo esgotado e cancelamento encerram o processo', async () => {
  const slow = fakeSpawn();
  const timedOut = await runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 30, spawnFn: slow.spawnFn });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut.error, /Tempo esgotado/);
  assert.ok(slow.spawned[0].signals.includes('SIGTERM'));

  const controller = new AbortController();
  const waiting = fakeSpawn();
  const pending = runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 60000, signal: controller.signal, spawnFn: waiting.spawnFn });
  await sleep(20);
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.error, 'Cancelado');

  const early = new AbortController();
  early.abort();
  const never = fakeSpawn();
  const instant = await runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 60000, signal: early.signal, spawnFn: never.spawnFn });
  assert.equal(instant.ok, false);
  assert.equal(instant.cancelled, true);
  assert.equal(instant.error, 'Cancelado');
  assert.equal(never.spawned.length, 0, 'cancelada antes de comecar: o processo nem e iniciado');

  // Cancelada dentro da propria criacao do processo: ele e encerrado na hora, sem esperar o tempo limite.
  const sync = new AbortController();
  const inner = fakeSpawn();
  const abrupt = await runHeadless({
    agent: 'agy',
    prompt: 'x',
    dir: '/tmp',
    timeoutMs: 1500,
    signal: sync.signal,
    spawnFn: (...args) => {
      const child = inner.spawnFn(...args);
      sync.abort();
      return child;
    },
  });
  assert.equal(abrupt.cancelled, true);
  assert.equal(abrupt.timedOut, false);
  assert.ok(inner.spawned[0].signals.includes('SIGTERM'));

  // Hermes: o cancelamento chega enquanto a pasta de trabalho ainda esta sendo criada. O processo nao e iniciado.
  const project = await mkdtemp(path.join(os.tmpdir(), 'hub-projeto-'));
  try {
    const during = new AbortController();
    const hermes = fakeSpawn();
    const preparing = runHeadless({ agent: 'hermes', prompt: 'x', dir: project, timeoutMs: 60000, signal: during.signal, spawnFn: hermes.spawnFn });
    during.abort();
    const stopped = await preparing;
    assert.equal(stopped.cancelled, true);
    assert.equal(stopped.error, 'Cancelado');
    assert.equal(hermes.spawned.length, 0, 'cancelada durante a preparacao: o Hermes nao e iniciado');
    // Cancelada depois de iniciado, o processo e encerrado como sempre.
    const late = new AbortController();
    const running = fakeSpawn(() => late.abort());
    assert.equal((await runHeadless({ agent: 'hermes', prompt: 'x', dir: project, timeoutMs: 60000, signal: late.signal, spawnFn: running.spawnFn })).cancelled, true);
    assert.equal(running.spawned.length, 1);
    assert.ok(running.spawned[0].signals.includes('SIGTERM'));
  } finally {
    await removeTree(project);
  }
});

test('runHeadless: OpenCode sem raciocínio e saídas enormes truncadas', async () => {
  const think = fakeSpawn((child) => {
    child.stdout.write('raciocinando...</think>resposta limpa\n');
    child.emit('close', 0, null);
  });
  assert.equal((await runHeadless({ agent: 'opencode', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: think.spawnFn })).output, 'resposta limpa');

  const huge = fakeSpawn((child) => {
    child.stdout.write('a'.repeat(300 * 1024));
    child.emit('close', 0, null);
  });
  const result = await runHeadless({ agent: 'agy', prompt: 'x', dir: '/tmp', timeoutMs: 5000, spawnFn: huge.spawnFn });
  assert.equal(result.ok, true);
  assert.ok(Buffer.byteLength(result.output) <= 256 * 1024);
  assert.match(result.output, /\[\.\.\. truncado \.\.\.\]$/);
});

async function stubEnvironment(scripts) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hub-stub-'));
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(path.join(bin, name), 0o755);
  }
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_DIR: base };
  return { base, env, cleanup: () => removeTree(base) };
}

test('runHeadless com processo real: lê o prompt da entrada padrão e devolve a resposta', { skip: !POSIX }, async () => {
  const stub = await stubEnvironment({ claude: 'cat > "$STUB_DIR/prompt.txt"\necho "ARGS:$*"\necho resposta-final' });
  try {
    const result = await runHeadless({ agent: 'claude', prompt: 'olá agente', dir: stub.base, timeoutMs: 10000, env: stub.env });
    assert.equal(result.ok, true, result.error);
    assert.match(result.output, /resposta-final/);
    assert.match(result.output, /--permission-mode dontAsk/);
    assert.equal(await readFile(path.join(stub.base, 'prompt.txt'), 'utf8'), 'olá agente');
  } finally {
    await stub.cleanup();
  }
});

test('runHeadless com processo real: a chave do TypeSafe e o token do painel nao chegam ao agente', { skip: !POSIX }, async () => {
  const stub = await stubEnvironment({
    codex: 'cat > /dev/null\nprintf "CHAVE=[%s] TOKEN=[%s] OUTRA=[%s]\\n" "$TYPESAFE_API_KEY" "$TERMUX_AI_HUB_TOKEN" "$OUTRA"',
  });
  try {
    const env = { ...stub.env, TYPESAFE_API_KEY: 'chave-do-hub', TERMUX_AI_HUB_TOKEN: 'token-do-painel', OUTRA: 'fica' };
    const result = await runHeadless({ agent: 'codex', prompt: 'x', dir: stub.base, timeoutMs: 10000, env });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.output, 'CHAVE=[] TOKEN=[] OUTRA=[fica]');
  } finally {
    await stub.cleanup();
  }
});

// Um zumbi (ja morto, ainda nao recolhido pelo pai) conta como encerrado.
async function isRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  return !/^\d+ \(.*\) Z /.test(stat);
}

// O prazo e menor que o sono do filho: se o filho sobrevivesse, a saida ficaria aberta ate ele acabar sozinho,
// e o teste passaria um minuto depois em vez de falhar.
test('runHeadless com processo real: cancelar encerra também os processos filhos', { skip: !POSIX, timeout: 30000 }, async () => {
  const stub = await stubEnvironment({ agy: 'sleep 60 &\necho $! > "$STUB_DIR/filho.pid"\nwait' });
  try {
    const controller = new AbortController();
    const pending = runHeadless({ agent: 'agy', prompt: 'x', dir: stub.base, timeoutMs: 60000, signal: controller.signal, env: stub.env });
    let childPid = 0;
    for (let attempt = 0; attempt < 100 && !childPid; attempt += 1) {
      await sleep(30);
      childPid = Number.parseInt(await readFile(path.join(stub.base, 'filho.pid'), 'utf8').catch(() => ''), 10) || 0;
    }
    assert.ok(childPid > 0, 'o filho deveria ter iniciado');
    controller.abort();
    const result = await pending;
    assert.equal(result.cancelled, true);
    // O filho fica orfao ao morrer, e quem o recolhe e o init, quando quiser: ate la ele e um zumbi, ja encerrado.
    let alive = true;
    for (let attempt = 0; attempt < 50 && alive; attempt += 1) {
      alive = await isRunning(childPid);
      if (alive) await sleep(40);
    }
    assert.equal(alive, false, 'o processo filho não pode sobreviver ao cancelamento');
  } finally {
    await stub.cleanup();
  }
});

test('runHeadless com processo real: se o processo principal sair, os agentes não ficam soltos', { skip: !POSIX, timeout: 30000 }, async () => {
  const stub = await stubEnvironment({ agy: 'sleep 60 &\necho $! > "$STUB_DIR/filho.pid"\nwait' });
  let parent;
  let childPid = 0;
  try {
    const orchestratorUrl = new URL('../../scripts/hub/orchestrator.mjs', import.meta.url).href;
    // saida abrupta (erro nao tratado, process.exit) com um agente ainda rodando
    const driver = `
      import { existsSync } from 'node:fs';
      import { runHeadless } from ${JSON.stringify(orchestratorUrl)};
      runHeadless({ agent: 'agy', prompt: 'x', dir: process.env.STUB_DIR, timeoutMs: 60000, env: process.env });
      const timer = setInterval(() => {
        if (!existsSync(process.env.STUB_DIR + '/filho.pid')) return;
        clearInterval(timer);
        setTimeout(() => process.exit(0), 150);
      }, 30);
    `;
    parent = spawn(process.execPath, ['--input-type=module', '-e', driver], { env: stub.env, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      parent.on('error', reject);
      parent.on('close', resolve);
    });
    childPid = Number.parseInt(await readFile(path.join(stub.base, 'filho.pid'), 'utf8'), 10) || 0;
    assert.ok(childPid > 0, 'o filho deveria ter iniciado');
    for (let attempt = 0; attempt < 60 && (await isRunning(childPid)); attempt += 1) await sleep(50);
    assert.equal(await isRunning(childPid), false, 'o agente não pode sobreviver à saída do processo principal');
  } finally {
    parent?.kill('SIGKILL');
    if (childPid > 0) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // ja terminou, como esperado
      }
    }
    await stub.cleanup();
  }
});
