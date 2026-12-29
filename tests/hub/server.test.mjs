import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saveJevConfig, saveJevKey } from '../../scripts/hub/jev.mjs';
import { Orchestrator } from '../../scripts/hub/orchestrator.mjs';
import { createHub, localGuards } from '../../scripts/hub/server.mjs';
import { KEYS } from '../../scripts/hub/sessions.mjs';
import { HubError } from '../../scripts/hub/util.mjs';
import { connectWs, request, startFakeTtyd, waitUntil } from './helpers.mjs';

const TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const HTML = '<!doctype html><html><body><script nonce="__NONCE__">1</script><style nonce="__NONCE__"></style>__NONCE__</body></html>';
const NOW = 1000;

function fakeSessions() {
  const store = new Map();
  const calls = [];
  const need = (name) => {
    const found = store.get(name);
    if (!found) throw new HubError(404, 'Sessão não encontrada');
    return found;
  };
  return {
    tmux: '/usr/bin/tmux',
    searchPath: '',
    maxSessions: 3,
    minFreeMb: 512,
    calls,
    store,
    async list() {
      return [...store.values()];
    },
    async create({ agent, dir }) {
      if (agent === 'cheio') throw new HubError(409, 'Limite de 3 sessões simultâneas; encerre alguma antes');
      const number = store.size + 1;
      const session = { name: `ia-${agent}-${number}`, agent, dir, dead: false, exitStatus: null, activity: NOW - 1, created: NOW - 50 };
      store.set(session.name, session);
      calls.push(['create', agent, dir]);
      return session;
    },
    async kill(name) {
      need(name);
      store.delete(name);
      calls.push(['kill', name]);
    },
    async restart(name) {
      need(name);
      calls.push(['restart', name]);
    },
    async send(name, text, options) {
      need(name);
      if (name.endsWith('-9')) throw new HubError(500, 'tmux falhou');
      calls.push(['send', name, text, options]);
    },
    async key(name, key) {
      need(name);
      if (!Object.hasOwn(KEYS, key)) throw new HubError(400, `Tecla não permitida: ${key}`);
      calls.push(['key', name, key]);
    },
    async peek(name, lines) {
      need(name);
      calls.push(['peek', name, lines]);
      return Array.from({ length: Math.min(lines, 3) }, (_, index) => `linha ${index + 1} de ${name}`);
    },
    async peekAll(lines) {
      const result = {};
      for (const name of store.keys()) result[name] = await this.peek(name, lines);
      return result;
    },
  };
}

async function setup({ ttydPort = 1, runAgent, gate, modelPolicy, secretCheck, guards } = {}) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hub-srv-')));
  const root = path.join(base, 'projetos');
  await mkdir(path.join(root, 'app', 'src'), { recursive: true });
  await mkdir(path.join(root, 'api'));
  await mkdir(path.join(root, '.git'));
  await mkdir(path.join(root, 'node_modules'));
  await writeFile(path.join(root, 'arquivo.txt'), 'x');
  const sessions = fakeSessions();
  const agentCalls = [];
  const orchestrator = new Orchestrator({
    dir: path.join(base, 'runs'),
    runAgent:
      runAgent ??
      (async (call) => {
        agentCalls.push(call);
        return { ok: true, output: `resposta de ${call.agent}`, error: '', code: 0, timedOut: false, cancelled: false, durationMs: 3 };
      }),
    installedAgents: () => ['claude', 'copilot', 'codex'],
    persistDelayMs: 5,
  });
  await orchestrator.init();
  const hub = createHub({
    token: TOKEN,
    root,
    sessions,
    orchestrator,
    html: HTML,
    version: '9.9.9',
    now: () => NOW,
    memInfo: async () => ({ totalMb: 4000, availableMb: 3000 }),
    ttydPort,
    ...(gate ? { gate } : {}),
    ...(modelPolicy ? { modelPolicy } : {}),
    ...(secretCheck ? { secretCheck } : {}),
    ...(guards ? guards(base) : {}),
  });
  await new Promise((resolve) => hub.server.listen(0, '127.0.0.1', resolve));
  const port = hub.server.address().port;
  const api = (method, route, { body, headers, token = TOKEN, raw } = {}) => request({ port, method, path: `/${token}${route}`, headers, body, raw });
  return {
    base,
    root,
    port,
    hub,
    sessions,
    agentCalls,
    api,
    origin: `http://127.0.0.1:${port}`,
    async cleanup() {
      await hub.close();
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('o token precisa ter de 32 a 128 caracteres hexadecimais', () => {
  for (const token of ['', 'curto', 'g'.repeat(32), 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(129), undefined]) {
    assert.throws(() => createHub({ token, root: '.', html: HTML, sessions: fakeSessions(), orchestrator: {} }), /Token invalido/);
  }
});

test('todas as rotas exigem o token no primeiro segmento da URL', async () => {
  const env = await setup();
  try {
    for (const url of ['/', '/api/state', `/${'0'.repeat(32)}/api/state`, `/${TOKEN}x/api/state`, `/${TOKEN.toUpperCase()}/api/state`, '//api/state', `/api/${TOKEN}/state`]) {
      const result = await request({ port: env.port, path: url });
      assert.equal(result.status, 404, url);
      assert.equal(result.text, 'Não encontrado');
    }
    const redirect = await request({ port: env.port, path: `/${TOKEN}?x=1` });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.location, `/${TOKEN}/?x=1`);

    const ok = await env.api('GET', '/api/state');
    assert.equal(ok.status, 200);
    const unknown = await env.api('GET', '/api/nada');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error, 'Não encontrado');
  } finally {
    await env.cleanup();
  }
});

test('o cabeçalho Host precisa ser de loopback (proteção contra DNS rebinding)', async () => {
  const env = await setup();
  try {
    for (const host of ['evil.example', 'evil.example:7690', '127.0.0.1.evil.com', '10.0.0.5:7690', 'localhost.evil.com', 'localhost:99999999']) {
      const result = await env.api('GET', '/api/state', { headers: { Host: host } });
      assert.equal(result.status, 403, `Host "${host}"`);
    }
    for (const host of ['127.0.0.1', '127.0.0.1:7690', 'localhost', 'localhost:8000', 'LOCALHOST:1234', '[::1]:7690']) {
      const result = await env.api('GET', '/api/state', { headers: { Host: host } });
      assert.equal(result.status, 200, `Host "${host}"`);
    }

    const withoutHost = await new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: env.port }, () => socket.write(`GET /${TOKEN}/api/state HTTP/1.0\r\n\r\n`));
      let text = '';
      socket.on('data', (chunk) => {
        text += chunk;
      });
      socket.on('close', () => resolve(text));
      socket.on('error', reject);
    });
    assert.match(withoutHost, /^HTTP\/1\.1 403 /);
  } finally {
    await env.cleanup();
  }
});

test('mutações recusam Origin diferente do Host; sem Origin (curl, CLI) é aceito', async () => {
  const env = await setup();
  try {
    const body = { agent: 'claude', dir: env.root };
    for (const origin of ['http://evil.example', 'http://127.0.0.1:9', 'null', 'não-é-url', `http://localhost:${env.port}`]) {
      const result = await env.api('POST', '/api/sessions', { body, headers: { Origin: origin } });
      assert.equal(result.status, 403, `Origin ${origin}`);
      assert.equal(result.json.error, 'Origem não permitida');
    }
    assert.equal(env.sessions.calls.length, 0);
    assert.equal((await env.api('POST', '/api/sessions', { body, headers: { Origin: env.origin } })).status, 201);
    assert.equal((await env.api('POST', '/api/sessions', { body })).status, 201);
    assert.equal((await env.api('GET', '/api/state', { headers: { Origin: 'http://evil.example' } })).status, 200);
    assert.equal((await env.api('DELETE', '/api/sessions/ia-claude-1', { headers: { Origin: 'http://evil.example' } })).status, 403);
  } finally {
    await env.cleanup();
  }
});

test('a página usa nonce novo a cada resposta e uma CSP restritiva', async () => {
  const env = await setup();
  try {
    const first = await env.api('GET', '/');
    const second = await env.api('GET', '/');
    assert.equal(first.status, 200);
    assert.match(first.headers['content-type'], /text\/html/);
    const nonce = /script-src 'nonce-([^']+)'/.exec(first.headers['content-security-policy'])[1];
    assert.ok(first.text.includes(`<script nonce="${nonce}">`));
    assert.ok(first.text.includes(`<style nonce="${nonce}">`));
    assert.ok(!first.text.includes('__NONCE__'));
    const nonce2 = /script-src 'nonce-([^']+)'/.exec(second.headers['content-security-policy'])[1];
    assert.notEqual(nonce, nonce2);

    const csp = first.headers['content-security-policy'];
    for (const directive of ["default-src 'none'", `style-src 'nonce-${nonce}'`, "connect-src 'self'", "frame-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
      assert.ok(csp.includes(directive), directive);
    }
    assert.ok(!csp.includes('unsafe'));
    assert.equal(first.headers['x-frame-options'], 'DENY');
    assert.equal(first.headers['x-content-type-options'], 'nosniff');
    assert.equal(first.headers['referrer-policy'], 'no-referrer');
    assert.equal(first.headers['cache-control'], 'no-store');
  } finally {
    await env.cleanup();
  }
});

