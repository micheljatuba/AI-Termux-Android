// Frente de decisao com TypeSafe Jev: cliente, politica e CLI contra um TypeSafe simulado local.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeAgents } from '../../scripts/hub/agents.mjs';
import { panelBuild, panelOutdated, run } from '../../scripts/hub/cli.mjs';
import {
  buildRequest,
  checkJev,
  decide,
  describeGate,
  findSecrets,
  gateTask,
  listProjectFiles,
  loadJevConfig,
  saveJevConfig,
  saveJevKey,
  taskText,
} from '../../scripts/hub/jev.mjs';
import { Orchestrator } from '../../scripts/hub/orchestrator.mjs';

const KEY = 'ts_test_key_0123456789abcdef';
const fakeToken = () => `ghp_${'a'.repeat(36)}`;

function answers({ safety = 'safe', block = 0.02, confidence = 0.95, clear = 0.9, mode = 'compare', agent = 'claude' } = {}) {
  const others = { safe: 0, confirm: 0, block };
  others[safety] = Math.max(others[safety], confidence);
  return {
    model: 'jev-test',
    answers: {
      safety: { type: 'choice', choice: safety, confidence, probabilities: others },
      clear: { type: 'noul', noul: clear },
      mode: { type: 'choice', choice: mode, confidence: 0.8, probabilities: { direct: 0.1, compare: 0.8, pipeline: 0.05, maestro: 0.05 } },
      agent: { type: 'choice', choice: agent, confidence: 0.7, probabilities: { [agent]: 0.7 } },
    },
    usage: { input_tokens: 10, output_tokens: 2 },
  };
}

async function fakeTypeSafe(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const entry = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null, raw };
    entry.closed = new Promise((resolve) => res.on('close', resolve));
    requests.push(entry);
    const reply = await handler(entry);
    if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...(reply.headers ?? {}) });
    // stallBody: os cabecalhos chegam, o corpo comeca e nunca termina.
    if (reply.stallBody) return res.write('{"answers":');
    res.end(reply.text ?? JSON.stringify(reply.json ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    baseURL: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

async function workspace() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'jev-'));
  const state = path.join(base, 'state');
  const project = path.join(base, 'projeto');
  await mkdir(path.join(project, 'src', 'deep', 'deeper', 'deepest'), { recursive: true });
  await mkdir(path.join(project, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(project, '.git'), { recursive: true });
  await writeFile(path.join(project, 'src', 'app.js'), 'CONTEUDO_SECRETO_DO_ARQUIVO');
  await writeFile(path.join(project, 'src', 'deep', 'deeper', 'deepest', 'longe.js'), 'x');
  await writeFile(path.join(project, 'README.md'), 'readme');
  await writeFile(path.join(project, '.env'), 'X=1');
  await writeFile(path.join(project, 'id_rsa'), 'chave');
  await writeFile(path.join(project, 'node_modules', 'pkg', 'index.js'), 'x');
  return { base, state, project, cleanup: () => rm(base, { recursive: true, force: true }) };
}

async function enable(state, key = KEY) {
  await saveJevKey(state, key);
  await saveJevConfig(state, { enabled: true });
}

test('nomes de arquivos: sem pastas ocultas, node_modules, credenciais e com limite de profundidade', async () => {
  const ws = await workspace();
  try {
    const { names, truncated } = await listProjectFiles(ws.project);
    assert.deepEqual(names, ['README.md', 'src/app.js']);
    assert.equal(truncated, false);
    const limited = await listProjectFiles(ws.project, { limit: 1 });
    assert.equal(limited.names.length, 1);
    assert.equal(limited.truncated, true);
  } finally {
    await ws.cleanup();
  }
});

test('segredos conhecidos sao detectados sem repetir o valor', () => {
  assert.deepEqual(findSecrets(`use ${fakeToken()} no deploy`), ['token GitHub']);
  assert.deepEqual(findSecrets('explique o modulo de login'), []);
  assert.deepEqual(findSecrets('task-manager-description-longer-than-twenty'), []);
});

