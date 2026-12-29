// Gravacoes simultaneas do estado: a lista de modelos e a configuracao do Jev sao lidas, alteradas e gravadas de volta,
// e dois comandos ao mesmo tempo nao podem perder a alteracao um do outro nem dividir o arquivo temporario.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { readlinkSync } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { run } from '../../scripts/hub/cli.mjs';
import { configureJev, enableJev, forgetJev, jevPaths, loadJevConfig, saveJevConfig } from '../../scripts/hub/jev.mjs';
import { clearModelPolicy, loadModelPolicy, updateModelPolicy, withAgentModels } from '../../scripts/hub/models.mjs';
import { withFileLock, writePrivateAtomic } from '../../scripts/hub/util.mjs';
import { trapRealHome } from './helpers.mjs';

trapRealHome();

const CLI = fileURLToPath(new URL('../../scripts/hub/cli.mjs', import.meta.url));
const AGENTS = ['claude', 'codex', 'copilot', 'opencode'];
const exec = promisify(execFile);
const NONCE = '0123456789abcdef';
// Numero de um processo que ja terminou.
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const setModels = (agent, names) => (policy) => withAgentModels(policy, agent, names);

async function workspace() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hub-lock-'));
  const state = path.join(base, 'state');
  await mkdir(state);
  const file = path.join(state, 'modelos.json');
  return { state, file, lock: `${file}.lock`, cleanup: () => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

test('trava: um por vez, e ela some no fim, mesmo quando o trabalho falha', async () => {
  const ws = await workspace();
  try {
    let inside = 0;
    let peak = 0;
    let done = 0;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        withFileLock(ws.file, async () => {
          inside += 1;
          peak = Math.max(peak, inside);
          await new Promise((resolve) => setTimeout(resolve, 3));
          inside -= 1;
          done += 1;
        }),
      ),
    );
    assert.equal(peak, 1, 'nunca dois ao mesmo tempo');
    assert.equal(done, 10);
    await assert.rejects(
      withFileLock(ws.file, async () => {
        throw new Error('falhou no meio');
      }),
      /falhou no meio/,
    );
    assert.equal(await withFileLock(ws.file, async () => 'livre de novo'), 'livre de novo');
    assert.deepEqual(await readdir(ws.state), [], 'nenhuma trava sobra');
  } finally {
    await ws.cleanup();
  }
});

test('trava: quem termina so apaga a propria trava', async () => {
  const ws = await workspace();
  const other = `${process.pid}.fedcba9876543210`;
  try {
    await withFileLock(ws.file, async () => {
      // A trava foi apagada a mao e outro comando entrou enquanto este ainda trabalhava.
      await rm(ws.lock);
      await symlink(other, ws.lock);
    });
    assert.equal(await readlink(ws.lock), other, 'a trava do outro continua la');
  } finally {
    await ws.cleanup();
  }
});

test('retirada de trava morta: se outra entrou no lugar antes da remocao, a nova fica', async () => {
  const ws = await workspace();
  const live = `${process.pid}.fedcba9876543210`;
  try {
    await symlink(`${deadPid()}.${NONCE}`, ws.lock);
    let swaps = 0;
    await assert.rejects(
      withFileLock(ws.file, async () => 'nao deveria entrar', {
        waitMs: 100,
        // Entre ver a trava morta e remove-la, outro processo a retirou e entrou.
        beforeRemove: async () => {
          swaps += 1;
          if (swaps > 1) return;
          await rm(ws.lock);
          await symlink(live, ws.lock);
        },
      }),
      (error) => error.status === 503,
    );
    assert.equal(swaps, 1, 'depois da troca a trava e de um processo vivo: ninguem tenta remover de novo');
    assert.equal(await readlink(ws.lock), live, 'a trava de quem entrou nao foi removida');
    assert.deepEqual(await readdir(ws.state), ['modelos.json.lock'], 'a segunda trava foi liberada');
  } finally {
    await ws.cleanup();
  }
});