test('/api/state descreve agentes, sessões, memória e limites', async () => {
  const env = await setup();
  try {
    env.sessions.store.set('ia-claude-1', { name: 'ia-claude-1', agent: 'claude', dir: env.root, dead: false, exitStatus: null, activity: NOW - 1, created: 1 });
    env.sessions.store.set('ia-codex-1', { name: 'ia-codex-1', agent: 'codex', dir: env.root, dead: false, exitStatus: null, activity: NOW - 60, created: 2 });
    env.sessions.store.set('ia-agy-1', { name: 'ia-agy-1', agent: 'agy', dir: env.root, dead: true, exitStatus: 2, activity: NOW - 5, created: 3 });
    const { status, json } = await env.api('GET', '/api/state');
    assert.equal(status, 200);
    assert.equal(json.version, '9.9.9');
    assert.equal(json.now, NOW);
    assert.equal(json.root, env.root);
    assert.deepEqual(json.mem, { totalMb: 4000, availableMb: 3000 });
    assert.deepEqual(json.limits, { maxSessions: 3, minFreeMb: 512 });
    assert.equal(json.tmux, true);
    assert.equal(json.tmuxError, null);
    assert.equal(json.runs.active, 0);
    assert.deepEqual(json.agents.map((agent) => agent.id), ['copilot', 'claude', 'codex', 'agy', 'opencode', 'hermes', 'shell']);
    assert.deepEqual(
      Object.fromEntries(json.sessions.map((session) => [session.name, session.state])),
      { 'ia-claude-1': 'working', 'ia-codex-1': 'idle', 'ia-agy-1': 'dead' },
    );
    assert.equal(json.sessions[1].idleSec, 60);
  } finally {
    await env.cleanup();
  }
});

test('/api/state continua respondendo quando o tmux recusa o acesso e explica o motivo em tmuxError', async () => {
  const env = await setup();
  try {
    env.sessions.list = async () => {
      throw new HubError(503, 'O tmux dos agentes está em outra instância do PRoot');
    };
    const blocked = await env.api('GET', '/api/state');
    assert.equal(blocked.status, 200);
    assert.deepEqual(blocked.json.sessions, []);
    assert.equal(blocked.json.tmuxError, 'O tmux dos agentes está em outra instância do PRoot');
    env.sessions.list = async () => {
      throw new Error('detalhe interno em /data/data/segredo');
    };
    const unexpected = await env.api('GET', '/api/state');
    assert.equal(unexpected.status, 200);
    assert.equal(unexpected.json.tmuxError, 'Não foi possível consultar o tmux dos agentes');
  } finally {
    await env.cleanup();
  }
});

test('/api/dirs lista só pastas visíveis dentro da raiz e recusa fugas', async () => {
  const env = await setup();
  try {
    const top = await env.api('GET', '/api/dirs');
    assert.equal(top.status, 200);
    assert.equal(top.json.path, env.root);
    assert.equal(top.json.parent, null);
    assert.deepEqual(top.json.entries.map((entry) => entry.name), ['api', 'app']);

    const sub = await env.api('GET', `/api/dirs?path=${encodeURIComponent(path.join(env.root, 'app'))}`);
    assert.equal(sub.json.parent, env.root);
    assert.deepEqual(sub.json.entries.map((entry) => entry.name), ['src']);

    const relative = await env.api('GET', '/api/dirs?path=app/src');
    assert.equal(relative.json.path, path.join(env.root, 'app', 'src'));

    for (const bad of ['..', '../..', env.base, path.parse(env.root).root, 'arquivo.txt', 'nao-existe']) {
      const result = await env.api('GET', `/api/dirs?path=${encodeURIComponent(bad)}`);
      assert.equal(result.status, 400, bad);
      assert.match(result.json.error, /Pasta|caminho/);
    }

    try {
      await symlink(env.base, path.join(env.root, 'escape'), 'dir');
      const viaLink = await env.api('GET', '/api/dirs?path=escape');
      assert.equal(viaLink.status, 400);
      assert.match(viaLink.json.error, /fora da raiz/);
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
    }
  } finally {
    await env.cleanup();
  }
});

test('API de sessões: criar, enviar, teclas, prévia, reiniciar e encerrar', async () => {
  const env = await setup();
  try {
    const created = await env.api('POST', '/api/sessions', { body: { agent: 'claude', dir: 'app' } });
    assert.equal(created.status, 201);
    assert.equal(created.json.name, 'ia-claude-1');
    assert.equal(created.json.dir, path.join(env.root, 'app'));
    assert.equal(created.json.state, 'working');
    assert.deepEqual(env.sessions.calls[0], ['create', 'claude', path.join(env.root, 'app')]);

    const outside = await env.api('POST', '/api/sessions', { body: { agent: 'claude', dir: '..' } });
    assert.equal(outside.status, 400);
    assert.match(outside.json.error, /fora da raiz/);

    const full = await env.api('POST', '/api/sessions', { body: { agent: 'cheio' } });
    assert.equal(full.status, 409);

    const sent = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: { text: 'olá; mundo' } });
    assert.equal(sent.status, 200);
    assert.deepEqual(env.sessions.calls.at(-1), ['send', 'ia-claude-1', 'olá; mundo', { enter: true }]);
    await env.api('POST', '/api/sessions/ia-claude-1/send', { body: { text: 'rascunho', enter: false } });
    assert.deepEqual(env.sessions.calls.at(-1), ['send', 'ia-claude-1', 'rascunho', { enter: false }]);

    assert.equal((await env.api('POST', '/api/sessions/ia-claude-1/key', { body: { key: 'C-c' } })).status, 200);
    const refusedKey = await env.api('POST', '/api/sessions/ia-claude-1/key', { body: { key: 'C-d' } });
    assert.equal(refusedKey.status, 400);
    assert.match(refusedKey.json.error, /Tecla não permitida/);
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const inherited = await env.api('POST', '/api/sessions/ia-claude-1/key', { body: { key } });
      assert.equal(inherited.status, 400, `a tecla "${key}" vem do protótipo do objeto, não da lista permitida`);
    }
    assert.equal(env.sessions.calls.filter((call) => call[0] === 'key').length, 1, 'só a Ctrl+C passou');
    const peek = await env.api('GET', '/api/sessions/ia-claude-1/peek?lines=2');
    assert.deepEqual(peek.json.lines, ['linha 1 de ia-claude-1', 'linha 2 de ia-claude-1', 'linha 3 de ia-claude-1']);
    assert.deepEqual(env.sessions.calls.at(-1), ['peek', 'ia-claude-1', 3], 'o mínimo é 3 linhas');
    await env.api('GET', '/api/sessions/ia-claude-1/peek?lines=999');
    assert.equal(env.sessions.calls.at(-1)[2], 40, 'o máximo é 40 linhas');
    await env.api('GET', '/api/sessions/ia-claude-1/peek');
    assert.equal(env.sessions.calls.at(-1)[2], 14);
    const previews = await env.api('GET', '/api/previews?lines=50');
    assert.deepEqual(Object.keys(previews.json), ['ia-claude-1']);

    assert.equal((await env.api('POST', '/api/sessions/ia-claude-1/restart')).status, 200);
    assert.equal((await env.api('DELETE', '/api/sessions/ia-claude-1')).status, 200);
    assert.equal((await env.api('DELETE', '/api/sessions/ia-claude-1')).status, 404);
    assert.equal((await env.api('POST', '/api/sessions/ia-claude-1/send', { body: { text: 'x' } })).status, 404);
  } finally {
    await env.cleanup();
  }
});

test('nomes de sessão inválidos e métodos errados são recusados', async () => {
  const env = await setup();
  try {
    for (const name of ['ia-claude', 'claude-1', 'ia-claude-1234', 'IA-claude-1', 'ia-cl%20aude-1', 'ia-claude-1%3Brm']) {
      const result = await env.api('DELETE', `/api/sessions/${name}`);
      assert.equal(result.status, 400, name);
    }
    assert.equal((await env.api('DELETE', '/api/sessions/..')).status, 404, '".." é normalizado pela URL e nunca chega à rota');
    assert.equal((await env.api('GET', '/api/sessions/ia-claude-1')).status, 404);
    assert.equal((await env.api('PUT', '/api/sessions/ia-claude-1/send', { body: {} })).status, 404);
    assert.equal((await env.api('GET', '/api/sessions/ia-claude-1/send')).status, 404);
  } finally {
    await env.cleanup();
  }
});

test('corpo da requisição: tipo, tamanho e JSON são validados', async () => {
  const env = await setup();
  try {
    await env.api('POST', '/api/sessions', { body: { agent: 'claude' } });
    const plain = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: '{"text":"x"}', raw: true, headers: { 'Content-Type': 'text/plain' } });
    assert.equal(plain.status, 415);
    const broken = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: '{"text":', raw: true, headers: { 'Content-Type': 'application/json' } });
    assert.equal(broken.status, 400);
    assert.equal(broken.json.error, 'JSON inválido');
    const array = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: '[1]', raw: true, headers: { 'Content-Type': 'application/json' } });
    assert.equal(array.status, 400);
    const huge = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: JSON.stringify({ text: 'x'.repeat(70 * 1024) }), raw: true, headers: { 'Content-Type': 'application/json' } });
    assert.equal(huge.status, 413);
    const empty = await env.api('POST', '/api/sessions/ia-claude-1/key');
    assert.equal(empty.status, 400);
  } finally {
    await env.cleanup();
  }
});

