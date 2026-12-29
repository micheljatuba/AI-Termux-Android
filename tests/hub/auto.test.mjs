// Modo auto: o Jev decide, o coordenador (Hermes, se instalado) escolhe agente e modelo por subtarefa.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeAgents, headlessCommand } from '../../scripts/hub/agents.mjs';
import { autoPlan, run } from '../../scripts/hub/cli.mjs';
import { saveJevConfig, saveJevKey } from '../../scripts/hub/jev.mjs';
import { loadModelPolicy, sanitizePolicy } from '../../scripts/hub/models.mjs';
import { Orchestrator, parseMaestroPlan } from '../../scripts/hub/orchestrator.mjs';
import { HubError } from '../../scripts/hub/util.mjs';
import { trapRealHome } from './helpers.mjs';

trapRealHome();

test('cada agente recebe a flag de modelo conferida na sua CLI; nomes perigosos sao ignorados', () => {
  const claude = headlessCommand('claude', { prompt: 'p', dir: '/w', model: 'opus' });
  assert.deepEqual(claude.args.slice(-2), ['--model', 'opus']);
  assert.equal(claude.stdin, 'p');
  const codex = headlessCommand('codex', { prompt: 'p', dir: '/w', model: 'gpt-5.4' });
  assert.deepEqual(codex.args.slice(-3), ['-m', 'gpt-5.4', '-'], 'o "-" do prompt continua por ultimo');
  assert.deepEqual(headlessCommand('copilot', { prompt: 'p', dir: '/w', model: 'gpt-5.4' }).args.slice(-2), ['--model', 'gpt-5.4']);
  assert.deepEqual(headlessCommand('opencode', { prompt: 'p', dir: '/w', model: 'anthropic/claude-sonnet-4' }).args.slice(-2), [
    '-m',
    'anthropic/claude-sonnet-4',
  ]);
  for (const agent of ['agy', 'hermes']) {
    const plain = headlessCommand(agent, { prompt: 'p', dir: '/w' });
    assert.deepEqual(headlessCommand(agent, { prompt: 'p', dir: '/w', model: 'x' }).args, plain.args, `${agent} sem flag de modelo`);
  }
  const base = headlessCommand('claude', { prompt: 'p', dir: '/w' }).args;
  for (const bad of ['-rf', '--dangerously-skip-permissions', 'dois nomes', '', 'a'.repeat(81)]) {
    assert.deepEqual(headlessCommand('claude', { prompt: 'p', dir: '/w', model: bad }).args, base, `modelo recusado: ${bad}`);
  }
});

test('a lista de modelos so guarda agentes com flag de modelo e nomes seguros', () => {
  assert.deepEqual(sanitizePolicy({ agy: ['x'], hermes: ['y'], claude: ['opus', 'opus', '-x', 'dois nomes'], invasor: ['z'] }), { claude: ['opus'] });
  assert.deepEqual(sanitizePolicy(['claude']), {});
  assert.deepEqual(sanitizePolicy(null), {});
});

test('o plano do coordenador so leva modelos da lista permitida do agente escolhido', () => {
  const text = JSON.stringify({
    tarefas: [
      { agente: 'claude', modelo: 'opus', titulo: 'Arquitetura', prompt: 'a' },
      { agente: 'claude', modelo: 'gpt-5.4', titulo: 'Fora da lista', prompt: 'b' },
      { agente: 'copilot', modelo: 'qualquer', titulo: 'Sem lista', prompt: 'c' },
    ],
  });
  const tasks = parseMaestroPlan(text, ['claude', 'copilot'], 4, { claude: ['opus', 'sonnet'] });
  assert.equal(tasks[0].model, 'opus');
  assert.equal(tasks[1].model, 'opus', 'modelo fora da lista: vale o primeiro permitido, nao o padrao da conta');
  assert.equal('model' in tasks[2], false, 'agente sem lista segue no padrao da conta');
});