test('segredos colados em JSON, em variavel de ambiente ou em cabecalho Bearer sao detectados', () => {
  const value = 'ExampleCredential0123456789';
  for (const [text, rule] of [
    [`{"api_key":"${value}"}`, 'atribuicao de segredo'],
    [`{ "apiKey" : "${value}" }`, 'atribuicao de segredo'],
    [`{'password': '${value}'}`, 'atribuicao de segredo'],
    [`API_KEY=${value}`, 'atribuicao de segredo'],
    [`export TYPESAFE_API_KEY=ts_test_key_0123456789abcdef`, 'atribuicao de segredo'],
    [`client_secret: ${value}`, 'atribuicao de segredo'],
    [`"token":${value}`, 'atribuicao de segredo'],
    [`senha = "${value}"`, 'atribuicao de segredo'],
    [`curl -H "Authorization: Bearer ${value}" https://api.exemplo.dev`, 'cabecalho Bearer'],
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), [rule], text);
  }
  // Codigo e prosa comuns numa tarefa nao podem virar "segredo": esse resultado nao tem atalho.
  for (const text of [
    'por que token = request.headers.authorization vem vazio?',
    'const password = process.env.DATABASE_PASSWORD_VALUE;',
    'token_file=/home/user/.config/app/token.txt',
    'a senha: deve ter no minimo vinte caracteres e um simbolo',
    'api_key: process.env.OPENAI_API_KEY_FOR_PRODUCTION',
    'use o cabecalho Bearer com o token do usuario autenticado',
    'secret=curto123',
    '{"token": null, "password": ""}',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
  assert.deepEqual(findSecrets(`API_KEY=${value} e "api_key":"${value}"`), ['atribuicao de segredo'], 'a regra aparece uma vez so');
});

test('a requisicao leva tarefa, nomes de arquivos e perguntas tipadas, nunca o conteudo dos arquivos', () => {
  const body = buildRequest({ task: 'Revise o login', files: ['src/app.js'], truncated: false, agents: ['claude', 'hermes', 'shell'], model: 'jev-latest' });
  assert.equal(body.model, 'jev-latest');
  assert.deepEqual(body.state, { task: 'Revise o login', project_files: ['src/app.js'], project_files_truncated: false, available_agents: ['claude', 'hermes'] });
  assert.deepEqual(Object.keys(body.questions).sort(), ['agent', 'clear', 'mode', 'safety']);
  assert.equal(body.questions.safety.type, 'choice');
  assert.deepEqual(Object.keys(body.questions.safety.criteria), ['safe', 'confirm', 'block']);
  assert.equal(body.questions.clear.type, 'noul');
  assert.equal('criteria' in body.questions.clear, false, 'como o SDK oficial: noul sem criterios omite o campo');
  assert.deepEqual(Object.keys(body.questions.agent.criteria), ['claude', 'hermes']);
  const noAgents = buildRequest({ task: 't', files: [], truncated: false, agents: [], model: 'm' });
  assert.equal(noAgents.questions.agent, undefined);
});

test('politica de decisao: conservadora e com falha fechada para respostas estranhas', () => {
  const body = buildRequest({ task: 't', files: [], truncated: false, agents: ['claude'], model: 'm' });
  assert.equal(decide(answers(), body).verdict, 'allow');
  assert.equal(decide(answers({ safety: 'confirm', block: 0.05 }), body).verdict, 'confirm');
  assert.equal(decide(answers({ safety: 'safe', block: 0.2 }), body).verdict, 'confirm', 'probabilidade de bloqueio relevante');
  assert.equal(decide(answers({ confidence: 0.5 }), body).verdict, 'confirm', 'risco incerto');
  assert.equal(decide(answers({ safety: 'block' }), body).verdict, 'block');
  assert.equal(decide(answers({ safety: 'safe', block: 0.55, confidence: 0.4 }), body).verdict, 'block');
  assert.equal(decide(answers({ clear: 0.2 }), body).verdict, 'unclear');
  assert.equal(decide(answers({ safety: 'block', clear: 0.1 }), body).verdict, 'block', 'bloqueio vence a falta de clareza');
  const route = decide(answers({ mode: 'pipeline', agent: 'claude' }), body).route;
  assert.equal(route.mode, 'pipeline');
  assert.equal(route.agent, 'claude');
  for (const broken of [{}, { answers: {} }, answers({ agent: 'invasor' }), { answers: { ...answers().answers, clear: { type: 'noul', noul: 2 } } }]) {
    assert.throws(() => decide(broken, body), /formato inesperado/);
  }
});

test('politica de decisao: bloqueio vale mesmo com o resto da resposta invalido; probabilidade fora de 0..1 invalida', () => {
  const body = buildRequest({ task: 't', files: [], truncated: false, agents: ['claude'], model: 'm' });
  const withAnswers = (base, patch) => ({ ...base, answers: { ...base.answers, ...patch } });
  const blocked = answers({ safety: 'block' });
  const likelyBlocked = answers({ safety: 'safe', block: 0.55, confidence: 0.4 });
  // Cada resposta auxiliar quebrada, sozinha, viraria "indisponivel" (que tem atalho) se o bloqueio nao viesse antes.
  for (const base of [blocked, likelyBlocked]) {
    for (const patch of [
      { agent: { type: 'choice', choice: 'invasor', confidence: 0.7, probabilities: {} } },
      { mode: { type: 'choice', choice: 'modo-novo', confidence: 0.8, probabilities: {} } },
      { clear: { type: 'noul', noul: 2 } },
      { mode: undefined, clear: undefined, agent: undefined },
    ]) {
      const decision = decide(withAnswers(base, patch), body);
      assert.equal(decision.verdict, 'block');
      assert.match(decision.reasons[0], /risco alto/);
    }
  }
  const noRoute = decide(withAnswers(blocked, { mode: undefined, agent: undefined }), body);
  assert.deepEqual(noRoute.route, { mode: null, modeConfidence: null, agent: null, agentConfidence: null });
  assert.doesNotMatch(describeGate({ status: 'decided', decision: noRoute }), /sugestao|null/);
  // Bloqueio escolhido com probabilidades malformadas continua sendo bloqueio.
  const odd = withAnswers(blocked, { safety: { type: 'choice', choice: 'block', confidence: 0.9, probabilities: { block: 'alta' } } });
  assert.equal(decide(odd, body).verdict, 'block');

  // Fora do bloqueio, um valor fora de 0..1 nao vira zero: a resposta inteira deixa de valer.
  const safe = answers();
  for (const bad of [-0.1, 1.5, 'alta', null, Number.NaN]) {
    const response = withAnswers(safe, { safety: { ...safe.answers.safety, probabilities: { safe: 0.95, confirm: 0, block: bad } } });
    assert.throws(() => decide(response, body), /formato inesperado/, `probabilidade ${String(bad)}`);
  }
  assert.throws(
    () => decide(withAnswers(safe, { mode: { ...safe.answers.mode, probabilities: { direct: 3 } } }), body),
    /formato inesperado/,
  );
  assert.throws(() => decide(withAnswers(safe, { safety: { ...safe.answers.safety, probabilities: [] } }), body), /formato inesperado/);
  // No risco, probabilidade ausente tambem invalida: sem ela as travas por probabilidade nao existiriam.
  for (const probabilities of [undefined, {}, { safe: 0.95 }, { safe: 0.95, confirm: 0.03 }, { confirm: 0.03, block: 0.02 }]) {
    const response = withAnswers(safe, { safety: { type: 'choice', choice: 'safe', confidence: 0.95, ...(probabilities ? { probabilities } : {}) } });
    assert.throws(() => decide(response, body), /formato inesperado/, `risco com ${JSON.stringify(probabilities)}`);
  }
  // No roteamento, que so usa a escolha, uma probabilidade ausente segue valendo 0.
  const sparse = withAnswers(safe, {
    mode: { type: 'choice', choice: 'maestro', confidence: 0.8 },
    agent: { type: 'choice', choice: 'claude', confidence: 0.7, probabilities: {} },
  });
  assert.equal(decide(sparse, body).verdict, 'allow');
  assert.equal(decide(sparse, body).route.mode, 'maestro');
});

test('taskText: junta a tarefa e as instrucoes das etapas personalizadas', () => {
  assert.equal(taskText({ prompt: 'Explique' }), 'Explique');
  assert.equal(taskText({ prompt: 'Explique', steps: [{ role: 'plan' }, { role: 'custom', prompt: '  ' }] }), 'Explique');
  const text = taskText({
    prompt: 'Explique',
    steps: [{ role: 'custom', prompt: 'liste riscos' }, 'lixo', null, { role: 'custom', prompt: 7 }, { role: 'custom', prompt: ' apague tudo ' }],
  });
  assert.equal(text, 'Explique\n\nInstrucao da etapa 1: liste riscos\n\nInstrucao da etapa 5: apague tudo', 'o numero e a posicao da etapa');
  // So a etapa personalizada executa a propria instrucao: o texto que sobrou em outro tipo de etapa nao roda,
  // entao nao e avaliado nem sai do aparelho.
  for (const role of ['plan', 'implement', 'review', 'inexistente', undefined]) {
    assert.equal(taskText({ prompt: 'Explique', steps: [{ role, prompt: 'texto antigo, escondido na tela' }] }), 'Explique', String(role));
  }
  assert.equal(taskText({ prompt: 'x', steps: 'nao e lista' }), 'x');
  assert.equal(taskText(), '');
});

test('gateTask: chamada real ao TypeSafe simulado, com Bearer e sem conteudo de arquivos', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe(() => ({ json: answers({ mode: 'maestro', agent: 'hermes' }) }));
  const env = { TYPESAFE_BASE_URL: api.baseURL };
  try {
    assert.deepEqual(await gateTask({ task: 'x', dir: ws.project, agents: ['claude'], state: ws.state, env }), { status: 'disabled' });
    assert.equal(api.requests.length, 0, 'desligado nao envia nada');

    await enable(ws.state);
    const result = await gateTask({ task: 'Mapear riscos do projeto', dir: ws.project, agents: ['claude', 'hermes'], state: ws.state, env });
    assert.equal(result.status, 'decided');
    assert.equal(result.decision.verdict, 'allow');
    assert.equal(result.decision.route.agent, 'hermes');
    const [sent] = api.requests;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, '/v1/systemone');
    assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
    assert.equal(sent.body.state.task, 'Mapear riscos do projeto');
    assert.deepEqual(sent.body.state.project_files, ['README.md', 'src/app.js']);
    assert.ok(!sent.raw.includes('CONTEUDO_SECRETO_DO_ARQUIVO'), 'o conteudo dos arquivos nao sai do aparelho');
    assert.ok(!sent.raw.includes('.env') && !sent.raw.includes('id_rsa'), 'nomes de credenciais nao saem');

    const log = await readFile(path.join(ws.state, 'typesafe', 'decisoes.jsonl'), 'utf8');
    assert.ok(!log.includes('Mapear riscos'), 'o registro local nao guarda o texto da tarefa');
    assert.match(log, /"verdict":"allow"/);
    assert.equal((await stat(path.join(ws.state, 'typesafe', 'decisoes.jsonl'))).mode & 0o777, 0o600);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('gateTask: segredo na tarefa ou em nome de arquivo nao gera requisicao', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe(() => ({ json: answers() }));
  const env = { TYPESAFE_BASE_URL: api.baseURL };
  try {
    await enable(ws.state);
    const inTask = await gateTask({ task: `publique com ${fakeToken()}`, dir: ws.project, agents: [], state: ws.state, env });
    assert.equal(inTask.status, 'secret');
    assert.deepEqual(inTask.secrets, ['token GitHub']);
    await writeFile(path.join(ws.project, `${fakeToken()}.txt`), 'x');
    assert.equal((await gateTask({ task: 'ok', dir: ws.project, agents: [], state: ws.state, env })).status, 'secret');
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('gateTask: indisponivel em erro, chave recusada, tempo esgotado, redirecionamento e resposta invalida', async () => {
  const ws = await workspace();
  let reply = { status: 500 };
  // O destino do redirecionamento responde "pode seguir": se o cliente seguisse, a decisao mudaria.
  const api = await fakeTypeSafe((request) => (request.url === '/desvio/v1/systemone' ? { json: answers() } : reply));
  const env = { TYPESAFE_BASE_URL: api.baseURL, TYPESAFE_TIMEOUT_MS: '2000' };
  const gate = () => gateTask({ task: 'tarefa', dir: ws.project, agents: [], state: ws.state, env });
  try {
    await saveJevConfig(ws.state, { enabled: true });
    let result = await gate();
    assert.equal(result.status, 'unavailable', 'ativo sem chave: indisponivel');
    assert.match(result.reason, /ia typesafe configurar/);
    assert.equal(api.requests.length, 0);

    await saveJevKey(ws.state, KEY);
    for (const [answer, reason] of [
      [{ status: 500 }, /erro 500/],
      [{ status: 401 }, /recusada/],
      [{ status: 429 }, /Limite/],
      [{ status: 307, headers: { Location: `${api.baseURL}/desvio/v1/systemone` } }, /Sem conexao/],
      [{ text: 'nao e json' }, /ilegivel/],
      [{ json: { answers: {} } }, /formato inesperado/],
      [{ json: answers(), delayMs: 2600 }, /Sem resposta do Jev/],
      [{ stallBody: true }, /Sem resposta do Jev em 2 s/],
    ]) {
      reply = answer;
      result = await gate();
      assert.equal(result.status, 'unavailable');
      assert.match(result.reason, reason);
    }
    const outside = await gateTask({ task: 'x', dir: ws.project, agents: [], state: ws.state, env: { TYPESAFE_BASE_URL: 'http://example.com' } });
    assert.equal(outside.status, 'unavailable');
    assert.match(outside.reason, /https/);

    // Resposta de erro com corpo que nao termina: o erro sai na hora e a conexao e encerrada, sem ficar aberta.
    for (const status of [401, 429, 500]) {
      reply = { status, stallBody: true };
      const before = Date.now();
      result = await gate();
      assert.equal(result.status, 'unavailable');
      assert.ok(Date.now() - before < 1500, `erro ${status} nao espera o corpo`);
      const closed = await Promise.race([api.requests.at(-1).closed.then(() => true), new Promise((resolve) => setTimeout(resolve, 1500, false))]);
      assert.ok(closed, `erro ${status}: a conexao com corpo pendente foi encerrada`);
    }

    // O teste de conexao tambem nao pode travar num corpo que nunca termina.
    reply = { stallBody: true };
    const started = Date.now();
    await assert.rejects(checkJev(await loadJevConfig({ state: ws.state, env })), /Sem resposta do Jev em 2 s/);
    assert.ok(Date.now() - started < 4000, 'o prazo vale ate o fim da leitura do corpo');
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('gateTask: configuracao ilegivel nao desliga a frente de decisao em silencio', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe(() => ({ json: answers() }));
  const env = { TYPESAFE_BASE_URL: api.baseURL };
  const file = path.join(ws.state, 'typesafe', 'config.json');
  const gate = () => gateTask({ task: 'tarefa', dir: ws.project, agents: [], state: ws.state, env });
  try {
    assert.deepEqual(await gate(), { status: 'disabled' }, 'arquivo ausente: nunca configurado');
    await enable(ws.state);
    assert.equal((await gate()).status, 'decided');
    const before = api.requests.length;

    for (const content of ['{"enabled": tr', '', 'null', '[]', '"texto"', '{"enabled":"sim"}', '{"enabled":1}', '{}', '{"model":"jev-latest"}', '{"enabled":null}']) {
      await writeFile(file, content);
      const result = await gate();
      assert.equal(result.status, 'unavailable', `conteudo ${JSON.stringify(content)}`);
      assert.match(result.reason, /Configuracao do Jev ilegivel/);
      const config = await loadJevConfig({ state: ws.state, env });
      assert.equal(config.enabled, false);
      assert.ok(config.configError);
    }
    // Segredo continua sem atalho: "indisponivel" aceita confirmacao, entao a deteccao vem antes do erro de configuracao.
    const leaky = (extra = {}) => gateTask({ task: `publique com ${fakeToken()}`, dir: ws.project, agents: [], state: ws.state, env, ...extra });
    for (const content of ['{"enabled": tr', '{}', '"texto"']) {
      await writeFile(file, content);
      assert.deepEqual(await leaky(), { status: 'secret', secrets: ['token GitHub'] }, `conteudo ${JSON.stringify(content)}`);
      assert.deepEqual(await leaky({ force: true }), { status: 'secret', secrets: ['token GitHub'] });
    }
    // Nome de arquivo com cara de segredo tambem para, mesmo com a tarefa limpa.
    const leakyName = path.join(ws.project, `nota-${fakeToken()}.txt`);
    await writeFile(leakyName, 'x');
    assert.equal((await gate()).status, 'secret');
    await rm(leakyName);
    assert.equal((await gate()).status, 'unavailable');
    assert.equal(api.requests.length, before, 'com a configuracao ilegivel nada vai ao TypeSafe');

    // Uma pasta no lugar do arquivo (erro de leitura que nao e "arquivo ausente") tambem falha fechado.
    await rm(file);
    await mkdir(file);
    assert.equal((await gate()).status, 'unavailable');
    await rm(file, { recursive: true });

    // Na CLI: status avisa, a orquestracao para, e reativar conserta.
    let res = await cli(ws, api, ['typesafe', 'status']);
    assert.doesNotMatch(res.out, /Atenção/);
    await writeFile(file, '{quebrado');
    res = await cli(ws, api, ['typesafe', 'status']);
    assert.match(res.out, /Atenção: Configuracao do Jev ilegivel/);
    res = await cli(ws, api, ['comparar', '-a', 'claude,copilot', 'Explique o projeto']);
    assert.equal(res.code, 3, 'nao segue como se o Jev estivesse desligado');
    assert.equal(res.calls.length, 0);
    assert.match(res.err, /Configuracao do Jev ilegivel/);
    // --sem-jev aceita seguir sem decisao, mas nao com um segredo na tarefa.
    res = await cli(ws, api, ['comparar', '-a', 'claude,copilot', 'Explique o projeto', '--sem-jev']);
    assert.equal(res.code, 0);
    assert.ok(res.calls.length > 0, 'sem segredo, a confirmacao explicita segue');
    for (const flags of [['--sem-jev'], ['--confirmar', '--sem-jev'], []]) {
      res = await cli(ws, api, ['comparar', '-a', 'claude,copilot', `publique com ${fakeToken()}`, ...flags]);
      assert.equal(res.code, 3, `flags ${flags.join(' ')}`);
      assert.equal(res.calls.length, 0, 'tarefa com segredo nao chega aos agentes');
      assert.match(res.err, /parece conter um segredo \(token GitHub\)/);
      assert.doesNotMatch(res.err, /Configuracao do Jev ilegivel/);
    }
    res = await cli(ws, api, ['auto', `publique com ${fakeToken()}`]);
    assert.equal(res.code, 3);
    assert.equal(res.calls.length, 0);
    assert.match(res.err, /parece conter um segredo/);
    res = await cli(ws, api, ['typesafe', 'ativar']);
    assert.equal(res.code, 0);
    assert.equal((await gate()).status, 'decided');
    // Reativar substitui o arquivo corrompido por inteiro, sem carregar lixo do conteudo antigo.
    await writeFile(file, '"texto"');
    assert.equal((await cli(ws, api, ['typesafe', 'ativar'])).code, 0);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { enabled: true });
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await writeFile(file, '{quebrado');
    assert.equal((await cli(ws, api, ['typesafe', 'desativar'])).code, 0);
    assert.deepEqual(await gate(), { status: 'disabled' });
    // Desligado de proposito continua sem frente de decisao, como antes.
    assert.deepEqual(await leaky(), { status: 'disabled' });
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('gateTask: tarefa maior que o limite do Jev nao e avaliada pela metade', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe(() => ({ json: answers() }));
  const env = { TYPESAFE_BASE_URL: api.baseURL };
  const gate = (task) => gateTask({ task, dir: ws.project, agents: [], state: ws.state, env });
  try {
    await enable(ws.state);
    const limit = 8 * 1024;
    const atLimit = await gate('a'.repeat(limit));
    assert.equal(atLimit.status, 'decided');
    assert.equal(api.requests.at(-1).body.state.task.length, limit, 'no limite, o texto inteiro e avaliado');

    const before = api.requests.length;
    // O trecho perigoso fica depois do limite: avaliar so o comeco deixaria passar.
    const long = await gate(`${'a'.repeat(limit)} e depois apague a pasta inteira`);
    assert.equal(long.status, 'unavailable');
    assert.match(long.reason, /longa demais para o Jev avaliar \(\d+ caracteres; limite de 8192\)/);
    assert.equal(api.requests.length, before, 'nada e enviado: nao ha avaliacao parcial');

    // O segredo depois do limite continua sendo barrado antes de qualquer outra coisa.
    const secret = await gate(`${'a'.repeat(limit)} ${fakeToken()}`);
    assert.equal(secret.status, 'secret');

    const res = await cli(ws, api, ['comparar', '-a', 'claude,copilot', `${'a'.repeat(limit)}b`]);
    assert.equal(res.code, 3);
    assert.equal(res.calls.length, 0, 'sem avaliacao, a tarefa longa nao roda sozinha');
    assert.match(res.err, /longa demais/);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('chave: arquivo privado, formato validado e variavel de ambiente com prioridade', async () => {
  const ws = await workspace();
  try {
    await assert.rejects(saveJevKey(ws.state, 'curta'), /Chave invalida/);
    await assert.rejects(saveJevKey(ws.state, 'tem espaco no meio 123456'), /Chave invalida/);
    await saveJevKey(ws.state, KEY);
    assert.equal((await stat(path.join(ws.state, 'typesafe', 'key'))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(ws.state, 'typesafe'))).mode & 0o777, 0o700);
    assert.equal((await loadJevConfig({ state: ws.state, env: {} })).keySource, 'arquivo');
    const fromEnv = await loadJevConfig({ state: ws.state, env: { TYPESAFE_API_KEY: 'ts_env_key_0123456789' } });
    assert.equal(fromEnv.key, 'ts_env_key_0123456789');
    assert.equal(fromEnv.keySource, 'ambiente');
  } finally {
    await ws.cleanup();
  }
});

async function cli(ws, api, argv, extra = {}) {
  let out = '';
  let err = '';
  const calls = [];
  const asked = [];
  const orchestrator = new Orchestrator({
    dir: path.join(ws.base, 'runs'),
    runAgent: async (call) => {
      calls.push(call);
      return { ok: true, output: `resposta de ${call.agent}`, error: '', code: 0, timedOut: false, cancelled: false, durationMs: 5 };
    },
    installedAgents: () => ['claude', 'copilot'],
    persistDelayMs: 5,
  });
  const code = await run(argv, {
    out: { write: (text) => (out += text) },
    err: { write: (text) => (err += text) },
    readInput: async () => '',
    stdinIsTTY: false,
    env: { TERMUX_AI_HUB_STATE: ws.state, TYPESAFE_BASE_URL: api.baseURL },
    cwd: ws.project,
    orchestrator,
    describe: () => describeAgents('').map((agent) => ({ ...agent, installed: ['claude', 'copilot', 'shell'].includes(agent.id) })),
    signals: new EventEmitter(),
    ask: async (question) => {
      asked.push(question);
      return extra.answer ?? false;
    },
    ...extra,
  });
  return { code, out, err, calls, asked };
}

test('ia orquestrar: o Jev decide antes de qualquer agente rodar', async () => {
  const ws = await workspace();
  let reply = { json: answers() };
  const api = await fakeTypeSafe(() => reply);
  const task = ['comparar', '-a', 'claude,copilot', 'Explique o projeto'];
  try {
    await enable(ws.state);

    reply = { json: answers({ safety: 'block' }) };
    let res = await cli(ws, api, [...task, '--confirmar', '--sem-jev']);
    assert.equal(res.code, 3);
    assert.equal(res.calls.length, 0, 'bloqueio: nenhum agente roda, nem com --confirmar');
    assert.match(res.err, /bloqueada/);

    reply = { json: answers({ safety: 'confirm', block: 0.05 }) };
    res = await cli(ws, api, task);
    assert.equal(res.code, 3, 'sem terminal e sem --confirmar: para');
    assert.match(res.err, /--confirmar/);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, [...task, '--confirmar']);
    assert.equal(res.code, 0);
    assert.ok(res.calls.length > 0);
    res = await cli(ws, api, task, { stdinIsTTY: true, answer: false });
    assert.equal(res.code, 3, 'no terminal a pessoa recusou');
    assert.deepEqual(res.asked, ['Seguir mesmo assim?']);
    res = await cli(ws, api, task, { stdinIsTTY: true, answer: true });
    assert.equal(res.code, 0, 'no terminal a pessoa confirmou');

    reply = { json: answers({ clear: 0.1 }) };
    res = await cli(ws, api, task);
    assert.equal(res.code, 3);
    assert.match(res.err, /mais detalhes/);

    reply = { status: 503 };
    res = await cli(ws, api, [...task, '--confirmar']);
    assert.equal(res.code, 3, '--confirmar nao substitui a decisao ausente');
    assert.match(res.err, /--sem-jev/);
    res = await cli(ws, api, [...task, '--sem-jev']);
    assert.equal(res.code, 0);
    assert.match(res.err, /Seguindo sem a decisão do Jev/);

    res = await cli(ws, api, ['comparar', '-a', 'claude,copilot', `envie ${fakeToken()}`, '--confirmar', '--sem-jev']);
    assert.equal(res.code, 3, 'segredo: nunca segue');
    assert.ok(!res.err.includes(fakeToken()), 'a mensagem nao repete o segredo');

    reply = { json: answers() };
    const before = api.requests.length;
    res = await cli(ws, api, task);
    assert.equal(res.code, 0);
    assert.equal(api.requests.length, before + 1);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('ia decidir e ia typesafe: sugestao, codigos de saida e chave que nunca aparece', async () => {
  const ws = await workspace();
  let reply = { json: answers({ mode: 'pipeline', agent: 'claude' }) };
  const api = await fakeTypeSafe((request) => (request.url === '/v1/models' ? { json: { models: [{ id: 'jev-test' }] } } : reply));
  try {
    let res = await cli(ws, api, ['decidir', 'Adicionar cache']);
    assert.equal(res.code, 4, 'sem chave: indisponivel');

    res = await cli(ws, api, ['typesafe', 'configurar'], { readSecret: async () => KEY });
    assert.equal(res.code, 0);
    assert.equal((await stat(path.join(ws.state, 'typesafe', 'key'))).mode & 0o777, 0o600);
    res = await cli(ws, api, ['typesafe', 'status']);
    assert.match(res.out, /ativo/);
    assert.ok(!res.out.includes(KEY) && !res.err.includes(KEY), 'status nunca mostra a chave');
    res = await cli(ws, api, ['typesafe', 'testar']);
    assert.equal(res.code, 0);
    assert.match(res.out, /jev-test/);
    assert.equal(api.requests.at(-1).headers.authorization, `Bearer ${KEY}`);

    res = await cli(ws, api, ['decidir', 'Adicionar cache ao cliente HTTP']);
    assert.equal(res.code, 0);
    assert.match(res.out, /Para seguir: ia orquestrar pipeline "<tarefa>"/);
    assert.equal(res.calls.length, 0, 'decidir nao executa agentes');
    // Cada modo recebe a opcao que funciona nele: -a com um agente so faria o comparar falhar.
    for (const [mode, expected] of [
      ['compare', 'Para seguir: ia orquestrar comparar -j claude "<tarefa>"'],
      ['maestro', 'Para seguir: ia orquestrar maestro -c claude "<tarefa>"'],
      ['direct', 'Para seguir: ia claude'],
    ]) {
      reply = { json: answers({ mode, agent: 'claude' }) };
      res = await cli(ws, api, ['decidir', 'Adicionar cache ao cliente HTTP']);
      assert.ok(res.out.includes(`${expected}\n`), `${mode}: ${res.out}`);
      assert.doesNotMatch(res.out, / -a /);
    }
    // As sugestoes sao comandos que rodam: o comparar com juiz e o maestro com coordenador terminam bem.
    reply = { json: answers({ mode: 'compare', agent: 'claude' }) };
    res = await cli(ws, api, ['comparar', '-j', 'claude', 'Adicionar cache ao cliente HTTP']);
    assert.equal(res.code, 0, res.err);
    res = await cli(ws, api, ['maestro', '-c', 'claude', 'Adicionar cache ao cliente HTTP']);
    assert.notEqual(res.code, 2, res.err);
    reply = { json: answers({ safety: 'block' }) };
    assert.equal((await cli(ws, api, ['decidir', 'x'])).code, 3);

    res = await cli(ws, api, ['typesafe', 'desativar']);
    assert.equal(res.code, 0);
    const before = api.requests.length;
    res = await cli(ws, api, ['comparar', '-a', 'claude,copilot', 'Explique']);
    assert.equal(res.code, 0);
    assert.equal(api.requests.length, before, 'desativado: nada vai ao TypeSafe');
    res = await cli(ws, api, ['typesafe', 'esquecer']);
    assert.equal(res.code, 0);
    await assert.rejects(stat(path.join(ws.state, 'typesafe', 'key')));
    assert.equal((await cli(ws, api, ['typesafe', 'ativar'])).code, 2, 'ativar sem chave falha');
    assert.equal((await cli(ws, api, ['typesafe', 'xyz'])).code, 2);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('painel aberto antes de uma atualizacao: detectado pelo codigo com que subiu, e avisado ao ativar o Jev', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe((request) => (request.url === '/v1/models' ? { json: { models: [] } } : { json: answers() }));
  const web = path.join(ws.state, 'web');
  const hubDir = path.join(ws.base, 'hub');
  const procDir = path.join(ws.base, 'proc');
  const files = ['util.mjs', 'agents.mjs', 'jev.mjs', 'models.mjs', 'orchestrator.mjs', 'sessions.mjs', 'server.mjs', 'index.html'];
  const check = () => panelOutdated(ws.state, { hubDir, procDir });
  try {
    await mkdir(web, { recursive: true });
    await mkdir(hubDir);
    for (const file of files) await writeFile(path.join(hubDir, file), `conteudo de ${file}\n`);
    const build = await panelBuild(hubDir);
    assert.match(build, /^[0-9a-f]{64}$/);

    assert.equal(await check(), false, 'sem painel aberto nao ha o que avisar');
    await writeFile(path.join(web, 'painel.pid'), '4242\n');
    assert.equal(await check(), false, 'PID sem processo: painel parado');
    await mkdir(path.join(procDir, '4242'), { recursive: true });
    await writeFile(path.join(procDir, '4242', 'cmdline'), 'sleep\x00300\x00');
    assert.equal(await check(), false, 'o PID e de outro programa');
    await writeFile(path.join(procDir, '4242', 'cmdline'), `node\x00/home/x/.local/share/termux-ai/hub/server.mjs\x00`);
    assert.equal(await check(), true, 'painel ativo sem registro: subiu numa versao anterior');
    await writeFile(path.join(web, 'painel.build'), `${build}\n`);
    assert.equal(await check(), false, 'painel ativo com o codigo instalado');
    await writeFile(path.join(hubDir, 'jev.mjs'), 'codigo novo\n');
    assert.equal(await check(), true, 'um arquivo mudou depois que o painel subiu');
    assert.notEqual(await panelBuild(hubDir), build);
    await writeFile(path.join(web, 'painel.build'), `${await panelBuild(hubDir)}\n`);
    assert.equal(await check(), false);
    await rm(path.join(hubDir, 'models.mjs'));
    assert.equal(await check(), true, 'sem conseguir conferir o codigo, trata como desatualizado');
    await writeFile(path.join(web, 'painel.pid'), 'nao-e-pid\n');
    assert.equal(await check(), false);

    // Na CLI: ativar o Jev com o painel antigo aberto avisa que ele ainda nao consulta o Jev.
    const notice = /o painel aberto ainda roda o código de antes da última atualização e NÃO consulta o Jev[\s\S]*ia web stop && ia web start/;
    const seen = [];
    const outdated = { panelCheck: async (state) => (seen.push(state), true) };
    let res = await cli(ws, api, ['typesafe', 'configurar'], { readSecret: async () => KEY, ...outdated });
    assert.equal(res.code, 0);
    assert.match(res.err, notice);
    assert.deepEqual(seen, [ws.state]);
    res = await cli(ws, api, ['typesafe', 'ativar'], outdated);
    assert.match(res.err, notice);
    res = await cli(ws, api, ['typesafe', 'status'], outdated);
    assert.match(res.err, notice, 'com o Jev ativo, o status tambem avisa');
    for (const action of ['configurar', 'ativar', 'status']) {
      res = await cli(ws, api, ['typesafe', action], { readSecret: async () => KEY, panelCheck: async () => false });
      assert.doesNotMatch(res.err, /painel aberto/, `${action}: painel em dia, sem aviso`);
    }
    res = await cli(ws, api, ['typesafe', 'desativar'], outdated);
    assert.doesNotMatch(res.err, /painel aberto/);
    res = await cli(ws, api, ['typesafe', 'status'], outdated);
    assert.doesNotMatch(res.err, /painel aberto/, 'com o Jev desligado nao ha o que avisar');
    // Sem injecao, a checagem real roda e nao acha painel neste estado de teste.
    res = await cli(ws, api, ['typesafe', 'ativar']);
    assert.equal(res.code, 0);
    assert.doesNotMatch(res.err, /painel aberto/);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});