test('gravacao privada: arquivo 600 e inteiro, sem temporario dividido nem sobras', async () => {
  const ws = await workspace();
  try {
    await Promise.all(Array.from({ length: 20 }, (_, index) => writePrivateAtomic(ws.file, `${'abcdefghijklmnopqrst'[index].repeat(5000)}\n`)));
    assert.match(await readFile(ws.file, 'utf8'), /^([a-t])\1{4999}\n$/, 'o arquivo e de uma gravacao so');
    assert.equal((await stat(ws.file)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(ws.state), ['modelos.json']);
  } finally {
    await ws.cleanup();
  }
});

test('lista de modelos: alteracoes simultaneas nao tiram a lista uma da outra', async () => {
  const ws = await workspace();
  try {
    for (let round = 0; round < 10; round += 1) {
      await clearModelPolicy(ws.state);
      const saved = await Promise.all(AGENTS.map((agent) => updateModelPolicy(ws.state, setModels(agent, [`${agent}-m${round}`]))));
      assert.deepEqual(await loadModelPolicy(ws.state), Object.fromEntries(AGENTS.map((agent) => [agent, [`${agent}-m${round}`]])), `rodada ${round}`);
      // Cada alteracao devolve o que gravou: a lista do seu agente esta la.
      for (const [index, agent] of AGENTS.entries()) assert.deepEqual(saved[index][agent], [`${agent}-m${round}`]);
    }
    assert.deepEqual(await readdir(ws.state), ['modelos.json'], 'sem trava nem temporario sobrando');
    assert.equal((await stat(ws.file)).mode & 0o777, 0o600);
  } finally {
    await ws.cleanup();
  }
});

test('ia orquestrar modelos: o comando em paralelo grava a lista de todos os agentes', async () => {
  const ws = await workspace();
  const cli = async (...argv) => {
    let out = '';
    let err = '';
    const sink = (add) => ({ write: add });
    const code = await run(['modelos', ...argv], {
      out: sink((text) => (out += text)),
      err: sink((text) => (err += text)),
      env: { TERMUX_AI_HUB_STATE: ws.state },
      cwd: ws.state,
      stdinIsTTY: true,
      readInput: async () => '',
    });
    return { code, out, err };
  };
  try {
    for (let round = 0; round < 10; round += 1) {
      assert.equal((await cli('limpar')).code, 0);
      const results = await Promise.all(AGENTS.map((agent) => cli(agent, `${agent}-c${round}`)));
      for (const [index, agent] of AGENTS.entries()) assert.deepEqual(results[index], { code: 0, out: `${agent}: ${agent}-c${round}\n`, err: '' });
      assert.deepEqual(await loadModelPolicy(ws.state), Object.fromEntries(AGENTS.map((agent) => [agent, [`${agent}-c${round}`]])), `rodada ${round}`);
    }
    assert.deepEqual(await readdir(ws.state), ['modelos.json'], 'sem trava nem temporario sobrando');
  } finally {
    await ws.cleanup();
  }
});

test('lista de modelos: comandos simultaneos em processos diferentes ficam todos gravados', async () => {
  const ws = await workspace();
  const cli = (...args) => exec(process.execPath, [CLI, 'modelos', ...args], { env: { ...process.env, TERMUX_AI_HUB_STATE: ws.state } });
  try {
    for (let round = 0; round < 3; round += 1) {
      await cli('limpar');
      const results = await Promise.all(AGENTS.map((agent) => cli(agent, `${agent}-r${round}`)));
      for (const [index, agent] of AGENTS.entries()) assert.equal(results[index].stdout.trim(), `${agent}: ${agent}-r${round}`);
      assert.deepEqual(await loadModelPolicy(ws.state), Object.fromEntries(AGENTS.map((agent) => [agent, [`${agent}-r${round}`]])), `rodada ${round}`);
    }
    assert.deepEqual(await readdir(ws.state), ['modelos.json']);
  } finally {
    await ws.cleanup();
  }
});

test('trava de um processo que morreu e retirada; a de um processo vivo ou irreconhecivel, nao', async () => {
  const ws = await workspace();
  const blocked = (error) =>
    error.status === 503 && /nada foi alterado/.test(error.message) && error.message.includes(`rm -f '${ws.lock}' '${ws.lock}.limpando'`);
  try {
    await symlink(`${deadPid()}.${NONCE}`, ws.lock);
    assert.deepEqual(await updateModelPolicy(ws.state, setModels('claude', ['opus'])), { claude: ['opus'] });
    assert.deepEqual(await readdir(ws.state), ['modelos.json'], 'a trava morta saiu e a nova foi liberada');

    // Processo vivo (este mesmo, noutra alteracao): espera, desiste sem alterar e diz como remover.
    await symlink(`${process.pid}.${NONCE}`, ws.lock);
    await assert.rejects(updateModelPolicy(ws.state, setModels('codex', ['gpt-5']), { waitMs: 120 }), blocked);
    await assert.rejects(clearModelPolicy(ws.state, { waitMs: 120 }), blocked);
    assert.deepEqual(await loadModelPolicy(ws.state), { claude: ['opus'] });
    assert.equal(await readlink(ws.lock), `${process.pid}.${NONCE}`, 'a trava de quem esta vivo fica onde esta');
    await rm(ws.lock);

    // Dono fora do formato gravado por este programa: nao se mexe, mesmo que o numero seja de um processo morto.
    const gone = deadPid();
    for (const owner of ['sem-numero', `${gone}`, `${gone}.curto`, `0.${NONCE}`, `99999999.${NONCE}`, `${gone}.${NONCE}x`, `-${gone}.${NONCE}`]) {
      await symlink(owner, ws.lock);
      await assert.rejects(updateModelPolicy(ws.state, setModels('codex', ['gpt-5']), { waitMs: 60 }), blocked, owner);
      assert.equal(await readlink(ws.lock), owner);
      await rm(ws.lock);
    }
    // Um arquivo comum no lugar da trava tambem nao e apagado.
    await writeFile(ws.lock, `${gone}.${NONCE}`);
    await assert.rejects(updateModelPolicy(ws.state, setModels('codex', ['gpt-5']), { waitMs: 60 }), blocked);
    assert.equal(await readFile(ws.lock, 'utf8'), `${gone}.${NONCE}`);
    await rm(ws.lock);

    // Retirada interrompida (sobrou a segunda trava): ninguem retira por cima; apagando as duas, volta a funcionar.
    await symlink(`${gone}.${NONCE}`, ws.lock);
    await symlink(`${gone}.${NONCE}`, `${ws.lock}.limpando`);
    await assert.rejects(updateModelPolicy(ws.state, setModels('codex', ['gpt-5']), { waitMs: 60 }), blocked);
    assert.deepEqual(await loadModelPolicy(ws.state), { claude: ['opus'] });
    await rm(ws.lock);
    await rm(`${ws.lock}.limpando`);
    assert.deepEqual(await updateModelPolicy(ws.state, setModels('codex', ['gpt-5'])), { claude: ['opus'], codex: ['gpt-5'] });
    assert.deepEqual(await readdir(ws.state), ['modelos.json']);
  } finally {
    await ws.cleanup();
  }
});

test('lista ilegivel: a alteracao para, a trava e liberada e "limpar" repara mesmo com uma trava morta', async () => {
  const ws = await workspace();
  try {
    await writeFile(ws.file, '{"claude":["opus"');
    await assert.rejects(updateModelPolicy(ws.state, setModels('codex', ['gpt-5'])), /lista de modelos permitidos está ilegível/);
    assert.equal(await readFile(ws.file, 'utf8'), '{"claude":["opus"', 'nada foi gravado por cima');
    assert.deepEqual(await readdir(ws.state), ['modelos.json'], 'a trava nao fica presa depois do erro');
    // Nome de modelo invalido: o erro de validacao tambem libera a trava.
    await rm(ws.file);
    await assert.rejects(updateModelPolicy(ws.state, setModels('codex', ['nome invalido'])), /Nome de modelo inválido/);
    assert.deepEqual(await readdir(ws.state), []);

    await writeFile(ws.file, '{"claude":["opus"');
    await symlink(`${deadPid()}.${NONCE}`, ws.lock);
    const { stdout } = await exec(process.execPath, [CLI, 'modelos', 'limpar'], { env: { ...process.env, TERMUX_AI_HUB_STATE: ws.state } });
    assert.match(stdout, /Listas de modelos apagadas/);
    assert.deepEqual(await readdir(ws.state), []);
    assert.deepEqual(await loadModelPolicy(ws.state), {});
  } finally {
    await ws.cleanup();
  }
});

test('configuracao do Jev: duas mudancas simultaneas ficam as duas gravadas', async () => {
  const ws = await workspace();
  const dir = path.join(ws.state, 'typesafe');
  try {
    for (let round = 0; round < 10; round += 1) {
      await rm(dir, { recursive: true, force: true });
      await saveJevConfig(ws.state, { enabled: false });
      await Promise.all([saveJevConfig(ws.state, { enabled: true }), saveJevConfig(ws.state, { model: `jev-rodada-${round}` })]);
      const config = await loadJevConfig({ state: ws.state, env: {} });
      assert.equal(config.configError, '');
      assert.equal(config.enabled, true, `rodada ${round}: a ativacao nao foi sobrescrita`);
      assert.equal(config.model, `jev-rodada-${round}`, `rodada ${round}: o modelo nao foi sobrescrito`);
    }
    assert.deepEqual(await readdir(dir), ['config.json'], 'sem trava nem temporario sobrando');
    assert.equal((await stat(path.join(dir, 'config.json'))).mode & 0o777, 0o600);
  } finally {
    await ws.cleanup();
  }
});

const JEV_KEY = 'ts_test_key_0123456789abcdef';
const OTHER_KEY = 'ts_other_key_fedcba9876543210';
const savedKey = (state) => readFile(jevPaths(state).key, 'utf8').then((text) => text.trim(), () => null);
const jevState = async (state) => ({ key: await savedKey(state), enabled: (await loadJevConfig({ state, env: {} })).enabled });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('chave e configuracao do Jev: configurar, esquecer e ativar esperam a trava e nao mudam nada antes dela', async () => {
  const ws = await workspace();
  const files = jevPaths(ws.state);
  // Roda "change" enquanto outra alteracao segura a trava: ate ela sair, nada do que "change" faz pode aparecer.
  const whileLocked = async (change, expected) => {
    let settled = false;
    let pending;
    await withFileLock(files.config, async () => {
      pending = change().finally(() => {
        settled = true;
      });
      pending.catch(() => {});
      await pause(120);
      assert.equal(settled, false, 'a alteracao espera a trava');
      assert.deepEqual(await jevState(ws.state), expected, 'nada mudou enquanto a trava era de outro');
    });
    return pending;
  };
  try {
    await configureJev(ws.state, JEV_KEY);
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });
    assert.equal((await stat(files.key)).mode & 0o777, 0o600);

    await whileLocked(() => forgetJev(ws.state), { key: JEV_KEY, enabled: true });
    assert.deepEqual(await jevState(ws.state), { key: null, enabled: false });

    await whileLocked(() => configureJev(ws.state, OTHER_KEY), { key: null, enabled: false });
    assert.deepEqual(await jevState(ws.state), { key: OTHER_KEY, enabled: true });

    await whileLocked(() => configureJev(ws.state, JEV_KEY), { key: OTHER_KEY, enabled: true });
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });

    await saveJevConfig(ws.state, { enabled: false });
    await whileLocked(() => enableJev(ws.state, { env: {} }), { key: JEV_KEY, enabled: false });
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });

    // Uma chave invalida para antes da trava e nao altera nada.
    await assert.rejects(configureJev(ws.state, 'curta'), /Chave invalida/);
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });

    // Ativar sem chave nao ativa; com a chave so no ambiente, ativa.
    await forgetJev(ws.state);
    await assert.rejects(enableJev(ws.state, { env: {} }), (error) => error.status === 400 && /Configure a chave antes/.test(error.message));
    assert.deepEqual(await jevState(ws.state), { key: null, enabled: false });
    await enableJev(ws.state, { env: { TYPESAFE_API_KEY: JEV_KEY } });
    assert.deepEqual(await jevState(ws.state), { key: null, enabled: true });

    await forgetJev(ws.state);
    await configureJev(ws.state, JEV_KEY);
    assert.deepEqual((await readdir(files.dir)).sort(), ['config.json', 'key'], 'sem trava nem temporario sobrando');
  } finally {
    await ws.cleanup();
  }
});