test('agente com lista de modelos nunca roda no padrao da conta, mesmo se o coordenador omitir ou errar o modelo', () => {
  const plan = (items) => JSON.stringify({ tarefas: items });
  const policy = { claude: ['sonnet', 'haiku'] };
  const run = (items) => parseMaestroPlan(plan(items), ['claude', 'copilot'], 6, policy);
  // A ordem da lista e a preferencia: so "sonnet" permitido e a conta em "opus" nao pode cair em "opus".
  assert.deepEqual(
    run([
      { agente: 'claude', titulo: 'omitido', prompt: 'a' },
      { agente: 'claude', modelo: '', titulo: 'vazio', prompt: 'b' },
      { agente: 'claude', modelo: 'opus', titulo: 'fora da lista', prompt: 'c' },
      { agente: 'claude', modelo: 'Sonnet', titulo: 'grafia errada', prompt: 'd' },
      { agente: 'claude', modelo: 'haiku', titulo: 'permitido', prompt: 'e' },
      { agente: 'copilot', modelo: 'sonnet', titulo: 'sem lista', prompt: 'f' },
    ]).map((task) => task.model ?? null),
    ['sonnet', 'sonnet', 'sonnet', 'sonnet', 'haiku', null],
  );
  // O agente trocado por invalido tambem recebe a lista do agente que de fato vai rodar.
  assert.deepEqual(run([{ agente: 'inexistente', modelo: 'opus', prompt: 'a' }]), [{ agent: 'claude', model: 'sonnet', title: 'Subtarefa 1', prompt: 'a' }]);
  // Sem nenhuma lista, nada muda.
  assert.equal('model' in parseMaestroPlan(plan([{ agente: 'claude', modelo: 'opus', prompt: 'a' }]), ['claude'], 4)[0], false);
});

const ok = (output) => ({ ok: true, output, error: '', code: 0, timedOut: false, cancelled: false, durationMs: 5 });

function coordinatorHandler(plan) {
  return (call) => {
    if (call.prompt.includes('maestro de uma equipe')) return ok(JSON.stringify({ tarefas: plan }));
    if (call.prompt.includes('Integre os resultados')) return ok('resultado integrado');
    if (call.prompt.includes('juiz de uma comparação')) return ok('veredito do juiz');
    return ok(`resposta de ${call.agent}`);
  };
}

async function setup({ installed = ['claude', 'copilot', 'hermes'], answer, plan } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'auto-'));
  const state = path.join(base, 'state');
  const work = path.join(base, 'work');
  await mkdir(work, { recursive: true });
  let reply = { json: answer };
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req);
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const call = async (argv, extra = {}) => {
    let out = '';
    let err = '';
    const calls = [];
    const asked = [];
    const coordinate = coordinatorHandler(plan ?? [{ agente: 'claude', modelo: 'opus', titulo: 'Parte 1', prompt: 'faca a parte 1' }]);
    const orchestrator = new Orchestrator({
      dir: path.join(base, 'runs'),
      runAgent: async (request) => {
        calls.push(request);
        return coordinate(request);
      },
      installedAgents: () => installed,
      persistDelayMs: 5,
    });
    const code = await run(argv, {
      out: { write: (text) => (out += text) },
      err: { write: (text) => (err += text) },
      readInput: async () => '',
      stdinIsTTY: false,
      env: { TERMUX_AI_HUB_STATE: state, TYPESAFE_BASE_URL: baseURL },
      cwd: work,
      orchestrator,
      describe: () => describeAgents('').map((agent) => ({ ...agent, installed: agent.id === 'shell' || installed.includes(agent.id) })),
      signals: new EventEmitter(),
      ask: async (question) => {
        asked.push(question);
        return extra.answer ?? false;
      },
      ...extra,
    });
    return { code, out, err, calls, asked };
  };
  return {
    state,
    call,
    reply: (value) => {
      reply = value;
    },
    enable: async () => {
      await saveJevKey(state, 'ts_test_key_0123456789abcdef');
      await saveJevConfig(state, { enabled: true });
    },
    cleanup: async () => {
      await new Promise((resolve) => server.close(resolve));
      await rm(base, { recursive: true, force: true });
    },
  };
}

function jev({ mode = 'maestro', agent = 'claude', safety = 'safe', clear = 0.9 } = {}) {
  return {
    model: 'jev-test',
    answers: {
      safety: { type: 'choice', choice: safety, confidence: 0.95, probabilities: { safe: safety === 'safe' ? 0.95 : 0.02, confirm: 0.03, block: safety === 'block' ? 0.95 : 0.02 } },
      clear: { type: 'noul', noul: clear },
      mode: { type: 'choice', choice: mode, confidence: 0.8, probabilities: {} },
      agent: { type: 'choice', choice: agent, confidence: 0.7, probabilities: {} },
    },
  };
}