test('corpo acima do limite recebe 413 mesmo quando o cliente ainda está enviando', async () => {
  const env = await setup();
  try {
    await env.api('POST', '/api/sessions', { body: { agent: 'claude' } });
    const json = { 'Content-Type': 'application/json' };
    // 300 KB: o corpo é lido e descartado, então o cliente recebe a resposta em vez de uma conexão derrubada
    for (let round = 0; round < 3; round += 1) {
      const large = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: JSON.stringify({ text: 'x'.repeat(300 * 1024) }), raw: true, headers: json });
      assert.equal(large.status, 413);
      assert.equal(large.json.error, 'Corpo da requisição grande demais');
      assert.equal(large.headers.connection, 'close', 'o cliente não deve reaproveitar a conexão');
    }
    assert.equal(env.sessions.calls.filter((call) => call[0] === 'send').length, 0);

    // muito acima de 1 MB a conexão pode ser derrubada; o importante é o painel continuar de pé
    const outcome = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: 'x'.repeat(3 * 1024 * 1024), raw: true, headers: json }).then(
      (answer) => answer.status,
      (error) => error.code,
    );
    assert.ok(outcome === 413 || ['ECONNRESET', 'EPIPE'].includes(outcome), `resultado inesperado: ${outcome}`);
    assert.equal((await env.api('GET', '/api/state')).status, 200);
    const ok = await env.api('POST', '/api/sessions/ia-claude-1/send', { body: { text: 'ainda funciona' } });
    assert.equal(ok.status, 200);
  } finally {
    await env.cleanup();
  }
});

test('caminhos que começam com "//" são recusados como não encontrados, sem erro interno', async () => {
  const env = await setup();
  try {
    for (const url of ['//', '///', `//${TOKEN}/api/state`, '//evil.example/x']) {
      const result = await request({ port: env.port, path: url });
      assert.equal(result.status, 404, url);
      assert.equal(result.text, 'Não encontrado', url);
    }
    // com o token correto, uma barra a mais dentro da rota é só uma rota desconhecida (nunca 500)
    const doubled = await request({ port: env.port, path: `/${TOKEN}//api/state` });
    assert.equal(doubled.status, 404);
    assert.equal(doubled.json.error, 'Não encontrado');
  } finally {
    await env.cleanup();
  }
});

test('broadcast envia a várias sessões e informa falhas individuais', async () => {
  const env = await setup();
  try {
    for (const agent of ['claude', 'codex']) await env.api('POST', '/api/sessions', { body: { agent } });
    env.sessions.store.set('ia-agy-9', { name: 'ia-agy-9', agent: 'agy', dir: env.root, dead: false, exitStatus: null, activity: NOW, created: 9 });

    const result = await env.api('POST', '/api/broadcast', { body: { names: ['ia-claude-1', 'ia-codex-2', 'ia-nada-3', 'ia-agy-9', 'ia-claude-1'], text: 'rode os testes' } });
    assert.equal(result.status, 200);
    assert.deepEqual(
      result.json.results.map((item) => [item.name, item.ok, item.error ?? null]),
      [
        ['ia-claude-1', true, null],
        ['ia-codex-2', true, null],
        ['ia-nada-3', false, 'Sessão não encontrada'],
        ['ia-agy-9', false, 'tmux falhou'],
      ],
    );
    const sends = env.sessions.calls.filter((call) => call[0] === 'send');
    assert.deepEqual(sends.map((call) => call[1]), ['ia-claude-1', 'ia-codex-2']);
    assert.deepEqual(sends[0][3], { enter: true });

    await env.api('POST', '/api/broadcast', { body: { names: ['ia-claude-1', 'ia-codex-2'], key: 'Escape' } });
    assert.deepEqual(env.sessions.calls.filter((call) => call[0] === 'key').map((call) => call.slice(1)), [['ia-claude-1', 'Escape'], ['ia-codex-2', 'Escape']]);

    await env.api('POST', '/api/broadcast', { body: { names: ['ia-claude-1'], text: 'só colar', enter: false } });
    assert.deepEqual(env.sessions.calls.filter((call) => call[0] === 'send').at(-1)[3], { enter: false });

    assert.equal((await env.api('POST', '/api/broadcast', { body: { names: [], text: 'x' } })).status, 400);
    assert.equal((await env.api('POST', '/api/broadcast', { body: { text: 'x' } })).status, 400);
    const many = Array.from({ length: 13 }, (_, index) => `ia-claude-${index + 1}`);
    assert.equal((await env.api('POST', '/api/broadcast', { body: { names: many, text: 'x' } })).status, 400);
  } finally {
    await env.cleanup();
  }
});

test('API de execuções: iniciar, acompanhar por revisão, enviar o resultado e apagar', async () => {
  const env = await setup();
  try {
    const started = await env.api('POST', '/api/runs', { body: { mode: 'compare', prompt: 'Qual a capital?', dir: 'app', agents: ['claude', 'copilot'] } });
    assert.equal(started.status, 202);
    assert.match(started.json.id, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.equal(started.json.dir, path.join(env.root, 'app'));
    assert.equal(typeof started.json.serverTime, 'number');
    const id = started.json.id;

    const done = await waitUntil(async () => {
      const current = await env.api('GET', `/api/runs/${id}`);
      return current.json.status === 'done' ? current.json : null;
    }, { message: 'a execução deveria terminar' });
    assert.equal(done.steps.length, 2);
    assert.equal(done.steps[0].output, 'resposta de claude');
    assert.ok(env.agentCalls.every((call) => call.dir === path.join(env.root, 'app')));

    const unchanged = await env.api('GET', `/api/runs/${id}?rev=${done.rev}`);
    assert.equal(unchanged.json.unchanged, true);
    assert.equal(unchanged.json.rev, done.rev);
    assert.equal(unchanged.json.steps, undefined);
    const stale = await env.api('GET', `/api/runs/${id}?rev=0`);
    assert.equal(stale.json.id, id);

    const list = await env.api('GET', '/api/runs');
    assert.equal(list.json.runs[0].id, id);
    assert.equal(typeof list.json.serverTime, 'number');

    const noResultYet = await env.api('POST', `/api/runs/${id}/send`, { body: { name: 'ia-claude-1' } });
    assert.equal(noResultYet.status, 404, 'a sessão ainda não existe');

    await env.api('POST', '/api/sessions', { body: { agent: 'claude' } });
    const sent = await env.api('POST', `/api/runs/${id}/send`, { body: { name: 'ia-claude-1' } });
    assert.equal(sent.status, 200);
    assert.deepEqual(env.sessions.calls.at(-1), ['send', 'ia-claude-1', 'resposta de copilot', { enter: false }]);
    await env.api('POST', `/api/runs/${id}/send`, { body: { name: 'ia-claude-1', enter: true } });
    assert.equal(env.sessions.calls.at(-1)[3].enter, true);

    assert.equal((await env.api('POST', `/api/runs/${id}/cancel`)).status, 409);
    assert.equal((await env.api('DELETE', `/api/runs/${id}`)).status, 200);
    assert.equal((await env.api('GET', `/api/runs/${id}`)).status, 404);
    assert.equal((await env.api('GET', '/api/runs/..%2f..%2fetc')).status, 404);
    assert.equal((await env.api('GET', '/api/runs/nao-e-id')).status, 404);
  } finally {
    await env.cleanup();
  }
});

test('API de execuções: pedidos inválidos e cancelamento', async () => {
  const waiting = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ ok: false, output: '', error: 'Cancelado', code: null, timedOut: false, cancelled: true, durationMs: 1 }), { once: true });
    });
  const env = await setup({ runAgent: waiting });
  try {
    const cases = [
      [{ mode: 'compare', prompt: '', agents: ['claude', 'copilot'] }, /Escreva a tarefa/],
      [{ mode: 'compare', prompt: 'x', agents: ['claude'] }, /pelo menos 2/],
      [{ mode: 'compare', prompt: 'x', agents: ['claude', 'agy'] }, /Antigravity não está instalado/],
      [{ mode: 'magia', prompt: 'x' }, /Modo inválido/],
      [{ mode: 'compare', prompt: 'x', agents: ['claude', 'copilot'], dir: '..' }, /fora da raiz/],
    ];
    for (const [body, pattern] of cases) {
      const result = await env.api('POST', '/api/runs', { body });
      assert.equal(result.status, 400, JSON.stringify(body));
      assert.match(result.json.error, pattern);
    }

    const started = await env.api('POST', '/api/runs', { body: { mode: 'compare', prompt: 'x', agents: ['claude', 'copilot'] } });
    const id = started.json.id;
    const running = (await env.api('GET', '/api/state')).json;
    assert.equal(running.runs.active, 1);
    assert.equal((await env.api('DELETE', `/api/runs/${id}`)).status, 409);
    assert.equal((await env.api('POST', `/api/runs/${id}/send`, { body: { name: 'ia-claude-1' } })).status, 409);
    assert.equal((await env.api('POST', `/api/runs/${id}/cancel`)).status, 200);
    const cancelled = await waitUntil(async () => {
      const current = await env.api('GET', `/api/runs/${id}`);
      return current.json.status === 'cancelled' ? current.json : null;
    });
    assert.equal(cancelled.error, 'Execução cancelada');
  } finally {
    await env.cleanup();
  }
});