test('ia typesafe configurar, esquecer e ativar: a chave e a configuracao mudam dentro de uma unica trava', async () => {
  const ws = await workspace();
  const files = jevPaths(ws.state);
  const lock = `${files.config}.lock`;
  const owner = () => {
    try {
      return readlinkSync(lock);
    } catch {
      return null;
    }
  };
  // Observa, sem alterar, cada operacao de arquivo sobre a chave e a configuracao e quem segurava a trava na hora.
  const seen = [];
  const original = { rm: fsPromises.rm, rename: fsPromises.rename, readFile: fsPromises.readFile };
  fsPromises.rm = (target, ...rest) => {
    if (target === files.key) seen.push(['apaga chave', owner()]);
    return original.rm(target, ...rest);
  };
  fsPromises.rename = (from, to) => {
    if (to === files.key) seen.push(['grava chave', owner()]);
    if (to === files.config) seen.push(['grava configuracao', owner()]);
    return original.rename(from, to);
  };
  fsPromises.readFile = (target, ...rest) => {
    if (target === files.key) seen.push(['le chave', owner()]);
    return original.readFile(target, ...rest);
  };
  syncBuiltinESMExports();
  const command = async (action, extraEnv = {}) => {
    seen.length = 0;
    let err = '';
    const code = await run(['typesafe', action], {
      out: { write: () => {} },
      err: { write: (text) => (err += text) },
      env: { TERMUX_AI_HUB_STATE: ws.state, ...extraEnv },
      stdinIsTTY: false,
      readSecret: async () => JEV_KEY,
      panelCheck: async () => false,
    });
    assert.equal(code, 0, `${action}: ${err}`);
    const steps = seen.map(([step]) => step);
    const owners = new Set(seen.map(([, who]) => who));
    assert.ok(!owners.has(null), `${action}: toda operacao acontece com a trava: ${JSON.stringify(seen)}`);
    assert.equal(owners.size, 1, `${action}: uma unica trava do comeco ao fim: ${JSON.stringify(seen)}`);
    assert.equal(owner(), null, `${action}: a trava e liberada no fim`);
    return steps;
  };
  try {
    assert.deepEqual(await command('configurar'), ['grava chave', 'grava configuracao']);
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });
    assert.deepEqual(await command('esquecer'), ['grava configuracao', 'apaga chave']);
    assert.deepEqual(await jevState(ws.state), { key: null, enabled: false });
    // Com a chave so na variavel de ambiente do comando, ativar vale e nao procura o arquivo.
    assert.deepEqual(await command('ativar', { TYPESAFE_API_KEY: JEV_KEY }), ['grava configuracao']);
    assert.deepEqual(await jevState(ws.state), { key: null, enabled: true });
    assert.deepEqual(await command('esquecer'), ['grava configuracao', 'apaga chave']);
    await configureJev(ws.state, JEV_KEY);
    await saveJevConfig(ws.state, { enabled: false });
    // A chave e conferida dentro da mesma trava que grava a ativacao.
    assert.deepEqual(await command('ativar'), ['le chave', 'grava configuracao']);
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });
    // Esquecer grava a desativacao antes de apagar a chave. Se a gravacao falhar (disco cheio), nada mudou: a chave
    // continua la e a frente continua ativa. Na ordem inversa sobraria a frente ativa e sem chave.
    seen.length = 0;
    const rename = fsPromises.rename;
    fsPromises.rename = (from, to) => {
      if (to === files.config) return Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(forgetJev(ws.state), { code: 'ENOSPC' });
    } finally {
      fsPromises.rename = rename;
      syncBuiltinESMExports();
    }
    assert.deepEqual(seen.map(([step]) => step), [], 'a chave nao e tocada');
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: true });
    assert.equal(owner(), null, 'a trava e liberada mesmo com a falha');
    assert.deepEqual((await readdir(files.dir)).filter((name) => name.endsWith('.tmp')), [], 'sem arquivo temporario esquecido');
    // E a chave que nao pode ser apagada depois da gravacao deixa a frente desligada, nunca ativa e sem chave.
    const rm = fsPromises.rm;
    fsPromises.rm = (target, ...rest) => {
      if (target === files.key) return Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
      return rm(target, ...rest);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(forgetJev(ws.state), { code: 'EACCES' });
    } finally {
      fsPromises.rm = rm;
      syncBuiltinESMExports();
    }
    assert.deepEqual(await jevState(ws.state), { key: JEV_KEY, enabled: false });
  } finally {
    Object.assign(fsPromises, original);
    syncBuiltinESMExports();
    await ws.cleanup();
  }
});