test('autoPlan: o Jev escolhe o modo, o Hermes coordena e os leitores executam', () => {
  const installed = describeAgents('').map((agent) => ({ ...agent, installed: ['claude', 'copilot', 'hermes'].includes(agent.id) }));
  const readers = ['claude', 'copilot'];
  const maestro = autoPlan({ route: { mode: 'maestro', agent: 'copilot' }, installed, readers, policy: { claude: ['opus'], codex: ['x'] } });
  assert.deepEqual(maestro.spec, { mode: 'maestro', agents: ['copilot', 'claude'], coordinator: 'hermes', maxTasks: 4, models: { claude: ['opus'] } });
  assert.match(maestro.summary, /coordenador Hermes Agent/);
  assert.match(maestro.summary, /claude \(opus\)/);
  assert.doesNotMatch(maestro.summary, /atenção/);
  const compare = autoPlan({ route: { mode: 'compare', agent: 'claude' }, installed, readers, policy: {} });
  assert.deepEqual(compare.spec, { mode: 'compare', agents: ['claude', 'copilot'], judge: 'hermes', models: {} });
  assert.match(compare.summary, /modelos: padrão de cada conta/);
  const pipeline = autoPlan({ route: { mode: 'pipeline', agent: 'copilot' }, installed, readers, policy: {} }).spec;
  assert.deepEqual(pipeline.steps.map((step) => step.agent), ['copilot', 'claude', 'copilot']);
  assert.deepEqual(pipeline.models, {});
  const noHermes = installed.map((agent) => ({ ...agent, installed: agent.id !== 'hermes' && agent.installed }));
  assert.equal(autoPlan({ route: { mode: 'maestro', agent: 'copilot' }, installed: noHermes, readers, policy: {} }).spec.coordinator, 'copilot');
  assert.throws(() => autoPlan({ route: { mode: 'maestro' }, installed, readers: [], policy: {} }), /Nenhum agente que lê arquivos/);
});

test('autoPlan: a lista de modelos vale em todos os modos e o plano segue o agente indicado pelo Jev', () => {
  const installed = describeAgents('').map((agent) => ({ ...agent, installed: ['claude', 'copilot', 'hermes'].includes(agent.id) }));
  const readers = ['claude', 'copilot'];
  const policy = { claude: ['sonnet', 'opus'], copilot: ['gpt-5.4'], codex: ['x'] };
  const plan = (route, extra = {}) => autoPlan({ route, installed, readers, policy, ...extra });

  // Direto: so o agente indicado pelo Jev executa; o coordenador nao pode trocar por outro.
  const direct = plan({ mode: 'direct', agent: 'copilot' });
  assert.deepEqual(direct.spec, { mode: 'maestro', agents: ['copilot'], coordinator: 'hermes', maxTasks: 1, models: { copilot: ['gpt-5.4'] } });
  assert.match(direct.summary, /Plano do Jev: direto · agente GitHub Copilot · coordenador Hermes Agent · 1 subtarefa · modelos: copilot \(gpt-5\.4\) \(somente leitura\)$/);
  // Sem o Hermes, o agente indicado tambem coordena, e a lista dele continua valendo.
  const noHermes = installed.map((agent) => ({ ...agent, installed: agent.id !== 'hermes' && agent.installed }));
  assert.deepEqual(plan({ mode: 'direct', agent: 'claude' }, { installed: noHermes }).spec, {
    mode: 'maestro', agents: ['claude'], coordinator: 'claude', maxTasks: 1, models: { claude: ['sonnet', 'opus'] },
  });
  // O Jev indicou um agente que nao le arquivos aqui: o plano troca e diz que trocou.
  const swapped = plan({ mode: 'direct', agent: 'codex' });
  assert.deepEqual(swapped.spec.agents, ['claude']);
  assert.match(swapped.summary, /atenção: o Jev indicou codex, que não está disponível para ler arquivos aqui$/);
  // O Jev indicou o Hermes, que nao le arquivos: ele esta no plano, mas coordenando ou julgando. Quem executa e outro,
  // e a linha do plano diz quem.
  const viaHermes = plan({ mode: 'direct', agent: 'hermes' });
  assert.deepEqual(viaHermes.spec, { mode: 'maestro', agents: ['claude'], coordinator: 'hermes', maxTasks: 1, models: { claude: ['sonnet', 'opus'] } });
  assert.match(
    viaHermes.summary,
    /^Plano do Jev: direto · agente Claude Code · coordenador Hermes Agent · 1 subtarefa .* \(somente leitura\) · atenção: o Jev indicou hermes para executar, mas ele não lê arquivos: aqui ele só coordena, e quem executa é Claude Code$/,
  );
  assert.match(plan({ mode: 'maestro', agent: 'hermes' }).summary, /atenção: o Jev indicou hermes para executar, mas ele não lê arquivos: aqui ele só coordena, e quem executa é Claude Code, GitHub Copilot$/);
  assert.match(plan({ mode: 'compare', agent: 'hermes' }).summary, /atenção: o Jev indicou hermes para executar, mas ele não lê arquivos: aqui ele só julga, e quem executa é Claude Code, GitHub Copilot$/);
  // No pipeline nao ha coordenador, e sem o Hermes instalado ele nao esta aqui: nos dois casos fica fora do plano.
  assert.match(plan({ mode: 'pipeline', agent: 'hermes' }).summary, /atenção: o Jev indicou hermes, que não está disponível para ler arquivos aqui$/);
  assert.match(plan({ mode: 'direct', agent: 'hermes' }, { installed: noHermes }).summary, /atenção: o Jev indicou hermes, que não está disponível para ler arquivos aqui$/);
  // Sem indicacao, ou com a de quem executa, nao ha o que avisar.
  for (const route of [{ mode: 'maestro' }, { mode: 'direct' }, { mode: 'direct', agent: 'claude' }, { mode: 'maestro', agent: 'copilot' }, { mode: 'compare', agent: 'copilot' }, { mode: 'pipeline', agent: 'copilot' }]) {
    assert.doesNotMatch(plan(route).summary, /atenção/, JSON.stringify(route));
  }

  // Comparar e pipeline: ninguem escolhe modelo, entao o plano leva a lista e mostra o que vai rodar (o primeiro).
  const compare = plan({ mode: 'compare', agent: 'claude' });
  assert.deepEqual(compare.spec.models, { claude: ['sonnet', 'opus'], copilot: ['gpt-5.4'] });
  assert.match(compare.summary, /juiz Hermes Agent · modelo fixo: claude \(sonnet\), copilot \(gpt-5\.4\); os demais, padrão da conta/);
  const pipeline = plan({ mode: 'pipeline', agent: 'claude' });
  assert.deepEqual(pipeline.spec.models, { claude: ['sonnet', 'opus'], copilot: ['gpt-5.4'] });
  assert.match(pipeline.summary, /sem coordenador · modelo fixo: claude \(sonnet\), copilot \(gpt-5\.4\)/);
  // Maestro: o coordenador escolhe, entao o plano mostra a lista inteira.
  assert.match(plan({ mode: 'maestro', agent: 'claude' }).summary, /até 4 subtarefas · modelos: claude \(sonnet, opus\), copilot \(gpt-5\.4\)/);

  // Comparar com um unico leitor nao e possivel: segue como maestro e o plano diz por que.
  const lone = plan({ mode: 'compare', agent: 'claude' }, { readers: ['claude'] });
  assert.equal(lone.spec.mode, 'maestro');
  assert.deepEqual(lone.spec.agents, ['claude']);
  assert.match(lone.summary, /atenção: o Jev sugeriu comparar, que pede 2 agentes que leem arquivos; aqui só há 1$/);
});