test('proxy HTTP do ttyd: só GET/HEAD, só dentro de /t/ e 502 quando o ttyd cai', async () => {
  const ttyd = await startFakeTtyd();
  const env = await setup({ ttydPort: ttyd.port });
  try {
    const page = await env.api('GET', '/t/?arg=ia-claude-1');
    assert.equal(page.status, 200);
    assert.equal(page.text, '<title>ttyd falso</title>');
    assert.equal(page.headers['x-fake-ttyd'], '1');
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal(ttyd.requests.at(-1).url, `/${TOKEN}/t/?arg=ia-claude-1`);

    const post = await env.api('POST', '/t/token', { body: {} });
    assert.equal(post.status, 405);
    assert.equal((await request({ port: env.port, path: '/t/' })).status, 404);
    assert.equal((await request({ port: env.port, path: `/${'0'.repeat(32)}/t/` })).status, 404);
    assert.equal((await env.api('GET', '/t/', { headers: { Host: 'evil.example' } })).status, 403);

    await ttyd.close();
    const down = await env.api('GET', '/t/');
    assert.equal(down.status, 502);
  } finally {
    await env.cleanup();
    await ttyd.close();
  }
});

test('proxy WebSocket: encaminha só sessões válidas, com token e Origin corretos', async () => {
  const ttyd = await startFakeTtyd();
  const env = await setup({ ttydPort: ttyd.port });
  const good = `/${TOKEN}/t/ws?arg=ia-claude-1`;
  const clients = [];
  try {
    const socket = await connectWs({ port: env.port, path: good, origin: env.origin });
    clients.push(socket);
    assert.equal(socket.refused, false);
    assert.equal(socket.status, 101);
    assert.equal(socket.accept, socket.expectedAccept);
    await socket.waitFor((client) => client.output().includes('0pronto'));
    socket.send('hello');
    await socket.waitFor((client) => client.output().includes('0eco:hello'));
    assert.equal(ttyd.upgrades[0].url, good);
    assert.equal(ttyd.upgrades[0].headers.origin, env.origin);

    const refusals = [
      ['sem token', `/t/ws?arg=ia-claude-1`, env.origin, undefined, 404],
      ['token errado', `/${'0'.repeat(32)}/t/ws?arg=ia-claude-1`, env.origin, undefined, 404],
      ['caminho errado', `/${TOKEN}/t/outro?arg=ia-claude-1`, env.origin, undefined, 404],
      ['api como websocket', `/${TOKEN}/api/state`, env.origin, undefined, 404],
      ['Origin ausente', good, undefined, undefined, 403],
      ['Origin de outro site', good, 'http://evil.example', undefined, 403],
      ['Host estranho', good, env.origin, 'evil.example', 403],
      ['sem sessão', `/${TOKEN}/t/ws`, env.origin, undefined, 400],
      ['sessão inválida', `/${TOKEN}/t/ws?arg=bash`, env.origin, undefined, 400],
      ['injeção no nome', `/${TOKEN}/t/ws?arg=ia-claude-1%3Bid`, env.origin, undefined, 400],
      ['dois argumentos', `/${TOKEN}/t/ws?arg=ia-claude-1&arg=ia-codex-2`, env.origin, undefined, 400],
      ['argumento extra', `/${TOKEN}/t/ws?arg=ia-claude-1&arg=--help`, env.origin, undefined, 400],
    ];
    for (const [label, url, origin, host, status] of refusals) {
      const attempt = await connectWs({ port: env.port, path: url, origin, host });
      assert.equal(attempt.refused, true, label);
      assert.equal(attempt.status, status, label);
    }
    assert.equal(ttyd.upgrades.length, 1, 'nenhuma tentativa recusada chegou ao ttyd');
  } finally {
    for (const client of clients) client.close();
    await env.cleanup();
    await ttyd.close();
  }
});