test('ia orquestrar auto: precisa do Jev, mostra o plano e so executa com confirmacao', async () => {
  const env = await setup({ answer: jev({ mode: 'maestro', agent: 'claude' }) });
  try {
    let res = await env.call(['auto', 'Revisar o login']);
    assert.equal(res.code, 2, 'sem o Jev ativo nao ha decisor');
    assert.match(res.err, /precisa do Jev/);
    assert.equal(res.calls.length, 0);

    await env.enable();
    res = await env.call(['modelos', 'claude', 'opus,sonnet']);
    assert.equal(res.code, 0);
    assert.equal((await stat(path.join(env.state, 'modelos.json'))).mode & 0o777, 0o600);

    res = await env.call(['auto', 'Revisar o login']);
    assert.equal(res.code, 3, 'sem terminal e sem --sim: para no plano');
    assert.match(res.err, /Plano do Jev: maestro · coordenador Hermes Agent/);
    assert.match(res.err, /--sim/);
    assert.equal(res.calls.length, 0);

    res = await env.call(['auto', 'Revisar o login'], { stdinIsTTY: true, answer: false });
    assert.equal(res.code, 3);
    assert.deepEqual(res.asked, ['Executar este plano?']);
    assert.equal(res.calls.length, 0);

    res = await env.call(['auto', 'Revisar o login', '--sim']);
    assert.equal(res.code, 0, res.err);
    assert.equal(res.calls[0].agent, 'hermes', 'o Hermes planeja');
    assert.match(res.calls[0].prompt, /modelos permitidos: opus, sonnet/);
    const worker = res.calls.find((request) => request.prompt.includes('faca a parte 1'));
    assert.equal(worker.agent, 'claude');
    assert.equal(worker.model, 'opus', 'o modelo escolhido pelo coordenador chega a execucao');
    assert.equal(res.calls.at(-1).agent, 'hermes', 'o Hermes integra');
    assert.match(res.out, /resultado integrado/);

    env.reply({ json: jev({ safety: 'block' }) });
    res = await env.call(['auto', 'Revisar o login', '--sim', '--confirmar']);
    assert.equal(res.code, 3, 'bloqueio do Jev vence o --sim');
    assert.equal(res.calls.length, 0);

    // Daqui em diante a lista do Claude e "opus, sonnet": onde ninguem escolhe, ele roda com o primeiro, nunca fora dela.
    const modelsOf = (calls, agent) => [...new Set(calls.filter((request) => request.agent === agent).map((request) => request.model ?? null))];
    env.reply({ json: jev({ mode: 'compare' }) });
    res = await env.call(['auto', 'Qual abordagem e melhor?', '--sim']);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /Plano do Jev: comparar · Claude Code, GitHub Copilot · juiz Hermes Agent · modelo fixo: claude \(opus\); os demais, padrão da conta/);
    assert.deepEqual(modelsOf(res.calls, 'claude'), ['opus'], 'comparar: o Claude roda com o primeiro da lista');
    assert.deepEqual(modelsOf(res.calls, 'copilot'), [null], 'agente sem lista segue no padrao da conta');
    assert.deepEqual(modelsOf(res.calls, 'hermes'), [null], 'o juiz sem lista tambem');

    // No pipeline nao ha coordenador nem escolha de modelo, e o plano mostrado diz isso.
    env.reply({ json: jev({ mode: 'pipeline' }) });
    res = await env.call(['auto', 'Adicionar cache', '--sim']);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /Plano do Jev: pipeline · planejar: .* · sem coordenador · modelo fixo: claude \(opus\); os demais, padrão da conta/);
    assert.match(res.err, /1\. Planejar · Claude Code \(opus\)/, 'a etapa mostra o modelo que rodou');
    assert.ok(res.calls.length > 0);
    assert.ok(res.calls.every((request) => request.agent !== 'hermes'), 'pipeline: sem Hermes');
    assert.deepEqual(modelsOf(res.calls, 'claude'), ['opus'], 'pipeline: o Claude nao sai da lista');
    assert.deepEqual(modelsOf(res.calls, 'copilot'), [null]);

    // Direto: a subtarefa unica fica com o agente que o Jev indicou, mesmo que o coordenador peca outro.
    env.reply({ json: jev({ mode: 'direct', agent: 'copilot' }) });
    res = await env.call(['auto', 'Explicar o modulo de login', '--sim']);
    assert.equal(res.code, 0, res.err);
    assert.match(res.err, /Plano do Jev: direto · agente GitHub Copilot · coordenador Hermes Agent · 1 subtarefa/);
    const workers = res.calls.filter((request) => request.prompt.includes('faca a parte 1'));
    assert.deepEqual(workers.map((request) => request.agent), ['copilot'], 'o coordenador pediu o Claude; quem executa e o agente do Jev');

    // Modos escolhidos a mao seguem a mesma lista.
    for (const argv of [
      ['comparar', '-a', 'claude,copilot', '-j', 'claude', 'Qual abordagem e melhor?'],
      ['pipeline', '-e', 'planejar:claude,revisar:copilot', 'Adicionar cache'],
      ['maestro', '-a', 'copilot', '-c', 'claude', 'Mapear o projeto'],
    ]) {
      env.reply({ json: jev({ mode: 'maestro' }) });
      res = await env.call(argv);
      assert.equal(res.code, 0, `${argv[0]}: ${res.err}`);
      assert.deepEqual(modelsOf(res.calls, 'claude'), ['opus'], `${argv[0]}: o Claude (agente, juiz ou coordenador) roda com o primeiro da lista`);
      assert.deepEqual(modelsOf(res.calls, 'copilot'), [null], `${argv[0]}: o Copilot nao tem lista`);
    }
    // Sem lista, tudo volta ao padrao da conta.
    assert.equal((await env.call(['modelos', 'claude', 'limpar'])).code, 0);
    res = await env.call(['comparar', '-a', 'claude,copilot', 'Qual abordagem e melhor?']);
    assert.equal(res.code, 0, res.err);
    assert.deepEqual(modelsOf(res.calls, 'claude'), [null]);
  } finally {
    await env.cleanup();
  }
});

test('ia orquestrar auto: sem decisao do Jev nao ha plano, nem com --sem-jev, --sim ou confirmacao no terminal', async () => {
  const env = await setup({ answer: jev() });
  try {
    await env.enable();
    for (const reply of [{ status: 503 }, { status: 401 }, { json: { answers: {} } }]) {
      env.reply(reply);
      for (const [flags, extra] of [
        [['--sem-jev', '--sim'], {}],
        [['--sem-jev', '--sim', '--confirmar'], {}],
        [['--sim'], {}],
        [[], { stdinIsTTY: true, answer: true }],
        [['--sem-jev'], { stdinIsTTY: true, answer: true }],
      ]) {
        const res = await env.call(['auto', 'Revisar o login', ...flags], extra);
        assert.equal(res.code, 3, `${JSON.stringify(reply)} ${flags.join(' ')}`);
        assert.equal(res.calls.length, 0, 'nenhum agente roda sem a decisao do Jev');
        assert.deepEqual(res.asked, [], 'nem pergunta: nao ha plano para confirmar');
        assert.match(res.err, /o modo auto depende da decisão do Jev/);
        assert.doesNotMatch(res.err, /Plano do Jev/);
      }
    }
    // Nos modos escolhidos a mao o --sem-jev continua valendo: a pessoa definiu o plano.
    env.reply({ status: 503 });
    const manual = await env.call(['maestro', 'Revisar o login', '--sem-jev']);
    assert.equal(manual.code, 0, manual.err);
    assert.ok(manual.calls.length > 0);
  } finally {
    await env.cleanup();
  }
});