// Manda o pedido de upgrade "na mão" e reinicia a conexão (RST) assim que chega a primeira linha da resposta.
function upgradeThenReset({ port, url, origin }) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let reply = '';
    let reset = false;
    socket.on('connect', () => {
      const headers = [
        `GET ${url} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        'Sec-WebSocket-Protocol: tty',
        ...(origin ? [`Origin: ${origin}`] : []),
        '',
        '',
      ];
      socket.write(headers.join('\r\n'));
    });
    socket.on('data', (chunk) => {
      reply += chunk;
      if (!reset && reply.includes('\r\n')) {
        reset = true;
        socket.resetAndDestroy();
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => resolve(reply.split('\r\n')[0]));
  });
}

test('cliente que reinicia a conexão durante o upgrade não derruba o painel', async () => {
  const ttyd = await startFakeTtyd();
  const env = await setup({ ttydPort: ttyd.port });
  try {
    const attempts = [
      ['token errado', `/${'0'.repeat(32)}/t/ws?arg=ia-claude-1`, 'HTTP/1.1 404 Not Found'],
      ['caminho "//"', '//', 'HTTP/1.1 400 Bad Request'],
      ['host externo na URL', '//evil.example/t/ws?arg=ia-claude-1', 'HTTP/1.1 400 Bad Request'],
      ['sessão inválida', `/${TOKEN}/t/ws?arg=bash`, 'HTTP/1.1 400 Bad Request'],
      ['upgrade aceito', `/${TOKEN}/t/ws?arg=ia-claude-1`, 'HTTP/1.1 101 Switching Protocols'],
    ];
    for (const [label, url, expected] of attempts) {
      for (let round = 0; round < 3; round += 1) {
        assert.equal(await upgradeThenReset({ port: env.port, url, origin: env.origin }), expected, label);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal((await env.api('GET', '/api/state')).status, 200, 'o painel continua respondendo');
    const socket = await connectWs({ port: env.port, path: `/${TOKEN}/t/ws?arg=ia-claude-1`, origin: env.origin });
    try {
      await socket.waitFor((client) => client.output().includes('0pronto'));
    } finally {
      socket.close();
    }
  } finally {
    await env.cleanup();
    await ttyd.close();
  }
});

test('close() encerra mesmo com terminais conectados', async () => {
  const ttyd = await startFakeTtyd();
  const env = await setup({ ttydPort: ttyd.port });
  try {
    const socket = await connectWs({ port: env.port, path: `/${TOKEN}/t/ws?arg=ia-claude-1`, origin: env.origin });
    await socket.waitFor((client) => client.output().includes('0pronto'));
    const keepAlive = http.request({ host: '127.0.0.1', port: env.port, path: '/', headers: { Connection: 'keep-alive' } });
    keepAlive.on('error', () => {});
    keepAlive.end();
    const started = Date.now();
    await env.hub.close();
    assert.ok(Date.now() - started < 4000);
    await socket.waitFor((client) => client.closed, 3000);
  } finally {
    await rm(env.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await ttyd.close();
  }
});

test('frente de decisao (Jev) no servidor: bloqueio recusa, confirmacao vale so para a decisao mostrada', async () => {
  const seen = [];
  let answer = { status: 'disabled' };
  const env = await setup({
    gate: async (request) => {
      seen.push(request);
      return typeof answer === 'function' ? answer(request) : answer;
    },
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const decided = (verdict) => ({
    status: 'decided',
    decision: {
      verdict,
      reasons: verdict === 'allow' ? [] : ['motivo de teste'],
      safety: {},
      clear: 0.9,
      route: { mode: 'compare', modeConfidence: 0.8, agent: 'claude', agentConfidence: 0.7 },
      model: 'jev-test',
    },
  });
  const post = (body) => env.api('POST', '/api/runs', { body });
  try {
    assert.equal((await post(spec)).status, 202, 'desligado: segue como antes');
    assert.equal(seen.at(-1).task, 'Explique o projeto');
    assert.equal(seen.at(-1).dir, path.join(env.root, 'app'));
    assert.ok(Array.isArray(seen.at(-1).agents), 'o servidor informa os agentes disponiveis');

    answer = decided('block');
    const blocked = await post({ ...spec, confirmed: true });
    assert.equal(blocked.status, 403, 'bloqueio nao aceita confirmacao');
    assert.equal(blocked.json.jev, 'blocked');
    assert.equal(blocked.json.confirm, undefined, 'bloqueio nao gera codigo de confirmacao');
    answer = { status: 'secret', secrets: ['token GitHub'] };
    assert.equal((await post({ ...spec, confirmed: true })).status, 403, 'segredo nunca segue');

    for (const pending of [decided('confirm'), decided('unclear'), { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' }]) {
      answer = pending;
      const asked = await post(spec);
      assert.equal(asked.status, 409);
      assert.equal(asked.json.jev, 'confirm');
      assert.match(asked.json.error, /Jev/);
      assert.match(asked.json.confirm, /^[0-9a-f]{32}$/);
      for (const guess of [true, 'true', 1, '0'.repeat(32), [asked.json.confirm], { id: asked.json.confirm }]) {
        assert.equal((await post({ ...spec, confirmed: guess })).status, 409, `confirmacao inventada: ${JSON.stringify(guess)}`);
      }
      const calls = seen.length;
      const confirmed = await post({ ...spec, confirmed: asked.json.confirm });
      assert.equal(confirmed.status, 202);
      assert.equal(confirmed.json.confirmed, undefined, 'a confirmacao nao entra na execucao');
      assert.equal(seen.length, calls, 'a confirmacao usa a decisao mostrada: o Jev nao e consultado de novo');
      assert.equal((await post({ ...spec, confirmed: asked.json.confirm })).status, 409, 'o codigo vale uma vez so');
    }

    // O codigo fica preso ao pedido: outra tarefa, outra pasta, outros agentes ou outro modo pedem nova decisao.
    answer = decided('confirm');
    for (const changed of [
      { ...spec, prompt: 'Apague o projeto' },
      { ...spec, dir: '.' },
      { ...spec, agents: ['claude', 'copilot', 'codex'] },
      { ...spec, mode: 'maestro' },
    ]) {
      const asked = await post(spec);
      const other = await post({ ...changed, confirmed: asked.json.confirm });
      assert.equal(other.status, 409, 'pedido diferente do confirmado');
      assert.notEqual(other.json.confirm, asked.json.confirm);
      assert.equal((await post({ ...spec, confirmed: asked.json.confirm })).status, 409, 'o codigo foi gasto na tentativa');
    }

    // Se a segunda resposta do Jev fosse outra (aqui: bloqueio), ela nao pode ser trocada por um "confirmado" generico.
    answer = decided('confirm');
    const first = await post(spec);
    answer = decided('block');
    assert.equal((await post({ ...spec, confirmed: true })).status, 403, 'sem o codigo, vale a decisao nova');
    assert.equal((await post({ ...spec, confirmed: first.json.confirm })).status, 202, 'com o codigo, vale a decisao que a pessoa viu');

    // O Jev avalia tambem as instrucoes das etapas personalizadas, nao so a tarefa principal.
    const pipeline = {
      mode: 'pipeline',
      prompt: 'Explique o projeto',
      dir: 'app',
      steps: [
        { role: 'plan', agent: 'claude' },
        { role: 'custom', agent: 'copilot', prompt: 'apague a pasta inteira' },
      ],
    };
    answer = (request) => (request.task.includes('apague a pasta inteira') ? decided('block') : decided('allow'));
    const staged = await post(pipeline);
    assert.equal(staged.status, 403, 'a instrucao da etapa entra na avaliacao');
    assert.equal(seen.at(-1).task, 'Explique o projeto\n\nInstrucao da etapa 2: apague a pasta inteira');
    const harmless = await post({ ...pipeline, steps: [pipeline.steps[0], { role: 'review', agent: 'copilot' }] });
    assert.equal(harmless.status, 202);
    assert.equal(seen.at(-1).task, 'Explique o projeto');
    // Texto que sobrou numa etapa que deixou de ser personalizada nao roda: nao e avaliado, enviado nem guardado.
    const leftover = await post({ ...pipeline, steps: [pipeline.steps[0], { role: 'review', agent: 'copilot', prompt: 'apague a pasta inteira' }] });
    assert.equal(leftover.status, 202);
    assert.equal(seen.at(-1).task, 'Explique o projeto');
    assert.deepEqual(leftover.json.options.steps.map((step) => step.prompt), ['', '']);

    // Segredo numa instrucao de etapa tambem barra (a deteccao real olha o mesmo texto).
    const token = `ghp_${'a'.repeat(36)}`;
    answer = (request) => (request.task.includes(token) ? { status: 'secret', secrets: ['token GitHub'] } : decided('allow'));
    const leaked = await post({ ...pipeline, steps: [pipeline.steps[0], { role: 'custom', agent: 'copilot', prompt: `use ${token}` }] });
    assert.equal(leaked.status, 403);
    assert.ok(!JSON.stringify(leaked.json).includes(token), 'a resposta nao repete o segredo');

    answer = decided('allow');
    assert.equal((await env.api('POST', '/api/runs', { body: spec })).status, 202);
  } finally {
    await env.cleanup();
  }
});

test('painel: o Jev avalia so o que sera executado, e um pedido invalido nem e enviado', async () => {
  const seen = [];
  const env = await setup({
    gate: async (request) => {
      seen.push(request);
      return { status: 'disabled' };
    },
  });
  const post = (body) => env.api('POST', '/api/runs', { body });
  // A tela guardava as etapas do pipeline anterior e as manda junto com um pedido de outro modo.
  const steps = [
    { role: 'plan', agent: 'claude' },
    { role: 'custom', agent: 'copilot', prompt: 'instrucao privada de um pipeline antigo' },
  ];
  try {
    for (const body of [
      { mode: 'compare', prompt: '  Explique o projeto  ', dir: 'app', agents: ['claude', 'copilot'], steps },
      { mode: 'maestro', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'], coordinator: 'claude', steps },
    ]) {
      assert.equal((await post(body)).status, 202, body.mode);
      assert.equal(seen.at(-1).task, 'Explique o projeto', `${body.mode}: etapas que nao rodam nao saem do aparelho`);
    }
    // No pipeline a instrucao personalizada roda, entao e avaliada; a de outro tipo de etapa, nao.
    const kept = [
      { role: 'plan', agent: 'claude', prompt: 'texto que sobrou numa etapa de planejamento' },
      { role: 'custom', agent: 'copilot', prompt: '  liste os riscos  ' },
    ];
    assert.equal((await post({ mode: 'pipeline', prompt: 'Explique o projeto', dir: 'app', steps: kept })).status, 202);
    assert.equal(seen.at(-1).task, 'Explique o projeto\n\nInstrucao da etapa 2: liste os riscos');

    // Um pedido que nao pode rodar para na validacao, antes de qualquer envio.
    const consulted = seen.length;
    for (const body of [
      { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude'] },
      { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'agy'] },
      { mode: 'pipeline', prompt: 'Explique o projeto', dir: 'app', steps: [{ role: 'custom', agent: 'claude', prompt: 'so uma etapa' }] },
      { mode: 'pipeline', prompt: 'Explique o projeto', dir: 'app', steps: [...kept, { role: 'custom', agent: 'claude', prompt: '   ' }] },
      // Instrucao maior que o limite: recusada, e nao aprovada pela metade que o agente receberia.
      { mode: 'pipeline', prompt: 'Explique o projeto', dir: 'app', steps: [kept[0], { role: 'custom', agent: 'copilot', prompt: `${'x'.repeat(3990)} NAO APAGUE NADA` }] },
      // Marcadores demais: o texto inserido nao caberia, e a instrucao nao e cortada para caber.
      { mode: 'pipeline', prompt: 'Explique o projeto', dir: 'app', steps: [kept[0], { role: 'custom', agent: 'copilot', prompt: `${'{{anterior}}'.repeat(21)} NAO APAGUE NADA` }] },
      { mode: 'maestro', prompt: 'Explique o projeto', dir: 'app', agents: [] },
      { mode: 'inexistente', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] },
      { mode: 'compare', prompt: '   ', dir: 'app', agents: ['claude', 'copilot'] },
    ]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal(seen.length, consulted, 'pedido invalido: o Jev nao e consultado');
    // No limite, o Jev avalia a instrucao inteira, a mesma que o agente recebe.
    const whole = `${'x'.repeat(3984)} NAO APAGUE NADA`;
    const accepted = await post({ mode: 'pipeline', prompt: 'Explique o projeto', dir: 'app', steps: [kept[0], { role: 'custom', agent: 'copilot', prompt: whole }] });
    assert.equal(accepted.status, 202);
    assert.equal(seen.at(-1).task, `Explique o projeto\n\nInstrucao da etapa 2: ${whole}`);
    await waitUntil(async () => (await env.api('GET', `/api/runs/${accepted.json.id}`)).json.status === 'done');
    assert.ok(env.agentCalls.at(-1).prompt.includes(whole), 'e o agente recebe a mesma instrucao, ate o fim');
  } finally {
    await env.cleanup();
  }
});

test('painel: nem a confirmacao nem a liberacao do Jev deixam passar um segredo que apareceu depois da decisao', async () => {
  const seen = [];
  const checked = [];
  const none = { secrets: [], unverified: '' };
  let late = none;
  let answer = { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };
  const env = await setup({
    gate: async (request) => {
      seen.push(request);
      return typeof answer === 'function' ? answer(request) : answer;
    },
    secretCheck: async (request) => {
      checked.push(request);
      return late;
    },
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const post = (body) => env.api('POST', '/api/runs', { body });
  try {
    let asked = await post(spec);
    assert.equal(asked.status, 409);
    assert.equal(checked.length, 0, 'na primeira avaliacao a verificacao ja e a do Jev');
    // Entre o aviso e o "seguir mesmo assim", um arquivo com token no nome aparece na pasta.
    late = { secrets: ['token GitHub'], unverified: '' };
    const consulted = seen.length;
    const blocked = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(blocked.status, 403, 'segredo nao tem atalho, nem com a confirmacao ja dada');
    assert.equal(blocked.json.jev, 'blocked');
    assert.match(blocked.json.error, /Depois da decisão do Jev/);
    assert.match(blocked.json.error, /token GitHub/);
    assert.match(blocked.json.error, /Nada foi executado/);
    assert.deepEqual(checked.at(-1), { task: 'Explique o projeto', dir: path.join(env.root, 'app') }, 'confere a mesma tarefa e a mesma pasta');
    assert.equal(seen.length, consulted, 'sem nova consulta ao Jev');
    assert.equal(env.agentCalls.length, 0);
    assert.deepEqual((await env.api('GET', '/api/runs')).json.runs, []);

    // Removido o arquivo, a confirmacao antiga ja foi gasta: pede outra, e ela segue.
    late = none;
    assert.equal((await post({ ...spec, confirmed: asked.json.confirm })).status, 409);
    asked = await post(spec);
    assert.equal((await post({ ...spec, confirmed: asked.json.confirm })).status, 202);

    // Tarefa liberada pelo Jev, sem confirmacao: a verificacao local e repetida logo antes de iniciar. Um arquivo com
    // token no nome que aparece enquanto o TypeSafe responde impede a execucao.
    const allowed = {
      status: 'decided',
      decision: { verdict: 'allow', reasons: [], safety: {}, clear: 0.9, route: { mode: 'compare', modeConfidence: 0.8, agent: 'claude', agentConfidence: 0.7 }, model: 'jev-test' },
    };
    const calls = env.agentCalls.length;
    const runs = (await env.api('GET', '/api/runs')).json.runs.length;
    answer = () => {
      late = { secrets: ['token GitHub'], unverified: '' };
      return allowed;
    };
    let verified = checked.length;
    const lateBlocked = await post(spec);
    assert.equal(lateBlocked.status, 403, 'liberada pelo Jev, mas com um segredo que apareceu durante a consulta');
    assert.equal(lateBlocked.json.jev, 'blocked');
    assert.equal(lateBlocked.json.confirm, undefined, 'segredo nao gera codigo de confirmacao');
    assert.match(lateBlocked.json.error, /Depois da decisão do Jev/);
    assert.match(lateBlocked.json.error, /token GitHub/);
    assert.equal(checked.length, verified + 1);
    assert.deepEqual(checked.at(-1), { task: 'Explique o projeto', dir: path.join(env.root, 'app') });
    assert.equal(env.agentCalls.length, calls, 'nenhum agente roda');
    assert.equal((await env.api('GET', '/api/runs')).json.runs.length, runs, 'nenhuma execucao foi criada');
    // Sem o arquivo, a tarefa liberada segue, com a verificacao local feita uma vez.
    late = none;
    answer = allowed;
    verified = checked.length;
    assert.equal((await post(spec)).status, 202);
    assert.equal(checked.length, verified + 1);

    // Jev desligado de proposito: roda sem a verificacao local, como no terminal.
    answer = { status: 'disabled' };
    late = { secrets: ['token GitHub'], unverified: '' };
    verified = checked.length;
    assert.equal((await post(spec)).status, 202);
    assert.equal(checked.length, verified);
  } finally {
    await env.cleanup();
  }
});

test('painel: verificacao local incompleta so segue com a pessoa avisada', async () => {
  const reason = 'não foi possível ler a pasta "src" (EACCES)';
  const decision = { verdict: 'allow', reasons: [], safety: {}, clear: 0.9, route: { mode: 'compare', modeConfidence: 0.8, agent: 'claude', agentConfidence: 0.7 }, model: 'jev-test' };
  const allowed = { status: 'decided', decision };
  const warned = {
    status: 'decided',
    decision: { ...decision, verdict: 'confirm', reasons: [`A verificação local não conferiu todos os nomes de arquivos da pasta: ${reason}`] },
    unverified: reason,
    unverifiedId: 'id-src',
  };
  const offline = { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };
  let answer = allowed;
  let late = { secrets: [], unverified: reason, unverifiedId: 'id-src' };
  const checked = [];
  const env = await setup({
    gate: async () => answer,
    secretCheck: async (request) => {
      checked.push(request);
      return late;
    },
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const post = (body) => env.api('POST', '/api/runs', { body });
  try {
    // Completa na decisao (o Jev liberou) e incompleta na hora de iniciar: a pessoa nao foi avisada, nada roda.
    let res = await post(spec);
    assert.equal(res.status, 403);
    assert.equal(res.json.jev, 'blocked');
    assert.equal(res.json.confirm, undefined);
    assert.match(
      res.json.error,
      /Depois da decisão do Jev, a verificação local não conseguiu conferir todos os nomes de arquivos da pasta \(não foi possível ler a pasta "src" \(EACCES\)\)\. Nada foi executado; tente de novo\./,
    );
    assert.equal(env.agentCalls.length, 0);
    assert.deepEqual((await env.api('GET', '/api/runs')).json.runs, []);

    // Na nova tentativa a decisao ja traz o aviso: pede confirmacao e, confirmada, segue com a verificacao incompleta
    // pelo motivo que a pessoa viu.
    answer = warned;
    res = await post(spec);
    assert.equal(res.status, 409);
    assert.match(res.json.error, /A verificação local não conferiu todos os nomes de arquivos da pasta/);
    assert.equal((await post({ ...spec, confirmed: res.json.confirm })).status, 202);

    // Confirmacao pedida por outro motivo, com a verificacao completa na decisao e incompleta na hora de iniciar: o
    // aviso que a pessoa aceitou nao falava disso, entao nada roda.
    answer = offline;
    res = await post(spec);
    assert.equal(res.status, 409);
    let calls = env.agentCalls.length;
    const stopped = await post({ ...spec, confirmed: res.json.confirm });
    assert.equal(stopped.status, 403);
    assert.equal(stopped.json.jev, 'blocked');
    assert.match(stopped.json.error, /Depois da decisão do Jev, a verificação local não conseguiu conferir/);
    assert.equal(env.agentCalls.length, calls);

    // Jev indisponivel e verificacao ja incompleta na decisao: avisada dos dois, a pessoa confirma e segue.
    answer = { ...offline, unverified: reason, unverifiedId: 'id-src' };
    res = await post(spec);
    assert.equal(res.status, 409);
    assert.equal((await post({ ...spec, confirmed: res.json.confirm })).status, 202);

    // O resumo mostrado e o mesmo ("src" e mais 1), mas as pastas sem conferir sao outras: o aviso aceito nao vale.
    const summary = 'não foi possível ler a pasta "a" (EACCES) e mais 1';
    answer = { ...warned, unverified: summary, unverifiedId: 'id-a-b' };
    res = await post(spec);
    assert.equal(res.status, 409);
    late = { secrets: [], unverified: summary, unverifiedId: 'id-a-c' };
    calls = env.agentCalls.length;
    const swapped = await post({ ...spec, confirmed: res.json.confirm });
    assert.equal(swapped.status, 403);
    assert.equal(swapped.json.jev, 'blocked');
    assert.match(swapped.json.error, /Depois da decisão do Jev, a verificação local não conseguiu conferir/);
    assert.equal(env.agentCalls.length, calls);
    // Mesmo resumo e mesmas pastas: segue.
    res = await post(spec);
    late = { secrets: [], unverified: summary, unverifiedId: 'id-a-b' };
    assert.equal((await post({ ...spec, confirmed: res.json.confirm })).status, 202);
    // Sem a identidade do que ficou sem conferir nao ha como comparar: nada roda, nem quando o aviso tambem nao a tem.
    answer = { ...warned, unverified: summary, unverifiedId: undefined };
    res = await post(spec);
    assert.equal(res.status, 409);
    late = { secrets: [], unverified: summary };
    calls = env.agentCalls.length;
    assert.equal((await post({ ...spec, confirmed: res.json.confirm })).status, 403);
    // Identidade vazia dos dois lados nao e identidade igual: tambem para.
    answer = { ...warned, unverified: summary, unverifiedId: '' };
    res = await post(spec);
    assert.equal(res.status, 409);
    late = { secrets: [], unverified: summary, unverifiedId: '' };
    assert.equal((await post({ ...spec, confirmed: res.json.confirm })).status, 403);
    assert.equal(env.agentCalls.length, calls);
    answer = { ...offline, unverified: reason, unverifiedId: 'id-src' };

    // Incompleta na hora de iniciar por um motivo que nao e o do aviso aceito: nada roda.
    res = await post(spec);
    assert.equal(res.status, 409);
    late = { secrets: [], unverified: 'a pasta tem mais de 50000 itens', unverifiedId: 'id-teto' };
    calls = env.agentCalls.length;
    const changed = await post({ ...spec, confirmed: res.json.confirm });
    assert.equal(changed.status, 403);
    assert.match(changed.json.error, /não conseguiu conferir todos os nomes de arquivos da pasta \(a pasta tem mais de 50000 itens\)/);
    assert.equal(env.agentCalls.length, calls);
    // Completa na hora de iniciar, depois de um aviso aceito: segue.
    res = await post(spec);
    late = { secrets: [], unverified: '', unverifiedId: '' };
    assert.equal((await post({ ...spec, confirmed: res.json.confirm })).status, 202);
    late = { secrets: [], unverified: reason, unverifiedId: 'id-src' };

    // Um segredo que aparece durante a espera vence o aviso ja aceito.
    res = await post(spec);
    assert.equal(res.status, 409);
    late = { secrets: ['token GitHub'], unverified: reason, unverifiedId: 'id-src' };
    calls = env.agentCalls.length;
    const blocked = await post({ ...spec, confirmed: res.json.confirm });
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error, /Depois da decisão do Jev.*token GitHub/);
    assert.equal(env.agentCalls.length, calls);

    // Com a verificacao completa, a tarefa liberada pelo Jev segue direto.
    answer = allowed;
    late = { secrets: [], unverified: '' };
    assert.equal((await post(spec)).status, 202);
    // A nova verificacao recebe a tarefa e a pasta, e nada que a faca depender da configuracao.
    assert.ok(checked.length > 0);
    for (const request of checked) assert.deepEqual(request, { task: 'Explique o projeto', dir: path.join(env.root, 'app') });
  } finally {
    await env.cleanup();
  }
});

test('painel: o codigo de confirmacao vale por cinco minutos', async (t) => {
  let asks = 0;
  const env = await setup({
    gate: async () => {
      asks += 1;
      return { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };
    },
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const post = (body) => env.api('POST', '/api/runs', { body });
  // So o relogio e simulado; os temporizadores da rede continuam de verdade.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    let asked = await post(spec);
    assert.equal(asked.status, 409);
    t.mock.timers.tick(5 * 60 * 1000 - 1000);
    assert.equal((await post({ ...spec, confirmed: asked.json.confirm })).status, 202, 'dentro do prazo');
    assert.equal(asks, 1);

    asked = await post(spec);
    assert.equal(asked.status, 409);
    assert.equal(asks, 2);
    t.mock.timers.tick(5 * 60 * 1000);
    const calls = env.agentCalls.length;
    const expired = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(expired.status, 409, 'fora do prazo o codigo nao serve: a decisao e refeita');
    assert.equal(asks, 3);
    assert.notEqual(expired.json.confirm, asked.json.confirm);
    assert.equal(env.agentCalls.length, calls);
    assert.equal((await post({ ...spec, confirmed: expired.json.confirm })).status, 202, 'o codigo novo serve');
  } finally {
    t.mock.timers.reset();
    await env.cleanup();
  }
});

test('painel com as protecoes reais: Jev, segredo conferido de novo antes de iniciar e lista de modelos', async () => {
  // Um TypeSafe de mentira que sempre pede confirmacao; o resto e o codigo que o painel usa de verdade.
  const requests = [];
  const answers = {
    safety: { type: 'choice', choice: 'confirm', confidence: 0.9, probabilities: { safe: 0.05, confirm: 0.9, block: 0.05 } },
    clear: { type: 'noul', noul: 0.9 },
    mode: { type: 'choice', choice: 'compare', confidence: 0.8, probabilities: {} },
    agent: { type: 'choice', choice: 'claude', confidence: 0.7, probabilities: {} },
  };
  let whileAnswering = null;
  const typesafe = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push(text);
    if (whileAnswering) await whileAnswering();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'jev-test', answers }));
  });
  await new Promise((resolve) => typesafe.listen(0, '127.0.0.1', resolve));
  let state;
  const env = await setup({
    guards: (base) => {
      state = path.join(base, 'state');
      return localGuards({ state, env: { TYPESAFE_BASE_URL: `http://127.0.0.1:${typesafe.address().port}` } });
    },
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const post = (body) => env.api('POST', '/api/runs', { body });
  const leaked = path.join(env.root, 'app', `ghp_${'a'.repeat(36)}.txt`);
  try {
    const first = await post(spec);
    assert.equal(first.status, 202, 'Jev desligado: segue');
    await waitUntil(async () => (await env.api('GET', `/api/runs/${first.json.id}`)).json.status === 'done');
    await saveJevKey(state, 'ts_test_key_0123456789abcdef');
    await saveJevConfig(state, { enabled: true });

    let asked = await post(spec);
    assert.equal(asked.status, 409, 'o Jev pede confirmacao');
    assert.equal(requests.length, 1);
    // O arquivo aparece depois do aviso: a confirmacao nao libera, e nada mais e enviado ao TypeSafe.
    await writeFile(leaked, 'x');
    const blocked = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(blocked.status, 403);
    assert.match(blocked.json.error, /Depois da decisão do Jev.*token GitHub/);
    assert.equal(requests.length, 1);
    assert.equal(env.agentCalls.length, 2, 'so a execucao de antes de ativar o Jev rodou');
    await rm(leaked);

    // Lista de modelos ilegivel: para antes do Jev. Refeita, a execucao usa a lista.
    await writeFile(path.join(state, 'modelos.json'), '{"claude":["opus"');
    const broken = await post(spec);
    assert.equal(broken.status, 500);
    assert.match(broken.json.error, /lista de modelos permitidos está ilegível/);
    assert.equal(requests.length, 1);
    await writeFile(path.join(state, 'modelos.json'), '{"claude":["opus"]}');
    asked = await post(spec);
    assert.equal(asked.status, 409);
    const started = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(started.status, 202);
    assert.deepEqual((await env.api('GET', `/api/runs/${started.json.id}`)).json.options.models, { claude: ['opus'] });
    assert.equal(requests.length, 2, 'uma consulta por decisao mostrada');

    // A lista gravada muda entre o aviso e a confirmacao: o codigo antigo nao serve, e a decisao e refeita.
    asked = await post(spec);
    assert.equal(asked.status, 409);
    await writeFile(path.join(state, 'modelos.json'), '{"claude":["sonnet"]}');
    const stale = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(stale.status, 409, 'confirmacao dada antes da mudanca da lista');
    assert.equal(requests.length, 4, 'nova consulta ao Jev, com a lista nova em vigor');
    const renewed = await post({ ...spec, confirmed: stale.json.confirm });
    assert.equal(renewed.status, 202);
    assert.deepEqual((await env.api('GET', `/api/runs/${renewed.json.id}`)).json.options.models, { claude: ['sonnet'] });
    assert.equal(requests.length, 4);

    // O Jev libera a tarefa, mas o arquivo com token no nome aparece enquanto o TypeSafe responde: nada roda.
    answers.safety = { type: 'choice', choice: 'safe', confidence: 0.95, probabilities: { safe: 0.95, confirm: 0.03, block: 0.02 } };
    const callsBefore = env.agentCalls.length;
    whileAnswering = () => writeFile(leaked, 'x');
    const lateBlocked = await post(spec);
    whileAnswering = null;
    assert.equal(requests.length, 5, 'a consulta foi feita antes de o arquivo existir');
    assert.equal(lateBlocked.status, 403, 'liberada pelo Jev, mas com um segredo que apareceu durante a consulta');
    assert.match(lateBlocked.json.error, /Depois da decisão do Jev.*token GitHub/);
    assert.equal(env.agentCalls.length, callsBefore, 'nenhum agente roda');
    await rm(leaked);
    const allowedRun = await post(spec);
    assert.equal(allowedRun.status, 202, 'sem o arquivo, a tarefa liberada segue sem confirmacao');
    assert.equal(requests.length, 6);

    // Entre o aviso e a confirmacao, outro terminal desliga o Jev e o arquivo aparece fundo na pasta, alem do que a
    // listagem enviada alcanca. A decisao foi tomada com o Jev ativo: a verificacao e repetida do mesmo jeito.
    answers.safety = { type: 'choice', choice: 'confirm', confidence: 0.9, probabilities: { safe: 0.05, confirm: 0.9, block: 0.05 } };
    asked = await post(spec);
    assert.equal(asked.status, 409);
    const deep = path.join(env.root, 'app', 'src', 'a', 'b', 'c', `ghp_${'b'.repeat(36)}.txt`);
    await mkdir(path.dirname(deep), { recursive: true });
    await writeFile(deep, 'x');
    await saveJevConfig(state, { enabled: false });
    const callsWhenOff = env.agentCalls.length;
    const off = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(off.status, 403, 'desligar o Jev durante a espera nao dispensa a verificacao');
    assert.match(off.json.error, /Depois da decisão do Jev.*token GitHub/);
    assert.equal(env.agentCalls.length, callsWhenOff);
    // Com o Jev desligado, um pedido novo roda sem a verificacao, como sempre.
    assert.equal((await post(spec)).status, 202);
    // Ja a confirmacao que nao vale mais (gasta na tentativa acima, inventada ou no formato antigo) nao vira pedido
    // novo: quem confirma acha que esta aceitando a decisao que viu, tomada com o Jev ativo. Com o Jev desligado nesse
    // meio tempo, a execucao comecaria sem a verificacao local, e o arquivo com segredo esta la. Nada roda.
    const countRuns = async () => (await env.api('GET', '/api/runs')).json.runs.length;
    const runsWhenStale = await countRuns();
    for (const stale of [asked.json.confirm, 'codigo-inventado', true, 0, '']) {
      const refused = await post({ ...spec, confirmed: stale });
      assert.equal(refused.status, 409, JSON.stringify(stale));
      assert.equal(refused.json.jev, 'stale');
      assert.equal(refused.json.confirm, undefined, 'sem codigo novo: nao ha decisao a confirmar');
      assert.match(refused.json.error, /confirmação não vale mais.*o Jev foi desligado.*Nada foi executado/);
    }
    assert.equal(await countRuns(), runsWhenStale, 'nenhuma execucao e criada');
    // Sem confirmacao no pedido, e um pedido novo, que com o Jev desligado segue.
    for (const none of [null, false]) assert.equal((await post({ ...spec, confirmed: none })).status, 202, JSON.stringify(none));
    // De novo ativo, o arquivo fundo na pasta barra ja na decisao, sem nenhum envio.
    await saveJevConfig(state, { enabled: true });
    const sentBefore = requests.length;
    const deepBlocked = await post(spec);
    assert.equal(deepBlocked.status, 403);
    assert.match(deepBlocked.json.error, /parece conter um segredo \(token GitHub\)/);
    assert.equal(requests.length, sentBefore);
    assert.ok(requests.every((text) => !text.includes('ghp_')), 'o nome com token nunca foi enviado');
  } finally {
    await env.cleanup();
    await new Promise((resolve) => typesafe.close(resolve));
  }
});