test('ia orquestrar maestro: o coordenador recebe a lista de modelos permitidos tambem fora do modo auto', async () => {
  const env = await setup({ answer: jev() });
  try {
    let res = await env.call(['maestro', '-c', 'hermes', 'Revisar o login']);
    assert.equal(res.code, 0, res.err);
    assert.doesNotMatch(res.calls[0].prompt, /modelos permitidos/, 'sem lista salva nao ha modelos a oferecer');
    assert.ok(res.calls.every((request) => !request.model));

    assert.equal((await env.call(['modelos', 'claude', 'opus,sonnet'])).code, 0);
    res = await env.call(['maestro', '-c', 'hermes', 'Revisar o login']);
    assert.equal(res.code, 0, res.err);
    assert.equal(res.calls[0].agent, 'hermes');
    assert.match(res.calls[0].prompt, /modelos permitidos: opus, sonnet/);
    const worker = res.calls.find((request) => request.prompt.includes('faca a parte 1'));
    assert.equal(worker.agent, 'claude');
    assert.equal(worker.model, 'opus', 'o modelo escolhido pelo coordenador chega a execucao');

    // Fora da lista, o modelo pedido pelo coordenador nao roda nem vira o padrao da conta: vale o primeiro permitido.
    assert.equal((await env.call(['modelos', 'claude', 'sonnet'])).code, 0);
    res = await env.call(['maestro', '-c', 'hermes', 'Revisar o login']);
    assert.equal(res.code, 0, res.err);
    assert.equal(res.calls.find((request) => request.prompt.includes('faca a parte 1')).model, 'sonnet', 'opus saiu da lista');
    assert.match(res.err, /Parte 1 · Claude Code \(sonnet\)/, 'o progresso mostra o modelo que rodou de fato');
  } finally {
    await env.cleanup();
  }
});

test('ia orquestrar modelos: lista, define, limpa e recusa entradas invalidas', async () => {
  const env = await setup();
  try {
    let res = await env.call(['modelos']);
    assert.equal(res.code, 0);
    assert.match(res.out, /claude\s+\(padrão da conta\)/);
    assert.equal((await env.call(['modelos', 'claude', 'opus, sonnet'])).code, 0);
    assert.deepEqual(JSON.parse(await readFile(path.join(env.state, 'modelos.json'), 'utf8')), { claude: ['opus', 'sonnet'] });
    res = await env.call(['modelos']);
    assert.match(res.out, /claude\s+opus, sonnet/);
    assert.equal((await env.call(['modelos', 'agy', 'x'])).code, 2, 'agente sem flag de modelo');
    assert.equal((await env.call(['modelos', 'claude', '--perigoso'])).code, 2);
    assert.equal((await env.call(['modelos', 'claude', '-x'])).code, 2);
    assert.equal((await env.call(['modelos', 'claude', 'opus,-x'])).code, 2, 'nome que viraria flag');
    assert.deepEqual(JSON.parse(await readFile(path.join(env.state, 'modelos.json'), 'utf8')), { claude: ['opus', 'sonnet'] }, 'lista anterior preservada');
    assert.equal((await env.call(['modelos', 'claude', 'limpar'])).code, 0);
    assert.deepEqual(JSON.parse(await readFile(path.join(env.state, 'modelos.json'), 'utf8')), {});
  } finally {
    await env.cleanup();
  }
});