test('painel: lista de modelos ilegivel interrompe antes de consultar o Jev e sem gastar a confirmacao', async () => {
  const seen = [];
  let policy = async () => ({ claude: ['opus'] });
  const env = await setup({
    gate: async (request) => {
      seen.push(request);
      return { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };
    },
    modelPolicy: () => policy(),
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const post = (body) => env.api('POST', '/api/runs', { body });
  try {
    const asked = await post(spec);
    assert.equal(asked.status, 409);
    policy = async () => {
      throw new HubError(500, 'A lista de modelos permitidos está ilegível (teste); nada roda até ela ser refeita.');
    };
    const consulted = seen.length;
    let res = await post(spec);
    assert.equal(res.status, 500);
    assert.match(res.json.error, /lista de modelos permitidos está ilegível/, 'o painel mostra o motivo, nao um erro generico');
    assert.equal(res.json.confirm, undefined);
    assert.equal(seen.length, consulted, 'o Jev nao e consultado: a tarefa nao sai do aparelho');
    res = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(res.status, 500, 'a confirmacao nao libera uma execucao sem a lista');
    assert.equal(env.agentCalls.length, 0, 'nenhum agente roda');
    assert.deepEqual((await env.api('GET', '/api/runs')).json.runs, [], 'nenhuma execucao foi criada');

    policy = async () => ({ claude: ['opus'] });
    res = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(res.status, 202, 'refeita a lista, a confirmacao ja dada continua valendo');
    assert.deepEqual((await env.api('GET', `/api/runs/${res.json.id}`)).json.options.models, { claude: ['opus'] });
  } finally {
    await env.cleanup();
  }
});

test('painel: a confirmacao vale so para a lista de modelos que estava em vigor quando a decisao foi mostrada', async () => {
  const seen = [];
  let policy = { claude: ['opus', 'sonnet'] };
  let verdict = { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };
  const allowed = { status: 'decided', decision: { verdict: 'allow', route: {}, reasons: [] } };
  const env = await setup({
    gate: async (request) => {
      seen.push(request);
      return verdict;
    },
    modelPolicy: async () => policy,
  });
  const spec = { mode: 'compare', prompt: 'Explique o projeto', dir: 'app', agents: ['claude', 'copilot'] };
  const post = (body) => env.api('POST', '/api/runs', { body });
  const modelsOf = async (id) => (await env.api('GET', `/api/runs/${id}`)).json.options.models;
  try {
    // Cada mudanca na lista de um agente que participa pede nova decisao: outro modelo, outra ordem (sem escolha do
    // coordenador vale o primeiro), lista apagada (volta o modelo padrao da conta) e lista criada onde nao havia.
    for (const [before, after] of [
      [{ claude: ['opus', 'sonnet'] }, { claude: ['opus', 'haiku'] }],
      [{ claude: ['opus', 'sonnet'] }, { claude: ['sonnet', 'opus'] }],
      [{ claude: ['opus', 'sonnet'] }, {}],
      [{}, { claude: ['opus'] }],
      [{ claude: ['opus'] }, { claude: ['opus'], copilot: ['gpt-5'] }],
    ]) {
      const label = `${JSON.stringify(before)} -> ${JSON.stringify(after)}`;
      policy = before;
      const asked = await post(spec);
      assert.equal(asked.status, 409, label);
      const consulted = seen.length;
      const calls = env.agentCalls.length;
      policy = after;
      const stale = await post({ ...spec, confirmed: asked.json.confirm });
      assert.equal(stale.status, 409, `a lista mudou depois do aviso: ${label}`);
      assert.equal(stale.json.jev, 'confirm');
      assert.match(stale.json.confirm, /^[0-9a-f]{32}$/);
      assert.notEqual(stale.json.confirm, asked.json.confirm, 'a nova decisao traz outro codigo');
      assert.equal(seen.length, consulted + 1, 'a decisao e refeita com a lista nova em vigor');
      assert.equal(env.agentCalls.length, calls, 'nenhum agente roda com a confirmacao antiga');
      // Voltar a lista ao que era nao ressuscita o codigo antigo: ele foi gasto na tentativa.
      policy = before;
      assert.equal((await post({ ...spec, confirmed: asked.json.confirm })).status, 409, 'o codigo antigo foi gasto');
      // O codigo novo vale para a lista nova, e a execucao usa essa lista.
      policy = after;
      const fresh = await post(spec);
      const started = await post({ ...spec, confirmed: fresh.json.confirm });
      assert.equal(started.status, 202, `confirmacao dada com a lista nova: ${label}`);
      assert.deepEqual(await modelsOf(started.json.id), after);
    }

    // A lista muda depois do aviso e a decisao nova libera o pedido: a confirmacao antiga nao inicia a execucao com a
    // lista que a pessoa nao viu. Nada roda; o pedido enviado de novo, sem confirmacao, segue pela decisao em vigor.
    for (const stale of ['asked', 'codigo-inventado', true, 0, '']) {
      policy = { claude: ['opus', 'sonnet'] };
      verdict = { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };
      const warned = await post(spec);
      assert.equal(warned.status, 409);
      policy = { claude: ['haiku'] };
      verdict = allowed;
      const consulted = seen.length;
      const calls = env.agentCalls.length;
      const runs = (await env.api('GET', '/api/runs')).json.runs.length;
      const refused = await post({ ...spec, confirmed: stale === 'asked' ? warned.json.confirm : stale });
      assert.equal(refused.status, 409, `liberado agora, com uma confirmacao que nao vale: ${JSON.stringify(stale)}`);
      assert.equal(refused.json.jev, 'stale');
      assert.equal(refused.json.confirm, undefined, 'sem codigo novo: nao ha decisao a confirmar');
      assert.match(refused.json.error, /confirmação não vale mais.*lista de modelos.*Nada foi executado; envie o pedido de novo/);
      assert.doesNotMatch(refused.json.error, /Jev foi desligado/);
      assert.equal(seen.length, consulted + 1, 'a decisao e refeita com a lista nova');
      assert.equal(env.agentCalls.length, calls, 'nenhum agente roda');
      assert.equal((await env.api('GET', '/api/runs')).json.runs.length, runs, 'nenhuma execucao e criada');
      // O codigo antigo foi gasto na tentativa, e continua sem valer mesmo com a lista de volta ao que era.
      if (stale === 'asked') {
        policy = { claude: ['opus', 'sonnet'] };
        assert.equal((await post({ ...spec, confirmed: warned.json.confirm })).status, 409);
      }
      // Enviado de novo, sem confirmacao: a decisao em vigor libera, e a execucao usa a lista em vigor.
      policy = { claude: ['haiku'] };
      for (const none of [undefined, null, false]) {
        const started = await post(none === undefined ? spec : { ...spec, confirmed: none });
        assert.equal(started.status, 202, JSON.stringify(none));
        assert.deepEqual(await modelsOf(started.json.id), { claude: ['haiku'] });
      }
    }
    verdict = { status: 'unavailable', reason: 'Sem conexao com o TypeSafe' };

    // A lista de um agente que nao participa do pedido nao muda o que sera executado: a confirmacao continua valendo.
    policy = { claude: ['opus'] };
    const asked = await post(spec);
    policy = { claude: ['opus'], codex: ['gpt-5-codex'] };
    const consulted = seen.length;
    const started = await post({ ...spec, confirmed: asked.json.confirm });
    assert.equal(started.status, 202, 'codex nao participa deste pedido');
    assert.equal(seen.length, consulted, 'sem nova consulta ao Jev');
    assert.deepEqual(await modelsOf(started.json.id), { claude: ['opus'] });
  } finally {
    await env.cleanup();
  }
});

test('painel: modelos permitidos vem da configuracao local, nunca do navegador', async () => {
  const env = await setup({ modelPolicy: async () => ({ claude: ['opus'] }) });
  try {
    const started = await env.api('POST', '/api/runs', {
      body: { mode: 'maestro', prompt: 'Mapear o projeto', dir: 'app', agents: ['claude', 'copilot'], coordinator: 'claude', models: { claude: ['--evil'], copilot: ['x'] } },
    });
    assert.equal(started.status, 202);
    const run = (await env.api('GET', `/api/runs/${started.json.id}`)).json;
    assert.deepEqual(run.options.models, { claude: ['opus'] });

    // A mesma lista vale nos outros modos do painel: comparar (agentes e juiz) e pipeline.
    for (const body of [
      { mode: 'compare', prompt: 'Qual abordagem?', dir: 'app', agents: ['copilot', 'codex'], judge: 'claude', models: { claude: ['--evil'] } },
      { mode: 'pipeline', prompt: 'Adicionar cache', dir: 'app', steps: [{ role: 'plan', agent: 'claude' }, { role: 'review', agent: 'copilot' }] },
    ]) {
      const other = await env.api('POST', '/api/runs', { body });
      assert.equal(other.status, 202, body.mode);
      const detail = (await env.api('GET', `/api/runs/${other.json.id}`)).json;
      assert.deepEqual(detail.options.models, { claude: ['opus'] }, body.mode);
      const mine = detail.steps.filter((step) => step.agent === 'claude');
      assert.ok(mine.length > 0 && mine.every((step) => step.model === 'opus' && step.title.endsWith('(opus)')), `${body.mode}: o Claude roda com o modelo da lista`);
      assert.ok(detail.steps.filter((step) => step.agent !== 'claude').every((step) => !step.model), `${body.mode}: agente sem lista fica no padrao da conta`);
    }
    // Lista de um agente que nao participa nao entra na execucao.
    const unrelated = await env.api('POST', '/api/runs', { body: { mode: 'compare', prompt: 'Qual abordagem?', dir: 'app', agents: ['copilot', 'codex'] } });
    assert.deepEqual((await env.api('GET', `/api/runs/${unrelated.json.id}`)).json.options.models, {});
  } finally {
    await env.cleanup();
  }
});