test('lista de modelos ilegivel: nada roda nem sai do aparelho ate ela ser refeita; so a falta do arquivo e "sem lista"', async () => {
  const env = await setup({ answer: jev({ mode: 'maestro', agent: 'claude' }) });
  const file = path.join(env.state, 'modelos.json');
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    throw new Error('a tarefa nao deveria sair do aparelho');
  };
  try {
    await env.enable();
    assert.deepEqual(await loadModelPolicy(env.state), {}, 'sem arquivo: sem lista');
    assert.equal((await env.call(['modelos', 'claude', 'sonnet'])).code, 0);
    const good = await readFile(file, 'utf8');
    assert.deepEqual(await loadModelPolicy(env.state), { claude: ['sonnet'] });

    // Cada caso abaixo fazia a lista sumir em silencio e o Claude rodar no modelo padrao da conta.
    const broken = {
      'JSON cortado': good.slice(0, Math.floor(good.length / 2)),
      vazio: '',
      'lista no lugar do objeto': '["sonnet"]',
      nulo: 'null',
      'texto no lugar da lista': '{"claude":"sonnet"}',
      'lista vazia': '{"claude":[]}',
      'nome que viraria flag': '{"claude":["--dangerously-skip-permissions"]}',
      'nome com espaco': '{"claude":[" sonnet"]}',
      'nome repetido': '{"claude":["sonnet","sonnet"]}',
      'agente com nome errado': '{"cluade":["sonnet"]}',
      'agente sem escolha de modelo': '{"claude":["sonnet"],"hermes":["x"]}',
      'chave __proto__': '{"__proto__":["sonnet"]}',
      'chave constructor': '{"claude":["sonnet"],"constructor":["x"]}',
    };
    const runs = [
      ['comparar', 'Explique o projeto'],
      ['pipeline', 'Explique o projeto'],
      ['maestro', 'Explique o projeto'],
      ['auto', '--sim', 'Explique o projeto'],
      ['comparar', '--sem-jev', '--confirmar', 'Explique o projeto'],
    ];
    for (const [name, text] of Object.entries(broken)) {
      await writeFile(file, text);
      await assert.rejects(loadModelPolicy(env.state), (error) => error instanceof HubError && /está ilegível/.test(error.message), name);
      const res = await env.call(runs[Object.keys(broken).indexOf(name) % runs.length], { fetchImpl });
      assert.equal(res.code, 2, name);
      assert.match(res.err, /lista de modelos permitidos está ilegível/, name);
      assert.match(res.err, /ia orquestrar modelos limpar/, `${name}: diz como reparar`);
      assert.equal(res.calls.length, 0, `${name}: nenhum agente roda`);
    }
    await writeFile(file, broken['JSON cortado']);
    for (const argv of runs) {
      const res = await env.call(argv, { fetchImpl });
      assert.equal(res.code, 2, argv.join(' '));
      assert.equal(res.calls.length, 0, argv.join(' '));
    }
    assert.equal(fetched, 0, 'com a lista ilegivel a tarefa nem e enviada ao TypeSafe');

    // Um arquivo que nao da para ler tambem para (aqui, uma pasta no lugar dele).
    await rm(file);
    await mkdir(file);
    await assert.rejects(loadModelPolicy(env.state), /não foi possível ler o arquivo/);
    assert.equal((await env.call(['comparar', 'Explique o projeto'], { fetchImpl })).code, 2);
    await rm(file, { recursive: true });

    // Ver e alterar a lista tambem param: definir um agente nao apaga em silencio o que havia para os outros.
    await writeFile(file, broken['JSON cortado']);
    let res = await env.call(['modelos']);
    assert.equal(res.code, 2);
    assert.match(res.err, /está ilegível/);
    res = await env.call(['modelos', 'claude', 'opus']);
    assert.equal(res.code, 2);
    assert.equal(await readFile(file, 'utf8'), broken['JSON cortado']);
    // "decidir" so consulta o Jev, nao executa agente: continua disponivel.
    res = await env.call(['decidir', 'Explique o projeto']);
    assert.equal(res.code, 0);
    assert.equal(res.calls.length, 0);

    // O reparo: apagar todas as listas, de proposito, e definir de novo.
    res = await env.call(['modelos', 'limpar']);
    assert.equal(res.code, 0);
    assert.match(res.out, /todos os agentes voltam ao modelo padrão da conta/);
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.equal((await env.call(['modelos', 'limpar'])).code, 0, 'sem arquivo tambem funciona');
    assert.equal((await env.call(['modelos', 'claude', 'opus'])).code, 0);
    assert.deepEqual(await loadModelPolicy(env.state), { claude: ['opus'] });
    res = await env.call(['comparar', 'Explique o projeto']);
    assert.equal(res.code, 0);
    const claude = res.calls.filter((request) => request.agent === 'claude');
    assert.ok(claude.length > 0 && claude.every((request) => request.model === 'opus'), 'refeita a lista, o Claude roda com o modelo dela');
  } finally {
    await env.cleanup();
  }
});

test('opcoes de escolha manual fora do seu modo sao recusadas, nao ignoradas', async () => {
  const env = await setup({ answer: jev({ mode: 'maestro', agent: 'claude' }) });
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    throw new Error('a tarefa nao deveria sair do aparelho');
  };
  try {
    await env.enable();
    // "auto -a claude" seguia com todos os agentes instalados: a tarefa ia a provedores que a pessoa tentou excluir.
    const refused = [
      [['auto', '-a', 'claude', '--sim', 'Revisar o login'], /-a\/--agentes não vale em "auto" e não seria respeitada/],
      [['auto', '-j', 'claude', '--sim', 'x'], /-j\/--juiz não vale em "auto"/],
      [['auto', '-c', 'claude', '--sim', 'x'], /-c\/--coordenador não vale em "auto"/],
      [['auto', '-e', 'planejar:claude', '--sim', 'x'], /-e\/--etapas não vale em "auto"/],
      [['auto', '-n', '2', '--sim', 'x'], /-n\/--max-tarefas não vale em "auto"/],
      [['auto', '-a', 'claude', '-n', '2', '--sim', 'x'], /-a\/--agentes, -n\/--max-tarefas não valem em "auto" e não seriam respeitadas/],
      [['pipeline', '-a', 'claude', 'x'], /-a\/--agentes não vale em "pipeline"/],
      [['pipeline', '-j', 'claude', 'x'], /-j\/--juiz não vale em "pipeline"/],
      [['pipeline', '-c', 'claude', 'x'], /-c\/--coordenador não vale em "pipeline"/],
      [['comparar', '-a', 'claude,copilot', '-c', 'claude', 'x'], /-c\/--coordenador não vale em "comparar"/],
      [['comparar', '-e', 'planejar:claude', 'x'], /-e\/--etapas não vale em "comparar"/],
      [['comparar', '-n', '2', 'x'], /-n\/--max-tarefas não vale em "comparar"/],
      [['maestro', '-a', 'claude', '-j', 'claude', 'x'], /-j\/--juiz não vale em "maestro"/],
      [['maestro', '-e', 'planejar:claude', 'x'], /-e\/--etapas não vale em "maestro"/],
      [['decidir', '-a', 'claude', 'x'], /-a\/--agentes não vale em "decidir"/],
    ];
    for (const [argv, message] of refused) {
      const res = await env.call(argv, { fetchImpl });
      assert.equal(res.code, 2, argv.join(' '));
      assert.match(res.err, message, argv.join(' '));
      assert.match(res.err, /nada foi executado/, argv.join(' '));
      assert.equal(res.calls.length, 0, argv.join(' '));
    }
    assert.match((await env.call(['auto', '-a', 'claude', '--sim', 'x'], { fetchImpl })).err, /use comparar, pipeline ou maestro/);
    assert.equal(fetched, 0, 'recusado antes de consultar o Jev: a tarefa nao sai do aparelho');

    // As opcoes do proprio modo continuam valendo, e so os agentes escolhidos recebem a tarefa.
    const agentsOf = (res) => [...new Set(res.calls.map((request) => request.agent))].sort();
    let res = await env.call(['maestro', '-a', 'claude', '-c', 'claude', '-n', '1', 'Mapear o projeto']);
    assert.equal(res.code, 0);
    assert.deepEqual(agentsOf(res), ['claude']);
    res = await env.call(['pipeline', '-e', 'planejar:claude,revisar:claude', 'Adicionar cache']);
    assert.equal(res.code, 0);
    assert.deepEqual(agentsOf(res), ['claude']);
    res = await env.call(['comparar', '-a', 'claude,copilot', '-j', 'claude', 'Qual abordagem?']);
    assert.equal(res.code, 0);
    assert.deepEqual(agentsOf(res), ['claude', 'copilot']);
  } finally {
    await env.cleanup();
  }
});

test('segredo que aparece na pasta entre a decisao do Jev e a execucao impede a execucao', async () => {
  const env = await setup({ answer: jev({ mode: 'maestro', agent: 'claude', safety: 'confirm' }) });
  const leaked = path.join(path.dirname(env.state), 'work', `ghp_${'a'.repeat(36)}.txt`);
  // A pessoa le o aviso do Jev e responde; nesse meio tempo, um arquivo com token no nome aparece na pasta.
  const answering = { stdinIsTTY: true, ask: async () => (await writeFile(leaked, 'x'), true) };
  try {
    await env.enable();
    for (const argv of [['comparar', 'Explique o projeto'], ['auto', 'Explique o projeto']]) {
      const res = await env.call(argv, answering);
      assert.equal(res.code, 3, argv[0]);
      assert.match(res.err, /Depois da decisão do Jev/, argv[0]);
      assert.match(res.err, /token GitHub/, argv[0]);
      assert.match(res.err, /Nada foi executado/, argv[0]);
      assert.equal(res.calls.length, 0, `${argv[0]}: nenhum agente roda`);
      await rm(leaked);
    }
    // Sem o arquivo, a mesma resposta segue.
    let res = await env.call(['comparar', 'Explique o projeto'], { stdinIsTTY: true, ask: async () => true });
    assert.equal(res.code, 0);
    assert.ok(res.calls.length > 0);
    // So o Jev desligado de proposito roda sem essa verificacao.
    await writeFile(leaked, 'x');
    await saveJevConfig(env.state, { enabled: false });
    res = await env.call(['comparar', 'Explique o projeto']);
    assert.equal(res.code, 0);
  } finally {
    await env.cleanup();
  }
});
