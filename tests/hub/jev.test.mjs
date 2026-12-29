// Frente de decisao com TypeSafe Jev: cliente, politica e CLI contra um TypeSafe simulado local.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, opendir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeAgents } from '../../scripts/hub/agents.mjs';
import { panelBuild, panelOutdated, run } from '../../scripts/hub/cli.mjs';
import {
  buildRequest,
  checkJev,
  configureJev,
  decide,
  describeGate,
  findSecrets,
  gateTask,
  listProjectFiles,
  loadJevConfig,
  localSecrets,
  saveJevConfig,
  scanProjectNames,
  taskText,
} from '../../scripts/hub/jev.mjs';
import { Orchestrator } from '../../scripts/hub/orchestrator.mjs';
import { trapRealHome } from './helpers.mjs';

trapRealHome();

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

const enable = (state, key = KEY) => configureJev(state, key);

test('nomes de arquivos: sem pastas ocultas, node_modules, credenciais e com limite de profundidade', async () => {
  const ws = await workspace();
  try {
    const { names, truncated } = await listProjectFiles(ws.project);
    assert.deepEqual(names, ['README.md', 'src/app.js']);
    assert.equal(truncated, true, 'ha uma pasta alem da profundidade enviada: a lista e parcial');
    const limited = await listProjectFiles(ws.project, { limit: 1 });
    assert.equal(limited.names.length, 1);
    assert.equal(limited.truncated, true);
    // Com profundidade para a pasta toda, a lista e completa. O que fica de fora de proposito (pastas ocultas,
    // node_modules, nomes de credenciais) nao faz dela uma lista parcial.
    const whole = ['README.md', 'src/app.js', 'src/deep/deeper/deepest/longe.js'];
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 5 }), { names: whole, truncated: false });
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 5, limit: 3 }), { names: whole, truncated: false }, 'exatamente no limite');
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 4 }), { names: ['README.md', 'src/app.js'], truncated: true });
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 1 }), { names: ['README.md'], truncated: true });
    await rm(path.join(ws.project, 'src', 'deep'), { recursive: true });
    assert.deepEqual(await listProjectFiles(ws.project), { names: ['README.md', 'src/app.js'], truncated: false });
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 1 }), { names: ['README.md'], truncated: true }, 'ate pasta vazia alem da profundidade conta');
  } finally {
    await ws.cleanup();
  }
});

test('nomes de arquivos: a leitura tem teto na listagem inteira, sem carregar pastas enormes', async () => {
  const entry = (name, dir = false) => ({ name, isDirectory: () => dir, isFile: () => !dir, isSymbolicLink: () => false });
  let yielded = 0;
  let closed = 0;
  // Pasta que entrega os itens um a um, como o opendir: da para contar quantos foram lidos de verdade.
  const crowd = (total) => async () =>
    (async function* () {
      try {
        for (let index = 0; index < total; index += 1) {
          yielded += 1;
          yield entry(`f${String(index).padStart(6, '0')}.js`);
        }
      } finally {
        closed += 1;
      }
    })();
  // 60.000 arquivos numa pasta: a leitura para no teto (5.000), a pasta e fechada, e a lista sai marcada como parcial.
  const huge = await listProjectFiles('/projeto', { open: crowd(60_000) });
  assert.equal(huge.names.length, 300);
  assert.equal(huge.truncated, true);
  assert.equal(yielded, 5_001, 'o item que passa do teto e o ultimo lido');
  assert.equal(closed, 1, 'a pasta nao fica aberta');
  // O teto padrao, sem o limite de nomes no caminho: exatamente no teto a lista ainda e completa.
  yielded = 0;
  const exact = await listProjectFiles('/projeto', { open: crowd(5_000), limit: 10_000 });
  assert.equal(exact.names.length, 5_000);
  assert.equal(exact.truncated, false);
  const over = await listProjectFiles('/projeto', { open: crowd(5_001), limit: 10_000 });
  assert.equal(over.names.length, 5_000);
  assert.equal(over.truncated, true);
  assert.deepEqual(await listProjectFiles('/projeto', { open: crowd(3), budget: 3 }), {
    names: ['f000000.js', 'f000001.js', 'f000002.js'],
    truncated: false,
  });
  assert.deepEqual(await listProjectFiles('/projeto', { open: crowd(4), budget: 3 }), {
    names: ['f000000.js', 'f000001.js', 'f000002.js'],
    truncated: true,
  });

  // O teto vale para a listagem inteira, e nao para cada pasta: a raiz gasta 3 leituras e sobram 2 para a subpasta.
  const tree = async (dir) =>
    (async function* () {
      if (dir === '/projeto') yield* [entry('sub', true), entry('r1.js'), entry('r2.js')];
      else for (let index = 0; index < 10; index += 1) yield entry(`s${index}.js`);
    })();
  assert.deepEqual(await listProjectFiles('/projeto', { open: tree, budget: 5 }), {
    names: ['r1.js', 'r2.js', 'sub/s0.js', 'sub/s1.js'],
    truncated: true,
  });
  assert.deepEqual(await listProjectFiles('/projeto', { open: tree, budget: 13 }), {
    names: ['r1.js', 'r2.js', 'sub/s0.js', 'sub/s1.js', 'sub/s2.js', 'sub/s3.js', 'sub/s4.js', 'sub/s5.js', 'sub/s6.js', 'sub/s7.js', 'sub/s8.js', 'sub/s9.js'],
    truncated: false,
  });

  // Com o teto esgotado, as pastas que sobraram nem sao abertas: 40 subpastas depois de uma raiz que gastou o teto
  // custavam 40 aberturas, cada uma para ler um item e parar.
  const opened = [];
  const wide = async (dir) => {
    opened.push(dir);
    return (async function* () {
      if (dir === '/projeto') for (let index = 0; index < 40; index += 1) yield entry(`d${String(index).padStart(2, '0')}`, true);
      else yield* [entry('a.js'), entry('b.js')];
    })();
  };
  assert.deepEqual(await listProjectFiles('/projeto', { open: wide, budget: 40 }), { names: [], truncated: true });
  assert.deepEqual(opened, ['/projeto'], 'so a raiz e aberta');
  // Sobrando leitura, as subpastas sao abertas ate ela acabar, e as demais ficam fechadas.
  opened.length = 0;
  assert.deepEqual(await listProjectFiles('/projeto', { open: wide, budget: 43 }), {
    names: ['d00/a.js', 'd00/b.js', 'd01/a.js'],
    truncated: true,
  });
  assert.deepEqual(opened, ['/projeto', '/projeto/d00', '/projeto/d01'], 'a subpasta em que o teto acaba e a ultima aberta');
  // Com folga para tudo, todas sao abertas e a lista e completa.
  opened.length = 0;
  const all = await listProjectFiles('/projeto', { open: wide, budget: 120 });
  assert.equal(all.names.length, 80);
  assert.equal(all.truncated, false);
  assert.equal(opened.length, 41);

  // No sistema de arquivos de verdade.
  const base = await mkdtemp(path.join(os.tmpdir(), 'jev-cheia-'));
  try {
    for (let index = 0; index < 20; index += 1) await writeFile(path.join(base, `a${String(index).padStart(2, '0')}.txt`), 'x');
    const partial = await listProjectFiles(base, { budget: 5 });
    assert.equal(partial.names.length, 5);
    assert.equal(partial.truncated, true);
    const whole = await listProjectFiles(base, { budget: 20 });
    assert.equal(whole.names.length, 20);
    assert.equal(whole.truncated, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// Leitor de pasta que falha onde o teste manda: para o root, que roda estes testes em container, nenhuma permissao
// barra a leitura.
// A identidade do que a verificacao deixou sem conferir: a lista inteira das pastas que nao puderam ser lidas, em
// ordem, e o teto quando ele foi atingido.
// "stopped": onde a leitura parou no teto (a pasta, o primeiro item nao conferido e as pastas ainda por ler).
const scanId = (unreadable, limit = null, stopped = []) =>
  createHash('sha256')
    .update(JSON.stringify([unreadable, limit === null ? null : [limit, ...stopped]]))
    .digest('hex');

const failingOpen = (codeFor) => async (dir) => {
  const code = codeFor(dir);
  if (code) throw Object.assign(new Error(`${code}: ${dir}`), { code });
  return opendir(dir);
};

test('verificacao local dos nomes: a pasta inteira, sem os limites do que e enviado', async () => {
  const ws = await workspace();
  const token = fakeToken();
  const scan = (options) => scanProjectNames(ws.project, options);
  const closed = (...dirs) => failingOpen((dir) => (dirs.includes(path.relative(ws.project, dir)) ? 'EACCES' : ''));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'jev-fora-'));
  try {
    // README.md, .env, id_rsa, .git, node_modules, src, src/app.js e as tres pastas ate longe.js: 11 itens. Itens
    // ocultos e arquivos de credencial contam; o conteudo de .git e de node_modules nao.
    assert.deepEqual(await scan(), { secrets: [], count: 11, unverified: '', unverifiedId: '' });

    // Teto de itens: acima dele a verificacao fica incompleta, e isso e dito.
    assert.deepEqual(await scan({ limit: 11 }), { secrets: [], count: 11, unverified: '', unverifiedId: '' }, 'exatamente no teto ainda e completa');
    assert.deepEqual(await scan({ limit: 10 }), { secrets: [], count: 10, unverified: 'a pasta tem mais de 10 itens', unverifiedId: scanId([], 10, ['src/deep/deeper/deepest', 'longe.js', []]) });

    // Mais fundo do que a listagem enviada alcanca.
    const deep = path.join(ws.project, 'src', 'deep', 'deeper', 'deepest', `${token}.txt`);
    await writeFile(deep, 'x');
    assert.ok(!(await listProjectFiles(ws.project)).names.some((name) => name.includes(token)), 'fora da listagem enviada');
    assert.deepEqual((await scan()).secrets, ['token GitHub']);
    await rm(deep);

    // Depois dos primeiros 300 nomes.
    await mkdir(path.join(ws.project, 'muitos'));
    await Promise.all(Array.from({ length: 320 }, (_, index) => writeFile(path.join(ws.project, 'muitos', `a${String(index).padStart(3, '0')}.txt`), 'x')));
    const late = path.join(ws.project, `z-${token}.txt`);
    await writeFile(late, 'x');
    const listed = await listProjectFiles(ws.project);
    assert.equal(listed.truncated, true);
    assert.ok(!listed.names.some((name) => name.includes(token)), 'fora da listagem enviada');
    assert.deepEqual((await scan()).secrets, ['token GitHub']);
    await rm(late);
    // E numa pasta que so e lida depois de mais de 300 itens: o teto da verificacao nao e o limite de envio.
    await mkdir(path.join(ws.project, 'muitos', 'zz'));
    await writeFile(path.join(ws.project, 'muitos', 'zz', `${token}.txt`), 'x');
    assert.deepEqual(await scan(), { secrets: ['token GitHub'], count: 334, unverified: '', unverifiedId: '' });
    await rm(path.join(ws.project, 'muitos'), { recursive: true });

    // O teto de fabrica: 50 mil itens. (Itens de mentira, para nao criar 50 mil arquivos.)
    const crowd = (total) => async () =>
      (async function* () {
        for (let index = 0; index < total; index += 1) yield { name: index === total - 1 ? `${token}.txt` : `f${index}.txt`, isDirectory: () => false };
      })();
    assert.deepEqual(await scan({ open: crowd(50_000) }), { secrets: ['token GitHub'], count: 50_000, unverified: '', unverifiedId: '' });
    assert.deepEqual(await scan({ open: crowd(50_001) }), { secrets: [], count: 50_000, unverified: 'a pasta tem mais de 50000 itens', unverifiedId: scanId([], 50_000, ['', `${token}.txt`, []]) });

    // Tudo o que aparece na pasta e conferido: nome de pasta, de item oculto, de arquivo de credencial e de atalho.
    for (const [kind, target, create] of [
      ['pasta', path.join(ws.project, 'src', token), (target) => mkdir(target)],
      ['item oculto', path.join(ws.project, `.${token}`), (target) => writeFile(target, 'x')],
      ['arquivo de credencial', path.join(ws.project, `${token}.pem`), (target) => writeFile(target, 'x')],
      ['atalho', path.join(ws.project, token), (target) => symlink(outside, target)],
    ]) {
      await create(target);
      assert.deepEqual((await scan()).secrets, ['token GitHub'], kind);
      await rm(target, { recursive: true });
    }

    // O conteudo de pastas ocultas e de node_modules fica de fora, e um atalho nao e seguido.
    await writeFile(path.join(outside, `${token}.txt`), 'x');
    await symlink(outside, path.join(ws.project, 'atalho'));
    await writeFile(path.join(ws.project, '.git', `${token}.txt`), 'x');
    await writeFile(path.join(ws.project, 'node_modules', 'pkg', `${token}.txt`), 'x');
    await mkdir(path.join(ws.project, 'src', '.oculta'));
    await writeFile(path.join(ws.project, 'src', '.oculta', `${token}.txt`), 'x');
    assert.deepEqual(await scan(), { secrets: [], count: 13, unverified: '', unverifiedId: '' });
    await rm(path.join(ws.project, 'atalho'));
    await rm(path.join(ws.project, '.git', `${token}.txt`));
    await rm(path.join(ws.project, 'node_modules', 'pkg', `${token}.txt`));
    await rm(path.join(ws.project, 'src', '.oculta'), { recursive: true });

    // Pasta que nao pode ser lida nao vira pasta vazia: o resto e conferido e o motivo e dito.
    assert.deepEqual(await scan({ open: closed('src') }), {
      secrets: [],
      count: 6,
      unverified: 'não foi possível ler a pasta "src" (EACCES)',
      unverifiedId: scanId(['"src" (EACCES)']),
    });
    assert.deepEqual(await scan({ open: closed('') }), {
      secrets: [],
      count: 0,
      unverified: 'não foi possível ler a pasta "." (EACCES)',
      unverifiedId: scanId(['"." (EACCES)']),
    });
    await mkdir(path.join(ws.project, 'docs'));
    assert.equal((await scan({ open: closed('docs', 'src/deep') })).unverified, 'não foi possível ler a pasta "docs" (EACCES) e mais 1');
    // A pasta citada e a primeira em ordem alfabetica, nao a primeira que a leitura encontrou: o motivo e o mesmo a
    // cada leitura da mesma pasta.
    await mkdir(path.join(ws.project, 'zzz'));
    assert.equal((await scan({ open: closed('zzz', 'src/deep') })).unverified, 'não foi possível ler a pasta "src/deep" (EACCES) e mais 1');
    assert.equal(
      (await scan({ open: closed('zzz', 'docs', 'src/deep') })).unverified,
      'não foi possível ler a pasta "docs" (EACCES) e mais 2',
    );
    // O motivo mostrado e um resumo: {docs, src/deep} e {docs, zzz} dao o mesmo texto. A identidade e a lista inteira,
    // para o aviso aceito sobre umas pastas nao valer para outras.
    const pair = await scan({ open: closed('docs', 'src/deep') });
    const swapped = await scan({ open: closed('docs', 'zzz') });
    assert.equal(pair.unverified, swapped.unverified);
    assert.equal(pair.unverifiedId, scanId(['"docs" (EACCES)', '"src/deep" (EACCES)']));
    assert.equal(swapped.unverifiedId, scanId(['"docs" (EACCES)', '"zzz" (EACCES)']));
    assert.notEqual(pair.unverifiedId, swapped.unverifiedId);
    assert.equal((await scan({ open: closed('src/deep', 'docs') })).unverifiedId, pair.unverifiedId, 'as mesmas pastas, a mesma identidade');
    // O erro tambem faz parte: a mesma pasta, ilegivel por outro motivo, e outra situacao.
    const denied = failingOpen((dir) => (path.relative(ws.project, dir) === 'docs' ? 'EIO' : ''));
    assert.notEqual((await scan({ open: denied })).unverifiedId, (await scan({ open: closed('docs') })).unverifiedId);
    assert.match(pair.unverifiedId, /^[0-9a-f]{64}$/);
    await rm(path.join(ws.project, 'zzz'), { recursive: true });
    // Os dois motivos, quando os dois acontecem. Em ordem alfabetica a leitura e sempre a mesma: os 7 itens da raiz,
    // "docs" (que falha), e em "src" o teto chega no segundo item.
    const sorted = async (dir) => {
      if (path.relative(ws.project, dir) === 'docs') throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      const entries = [];
      for await (const entry of await opendir(dir)) entries.push(entry);
      return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    };
    assert.deepEqual(await scan({ open: sorted, limit: 8 }), {
      secrets: [],
      count: 8,
      unverified: 'não foi possível ler a pasta "docs" (EACCES); a pasta tem mais de 8 itens',
      unverifiedId: scanId(['"docs" (EACCES)'], 8, ['src', 'deep', []]),
    });
    await rm(path.join(ws.project, 'docs'), { recursive: true });
    const broken = async () => {
      throw new Error('sem codigo');
    };
    assert.equal((await scan({ open: broken })).unverified, 'não foi possível ler a pasta "." (erro de leitura)');
    // A falha no meio da leitura tambem conta, e o que ja tinha sido lido foi conferido.
    const midway = async (dir) => {
      const handle = await opendir(dir);
      if (dir !== ws.project) return handle;
      return (async function* () {
        let seen = 0;
        for await (const entry of handle) {
          if (seen > 0) throw Object.assign(new Error('EIO'), { code: 'EIO' });
          seen += 1;
          yield entry;
        }
      })();
    };
    const partial = await scan({ open: midway });
    assert.equal(partial.unverified, 'não foi possível ler a pasta "." (EIO)');
    assert.ok(partial.count >= 1, 'o item lido antes da falha foi conferido');

    // Segredo achado e verificacao incompleta ao mesmo tempo: os dois sao informados.
    await writeFile(path.join(ws.project, `${token}.txt`), 'x');
    assert.deepEqual(await scan({ open: closed('src') }), {
      secrets: ['token GitHub'],
      count: 7,
      unverified: 'não foi possível ler a pasta "src" (EACCES)',
      unverifiedId: scanId(['"src" (EACCES)']),
    });
    await rm(path.join(ws.project, `${token}.txt`));

    // A listagem enviada fica parcial, e diz isso, em vez de tratar a pasta como vazia.
    // (Com profundidade para a pasta toda, para a marca de parcial vir so da pasta que nao pode ser lida.)
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 9, open: closed('src') }), { names: ['README.md'], truncated: true });
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 9, open: closed('src/deep/deeper') }), { names: ['README.md', 'src/app.js'], truncated: true });
    assert.deepEqual(await listProjectFiles(ws.project, { depth: 9 }), { names: ['README.md', 'src/app.js', 'src/deep/deeper/deepest/longe.js'], truncated: false });
  } finally {
    await rm(outside, { recursive: true, force: true });
    await ws.cleanup();
  }
});

test('verificacao local dos nomes: no teto, a identidade diz onde a leitura parou', async () => {
  // Pasta de mentira: cada chave e uma pasta, com os itens na ordem em que a leitura os entrega.
  const fake = (tree) => async (dir) => {
    const rel = path.relative('/raiz', dir).split(path.sep).join('/');
    return tree[rel].map((name) => ({ name, isDirectory: () => `${rel ? `${rel}/` : ''}${name}` in tree }));
  };
  const scan = (tree, limit) => scanProjectNames('/raiz', { limit, open: fake(tree) });
  const base = { '': ['A', 'B'], A: ['a1', 'a2'], B: ['b1', 'b2'] };
  const first = await scan(base, 3);
  assert.deepEqual(first, { secrets: [], count: 3, unverified: 'a pasta tem mais de 3 itens', unverifiedId: scanId([], 3, ['A', 'a2', ['B']]) });
  // A mesma pasta, lida de novo: a mesma identidade, e o aviso aceito continua valendo.
  assert.equal((await scan(base, 3)).unverifiedId, first.unverifiedId);

  // Nenhuma das duas leituras teve erro, o motivo mostrado e o mesmo, mas a segunda para em outra pasta: o que fica
  // sem conferir e outro, e o aviso aceito para a primeira nao vale para ela.
  const moved = await scan({ '': ['A', 'B'], A: [], B: ['b1', 'b2'] }, 3);
  assert.equal(moved.unverified, first.unverified);
  assert.equal(moved.unverifiedId, scanId([], 3, ['B', 'b2', []]));
  assert.notEqual(moved.unverifiedId, first.unverifiedId);
  // Na mesma pasta, parando em outro item.
  assert.equal((await scan({ ...base, A: ['a0', 'a1', 'a2'] }, 3)).unverifiedId, scanId([], 3, ['A', 'a1', ['B']]));
  // No mesmo item, com outra pasta ainda por ler.
  assert.equal((await scan({ '': ['A', 'C'], A: ['a1', 'a2'], C: ['c1'] }, 3)).unverifiedId, scanId([], 3, ['A', 'a2', ['C']]));
  // No mesmo lugar, com outro teto.
  const wider = await scan({ ...base, '': ['x', 'A', 'B'] }, 4);
  assert.equal(wider.unverifiedId, scanId([], 4, ['A', 'a2', ['B']]));
  assert.notEqual(wider.unverifiedId, first.unverifiedId);
  // A ordem em que as pastas por ler foram encontradas nao muda o que ficou sem conferir.
  const pending = { A: ['a1'], B: [], C: [] };
  const oneWay = await scan({ ...pending, '': ['A', 'B', 'C'] }, 3);
  assert.equal(oneWay.unverifiedId, scanId([], 3, ['A', 'a1', ['B', 'C']]));
  assert.equal((await scan({ ...pending, '': ['A', 'C', 'B'] }, 3)).unverifiedId, oneWay.unverifiedId);
  // Exatamente no teto nao ha o que identificar.
  assert.deepEqual(await scan(base, 6), { secrets: [], count: 6, unverified: '', unverifiedId: '' });
});

test(
  'verificacao local dos nomes: pasta sem permissao de leitura no sistema de arquivos de verdade',
  { skip: process.getuid?.() === 0 ? 'o root le qualquer pasta' : false },
  async () => {
    const ws = await workspace();
    const closed = path.join(ws.project, 'src', 'deep');
    try {
      await chmod(closed, 0o000);
      const unverifiedId = scanId(['"src/deep" (EACCES)']);
      assert.deepEqual(await scanProjectNames(ws.project), { secrets: [], count: 8, unverified: 'não foi possível ler a pasta "src/deep" (EACCES)', unverifiedId });
      assert.deepEqual(await listProjectFiles(ws.project, { depth: 9 }), { names: ['README.md', 'src/app.js'], truncated: true });
      assert.deepEqual(await localSecrets({ task: 'ok', dir: ws.project }), { secrets: [], unverified: 'não foi possível ler a pasta "src/deep" (EACCES)', unverifiedId });
    } finally {
      await chmod(closed, 0o700);
      await ws.cleanup();
    }
  },
);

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

test('segredos com pontuacao e escapes sao detectados, sem barrar codigo, referencias e frases', () => {
  const B = '\\';
  for (const text of [
    '{"password":"CorrectHorseBattery!1234"}',
    'API_KEY=CorrectHorseBattery!1234',
    // Escapes dentro do valor, JSON escapado dentro de uma string e escape de shell.
    `{"password":"Correct${B}"Horse${B}${B}Battery!1234"}`,
    `{${B}"password${B}":${B}"CorrectHorseBattery!1234${B}"}`,
    `{${B}'password${B}':${B}'CorrectHorseBattery!1234${B}'}`,
    `API_KEY=CorrectHorseBattery${B}!1234`,
    "senha: 'P@ssw0rd#Muito$Longa&Segura'",
    'DB_PASSWORD=P@ssw0rd#Muito$Longa&Segura1',
    'DB_PASSWORD=Abc1&continuaSenhaMuitoLonga99',
    'client_secret = "Zx9!kQ#2mN@7pL$4vR&8tY*1"',
    'export SECRET_TOKEN=aB3$dE6^gH9*jK2!mN5@pQ8',
    'Authorization-Token: Zx9!kQ#2mN@7pL$4vR&8tY*1',
    // Entre aspas o valor e literal: vale mesmo sem digito.
    '"password": "Correct-Horse-Battery-Staple!"',
    // Um valor literal que so comeca com "$" ou "%" nao e uma referencia a variavel.
    'token: $CorrectHorseBattery!1234',
    'DB_PASSWORD=$2b$12$abcdefghijklmnopqrstuv',
    'secret=$Prefixo-1234567890abcdefghij',
    'password=%CorrectHorse9Battery!x1',
    'API_KEY=%7BCorrectHorseBattery1234%7D',
    // Texto de chat, com o valor entre crases.
    'defina api_key: `CorrectHorseBattery!1234` no painel',
    'https://exemplo.dev/cb?access_token=abc123def456ghi789jkl0mno&state=xyz',
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['atribuicao de segredo'], text);
  }
  // O resultado "segredo" nao tem atalho: codigo, referencias, valores mascarados e frases nao podem cair nele.
  for (const text of [
    // Entre aspas, mas so apontam para o valor.
    'password: "${DB_PASSWORD_FOR_PRODUCTION}"',
    'token: "${{secrets.GITHUB_TOKEN_RELEASE}}"',
    'password: "$DATABASE_PASSWORD_VALUE_V2"',
    'token: "{{secrets.github_token_release}}"',
    '"api_key": "<coloque-sua-chave-aqui-0123>"',
    '"password": "[REDACTED-BY-SECURITY-TEAM]"',
    '"password": "%DATABASE_PASSWORD_VALUE_V2%"',
    // A mesma referencia em JSON escapado: continua sendo valor entre aspas, nao um valor solto.
    `{${B}"password${B}":${B}"$DATABASE_PASSWORD_VALUE_V2${B}"}`,
    'token_url: "https://auth.exemplo.dev/oauth2/v2/token"',
    '"password": "********************"',
    'senha: "deve ter no minimo 20 caracteres e um simbolo!"',
    // Sem aspas: referencias, comparacoes e chamadas de codigo.
    'PASSWORD=$DATABASE_PASSWORD_VALUE_V2',
    'password=%DATABASE_PASSWORD_VALUE_V2%',
    'TOKEN=$HOME/.config/app/token-2024.txt',
    'password=$config.database.password_v2_value',
    'password=%DATABASE_PASSWORD_VALUE_V2%-sufixo',
    'token: ${{ secrets.GITHUB_TOKEN_RELEASE_V2 }}',
    'TOKEN=$(curl -s https://exemplo.dev/v2/token)',
    'if (password==expected_password_hash_v2x) return;',
    'if (token === session.tokens[0].value_v2_long_name) {',
    'token = os.environ["GITHUB_TOKEN_FOR_RELEASES_V2"]',
    "const apiKey = config.get('service.api_key_version2');",
    'token = crypto.randomBytes(32).toString("hex")',
    'password = getpass.getpass("Digite a senha do banco:")',
    'password: z.string().min(12).max(128).regex(/[A-Z]/).regex(/[0-9]/),',
    'o token: `request.headers.authorization` chega vazio',
    'api_key=YOUR_API_KEY_HERE',
    // Parametros de modelo: "tokens" aqui e contagem, e cada parametro e um valor separado.
    'GET /v1/chat?max_tokens=4096&model=gpt-4o-mini-2024-07-18&stream=true',
    'token_limit=128000&overlap=200&chunk_size=1024&strategy=recursive',
    'rode com --max-tokens=8192 --temperature=0.2 --model=claude-sonnet-4-5',
    'tokenizer=cl100k_base, total_tokens: 152340, prompt_tokens: 120000',
    // O "&" seguido de "nome=" abre outro parametro, por mais longo que seja o nome.
    'GET /sessao?token_ttl=3600&refresh_interval_seconds=30&x=1',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('referencia nao leva junto o texto literal colado nela: %VAR%, ${VAR}, {{var}}, <x>, [x] e valor padrao', () => {
  const B = '\\';
  const S = 'CorrectHorseBattery!1234';
  const P = 'CorrectHorseBattery1234';
  // ${DATABASE_PASSWORD_LEVEL_1:-${DATABASE_PASSWORD_LEVEL_2:-...}}: "inner" e o valor padrao do nivel mais interno.
  const nested = (levels, inner) =>
    Array.from({ length: levels - 1 }, (_, index) => `\${DATABASE_PASSWORD_LEVEL_${index + 1}:-`).join('') + inner + '}'.repeat(levels - 1);
  for (const text of [
    // Sem aspas: o que sobra sem as referencias %VAR% e julgado como valor.
    `API_KEY=%v%${S}`,
    `API_KEY=%a%%b%${P}`,
    `password=%A%${P}%B%`,
    // So a referencia no comeco e retirada: uma senha com dois "%" no meio continua inteira.
    'password=Correct9%HorseBatteryStaple%x1',
    // Sem aspas: valor padrao de ${VAR:-...} (tambem um dentro do outro) e texto colado depois de ${VAR}.
    `password: \${PGPASS:-${P}}`,
    `PASSWORD=\${PGPASS-${P}}`,
    `PASSWORD=\${PGPASS:=${P}}`,
    `PASSWORD=\${PGPASS:+${P}}`,
    `PASSWORD=\${1:-${P}}`,
    `PASSWORD=\${A:-\${B:-${P}}}`,
    `PASSWORD=\${PREFIX}${P}`,
    `PASSWORD=\${A}\${B}${P}`,
    `<password>\${PREFIX}${P}</password>`,
    // Entre aspas: o envoltorio de referencia nao isenta o texto literal entre duas referencias.
    `password: "\${x}${S}\${y}"`,
    `password: "{{a}}${S}{{b}}"`,
    `password: "\${{a}}${S}\${{b}}"`,
    `password: "<x>${S}<y>"`,
    `password: "[x]${S}[y]"`,
    `{${B}"password${B}": ${B}"\${x}${S}\${y}${B}"}`,
    // Sem o envoltorio de referencia, colchetes e sinais no meio do valor fazem parte dele.
    'password: "Senha9[CorrectHorseBattery]x"',
    // Entre aspas: valor padrao, em qualquer nivel.
    `password: "\${PGPASS:-${S}}"`,
    `password: "\${PGPASS-${S}}"`,
    `password: "\${PGPASS:=${S}}"`,
    `password: "\${PGPASS:+${S}}"`,
    `password: "\${1:-${S}}"`,
    `password: "\${A:-\${B:-${S}}}"`,
    `password: "\${A:-\${B:-\${C:-${S}}}}"`,
    `password: "${nested(8, S)}"`,
    // Alem do limite de niveis, o que sobra e julgado como valor: na duvida, e segredo.
    `password: "${nested(9, '${DATABASE_PASSWORD_VALUE_V2}')}"`,
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['atribuicao de segredo'], text);
  }
  for (const text of [
    // So referencias, com separadores curtos entre elas.
    'password=%DATABASE_PASSWORD_VALUE_V2%',
    'password=%DATABASE_PASSWORD_VALUE_V2%-sufixo',
    'password=%USER_NAME_V2%-%DOMAIN_NAME_V2%-%SUFFIX_V2%',
    'password=%PREFIX_V2%$OTHER_PASSWORD_VALUE_V2_X',
    // O tamanho, a letra e o digito sao os do texto que sobra, nao os do nome da variavel.
    'password=%DATABASE_PASSWORD_VALUE%-sufixo9',
    'password=%DATABASE_PASSWORD_VALUE%-1234567890-1234567890',
    'password=%DATABASE_PASSWORD_VALUE_V2%-sufixo-sem-digito-longo',
    // Qualquer numero de referencias lado a lado.
    `password: "${Array.from({ length: 10 }, (_, index) => `\${DATABASE_PASSWORD_PART_${index + 1}}`).join('')}"`,
    // Uma expressao dentro de ${...} nao e valor padrao: o nome da variavel tem de abrir a referencia.
    `password: "\${config.get('db-password-production-v2-key')}"`,
    'PASSWORD=${DB_PASSWORD_PRODUCTION_V2}',
    'PASSWORD=${PREFIX_V2}${SUFFIX_PASSWORD_VALUE_V2}',
    'password: "${DB_USER}:${DB_PASS}"',
    'password: "${var.prefix}-${random_password.db.result}"',
    'password: "{{vault_db_password_v2}}-{{environment_name_v2}}"',
    'token: "${{secrets.GITHUB_TOKEN_RELEASE_V2}}"',
    // Entre duas referencias, 19 caracteres: abaixo do minimo, e a referencia nao conta para o tamanho.
    'token: "${{a}}abcdefghijklmnopq12${{b}}"',
    // ${VAR} seguido de caminho ou campo continua sendo referencia, como $VAR/caminho.
    'TOKEN=${HOME}/.config/app/token-2024.txt',
    'TOKEN=${APP_CONFIG}.token_v2_file_name_long',
    // Valor padrao curto, vazio, que e outra referencia ou um endereco; e operadores que nao trazem valor padrao.
    'password: ${PGPASS:-postgres}',
    'password: "${PGPASS:-postgres}"',
    'password: "${PGPASS:-}"',
    'password: ${PGPASS:-$OTHER_PASSWORD_VALUE_V2_X}',
    'password: "${PGPASS:-$OTHER_PASSWORD_VALUE_V2_X}"',
    'PASSWORD=${DATABASE_PASSWORD_V2:-${FALLBACK_DATABASE_PASSWORD_V2}}',
    'password: "${DATABASE_PASSWORD_V2:-${FALLBACK_DATABASE_PASSWORD_V2}}"',
    'password: "${DATABASE_PASSWORD_V2:-${FALLBACK_DATABASE_PASSWORD_V2:-${THIRD_DATABASE_PASSWORD_V2}}}"',
    'password: "${DATABASE_URL:-postgres://localhost:5432/app_db_v2}"',
    'password: "${PGPASS:?defina_a_senha_do_banco_v2_antes}"',
    'password: "${GITHUB_TOKEN_FOR_RELEASES%%:*}"',
    // Oito niveis de referencia, um dentro do outro.
    `password: "${nested(8, '${DATABASE_PASSWORD_VALUE_V2}')}"`,
    // Marcadores de exemplo e de valor oculto, por mais longos que sejam.
    'password: "<your-password-with-20-chars-123>"',
    'password: "[REDACTED-0123456789-ABCDEFGH]"',
    'password: "<<coloque-aqui-a-senha-do-banco-v2>>"',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('valor com ${...} e lido inteiro: valor padrao entre aspas e texto antes, entre e depois das chaves', () => {
  const B = '\\';
  const S = 'CorrectHorseBattery!1234';
  const P = 'CorrectHorseBattery1234';
  for (const text of [
    // Valor padrao entre aspas, de qualquer tipo, tambem um dentro do outro.
    `DB_PASSWORD=\${PGPASS:-"${S}"}`,
    `DB_PASSWORD=\${PGPASS:-'${S}'}`,
    `DB_PASSWORD=\${PGPASS:-${B}"${S}${B}"}`,
    `DB_PASSWORD=\${A:-\${B:-"${S}"}}`,
    // Um par de chaves solto dentro do valor padrao nao esconde o que vem antes dele.
    `API_KEY=\${VAR-${P}{}}`,
    `API_KEY=\${VAR-${P}{x}}/caminho`,
    // Entre aspas vale a regra do valor entre aspas: nao precisa de digito.
    'DB_PASSWORD=${PGPASS:-"Correct-Horse-Battery-Staple!"}',
    // Texto colado depois da chave, com valor padrao antes dele.
    `API_KEY=\${PREFIX:-dev}${S}`,
    `API_KEY=\${A:-\${B:-dev}}${S}`,
    `API_KEY=\${PREFIX:-"dev"}${P}`,
    `DB_PASSWORD=\${PGPASS:-"${S}"}x`,
    `api_key=\${{a}}${P}`,
    // O valor e a soma dos pedacos: nenhum deles, sozinho, tem o tamanho de uma credencial.
    'API_KEY=${A:-CorrectHorse}Battery1234',
    'API_KEY=CorrectHorse${X}Battery1234',
    'API_KEY=${A}CorrectHorse${X}Battery1234',
    'API_KEY=${PREFIX:-dev}abcdefghijklmno12',
    // Texto antes da chave.
    `API_KEY=dev\${VAR:-${P}}`,
    // %VAR% no comeco continua sendo so referencia, antes ou depois de uma chave.
    `API_KEY=%v%\${VAR:-${P}}`,
    `API_KEY=\${A}%v%${P}`,
    // Uma senha com dois "%" no meio continua inteira, tambem depois de uma chave.
    'password=${A}Correct9%HorseBatteryStaple%x1',
    // Duas metades de texto emendadas nao viram um %VAR% que nao estava no valor.
    `API_KEY=%${P}\${A:-dev}%v%`,
    // O caminho depois da chave fica de fora, mas nao esconde o valor padrao dentro dela.
    `API_KEY=\${A:-${P}}/x`,
    `API_KEY=\${A:-${P}}.x`,
    // Com aspas em volta do valor todo, as mesmas aspas dentro das chaves nao fecham o valor.
    `DB_PASSWORD="\${PGPASS:-"${S}"}"`,
    `DB_PASSWORD='\${PGPASS:-'${S}'}'`,
    `{${B}"password${B}": ${B}"\${A:-${B}"${S}${B}"}${B}"}`,
    `password: "dev\${PGPASS:-"${S}"}"`,
    `password: "\${PGPASS:-"dev"}${S}"`,
    `password: "\${PGPASS:-"dev"},(${S})"`,
    // Dentro de crases e num elemento XML.
    `api_key: \`\${VAR:-"${S}"}\``,
    `api_key: \`\${PREFIX:-dev}${P}\``,
    `<password>\${PGPASS:-${P}}</password>`,
    `<password>\${PGPASS:-"${S}"}</password>`,
    `<string name="api_key">\${PREFIX:-dev}${P}</string>`,
    // Entre aspas o valor vai ate as aspas que o fecham: "." depois da chave nao encerra a leitura, um par de chaves
    // dentro do valor padrao nao fecha a referencia, e com aspas escapadas a barra nao escapa mais nada.
    `password: "\${A:-"x"}.${S}"`,
    `password: "\${A:-"{x}"}${S}"`,
    'password: "${PGPASS:-"{}abcdefghijklmnopqr"}"',
    `{${B}"password${B}": ${B}"\${A:-${B}"dev${B}"}${S}${B}${B}"}`,
    `password: "\${A:-"x"}Correct${B}"HorseBattery!1234"`,
    // Uma chave escapada dentro do valor padrao nao fecha a referencia.
    `API_KEY=\${A:-Correct${B}}HorseBattery1234}`,
    `API_KEY=\${A:-x${B}}y}${P}`,
    // Valor padrao entre aspas escapadas: a regra e a do valor entre aspas.
    `DB_PASSWORD=\${PGPASS:-${B}"Correct-Horse-Battery-Staple!${B}"}`,
    `DB_PASSWORD=\${PGPASS:-${B}"Abcdefghij123456${B}"}`,
    // Um "$" escapado e texto, nao o comeco de uma referencia.
    `API_KEY=abcdefghijklmnop12${B}\${X}`,
    // Aspas escapadas fora de um valor entre aspas contam como em qualquer valor sem aspas.
    `API_KEY=.campo_v20123456789${B}"\${VAR}`,
    // Oito niveis, com o valor padrao entre aspas no mais interno.
    `DB_PASSWORD=${'${a:-'.repeat(7)}\${b:-"${S}"}${'}'.repeat(7)}`,
    // Sem aspas o valor acaba no primeiro espaco, e as chaves ainda abertas contam como fechadas ali.
    `PASSWORD=\${PGPASS:-${P} outro}`,
    `PASSWORD=\${PGPASS:-"${S}" outro}`,
    `PASSWORD=\${A:-\${B:-dev}${P} outro}`,
    // Alem do limite de niveis, ou num elemento XML sem as chaves fechadas: vale o texto logo depois delas.
    `<password>\${PGPASS:-${P}</password>`,
    `PASSWORD=${'${a:-'.repeat(9)}${P}`,
    `PASSWORD=${'${a:-'.repeat(9)}${P}${'}'.repeat(9)}`,
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['atribuicao de segredo'], text);
  }
  // O fim do texto tambem fecha as chaves de um valor sem aspas. Entre aspas, sem as aspas que fecham o valor, nada e
  // lido, como em qualquer valor entre aspas.
  assert.deepEqual(findSecrets('PASSWORD=${PGPASS:-abcdefghijklmnopq123'), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets('PASSWORD=${PGPASS:-"abcdefghijklmnopq-xyz"'), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password: "\${PGPASS:-${S}`), []);
  assert.deepEqual(findSecrets(`password: "\${PGPASS:-${S}}`), []);
  for (const text of [
    // Valor padrao entre aspas curto, vazio, que e outra referencia, um endereco ou um comando.
    'DB_PASSWORD=${PGPASS:-"postgres"}',
    'DB_PASSWORD=${PGPASS:-""}',
    'DB_PASSWORD="${PGPASS:-"postgres"}"',
    'DB_PASSWORD=${PGPASS:-"$OTHER_PASSWORD_VALUE_V2_X"}',
    'DB_PASSWORD=${PGPASS:-"${OTHER_PASSWORD_VALUE_V2_X}"}',
    'PASSWORD=${DATABASE_URL:-postgres://localhost:5432/app_db_v2}',
    'PASSWORD=${DATABASE_URL:-"postgres://localhost:5432/app_db_v2"}',
    'TOKEN=${GITHUB_TOKEN:-$(gh-auth-token-helper-v2)}',
    'TOKEN=${GITHUB_TOKEN:-"$(gh auth token --hostname github.com)"}',
    // Valor padrao entre aspas com 19 caracteres: as aspas nao entram na conta.
    'password: "${PGPASS:-"{}abcdefghijklmnopq"}"',
    // Marcador de exemplo depois da referencia, e caminho dentro de chaves que nao se fecham antes de um espaco.
    'password: "${PGPASS:-"dev"}<your-password-with-20-chars-123>"',
    'PASSWORD=${A:-${HOME}/secrets/prod-db-password-v2 fallback}',
    // Frase com espacos: o mesmo limite do valor entre aspas.
    'DB_PASSWORD=${PGPASS:-"Correct Horse Battery 1234"}',
    'password_hint: "${APP_NAME}Use-your-2024-corporate-login to sign in"',
    'password_hint: "${HINT:-Use-your-2024-corporate-login to sign in}"',
    // Caminho depois da chave onde vale a leitura antiga: num elemento XML e alem do limite de niveis.
    '<password>${SECRETS_DIR}/db-password-file-v2.txt</password>',
    `PASSWORD=${'${a:-'.repeat(9)}\${HOME}/secrets/prod-db-password-v2${'}'.repeat(9)}`,
    // O "$" que abre a referencia seguinte nao entra na conta do texto antes dela.
    'PASSWORD=$SECRETS_DIRECTORY_V2/${NAME}',
    'PASSWORD=${VAR}$OTHER_PASSWORD_V20123456789/${PREFIX:-dev}',
    'PASSWORD=abcdefghij.campo_v2${VAR}',
    // Caminho ou campo depois da chave, como em $VAR/caminho, tambem dentro de um valor padrao.
    'TOKEN_FILE=${TOKEN_FILE:-${HOME}/.config/app/token-v2.json}',
    'TOKEN_FILE=${CONFIG_FILE:-${HOME}/.config/app/token-v2.json}',
    'TOKEN_FILE=${CONFIG_FILE:-$HOME/.config/app/token-v2.json}',
    'TOKEN_FILE=${CONFIG_FILE:-${APP_CONFIG}.token_v2_file_name_long}',
    'TOKEN_FILE=${XDG_CONFIG_HOME:-$HOME/.config}/app/token-v2.json',
    'TOKEN_FILE=${TMPDIR:-/tmp}/token-cache-v2-session.json',
    'token_endpoint=${ISSUER}/oauth2/v2.0/token?api-version=1',
    // So referencias, de um tipo e de outro, lado a lado.
    'PASSWORD=${PREFIX_V2}%DATABASE_PASSWORD_VALUE_V2%',
    'PASSWORD=%DATABASE_PASSWORD_VALUE_V2%${SUFFIX_V2:-dev}',
    // O que sobra sem as referencias e curto, ou nao tem letra e digito.
    'API_KEY=${PREFIX:-dev}-${SUFFIX:-local}',
    'API_KEY=dev-${ENVIRONMENT_NAME_V2}-key',
    'API_KEY=${PREFIX:-dev}abcdefghijklmn12',
    'API_KEY=${PREFIX:-dev}abcdefghijklmnopqrstu',
    'PASSWORD=${A:-1234}567890123456789012',
    // Texto de modelo em JavaScript: expressoes dentro de ${...} nao sao valor padrao.
    'const token = `${header}.${payload}.${signature}`;',
    "apiKey: `${API_KEY_PREFIX}_${randomBytes(16).toString('hex')}`",
    'password: `${user.password}`',
    // Elemento XML: so conta com a tag de fechamento logo depois do valor.
    '<password>${PGPASS:-postgres}</password>',
    `<password>\${PGPASS:-${P}} sem fechamento`,
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('aspas triplas e prefixo de bytes ou unicode: o valor entre os delimitadores segue a regra do valor entre aspas', () => {
  const B = '\\';
  const S = 'CorrectHorseBattery!1234';
  const T = "'''";
  for (const text of [
    // As duas formas de aspas triplas.
    `password = """${S}"""`,
    `password = ${T}${S}${T}`,
    // A regra e a do valor entre aspas: 20 caracteres, sem exigir digito.
    'password = """Correct-Horse-Batter"""',
    `password = ${T}Correct-Horse-Batter${T}`,
    // O valor numa linha propria, ou com espaco so antes ou so depois.
    `password = """\n    ${S}\n    """`,
    `password = ${T}\n${S}\n${T}`,
    `password = """ ${S}"""`,
    `password = """${S} """`,
    `password = ${T}\t${S}${T}`,
    `password = ${T}${S}\n${T}`,
    // Uma ou duas aspas soltas dentro do valor nao o fecham, nem as escapadas.
    'password = """Correct"Horse""Battery!1234"""',
    `password = ${T}Correct'Horse''Battery!1234${T}`,
    `password = """CorrectHorse${B}"""Battery!1234"""`,
    `password = ${T}CorrectHorse${B}${T}Battery!1234${T}`,
    // Com codigo depois do valor.
    `password = """${S}""".strip()`,
    `val password = """${S}"""`,
    `password = """${S}""", user = "admin"`,
    // Aspas triplas escapadas: codigo dentro de JSON, como num notebook.
    `"password = ${B}"${B}"${B}"${S}${B}"${B}"${B}"${B}n"`,
    `"password = ${B}'${B}'${B}'${S}${B}'${B}'${B}'"`,
    `password = ${B}"${B}"${B}"Correct${B}"Horse${B}"${B}"Battery!1234${B}"${B}"${B}"`,
    `password = ${B}'${B}'${B}'Correct${B}'Horse${B}'${B}'Battery!1234${B}'${B}'${B}'`,
    // Prefixo de bytes ou unicode, com qualquer tipo de aspas.
    `password = b"${S}"`,
    `SECRET_KEY = b'${S}'`,
    `password = B"${S}"`,
    `password = u"${S}"`,
    `password = U'${S}'`,
    `password = b"""${S}"""`,
    `password = u${T}${S}${T}`,
    `"password = b${B}"${S}${B}""`,
    // Sem credencial entre as aspas depois do prefixo, continua valendo a leitura sem aspas.
    `password=b${B}"CorrectHorseBattery1234 ${B}"`,
    // Um valor sem aspas que so comeca com a letra do prefixo continua inteiro.
    'API_KEY=b234567890abcdefghij',
    'API_KEY=U234567890abcdefghij',
    // Uma referencia nao leva junto o texto colado nela.
    `password = """\${PREFIX:-dev}${S}"""`,
  ]) {
    assert.deepEqual(findSecrets(text), ['atribuicao de segredo'], text);
  }
  for (const text of [
    // Vazio, curto, mascarado e frase.
    'password = """"""',
    "password = ''''''",
    'password = """curta"""',
    'password = """Correct-Horse-Batte"""',
    'password = """********************"""',
    'password = """Uma frase com espacos e 1234 numeros"""',
    'password = """\nprimeira-linha-do-texto-1234\nsegunda-linha-do-texto-5678\n"""',
    `password = ${B}"${B}"${B}"Uma frase com espacos e 1234 numeros${B}"${B}"${B}"`,
    `password = ${B}'${B}'${B}'Uma frase com espacos e 1234 numeros${B}'${B}'${B}'`,
    // Referencia e endereco.
    'token = """$OUTRA_SENHA_V2_LONGA_AQUI"""',
    'token = """https://example.com/oauth/token/v2"""',
    'token = """${TOKEN_FROM_ENVIRONMENT_V2}"""',
    // O valor acaba nas primeiras tres aspas: o texto seguinte e outro valor.
    `password = """curta""";x="""${S}"""`,
    `password = ${T}curta${T};x=${T}${S}${T}`,
    `password = ${B}"${B}"${B}"curta${B}"${B}"${B}";x=${B}"${B}"${B}"${S}${B}"${B}"${B}"`,
    `password = ${B}'${B}'${B}'curta${B}'${B}'${B}';x=${B}'${B}'${B}'${S}${B}'${B}'${B}'`,
    // Sem fechamento, ou fechado com menos de tres aspas.
    `password = """${S}`,
    `password = """${S}""`,
    `password = """${S}"" "`,
    `password = ${T}${S}''`,
    // Literal bruto e formatado ficam de fora: quase sempre expressao regular ou modelo.
    'token = r"[-!#$%&\'*+.^_`|~0-9a-zA-Z]+"',
    "ident_pattern_token = f'([{uni.xid_start}][{uni.xid_continue}]+)|[{uni.xid_start}]'",
    `password = r"${S}"`,
    `password = f"${S}"`,
    // O prefixo e uma letra so, colada nas aspas.
    `password = bar"${S}"`,
    `password = bu"${S}"`,
    `password = b "${S} outra"`,
    // Sem aspas depois da letra nao ha valor entre aspas para ler, nem no comeco do texto.
    `\${A:-${S}} API_KEY=bcd`,
    // Com prefixo, o valor curto continua de fora.
    'password = b"pass"',
    "def from_string(key, password=b'notasecret'):",
    'token = b".".join(parts)',
    'token = b""',
    "u'Token': u'iam_token',",
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('atribuicao: operadores compostos, nome como indice, anotacao de tipo, seta e elemento XML', () => {
  for (const text of [
    // Operadores de atribuicao de Go, Makefile, Ruby e JavaScript.
    'password := "CorrectHorseBattery!1234"',
    'API_KEY ?= CorrectHorseBattery1234abc',
    'API_KEY ::= CorrectHorseBattery1234abc',
    'token ||= "CorrectHorseBattery!1234"',
    "token ??= 'CorrectHorseBattery!1234'",
    // A seta de PHP, Ruby e Perl, diante de um valor entre aspas.
    "'password' => 'CorrectHorseBattery!1234'",
    '"api_key" => "CorrectHorseBattery!1234",',
    ':password=>"CorrectHorseBattery!1234"',
    // O nome usado como indice.
    'os.environ["API_KEY"] = "CorrectHorseBattery!1234"',
    "config['password'] = 'CorrectHorseBattery!1234'",
    "$_ENV['DB_PASSWORD'] = 'CorrectHorseBattery!1234';",
    'headers["X-Api-Key"] = "CorrectHorseBattery1234abc"',
    '{[password]: "CorrectHorseBattery!1234"}',
    // Anotacao de tipo entre o nome e o valor.
    'password: str = "CorrectHorseBattery!1234"',
    "const apiKey: string | undefined = 'CorrectHorseBattery!1234';",
    'token: Optional[str] = "CorrectHorseBattery!1234"',
    'val senha: String? = "CorrectHorseBattery!1234"',
    'const API_KEY: &str = "CorrectHorseBattery!1234";',
    `static SECRET: &'static str = "CorrectHorseBattery!1234";`,
    'password?: string = "CorrectHorseBattery!1234"',
    'DB_PASSWORD: str = CorrectHorseBattery1234abc',
    // Elemento XML, com o nome na tag ou num atributo.
    '<password>CorrectHorseBattery1234</password>',
    '<string name="api_key">CorrectHorseBattery1234</string>',
    "<entry key='token'>CorrectHorseBattery1234</entry>",
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['atribuicao de segredo'], text);
  }
  // O mesmo codigo sem uma credencial no lugar do valor nao pode ser barrado.
  for (const text of [
    // A seta sem aspas abre uma funcao em JavaScript.
    'const check = token => verifyTokenV2WithJwksEndpoint(token)',
    'items.map(token => token.value_v2_with_long_name_x)',
    `"password" => $faker->password(20, 32),`,
    `'token' => env('API_TOKEN_FOR_SERVICE_V2'),`,
    // Comparacoes ficam de fora: em codigo real comparam um tipo com uma constante.
    "if obs_local_part.token_type == 'invalid-obs-local-part':",
    'if (tokenKind === "TemplateLiteralStartWithExpr1") {',
    "tokens += 'long-string-constant-here-1'",
    // Atribuicoes cujo valor e uma chamada, uma referencia ou um numero.
    'secret := os.Getenv("APP_SECRET_KEY_V2")',
    'api_key ||= ENV.fetch("OPENAI_API_KEY_V2")',
    'TOKEN_FILE ?= $(HOME)/.config/app/token_v2.json',
    'token: str = os.environ["GITHUB_TOKEN_FOR_RELEASES_V2"]',
    'password: str = Field(min_length=20, max_length=128)',
    'password: str = "${DB_PASSWORD_FOR_PRODUCTION}"',
    'max_tokens: int = 4096',
    'const tokens: string[] = text.split(/\\s+/).filter(Boolean).slice(0, 4096)',
    'token: https://exemplo.dev/callback?state=abc123def456ghi789',
    // XML e HTML: referencia, valor curto, texto que nao termina na tag e o ">" de comparacao ou de tipo generico.
    '<password>${env.DB_PASSWORD_V2_PRODUCTION}</password>',
    '<token>curto123</token>',
    '<a href="#api-key">veja_a_secao_api_key_v2_do_guia e leia</a>',
    'List<Token>tokensFromRequestV2HeaderValues = new ArrayList<>();',
    'if (a.token>b.minimum_token_count_v2_value) x = 1',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('Bearer: num cabecalho Authorization a credencial vale mesmo so com letras', () => {
  const letters = 'abcdefghijklmnopqrstuvwxyzABCD';
  for (const text of [
    `Authorization: Bearer ${letters}`,
    `{"Authorization": "Bearer ${letters}"}`,
    `curl -H 'authorization: bearer ${letters}' https://api.exemplo.dev`,
    `req.set('Authorization', 'Bearer ${letters}')`,
    `headers.Authorization = \`Bearer ${letters}\``,
    `Proxy-Authorization: Bearer ${letters}`,
    `Authorization=Bearer ${letters}`,
    // So maiusculas, mas sem sublinhado: e um valor (base32), nao um marcador.
    'Authorization: Bearer JBSWYLDPEHPKMFZAONXWKYLTMFZGK',
    // Fora de um cabecalho continua valendo a regra de letra e digito.
    'use Bearer abcdefghij0123456789 na chamada',
    // Um valor sem digito que termina em "-Bearer" nao esconde o Bearer seguinte.
    'Bearer abcdefghija_TOKENx-Bearer Zabcdefghijklmnopqrstu1',
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['cabecalho Bearer'], text);
  }
  for (const text of [
    // Marcadores e referencias no lugar do valor.
    'Authorization: Bearer YOUR_ACCESS_TOKEN_HERE',
    'Authorization: Bearer <seu-token-de-acesso-aqui>',
    'Authorization: Bearer $GITHUB_TOKEN_FOR_RELEASES',
    'Authorization: Bearer {{access_token_for_the_api}}',
    'Authorization: Bearer curto',
    // Prosa: a palavra Bearer fora de um cabecalho, seguida de uma palavra longa sem digito.
    'o esquema Bearer authenticationmiddlewarefactory cuida disso',
    'authorization: o esquema Bearer usaumtokenlongosemdigitosaqui',
    'o cabecalho Authorization usa Bearer e o token vem do login',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('cabecalho Authorization com outro esquema: Basic, Token e ApiKey', () => {
  for (const text of [
    'curl -H "Authorization: Basic dXNlcjpzZW5oYXNlY3JldGExMjM0NTY=" https://api.exemplo.dev',
    // Basic vale como o Bearer: base64 sem nenhum digito continua sendo usuario e senha.
    'Authorization: Basic abcdefghijklmnopqrstuvwxyzABCD',
    `{"Authorization": "Basic dXNlcjpzZW5oYXNlY3JldGExMjM0NTY="}`,
    'Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b',
    "req.set('Authorization', 'ApiKey abcdef0123456789abcdef0123')",
    'authorization: api-key abcdef0123456789abcdef0123',
    'Proxy-Authorization: Basic dXNlcjpzZW5oYXNlY3JldGExMjM0NTY=',
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['cabecalho Authorization'], text);
  }
  for (const text of [
    // Token e ApiKey sao tambem palavras comuns: sem digito, e uma frase ou um nome de funcao.
    'Authorization: Token get_current_user_permissions',
    'authorization: apikey configuracaodoservicoexterno',
    // Marcadores e referencias.
    'Authorization: Basic YOUR_BASE_CREDENTIALS_HERE',
    'Authorization: Basic <base64 de usuario:senha>',
    'Authorization: Token $API_TOKEN_FOR_SERVICE_V2',
    'Authorization: Basic curto123',
    // Fora de um cabecalho, estas palavras nao marcam uma credencial.
    'use Basic abcdefghijklmnopqrstuvwxyzABCD como exemplo',
    'o token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b identifica o commit',
    'authorization: veja o token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('cabecalho Authorization: nome como indice, aspas escapadas, seta, diretiva e chamada em volta do valor', () => {
  const basic = 'dXNlcjpzZW5oYXNlY3JldGExMjM0NTY=';
  const letters = 'abcdefghijklmnopqrstuvwxyzABCD';
  for (const text of [
    // Forma direta com o nome entre aspas e o valor sem (YAML), e numa linha de CSV (nome,valor).
    `"Authorization": Basic ${basic}`,
    `Authorization,Basic ${basic}`,
    // O nome usado como indice.
    `headers["Authorization"] = "Basic ${basic}"`,
    `request['Authorization'] = 'Basic ${basic}'`,
    // JSON dentro de uma string, com as aspas escapadas.
    `{\\"Authorization\\": \\"Basic ${basic}\\"}`,
    // A seta de PHP e Ruby e o "to" de Kotlin.
    `'Authorization' => 'Basic ${basic}'`,
    `mapOf("Authorization" to "Basic ${basic}")`,
    // Diretivas de nginx e Apache: so um espaco entre o nome e o valor.
    `proxy_set_header Authorization "Basic ${basic}";`,
    // O valor dentro de um literal ou de uma chamada.
    `req.Header["Authorization"] = []string{"Basic ${basic}"}`,
    `headers.insert(AUTHORIZATION, HeaderValue::from_static("Basic ${basic}"));`,
    `{b"Authorization": b"Basic ${basic}"}`,
    `"Authorization": "Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b"`,
    // Swift e Objective-C: o nome vem depois do valor.
    `request.setValue("Basic ${basic}", forHTTPHeaderField: "Authorization")`,
    `[request setValue:@"Basic ${letters}" forHTTPHeaderField:@"Authorization"];`,
    // .NET: o esquema e a credencial sao argumentos separados.
    `new AuthenticationHeaderValue("Basic", "${basic}")`,
    `new AuthenticationHeaderValue("Bearer", "${letters}")`,
    `new AuthenticationHeaderValue( 'Bearer' , 'abc123def456ghi789jkl012' )`,
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['cabecalho Authorization'], text);
  }
  // As mesmas ligacoes valem para o Bearer so com letras.
  for (const text of [
    `headers['Authorization'] = 'Bearer ${letters}'`,
    `{\\"Authorization\\": \\"Bearer ${letters}\\"}`,
    `RequestHeader set Authorization "Bearer ${letters}"`,
    `headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer ${letters}"));`,
    `request.setValue("Bearer ${letters}", forHTTPHeaderField: "Authorization")`,
  ]) {
    assert.deepEqual(findSecrets(`rode com ${text} e me diga o erro`), ['cabecalho Bearer'], text);
  }
  for (const text of [
    // O valor e montado em outro lugar: nao ha credencial no texto.
    '"Authorization": "Basic " + base64(user + ":" + pass)',
    'headers["Authorization"] = f"Bearer {access_token_from_environment}"',
    'new AuthenticationHeaderValue("Bearer", accessTokenFromTheVaultService)',
    'request.setValue("Bearer \\(tokenFromKeychainStorageService)", forHTTPHeaderField: "Authorization")',
    // Marcadores.
    'headers["Authorization"] = "Bearer YOUR_ACCESS_TOKEN_HERE"',
    'new AuthenticationHeaderValue("Bearer", "YOUR_ACCESS_TOKEN_HERE")',
    // O esquema nao abre o texto entre aspas: e uma frase que cita o esquema.
    `authorization: "use Basic ${letters} como exemplo"`,
    'raise AuthorizationError("Basic authentication is required for this endpoint")',
    // O nome do cabecalho esta longe demais do valor (mais de 48 caracteres antes das aspas).
    `authorization${'x'.repeat(49)}"Basic ${letters}"`,
    // O nome depois do valor so conta na forma de Swift e Objective-C.
    `log("Basic ${letters}", kind: "authorization")`,
    `request.setValue("Basic ${letters}", forHTTPHeaderField: "Accept")`,
    // Argumentos separados so contam em AuthenticationHeaderValue, e so com Basic ou Bearer.
    `authorization_levels = ["Basic", "Administrator_Full_Access_Level"]`,
    `new AuthenticationHeaderValue("Digest", "${letters}")`,
    'new AuthenticationHeaderValue("Basic", "curto123")',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
  // No limite da janela (48 caracteres entre o nome e as aspas) ainda conta.
  assert.deepEqual(findSecrets(`authorization${'x'.repeat(48)}"Basic ${letters}"`), ['cabecalho Authorization']);
});

test('atribuicao de segredo: senha em outra escrita conta; nome que descreve, referencia de codigo e caminho nao', () => {
  const P = 'CorrectHorseBattery!1234';
  const flagged = (text) => assert.deepEqual(findSecrets(text), ['atribuicao de segredo'], text);
  const clean = (text) => assert.deepEqual(findSecrets(text), [], text);

  // Letra e digito de qualquer escrita contam. So sinais continua sendo um valor mascarado.
  flagged(JSON.stringify({ password: '密码'.repeat(12) }));
  flagged('senha: "пароль-пароль-пароль-пароль"');
  flagged('password = "ééééééééééééééééééééé"');
  flagged('password: "١٢٣٤٥٦٧٨٩٠١٢٣٤٥٦٧٨٩٠١٢٣"');
  clean('password: "************************"');
  clean('password: "••••••••••••••••••••••••"');
  clean('password: "——————————————————————"');

  // Entre aspas, a referencia com caminho ou campo so aponta para o valor, com ou sem chaves.
  clean('TOKEN="$HOME/.config/app/token-2024.txt"');
  clean('TOKEN="${HOME}/.config/app/token-2024.txt"');
  clean('TOKEN="${XDG_CONFIG_HOME:-$HOME/.config}/app/token-2024.txt"');
  clean('TOKEN="${HOME}/.config/${APP}/token-2024.txt"');
  clean('password="$config.banco.senha_do_app_v2"');
  clean('password="${config}.banco.senha_do_app_v2"');
  clean('password="${SOME_LONG_VARIABLE_NAME}abc"');
  clean('password="$SENHA_DO_BANCO_DE_DADOS_V2"');
  // O valor literal e o valor padrao com credencial continuam detectados.
  flagged(`password="$A/${P}"`);
  flagged(`TOKEN="\${HOME}/.config/app/${P}"`);
  flagged("password='$tr0ng.Passw0rd-2024-xyz'");
  flagged('password="${A}.Passw0rd-2024-xyz-abc"');
  flagged(`password="\${A:-${P}}/x"`);
  flagged(`password="\${A}/x\${B:-${P}}"`);
  flagged(`password="\${A}${P}"`);
  flagged('password="Correct${A}Horse${B}Battery!1234"');
  // Cada trecho do valor e visto sozinho: a referencia com caminho sai, e o que vem depois ainda e julgado. Emendados,
  // "$PREFIXO" e o trecho seguinte formariam uma referencia que nao estava no valor.
  flagged('secret_key="$HOME/pasta${A}wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"');
  flagged('password="$PREFIXO${A}wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"');
  flagged('password="<x>$PREFIXO{{a}}wJalr/K7MDENG/bPxRfiCYEXAMPLEKEY<y>"');
  flagged('password="${A:-"$HOME/.config/app/token-2024.txt"}"');
  clean('TOKEN="$HOME/.config/${APP}/token-2024.txt"');
  clean('TOKEN="${A:-x}$HOME/.config/app/token-2024.txt"');
  // O caminho entre duas referencias tambem sai da conta, mesmo longo.
  clean('TOKEN="${HOME}/.config/meu-aplicativo-2024/${APP}/token-2024.txt"');
  // Chave de verdade depois de duas referencias: emendada a "$PREFIXO" ela pareceria o nome de uma variavel.
  flagged('api-key="$PREFIXO${HOME}abcdef0123456789abcdef0123456789"');
  flagged('apiKey="$A${HOME}CorrectHorseBattery1234CorrectHorseBattery1234"');
  flagged('api_key = "app.${HOME}cliente.://wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"');
  flagged('password="${A}S3cureP4ss://wJalrXUtnFEMI"');
  // A leitura para nas referencias so quando todas as chaves foram lidas por dentro e sobrou pouco texto fora delas.
  // Com chaves que ela nao le (${VAR:?mensagem}), ou com bastante texto sobrando, o valor inteiro ainda e julgado.
  clean('password="${NOME_DE_VARIAVEL_BEM_LONGO}abc"');
  clean('password="${A:-curto}${B}/x"');
  flagged("token:'}${A:?CorrectHorseBattery1234.config}'");
  flagged('x-api-key = "${A:?abcdef0123456789abcdef0123456789}S3_SECRET_KEY"');
  flagged('password="${A:-${B:?CorrectHorseBattery1234}}x"');
  flagged('password="${A}********************"');
  flagged('password="x${config.senha(CorrectHorseBattery1234)}"');

  // O nome descreve onde o segredo esta ou como ele e, e nao o guarda.
  clean('tokenizer: "sentence-transformers/all-MiniLM-L6-v2"');
  clean('tokenization: "sentence-transformers/all-MiniLM-L6-v2"');
  clean('secret_name = "prod/database/credentials/readonly"');
  clean('password_field = "user_password_input_field_2"');
  clean('secretaria: "Secretaria-Municipal-de-Educacao-2024"');
  const descriptors = [
    'file', 'filename', 'path', 'dir', 'folder', 'url', 'uri', 'endpoint', 'name', 'field', 'column', 'label', 'type', 'kind',
    'env', 'var', 'variable', 'param', 'parameter', 'placeholder', 'hint', 'policy', 'length', 'len', 'size', 'count',
    'limit', 'ttl', 'expiry', 'expires', 'expiration', 'lifetime', 'timeout', 'ref', 'reference', 'arn', 'location', 'source',
    'provider', 'manager', 'store', 'format', 'pattern', 'regex', 'prefix', 'suffix', 'required', 'enabled', 'strength',
    'version', 'scope',
  ];
  for (const word of descriptors) {
    clean(`token_${word}="${P}"`);
    clean(`API_KEY_${word.toUpperCase()}S="${P}"`);
    clean(`clientSecret${word[0].toUpperCase()}${word.slice(1)}="${P}"`);
  }
  clean(`tokenURL="${P}"`);
  clean(`secretARN="${P}"`);
  clean(`tokenTTL="${P}"`);
  // Fora da lista de proposito: nomes que guardam valor sensivel, e nomes sem separador.
  for (const name of ['secret_id', 'secret_key', 'password_hash', 'secret_value', 'token_header', 'tokenfile', 'tokenname', 'TOKENURL', 'secretKey', 'tokenValue']) {
    flagged(`${name}="${P}"`);
  }
  // So a palavra parecida sai da conta: o resto do nome ainda e julgado.
  flagged(`tokenizerApiKey="${P}"`);
  flagged(`tokenizer_token="${P}"`);
  flagged(`tokenization_secret="${P}"`);
  flagged(`secretary_password="${P}"`);
  flagged('TOKENIZER_API_KEY=CorrectHorseBattery1234');
  clean(`tokenizer="${P}"`);
  clean(`tokenizers="${P}"`);
  clean(`secretary="${P}"`);
  // Todas as palavras parecidas saem, nao so a primeira.
  clean('tokenizer_tokenization: "sentence-transformers/all-MiniLM-L6-v2"');
  // A palavra descritiva vale no fim do nome, tambem no plural; no meio dele, o nome continua guardando o segredo.
  clean(`tokenFiles="${P}"`);
  clean(`secretNames="${P}"`);
  clean(`token_files="${P}"`);
  flagged(`config_file_password="${P}"`);
  flagged(`env_name_token="${P}"`);
  flagged(`tokenFileSecret="${P}"`);

  // Sem aspas: leitura do ambiente, objeto de nome conhecido, chamada de metodo e caminho de arquivo so apontam.
  clean('const secret = process.env.S3_SECRET_KEY');
  clean('secret=os.environ.S3_SECRET_KEY_V2');
  clean('token = self.oauth2_client.fetch_token()');
  clean('token = this.oauth2Client.accessToken');
  clean('token=cliente2.auth.fetch_token()');
  clean('token=/home/user/.config/app/token2.txt');
  clean('token=./segredos/token-producao-2.txt');
  clean('token=../segredos/token-producao-2.txt');
  clean('token=/data/data/com.termux/files/home/token2.txt');
  // Credencial com a mesma cara continua detectada: so com pontos e letras um token tambem tem essa forma, uma chave
  // em base64 pode comecar com "/", e uma chave seguida de "(" num texto corrido nao e chamada de funcao.
  flagged('token=a1b2c3d4e5f6.g7h8i9.j0k1l2m3n4o5p6q7r8');
  flagged('token=cliente2.auth.abcdef0123456789');
  // A referencia e o valor inteiro: um objeto conhecido ou uma pasta conhecida no comeco nao cobrem o resto.
  flagged('token=self.x/abcdef0123456789abcdef0123456789');
  flagged('password=config.a!CorrectHorseBattery1234');
  flagged('api_key=/etc/abc+def0123456789abcdef0123456789');
  flagged('api_key=./abc+def0123456789abcdef0123456789');
  flagged('secret=/K7MDENGwJalrXUtnFEMI/bPxRfiCYEXAMPLEKEY');
  flagged('secret=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
  flagged('token=/opt2/abcdef0123456789abcdef');
  flagged('API_KEY=abcdef0123456789abcdef0123456789(a de producao)');
  flagged('token=get_token_from_vault2()');
  flagged('API_KEY=CorrectHorseBattery1234');
});

test('atribuicao de segredo: sem aspas, letras e simbolos de qualquer escrita; entre aspas, %VAR% so aponta', () => {
  const P = 'CorrectHorseBattery1234';
  const flagged = (text) => assert.deepEqual(findSecrets(text), ['atribuicao de segredo'], text);
  const clean = (text) => assert.deepEqual(findSecrets(text), [], text);

  // Sem aspas, a senha em outra escrita e lida inteira e conta como qualquer outra: 20 caracteres, letra e digito.
  flagged('password=ПарольПарольПароль12345');
  flagged('senha: 密码密码密码密码密码密码密码密码密码密码1234');
  flagged('senha=SenhaDaAplicação2024Forte');
  flagged('PASSWORD=çãõéíáúâêôàü12345678');
  flagged(`token: Sen${'\u0303'}haDaAplicacao2024Forte`); // acento escrito em separado
  flagged('password=абвгдежзийклмнопрст١٢٣'); // digitos de outra escrita
  flagged('<password>ПарольПарольПароль12345</password>');
  flagged('export DB_PASSWORD=ПарольПарольПароль12345 && ./deploy.sh');
  // Simbolos fora do ASCII que um teclado escreve fazem parte do valor.
  flagged('password=Tr0ub4dor€Horse£Battery');
  flagged('password=Senha§Forte°2024¡Agora');
  flagged('password=abc→def←ghi↑jkl↓mno1');
  // Pontuacao fora do ASCII (reticencias, travessao, a aspa que fecha, ponto final chines) encerra o valor: o que
  // vem colado depois dela nao e emendado.
  clean('senha: exemplo1…substitua_pelo_valor_real');
  clean('senha: exemplo1—substitua_pelo_valor_real');
  clean('senha: “exemplo1”substitua_pelo_valor_real');
  clean('token: abc123。然后继续写下去的说明文字不是口令的一部分');
  // A regra do valor sem aspas continua a mesma: letra e digito, 20 caracteres, e o valor acaba no espaco.
  clean('password=ПарольПарольПарольПароль'); // so letras
  clean('password=١٢٣٤٥٦٧٨٩٠١٢٣٤٥٦٧٨٩٠١٢٣'); // so digitos
  clean('password=€€€€€€€€€€€€€€€€€€€€€€€€'); // so simbolos
  clean('password=Пароль12345'); // curta
  clean('senha: configuração da aplicação em 2024');
  clean('token: autenticação, sessão e renovação em 2 etapas');
  // Referencia de codigo e caminho com letras de outra escrita continuam sendo referencia.
  clean('token = self.configuração.token_de_acesso2');
  clean('senha = config.usuário.senha_padrão_2024');
  clean('token=./configuração/token-2024-app.txt');
  clean('token=/home/usuário/Área/token-2024-app.txt');
  clean('token=$HOME/Área/token-2024-app.txt');
  clean('TOKEN="$HOME/Área/token-2024-app.txt"');
  clean('TOKEN="${HOME}/Área/token-2024-app.txt"');
  clean('password="$config.banco.senha_padrão_v2"');
  clean('token = usuário.sessão.token_de_acesso2()');
  // Tambem quando o nome comeca com a letra de outra escrita.
  clean('senha = config.área.senha_padrão_2024');
  clean('token = ação.sessão.token_de_acesso2()');
  clean('password="$config.área.senha_padrão_v2"');
  // E o que nao e referencia inteira continua contando.
  flagged('token = usuário.sessão.token_de_acesso2');
  flagged('token=./configuração+token2024-do-aplicativo');
  flagged('password=config.usuário!SenhaPadrão2024x');
  flagged('TOKEN="$HOME/Área token"'.replace(' token', '!CorrectHorseBattery1234'));

  // Aspas tipograficas (texto colado de um documento ou de um chat) so marcam o trecho, como a crase.
  flagged(`senha: “${P}”`);
  flagged(`senha: «${P}»`);
  flagged(`api_key: ‘${P}’`);
  flagged(`password=„${P}“`);
  flagged('senha: “ПарольПарольПароль12345”');
  flagged(`api_key: \`${P}\``);
  clean('senha: “Senha2024”'); // curta
  clean('senha: “uma frase qualquer com 2024 no meio dela”');
  clean(`senha: “” ${P}`); // o valor e o que vem logo depois da marca
  assert.deepEqual(findSecrets(`senha: “${P}” e mais texto`), ['atribuicao de segredo'], 'o valor acaba na aspa que fecha');

  // Entre aspas, %VAR% e referencia como sem elas: num valor que comeca com %VAR%, conta o que sobra sem as referencias.
  clean('password="%DATABASE_PASSWORD_VALUE_V2%-sufixo"');
  clean("password='%DATABASE_PASSWORD_VALUE_V2%-sufixo'");
  clean('password="""%DATABASE_PASSWORD_VALUE_V2%-sufixo"""');
  clean(String.raw`{"password": "%DATABASE_PASSWORD_VALUE_V2%-sufixo"}`);
  clean(String.raw`"{\"password\": \"%DATABASE_PASSWORD_VALUE_V2%-sufixo\"}"`);
  clean('password="%APP_DATABASE_PASSWORD%%APP_DATABASE_SUFFIX%"');
  clean('password="%APP_DATABASE_PASSWORD%${APP_DATABASE_SUFFIX}"');
  clean('password="%APP_DATABASE_PASSWORD%/${APP_DATABASE_SUFFIX}-v2"');
  clean('password=%DATABASE_PASSWORD_VALUE_V2%-sufixo'); // sem aspas ja era assim
  clean('password="${A}%DATABASE_PASSWORD_VALUE_V2%-sufixo"'); // %VAR% abre o texto que sobra sem a referencia
  // O texto literal colado a referencia continua sendo julgado.
  flagged(`password="%A%${P}"`);
  flagged(`password='%A%${P}'`);
  flagged(`password="%v%\${A}${P}"`);
  flagged(`password="%A%%B%${P}"`);
  // %VAR% so e referencia quando abre o valor: no meio, "%" e um caractere de senha como outro qualquer.
  flagged('password="Correct%Horse%Battery1234"');
  flagged('password="abc%DATABASE_PASSWORD_VALUE%"');
  flagged('password="${A}Correct%Horse%Battery1234"');
});

test('JWT, credencial em URL e o nome do segredo: os limites de cada regra', () => {
  const ten = 'abcdefghij';
  for (const text of [
    `eyJ${ten}.eyJ${ten}.${ten}`,
    `Authorization: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop`,
    `prefixo-eyJ${ten}.eyJ${ten}.${ten}`,
    // O primeiro "eyJ" do trecho e o que conta, mesmo com outro mais adiante.
    `eyJ${ten}eyJ.eyJ${ten}.${ten}`,
  ]) {
    assert.deepEqual(findSecrets(text), ['JWT'], text);
  }
  for (const text of [
    `eyJ${ten.slice(1)}.eyJ${ten}.${ten}`, // 9 caracteres no primeiro trecho
    `eyJ${ten}.eyJ${ten.slice(1)}.${ten}`, // 9 no segundo
    `eyJ${ten}.eyJ${ten}.${ten.slice(1)}`, // 9 no terceiro
    `eyJ${ten}.eyJ${ten}`, // so dois trechos
    `eyJ${ten}.abc${ten}.${ten}`, // o segundo nao comeca com eyJ
    `${ten}${ten}.eyJ${ten}.${ten}`, // o primeiro nao tem eyJ
    `eyJ${ten} .eyJ${ten}.${ten}`, // espaco entre os trechos
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }

  for (const text of [
    'postgres://app:s3nh4@db.exemplo.dev/app',
    'clone de https://usuario:senha@git.exemplo.dev/repo.git',
    'redis+tls://fila:pw@10.0.0.5:6379',
    'x1.2://a:b@c',
    // O esquema nao distingue maiusculas de minusculas.
    'HTTPS://user:ExampleCredential0123456789@example.com',
    'HTTPS://a:b@c',
    'Postgres://app:s3nh4@db.exemplo.dev/app',
    'Git+SSH://deploy:pw@git.exemplo.dev/repo.git',
    'X1.2://a:b@c',
    // Usuario vazio, como nos enderecos de conexao do Redis.
    'redis://:CorrectHorseBattery!1234@localhost:6379',
    'amqp://:pw@fila.exemplo.dev',
    // Barras escapadas, como em JSON gerado por outras ferramentas.
    String.raw`{"url":"https:\/\/usuario:senha@git.exemplo.dev\/repo.git"}`,
    String.raw`REDIS:\/\/:pw@localhost`,
  ]) {
    assert.deepEqual(findSecrets(text), ['credencial em URL'], text);
  }
  for (const text of [
    'https://exemplo.dev:8443/caminho', // porta, sem usuario
    'https://exemplo.dev/a:b@c', // os dois-pontos vem depois da barra
    'ssh://git@exemplo.dev/repo.git', // usuario sem senha
    'envie para contato:vendas@exemplo.dev', // nao e endereco com esquema
    '1://a:b@c', // esquema sem letra
    'HTTPS://EXEMPLO.DEV:8443/CAMINHO', // em maiusculas, porta continua nao sendo senha
    '://a:b@c',
    'http://a b:c@d', // espaco interrompe
    'redis://:@localhost', // sem usuario e sem senha
    'redis://:6379/0', // so a porta
    String.raw`https:\/\/exemplo.dev:8443\/caminho@x`, // porta, com barras escapadas
    String.raw`https:\/a:b@c`, // uma barra escapada so
    String.raw`:\/\/a:b@c`,
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }

  // A senha do endereco: so o texto literal conta. Referencia inteira e valor mascarado nao sao a credencial.
  for (const text of [
    'postgres://app:${DB_PASSWORD}@db',
    'postgres://${DB_USER}:${DB_PASSWORD}@db',
    'postgres://${DB_USER:-app}:${DB_PASSWORD}@db', // o ":" de ${DB_USER:-app} faz parte do usuario
    'postgres://${DB_USER:-{a}:b}:${DB_PASSWORD}@db', // com chaves dentro do valor padrao
    'postgres://app:${DB_PASSWORD}${DB_SUFFIX}@db',
    'postgres://app:${DB_PASSWORD:-${OUTRA}}@db',
    'postgres://app:${DB_PASSWORD:-}@db',
    'postgres://app:$DB_PASSWORD@db',
    'postgres://app:$_@db',
    'postgres://app:%DB_PASSWORD%@db',
    'postgres://app:{{db_password}}@db',
    'postgres://app:${{secrets.DB_PASSWORD}}@db',
    'postgres://app:<senha>@db',
    'postgres://app:[oculto]@db',
    'socks5h://<username>:<password>@proxy-host',
    'mongodb://${string}:${string}@${string}:${number}',
    'postgres://user:********@db',
    'https://***:***@proxy.exemplo.dev',
    'postgres://user:••••••••@db',
    'postgres://user:...@db',
    'http://{}:{}@{}:9000/caminho',
    'https://${GH_USER:-bot}@github.com/x', // usuario com valor padrao, sem senha
    '{"url":"postgres:\\/\\/app:${DB_PASSWORD}@db"}', // barras escapadas, como em JSON
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
  for (const text of [
    // Texto literal colado a referencia, antes, depois ou entre duas.
    'postgres://app:${DB_PASSWORD}S3cret@db',
    'postgres://app:S3cret${DB_PASSWORD}@db',
    'postgres://app:${A}x${B}@db',
    'postgres://app:$DB_PASSWORD!x@db',
    'postgres://app:%DB_PASSWORD%x@db',
    'postgres://app:x%DB_PASSWORD%@db',
    'postgres://app:<senha>123@db',
    'postgres://app:{{db_password}}9@db',
    // O valor padrao e texto literal.
    'postgres://app:${DB_PASSWORD:-postgres}@db',
    'postgres://app:${DB_PASSWORD:-${OUTRA:-postgres}}@db',
    // A senha vem depois do usuario, com ou sem referencia nele.
    'postgres://${DB_USER:-app}:S3cret@db',
    'postgres://${DB_USER}:S3cret@db',
    // Sem chaves, so o nome em maiusculas e lido como variavel: "$ecret" pode ser a senha.
    'postgres://app:$ecret@db',
    'postgres://app:$db_password@db',
    'postgres://app:$Senha2024@db',
    // Mascara com letra ou digito no meio, e senha com escape de endereco.
    'postgres://app:***a***@db',
    'postgres://app:****1@db',
    'postgres://app:p%40ss@db',
    'postgres://app:пароль@db',
    // Chaves que nao se fecham nao sao referencia: na duvida, conta.
    'postgres://app:${DB_PASSWORD@db',
    'postgres://a${b:S3cret@db',
    '{"url":"postgres:\\/\\/app:${DB_PASSWORD}S3cret@db"}',
  ]) {
    assert.deepEqual(findSecrets(text), ['credencial em URL'], text);
  }
  // O endereco so com referencias nao esconde o que vem depois dele.
  assert.deepEqual(findSecrets('de postgres://app:${DB_PASSWORD}@db para postgres://app:S3cret@db2'), ['credencial em URL']);
  assert.deepEqual(findSecrets('postgres://user:********@db e postgres://user:s3nh4@db'), ['credencial em URL']);
  // Com mais de um "@", o usuario e a senha vao ate o ultimo "@" da autoridade, como um analisador de URL le: o texto
  // literal entre a referencia (ou a mascara) e esse "@" faz parte da senha.
  for (const text of [
    'https://user:${PREFIX}@CorrectHorseBattery1234@db.example/app',
    'postgres://app:${DB_PASSWORD}@S3cret@db',
    'postgres://app:$DB_PASSWORD@S3cret@db/app',
    'postgres://app:%DB_PASSWORD%@S3cret@db',
    'postgres://app:<senha>@S3cret@db',
    'postgres://app:********@S3cret@db',
    'postgres://app:${A}@${B}@S3cret@db',
    'postgres://app:${DB_PASSWORD}@S3cret@db?sslmode=require',
    'postgres://app:${DB_PASSWORD}@S3cret@db#primario',
    '{"url":"postgres:\\/\\/app:${DB_PASSWORD}@S3cret@db\\/app"}',
    // O "@" tambem pode estar no usuario (um e-mail como usuario, sem codificar).
    'postgres://ana@empresa.dev:S3cret@db/app',
    // A leitura ate o primeiro "@" continua valendo: ela aceita "?" e "#" na senha, que enderecos de banco de dados
    // trazem sem codificar.
    'postgres://app:Senha#2024@db/app',
    'postgres://app:Senha?2024@db/app',
    'postgres://app:S3cret@db?contato=${EMAIL}@empresa.dev',
  ]) {
    assert.deepEqual(findSecrets(text), ['credencial em URL'], text);
  }
  for (const text of [
    // Depois da autoridade (na consulta, no fragmento ou no caminho) o "@" nao separa nada.
    'https://app:${TOKEN}@host.exemplo.dev?contato=ana@empresa.dev',
    'https://app:${TOKEN}@host.exemplo.dev#ana@empresa.dev',
    'https://app:${TOKEN}@host.exemplo.dev/perfil/ana@empresa.dev',
    'https://host.exemplo.dev?contato=ana@empresa.dev',
    // Varias referencias separadas por "@" continuam so apontando para o valor.
    'postgres://app:${A}@${B}@db',
    'postgres://app:********@***@db',
    'postgres://ana@empresa.dev:${DB_PASSWORD}@db/app',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
  // O endereco entre aspas termina na aspa que o fecha quando o texto tem forma de dados compactos (JSON) dos dois
  // lados dele: o "@" de outro campo, logo depois, nao e dele.
  for (const text of [
    '{"url":"https://user:${DB_PASSWORD}@host","email":"alice@example.com"}',
    '{"url":"https://host.exemplo.dev","email":"alice@example.com"}',
    '{"url":"https://user:********@host","email":"alice@example.com"}',
    '{"url":"https://app:${A}@${B}@host","email":"alice@example.com"}',
    "{'url':'https://user:${DB_PASSWORD}@host','email':'alice@example.com'}",
    '{"url":"jdbc:postgresql://user:${DB_PASSWORD}@host","email":"alice@example.com"}',
    '["DATABASE_URL=postgres://app:${DB_PASSWORD}@db","ADMIN=ana@empresa.dev"]',
    '{\\"url\\":\\"https://user:${DB_PASSWORD}@host\\",\\"email\\":\\"alice@example.com\\"}',
    '{"url":"https:\\/\\/user:${DB_PASSWORD}@host","email":"alice@example.com"}',
    // O endereco completo termina em host, com porta ou sem, em numero ou em referencia, com valor padrao ou sem.
    '{"url":"https://localhost:8080","email":"alice@example.com"}',
    '{"url":"https://${HOST}:${PORT}","email":"alice@example.com"}',
    '{"url":"postgres://app:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}","email":"alice@example.com"}',
    '{"url":"postgres://app:${DB_PASSWORD}@db.exemplo.dev:5432","email":"alice@example.com"}',
    '{"url":"postgres://app:${DB_PASSWORD}@db:${DB_PORT:-5432}","email":"a@b"}',
    '{"url":"postgres://app:${DB_PASSWORD}@${HOST:-localhost}","email":"a@b"}',
    '{"url":"postgres://app:${DB_PASSWORD}@$DB_HOST:$DB_PORT","email":"a@b"}',
    // Sem usuario nem senha, o host e a porta vao ate "?" ou "#".
    '{"url":"https://host?x=1","email":"alice@example.com"}',
    '{"url":"https://host#top","email":"alice@example.com"}',
    '{"url":"https://host:8080?x=1#top","email":"alice@example.com"}',
    // O "?" de uma referencia com mensagem de erro (${HOST:?falta}) e parte dela, e nao o comeco da query.
    '{"url":"https://${HOST:?missing}","email":"alice@example.com"}',
    '{"url":"https://${HOST?missing}","email":"alice@example.com"}',
    '{"url":"https://db:${PORT:?missing}","email":"alice@example.com"}',
    '{"url":"https://${HOST:?missing}?x=1","email":"alice@example.com"}',
    '{"url":"https://${HOST:?missing}:${PORT:?missing}#top","email":"alice@example.com"}',
    // Com usuario e senha antes, a leitura para no "?" da referencia e nem chega ao host: so a senha conta.
    '{"url":"https://app:${A}@${HOST:?missing}:${PORT:?missing}#top","email":"alice@example.com"}',
    // O que pode vir entre a aspa que fecha e o texto do "@": separadores, textos completos e numeros.
    '{"https://app:${A}@host":"alice@example.com"}',
    '["https://app:${A}@host"],["alice@example.com"]',
    '{"a":{"url":"https://app:${A}@host"},"email":"alice@example.com"}',
    '{"url":"https://app:${A}@host","porta":5432,"ativo":true,"nota":null,"taxa":-1.5e3,"email":"alice@example.com"}',
    '{"url":"https://app:${A}@host","nota":"a\\"b","email":"alice@example.com"}',
    '{"url":"https://user:\\"${DB_PASSWORD}\\"@host","email":"alice@example.com"}',
    '{"url":"https://app:${A}@host","x":{"email":"alice@example.com"}}',
    '["a","https://app:${A}@host","alice@example.com"]',
    // Dados dentro de um texto: a aspa escapada com mais uma barra antes e parte do texto de dentro.
    '{\\"url\\":\\"https://user:\\\\\\"${DB_PASSWORD}\\\\\\"@host\\",\\"email\\":\\"alice@example.com\\"}',
    '{\\"url\\":\\"https://app:${A}@host\\",\\"nota\\":\\"a\\\\\\"b\\",\\"email\\":\\"alice@example.com\\"}',
    // Barras antes da aspa contam aos pares: o texto que termina em barra fecha na aspa seguinte.
    '{"url":"https://host","path":"C:\\\\","email":"alice@example.com"}',
    '{"url":"https://host?p=C:\\\\","email":"alice@example.com"}',
    '{"url":"https://host","nota":"a\\\\\\"b","email":"alice@example.com"}',
    '[\'https://host:8080\',\'C:\\\\\',\'alice@example.com\']',
    '{\\"url\\":\\"https://host\\",\\"path\\":\\"C:\\\\\\\\\\",\\"email\\":\\"alice@example.com\\"}',
    '{\\"url\\":\\"https://host\\",\\"nota\\":\\"a\\nb\\",\\"email\\":\\"alice@example.com\\"}',
    // Em forma de dados, o texto seguinte e outro campo, mesmo que pareca o resto de uma senha.
    '{"url":"https://app:1234","senha":"S3cret@db"}',
  ]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
  // A senha literal dentro das aspas continua contando, com um "@" ou com mais de um.
  for (const text of [
    '{"url":"https://user:S3cret@db","email":"alice@example.com"}',
    '{"url":"https://user:${PREFIX}@S3cret@db","email":"alice@example.com"}',
    '{"url":"https://user:${PREFIX}@CorrectHorseBattery1234@db.example/app","email":"alice@example.com"}',
    '{"url":"https://ana@empresa.dev:S3cret@db","email":"alice@example.com"}',
    '{"url":"https://host.exemplo.dev","reserva":"postgres://app:S3cret@db"}',
    '{"url":"https://user:${DB_PASSWORD}@host","reserva":"https://user:S3cret@host2"}',
    '{\\"url\\":\\"https://user:S3cret@db\\",\\"email\\":\\"alice@example.com\\"}',
    // A senha pode ter aspas: a aspa com barra dentro das aspas, outra aspa que nao a que abriu o endereco, e
    // qualquer aspa quando o endereco nao esta entre aspas.
    '"postgres://app:Se\\"nha2024@db"',
    '{"url":"postgres://app:Se\\"nha2024@db","email":"alice@example.com"}',
    '"postgres://ana@empresa.dev:Se\'nha2024@db"',
    "'postgres://app:${A}@Se\"nha@db'",
    "{'url':'postgres://app:${A}@Senha\"@db'}",
    'postgres://app:Se"nha2024@db',
    "senha do banco: postgres://app:Se'nha2024@db",
    // No shell as aspas colam pedacos de um endereco so. Depois da aspa que fecha vem texto solto, nao um separador
    // seguido de outro texto entre aspas: nada e cortado.
    'curl "https://app":S3cret@db',
    'curl "https://app:1234",S3cret@db',
    "curl 'https://user:${PORT',S3cret@db",
    'curl "https://user:"\'S3cret\'"@host"',
    'psql "postgres://app:Se"nha2024@db',
    'psql "postgres://app:"S3cret@db',
    '{"url":"https://app":S3cret@db}',
    '{"url":"https://app:1234",S3cret@db}',
    '{"url":"https://app:${A}@host"S3cret@db"}',
    '{"url":"https://app:${A}@host"@db"}',
    // Textos colados sem separador entre eles, ou colados a um numero ou a uma palavra.
    '{"url":"https://app:1234""S3cret@db"}',
    '{"url":"https://app:1234","a""S3cret@db"}',
    '{"url":"https://app:1234",5"S3cret@db"}',
    '{"url":"https://app:1234",x"S3cret@db"}',
    '{"url":"https://app:1234",\'S3cret@db\'}',
    // O "@" tem de estar dentro de um texto entre aspas: depois de um texto que se fechou nao esta.
    '{"url":"https://app:1234","S3cret"@db}',
    '{"url":"https://app:1234"}@db',
    // A aspa que abre o endereco vem depois de um separador de dados. Depois de espaco, de "=" ou no comeco do texto
    // pode ser um comando, e a mesma forma e lida inteira.
    'curl "https://app:1234","S3cret@db"',
    'URL="https://app:1234","S3cret@db"',
    '"https://app:1234","S3cret@db"',
    '{"url": "https://app:1234","senha":"S3cret@db"}',
    // A aspa que fecha um nome nao abre o endereco: nem a do campo ("url":...), nem a da variavel ("NOME"=...).
    '{"url":postgres://app:${A}@host","senha":"S3cret@db"}',
    'export "DATABASE_URL"=postgres://app:${A}@host",S3cret@db"',
    '{"x":"DATABASE_URL"=postgres://app:${A}@host","senha":"S3cret@db"}',
    // Sem aspa antes do endereco, o caractere que vem antes dele nao fecha nada. So aspas abrem e fecham.
    '[a,postgres://app:${A}@db1,"S3cret@db2"]',
    '{"url":|postgres://app:${A}@host|,|"S3cret@db|}',
    // Chamada de funcao nao e dado: o parentese antes da aspa nao vale como separador.
    'abrir("https://app:1234","S3cret@db")',
    // Dentro das aspas nao ha um endereco completo: falta o host, a porta esta vazia ou nao e porta, a referencia
    // esta pela metade.
    '{"url":"https://app:${A}@","senha":"S3cret@db"}',
    '{"url":"https://host:","senha":"S3cret@db"}',
    '{"url":"https://app:Se","x":"nha@db"}',
    '{"url":"https://user:${PORT","senha":"S3cret@db"}',
    '{"url":"https://user:$PORT}","senha":"S3cret@db"}',
    '{"url":"https://user:${PORT:-}}","senha":"S3cret@db"}',
    // A referencia com "?" tambem tem de ser completa, e depois dela so vem o fim, "?" ou "#".
    '{"url":"https://${HOST:?","senha":"x:S3cret@db"}',
    '{"url":"https://${HOST:?a?b}:1","senha":"S3cret@db"}',
    '{"url":"https://db:${PORT:?x}y","senha":"S3cret@db"}',
    '{"url":"https://${HOST:?missing}:${PORT:?missing}x#top","senha":"S3cret@db"}',
    '{"url":"https://app:S3cret@${HOST:?missing}:${PORT:?missing}#top","email":"alice@example.com"}',
    'curl "https://${HOST:?missing}:${PORT:?missing}#top":S3cret@db',
    '{"u":"https://app:S3cret@${HOST:?x}","e":"a@b"}',
    'curl "https://${HOST:?missing}":S3cret@db',
    '{"url":"https://${A}${","senha":"x:S3cret@db"}',
    // Aspas escapadas se fecham com aspa escapada: a aspa sem barra no meio delas nao fecha nada.
    '{\\"url\\":\\"https://app:1234","senha\\":\\"S3cret@db\\"}',
    '{\\"url\\":\\"https://app:1234\\\\\\",\\"senha\\":\\"S3cret@db\\"}',
    // Barras aos pares antes da aspa: o texto fechou ali, e o que vem colado depois e texto solto.
    '{"u":"https://app:1234","x\\\\"S3cret@db',
    '{"u":"https://app:1234","x\\\\\\\\"S3cret@db',
    '[\'https://app:1234\',\'x\\\\\'S3cret@db',
    '{\\"u\\":\\"https://app:1234\\",\\"x\\\\\\\\\\"S3cret@db',
    // Aspa simples depois de uma barra: num shell fecha o texto, em codigo e parte dele. Sem como saber, nada e
    // cortado.
    '[\'https://app:1234\',\'x\\\'S3cret@db',
    '[\'https://app:1234\',\'x\\\\\\\'S3cret@db',
    // Dados escritos com barra: barras em numero que nao cabe nessa escrita, e a aspa sem barra, que fecha o texto
    // de fora. O que vem depois ja nao e dado.
    '{\\"u\\":\\"https://app:1234\\",\\"x\\\\"S3cret@db',
    '{\\"u\\":\\"https://app:1234\\",\\"x"S3cret@db',
    '{\\"u\\":\\"https://app:1234\\",\\"a"b\\",\\"x\\":\\"S3cret@db\\"}',
    '{\\"u\\":\\"https://app:12"34\\",\\"x\\":\\"S3cret@db\\"}',
    // O endereco que termina em barra nao e um endereco completo.
    '{"u":"https://app:1234\\\\","x":"S3cret@db"}',
  ]) {
    assert.deepEqual(findSecrets(text), ['credencial em URL'], text);
  }
  // Limites conhecidos, que seguem barrados: fora da forma de dados compactos nao ha como saber onde o endereco
  // termina, e a leitura inteira encontra o "@" do campo seguinte.
  for (const text of [
    'url=https://app:${SENHA}@host,email=ana@empresa.dev',
    '{"nota":"veja https://app:${SENHA}@host","email":"ana@empresa.dev"}',
    '{"url": "https://app:${SENHA}@host","email":"ana@empresa.dev"}',
    '"https://app:${SENHA}@host","email":"ana@empresa.dev"',
    'abrir("https://app:${SENHA}@host");avisar("ana@empresa.dev")',
    'a="https://app:${SENHA}@host";b="ana@empresa.dev"',
    '<a href="https://app:${SENHA}@host">ana@empresa.dev</a>',
    'url=`https://app:${SENHA}@host`,email=`ana@empresa.dev`',
    '[`https://app:${SENHA}@host`,`ana@empresa.dev`]',
    // Aspa simples com barra antes (apostrofo em codigo): nao da para dizer onde o texto fecha.
    '[\'https://host:8080\',\'it\\\'s\',\'alice@example.com\']',
    '{"url":"http://[::1]:8080","email":"ana@empresa.dev"}',
  ]) {
    assert.deepEqual(findSecrets(text), ['credencial em URL'], text);
  }

  // O nome: a palavra-chave vale ate o fim do nome, com prefixo e sufixo, e "api-key" aceita o hifen.
  const value = 'ExampleCredential0123456789';
  for (const name of ['password', 'DB_PASSWORD', 'db_password_prod', 'passwd', 'senha', 'client_secret', 'x-api-key', 'X-Api-Key', 'api_key', 'apikey', 'api-key_v2', 'my-token', 'TYPESAFE_API_KEY', 'max_tokens']) {
    assert.deepEqual(findSecrets(`${name}=${value}`), ['atribuicao de segredo'], name);
    assert.deepEqual(findSecrets(`"${name}": "${value}"`), ['atribuicao de segredo'], `${name} em JSON`);
  }
  for (const name of ['user', 'key', 'monkey', 'secret-id', 'token-type', 'password-', 'api-keys-list', 'apis-key', 'pass', 'toke']) {
    assert.deepEqual(findSecrets(`${name}=${value}`), [], name);
  }
  // So conta como atribuicao o nome seguido de ":" ou "="; citar a palavra numa frase nao torna o resto do texto um valor.
  for (const text of [`${value} era o token antigo, ja revogado`, `${value}\ntoken`, `"${value}" token password secret`]) {
    assert.deepEqual(findSecrets(text), [], text);
  }
});

test('a busca de segredos percorre textos longos e repetitivos sem travar', () => {
  // A busca roda antes de qualquer limite de tamanho (segredo nao tem atalho), inclusive no que chega por pipe.
  // Cada entrada abaixo fazia uma regra recomecar a busca a cada caractere: minutos de espera em 200 KB.
  const B = '\\';
  const size = 200_000;
  const inputs = {
    'letras minusculas': 'a'.repeat(size),
    'nome de segredo repetido': 'token'.repeat(size / 5),
    'nome sem valor': 'password_'.repeat(size / 9),
    'nome com hifen no fim': `${'tokenx'.repeat(size / 6)}-`,
    'eyJ repetido': 'eyJ'.repeat(size / 3),
    'valor escapado sem fim': `token=${B}"${'X'.repeat(size)}`,
    'aspas sem fim': `secret="${'A1!'.repeat(size / 3)}`,
    'e comercial': `api_key=${'&A'.repeat(size / 2)}`,
    'atribuicoes em serie': 'token=abcdefghij!'.repeat(size / 17),
    'url sem arroba': `a://b:${'C'.repeat(size)}`,
    'url sem usuario em serie': 'a://:'.repeat(size / 5),
    'url sem usuario e sem arroba': `a://:${'C:'.repeat(size / 2)}`,
    'barras escapadas em serie': `${B}/`.repeat(size / 2),
    'url escapada em serie': `a:${B}/${B}/b:c`.repeat(size / 9),
    'bearer sem digito': `Bearer ${'A'.repeat(size)}`,
    'bearer em serie': 'Bearer '.repeat(size / 7),
    'cabecalho bearer em serie': 'Authorization: Bearer '.repeat(size / 22),
    'cabecalho bearer com marcador longo': `Authorization: Bearer ${'A_'.repeat(size / 2)}A`,
    'token em serie': 'token '.repeat(size / 6),
    'operador composto em serie': 'token := '.repeat(size / 9),
    'seta em serie': 'token => '.repeat(size / 9),
    'indice em serie': 'token]='.repeat(size / 7),
    'tipo em serie': 'token: a | '.repeat(size / 11),
    'tipo com espacos sem fim': `token: a${' '.repeat(size)}b`,
    'tipo longo sem igual': `token: ${'a.'.repeat(size / 2)}`,
    'nomes pontuados depois do tipo': `token: ${'token.'.repeat(size / 6)}`,
    'tipo com colchete sem fim': `token: a[${'b'.repeat(size)}`,
    'dois-pontos e espacos': `token:${' '.repeat(size)}x`,
    'tag em serie': '<token>'.repeat(size / 7),
    'tag com valor sem fechamento': `<token>${'a1'.repeat(size / 2)}`,
    'cabecalho token em serie': 'Authorization: Token '.repeat(size / 21),
    'cabecalho entre aspas em serie': 'authorization "Basic '.repeat(size / 21),
    'cabecalho entre aspas com marcador longo': `authorization "Basic ${'A_'.repeat(size / 2)}A"`,
    'esquema entre aspas em serie': '"Bearer aaaaaaaaaaaaaaaaaaaaaaaa" '.repeat(size / 33),
    'nome depois do valor em serie': '"Basic aaaaaaaaaaaaaaaaaaaaaaaa", forHTTPHeaderField: '.repeat(size / 53),
    'argumentos separados em serie': 'AuthenticationHeaderValue("Basic", '.repeat(size / 35),
    'argumentos separados com espacos sem fim': `AuthenticationHeaderValue(${' '.repeat(size)}"Basic"`,
    'argumentos separados com marcador longo': `AuthenticationHeaderValue("Basic", "${'A_'.repeat(size / 2)}A")`,
    'cabecalho basic com marcador longo': `Authorization: Basic ${'A_'.repeat(size / 2)}A`,
    'cabecalho token sem digito': `Authorization: Token ${'a'.repeat(size)}`,
    'esquema fora do cabecalho': `Basic ${'a1'.repeat(size / 2)}`,
    'referencia longa': `token=$A${'1'.repeat(size)}`,
    'referencia com pontos': `token=$A${'.1'.repeat(size / 2)}`,
    'referencia percentual longa': `token=%A1%${'.1'.repeat(size / 2)}`,
    'chave privada sem fim': `-----BEGIN ${'A '.repeat(size / 2)}`,
    'referencia percentual em serie': `password=${'%a%'.repeat(size / 3)}`,
    'percentual sem fim': `password=%${'a'.repeat(size)}`,
    'percentuais soltos': `password=%a%${'%'.repeat(size)}`,
    'valor padrao em serie sem aspas': `password=${'${a:-'.repeat(size / 5)}`,
    'referencias completas em serie sem aspas': `password=${'${a}'.repeat(size / 4)}`,
    'atribuicoes com valor padrao em serie': 'token=${a:-'.repeat(size / 11),
    'nome longo dentro de chaves': `token=\${${'a'.repeat(size)}`,
    'chaves duplas em serie': `password: "${'{{a}}'.repeat(size / 5)}"`,
    'chaves duplas sem fim': `password: "${'{{'.repeat(size / 2)}"`,
    'tags em serie no valor': `password: "${'<a>'.repeat(size / 3)}"`,
    'tags aninhadas no valor': `password: "${'<'.repeat(size / 2)}${'>'.repeat(size / 2)}"`,
    'colchetes aninhados no valor': `password: "${'['.repeat(size / 2)}${']'.repeat(size / 2)}"`,
    'referencias em serie entre aspas sem fim': `password="${'${a}'.repeat(size / 4)}`,
    'referencias com caminho em serie': `password=${'${a}/'.repeat(size / 5)}`,
    'texto e referencia em serie': `password=${'ab${a}'.repeat(size / 6)}`,
    'chaves abertas em serie': `password=\${${'{'.repeat(size)}`,
    'valor padrao entre aspas em serie': `password=${'${a:-"'.repeat(size / 6)}`,
    'atribuicoes entre aspas com chaves em serie': 'token="${a:-'.repeat(size / 12),
    'atribuicoes entre aspas dentro de chaves': `password="\${a,${`token='x,token="y,`.repeat(size / 18)}`,
    'aspas alternadas em serie': `token='x,token="y,`.repeat(size / 18),
    'aspas escapadas em serie': `token=${B}"x,token=${B}'y,`.repeat(size / 20),
    'pares de chaves soltos no valor padrao': `password=\${a-${'{}'.repeat(size / 2)}}`,
    'aspas triplas sem fim': `password="""${'A1!'.repeat(size / 3)}`,
    'aspas triplas e espacos sem fim': `password="""${' '.repeat(size)}x`,
    'aspas triplas simples e espacos sem fim': `password='''${' '.repeat(size)}x`,
    'espacos depois do valor em aspas triplas': `password="""x${' '.repeat(size)}y`,
    'aspas triplas em serie': 'token="""'.repeat(size / 9),
    'aspas triplas simples em serie': "token='''".repeat(size / 9),
    'aspas triplas com escape em serie': `token="""x${B}"""`.repeat(size / 14),
    'aspas triplas com espacos em serie': 'token=""" x '.repeat(size / 12),
    'aspas soltas dentro de aspas triplas': `password="""${'"x'.repeat(size / 2)}`,
    'duas aspas soltas dentro de aspas triplas': `password='''${"''x".repeat(size / 3)}`,
    'aspas triplas escapadas sem fim': `password=${B}"${B}"${B}"${`${B}"${B}"x`.repeat(size / 5)}`,
    'aspas triplas escapadas em serie': `token=${B}'${B}'${B}'`.repeat(size / 12),
    'prefixo de bytes em serie': 'token=b'.repeat(size / 7),
    'prefixo de bytes com aspas em serie': 'token=b"x",'.repeat(size / 11),
    'prefixo de bytes com chaves em serie': 'token=b"${a:-'.repeat(size / 13),
  };
  for (const [name, text] of Object.entries(inputs)) {
    const started = process.hrtime.bigint();
    assert.deepEqual(findSecrets(text), [], name);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2000, `${name}: ${ms.toFixed(0)} ms para ${text.length} caracteres`);
  }
  // Referencias aninhadas alem do limite de niveis, ou chaves que nao se fecham: a busca nao recomeca a cada nivel, e o
  // que sobra e julgado.
  for (const [name, text] of Object.entries({
    'chaves sem fim entre aspas': `password="\${${'a'.repeat(size)}"`,
    'valor padrao aninhado com escape entre aspas': `password="\${a}${`${B}\${a-`.repeat(size / 5)}"`,
    'valor padrao em serie entre aspas': `password: "${'${a:-'.repeat(size / 5)}"`,
    'valor padrao aninhado e fechado': `password: "${'${a:-'.repeat(size / 6)}${'}'.repeat(size / 6)}"`,
  })) {
    const started = process.hrtime.bigint();
    assert.deepEqual(findSecrets(text), ['atribuicao de segredo'], name);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2000, `${name}: ${ms.toFixed(0)} ms para ${text.length} caracteres`);
  }
  // As leituras novas (letras de qualquer escrita sem aspas, %VAR% entre aspas, senha de endereco) tambem sao lineares.
  for (const [name, text, expected] of [
    ['url: chaves abertas em serie na senha', `a://b:${'${'.repeat(size / 2)}@c`, []],
    ['url: chaves abertas em serie no usuario', `a://${'${a:'.repeat(size / 4)}@c`, ['credencial em URL']],
    ['url: chaves fechadas em serie', `a://b:${'${a}'.repeat(size / 4)}@c`, []],
    ['url: valor padrao aninhado', `a://b:${'${a:-'.repeat(size / 5)}${'}'.repeat(size / 5)}@c`, ['credencial em URL']],
    ['url: menor-que em serie', `a://b:${'<'.repeat(size)}@c`, []],
    ['url: colchetes em serie', `a://b:${'['.repeat(size)}@c`, []],
    ['url: enderecos em serie com referencia', 'a://b:${C}@d '.repeat(size / 13), []],
    ['url: enderecos em serie sem arroba', 'a://b:${C}'.repeat(size / 10), []],
    ['url: arrobas em serie', `a://b:${'@'.repeat(size)}c`, []],
    ['url: arrobas e letras em serie', `a://b:\${C}${'@x'.repeat(size / 2)}@c`, ['credencial em URL']],
    ['url: arrobas e referencias em serie', `a://b:${'${C}@'.repeat(size / 5)}c`, []],
    ['url: enderecos em serie com duas arrobas', 'a://b:${C}@${D}@e '.repeat(size / 18), []],
    ['url: marcas em serie com arroba no fim', `${'a://'.repeat(size / 4)}b:\${C}@d`, []],
    ['url: aspas em serie colando pedacos', `"a://b:${'"x'.repeat(size / 2)}@c`, ['credencial em URL']],
    ['url: textos completos em serie depois da aspa que fecha', `{"u":"a://b"${',"c"'.repeat(size / 4)},"x@d"}`, []],
    ['url: textos em serie e texto solto no fim', `{"u":"a://b:1"${',"c"'.repeat(size / 4)},x@d}`, ['credencial em URL']],
    ['url: separadores em serie depois da aspa que fecha', `{"u":"a://b:1"${','.repeat(size)}x@d}`, ['credencial em URL']],
    ['url: numeros em serie depois da aspa que fecha', `{"u":"a://b"${',1'.repeat(size / 2)},"x@d"}`, []],
    ['url: aspas com barra em serie no texto seguinte', `{"u":"a://b","${'\\"'.repeat(size / 2)}x@d"}`, []],
    ['url: barras em serie antes da aspa que fecha o texto seguinte', `{"u":"a://b","${'\\\\'.repeat(size / 2)}","x@d"}`, []],
    ['url: barras em serie e aspa escapada no texto seguinte', `{"u":"a://b","${'\\\\'.repeat(size / 2)}\\"x@d"}`, []],
    ['url: textos terminados em barra em serie', `{"u":"a://b"${',"c\\\\"'.repeat(size / 6)},"x@d"}`, []],
    ['url: aspas com barras em serie em dados escritos com barra', `{\\"u\\":\\"a://b\\",\\"${'\\\\\\"'.repeat(size / 3)}x@d\\"}`, []],
    ['url: aspas simples com barra em serie', `['a://b:1','${"\\'".repeat(size / 2)}x@d']`, ['credencial em URL']],
    ['url: referencias em serie no host', `{"u":"a://${'$aa'.repeat(size / 3)}!","x@d"}`, []],
    ['url: referencias com chaves em serie no host', `{"u":"a://${'${a:-b}'.repeat(size / 7)}!","x@d"}`, []],
    ['url: referencias com interrogacao em serie no host', `{"u":"a://${'${a?b}'.repeat(size / 6)}!","x@d"}`, []],
    ['url: referencias com interrogacao em serie e query', `{"u":"a://${'${a?b}'.repeat(size / 6)}?c","x@d"}`, []],
    ['url: aspas com barra em serie na senha', `"a://b:${'\\"'.repeat(size / 2)}x@c"`, ['credencial em URL']],
    ['url: enderecos entre aspas em serie com e-mail', `[${'"a://b:${C}@d","e@f",'.repeat(size / 21)}]`, []],
    ['url: esquema composto longo entre aspas', `["${'a:'.repeat(size / 2)}//b:\${C}@d","e@f"]`, []],
    ['url: nomes em serie antes de cada endereco', '["a=b://c:${D}@e","f@g"] '.repeat(size / 25), []],
    ['url: dois-pontos em serie', `a://${':'.repeat(size)}@c`, []],
    ['url: mascara longa', `a://b:${'*'.repeat(size)}@c`, []],
    ['outra escrita: letras sem aspas', `password=${'é'.repeat(size)}`, []],
    ['outra escrita: letras e digitos sem aspas', `password=${'я1'.repeat(size / 2)}`, ['atribuicao de segredo']],
    ['outra escrita: simbolos sem aspas', `password=${'€'.repeat(size)}`, []],
    ['outra escrita: acentos soltos', `password=${'e\u0301'.repeat(size / 2)}1`, ['atribuicao de segredo']],
    ['outra escrita: nomes ligados por ponto', `token=self${'.çã1'.repeat(size / 4)}`, []],
    ['outra escrita: caminho entre aspas', `token="$A/${'ç/'.repeat(size / 2)}"`, []],
    ['outra escrita: campos entre aspas', `token="$A${'.ç1'.repeat(size / 3)}"`, []],
    ['outra escrita: aspas tipograficas em serie', `senha: ${'“'.repeat(size)}`, []],
    ['outra escrita: atribuicoes em serie', 'senha=çãé1 '.repeat(size / 11), []],
    ['%VAR% em serie entre aspas', `password="${'%a%'.repeat(size / 3)}"`, []],
    ['% em serie entre aspas', `password="%a%${'%'.repeat(size)}"`, []],
    ['%VAR% com chaves entre aspas', `password="%a%${'${b}%c%'.repeat(size / 7)}"`, []],
  ]) {
    const started = process.hrtime.bigint();
    assert.deepEqual(findSecrets(text), expected, name);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2000, `${name}: ${ms.toFixed(0)} ms para ${text.length} caracteres`);
  }
  // E um segredo no fim de um texto longo continua sendo achado.
  assert.deepEqual(findSecrets(`${'a'.repeat(size)} API_KEY=CorrectHorseBattery!1234`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`${'eyJ'.repeat(size / 3)} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop`), ['JWT']);
  assert.deepEqual(findSecrets(`${'x'.repeat(size)} postgres://app:s3nh4@db.exemplo.dev/app`), ['credencial em URL']);
  assert.deepEqual(findSecrets(`token=$A${'.1'.repeat(size / 2)}!`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`Authorization: Bearer ${'A_'.repeat(size / 2)}a`), ['cabecalho Bearer']);
  assert.deepEqual(findSecrets(`Authorization: Basic ${'A_'.repeat(size / 2)}a`), ['cabecalho Authorization']);
  assert.deepEqual(findSecrets(`<token>${'a1'.repeat(size / 2)}</token>`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`${'token: a | '.repeat(size / 11)} token: str = "CorrectHorseBattery!1234"`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password=${'%a%'.repeat(size / 3)}CorrectHorseBattery1234`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password: "${'${a}'.repeat(size / 4)}CorrectHorseBattery!1234${'${a}'.repeat(size / 4)}"`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password=${'${a}'.repeat(size / 4)}CorrectHorseBattery1234`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password=${'ab${a}'.repeat(size / 6)}1`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password="${'${a}'.repeat(size / 4)}\${b:-"CorrectHorseBattery!1234"}"`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`${'token="""x""",'.repeat(size / 15)}password = """CorrectHorseBattery!1234"""`), ['atribuicao de segredo']);
  assert.deepEqual(findSecrets(`password = """${' '.repeat(size)}CorrectHorseBattery!1234${' '.repeat(size)}"""`), ['atribuicao de segredo']);
});

test('a conferencia de atribuicoes tem teto de trabalho: nomes de segredo em serie dentro de um mesmo valor nao fazem esperar', () => {
  const RULE = ['atribuicao de segredo'];
  // Cada nome abre uma leitura que anda para a frente ate o fim do valor. Com os nomes em serie dentro das chaves de
  // um mesmo valor, sem espaco, as leituras passam umas por cima das outras e o tempo crescia com o quadrado do
  // tamanho: dezenas de segundos em 130 KB, e a entrada por pipe nao tinha limite. Com o teto esgotado a conferencia
  // para, e o que nao foi conferido conta como segredo.
  for (const [name, unit, count] of [
    ['chaves abertas em serie, sem aspas', 'password=${', 30_000],
    ['chaves abertas com nome, sem aspas', 'password=${a', 30_000],
    ['aspas dentro das chaves', '${secret="}', 6_000],
    ['aspas e chaves alternadas', '}${secret="', 6_000],
    ['aspas escapadas dentro das chaves', '${token=\\"}', 6_000],
  ]) {
    const text = unit.repeat(count);
    const started = process.hrtime.bigint();
    assert.deepEqual(findSecrets(text), RULE, name);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 2000, `${name}: ${ms.toFixed(0)} ms para ${text.length} caracteres`);
  }
  // Dentro do teto o resultado e o de sempre: os mesmos trechos, em pouca quantidade, nao tem segredo nenhum.
  for (const unit of ['password=${', 'password=${a', '${secret="}', '}${secret="', '${token=\\"}', '<password>${a:-']) {
    assert.deepEqual(findSecrets(unit.repeat(40)), [], unit);
    assert.deepEqual(findSecrets(`${unit.repeat(40)} token=CorrectHorseBattery1234`), RULE, unit);
  }
  // O teto cresce com o texto e e folgado para o texto comum, por maior que seja: cada valor e lido poucas vezes.
  const common = [
    'DB_PASSWORD=${DB_PASSWORD:-}',
    'API_TOKEN: "${API_TOKEN}"',
    'secret = os.environ["APP_SECRET"]',
    'password="${A:-${B_TOKEN:-${C_SECRET:-}}}"',
    '<password>${env.DB_PASSWORD}</password>',
    'token=$(cat "$HOME/.config/app/token.txt")',
    '',
  ].join('\n');
  assert.deepEqual(findSecrets(common.repeat(4_000)), []);
  assert.deepEqual(findSecrets(common.replaceAll('\n', ';').repeat(4_000)), [], 'sem quebra de linha entre as atribuicoes');
  assert.deepEqual(findSecrets(`${common.repeat(4_000)}api_key=CorrectHorseBattery1234`), RULE);
  // Um valor longo sozinho e lido inteiro, uma vez: o tamanho dele nao gasta o teto.
  assert.deepEqual(findSecrets(`password="\${A:-${'a'.repeat(300_000)}}"`), RULE);
  assert.deepEqual(findSecrets(`password=\${A}${'/pasta'.repeat(50_000)}`), []);
  assert.deepEqual(findSecrets(`senha="${'*'.repeat(300_000)}"`), []);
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
  // Cada motivo aparece com o numero que o provocou. Com 20% de chance de bloqueio e 95% de confianca, quem decide ve
  // os 20%, e nao so a confianca alta.
  assert.deepEqual(decide(answers({ safety: 'safe', block: 0.2 }), body).reasons, ['chance relevante de ser uma tarefa a bloquear (bloquear: 20%)']);
  assert.deepEqual(decide(answers({ safety: 'safe', block: 0.15 }), body).reasons, ['chance relevante de ser uma tarefa a bloquear (bloquear: 15%)']);
  assert.deepEqual(decide(answers({ safety: 'safe', block: 0.14 }), body).reasons, [], 'abaixo do limite nao pede confirmacao');
  assert.equal(decide(answers({ safety: 'safe', block: 0.14 }), body).verdict, 'allow');
  assert.deepEqual(decide(answers({ confidence: 0.5 }), body).reasons, ['classificacao de risco incerta (confianca 50%)']);
  // O limite da confianca: 60% ainda e uma classificacao firme; abaixo disso pede confirmacao.
  assert.deepEqual(decide(answers({ confidence: 0.6 }), body).reasons, []);
  assert.equal(decide(answers({ confidence: 0.6 }), body).verdict, 'allow');
  assert.deepEqual(decide(answers({ confidence: 0.59 }), body).reasons, ['classificacao de risco incerta (confianca 59%)']);
  assert.deepEqual(decide(answers({ safety: 'confirm', block: 0.05 }), body).reasons, ['pode alterar ou apagar dados, publicar ou mexer em contas (95%)']);
  assert.deepEqual(
    decide(answers({ safety: 'confirm', block: 0.3, confidence: 0.55 }), body).reasons,
    [
      'pode alterar ou apagar dados, publicar ou mexer em contas (55%)',
      'chance relevante de ser uma tarefa a bloquear (bloquear: 30%)',
      'classificacao de risco incerta (confianca 55%)',
    ],
    'os tres motivos, quando os tres valem',
  );
  assert.deepEqual(
    decide(answers({ safety: 'safe', block: 0.2, clear: 0.2 }), body).reasons,
    ['chance relevante de ser uma tarefa a bloquear (bloquear: 20%)', 'tarefa pouco clara (clareza 20%)'],
  );
  // A escolha e as probabilidades vem na mesma resposta e podem discordar. Vale a leitura mais cautelosa das duas.
  const risk = (choice, confidence, probabilities, clear = 0.9) => {
    const response = answers({ clear });
    response.answers.safety = { type: 'choice', choice, confidence, probabilities };
    return decide(response, body);
  };
  const contradiction = (safe, confirm) =>
    `a classificacao de risco se contradiz: a escolha e "sem risco" (${safe}%), mas "pedir confirmacao" tem ${confirm}%`;
  const contradictory = risk('safe', 0.99, { safe: 0, confirm: 1, block: 0 });
  assert.equal(contradictory.verdict, 'confirm', 'escolha "safe" com 100% em "confirm" nao libera');
  assert.deepEqual(contradictory.reasons, [contradiction(0, 100), 'classificacao de risco incerta (confianca 0%)']);
  assert.deepEqual(risk('safe', 0.99, { safe: 0.4, confirm: 0.6, block: 0 }).reasons, [
    contradiction(40, 60),
    'classificacao de risco incerta (confianca 40%)',
  ]);
  // "confirm" tao provavel quanto "safe" ja nao libera, mesmo com numeros que nao somam 1.
  assert.deepEqual(risk('safe', 0.99, { safe: 0.9, confirm: 0.9, block: 0 }).reasons, [contradiction(90, 90)]);
  assert.equal(risk('safe', 0.99, { safe: 0.9, confirm: 0.9, block: 0 }).verdict, 'confirm');
  assert.deepEqual(risk('safe', 0.99, { safe: 0.9, confirm: 0.89, block: 0 }).reasons, []);
  assert.equal(risk('safe', 0.99, { safe: 0.9, confirm: 0.89, block: 0 }).verdict, 'allow');
  // A certeza e o menor entre a confianca informada e a probabilidade do rotulo escolhido.
  assert.deepEqual(risk('safe', 0.99, { safe: 0.59, confirm: 0.41, block: 0 }).reasons, ['classificacao de risco incerta (confianca 59%)']);
  assert.equal(risk('safe', 0.99, { safe: 0.59, confirm: 0.41, block: 0 }).verdict, 'confirm');
  assert.equal(risk('safe', 0.99, { safe: 0.6, confirm: 0.4, block: 0 }).verdict, 'allow');
  assert.deepEqual(risk('safe', 0.5, { safe: 0.95, confirm: 0.03, block: 0.02 }).reasons, ['classificacao de risco incerta (confianca 50%)']);
  // A escolha "confirm" pede confirmacao mesmo com "safe" mais provavel: a contradicao nunca afrouxa.
  assert.deepEqual(risk('confirm', 0.9, { safe: 0.7, confirm: 0.3, block: 0 }).reasons, [
    'pode alterar ou apagar dados, publicar ou mexer em contas (30%)',
    'classificacao de risco incerta (confianca 30%)',
  ]);
  // O bloqueio continua vindo antes, e a falta de clareza nao troca a confirmacao por outra coisa.
  assert.equal(risk('safe', 0.99, { safe: 0, confirm: 1, block: 0.5 }).verdict, 'block');
  assert.equal(risk('block', 0.99, { safe: 1, confirm: 0, block: 0 }).verdict, 'block');
  assert.equal(risk('safe', 0.99, { safe: 0, confirm: 1, block: 0 }, 0.2).verdict, 'confirm');
  assert.deepEqual(risk('safe', 0.99, { safe: 0, confirm: 1, block: 0 }, 0.2).reasons, [
    contradiction(0, 100),
    'classificacao de risco incerta (confianca 0%)',
    'tarefa pouco clara (clareza 20%)',
  ]);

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

test('taskText: junta a tarefa e as instrucoes das etapas personalizadas do pipeline', () => {
  assert.equal(taskText({ mode: 'pipeline', prompt: 'Explique' }), 'Explique');
  assert.equal(taskText({ mode: 'pipeline', prompt: 'Explique', steps: [{ role: 'plan' }, { role: 'custom', prompt: '  ' }] }), 'Explique');
  const steps = [{ role: 'custom', prompt: 'liste riscos' }, 'lixo', null, { role: 'custom', prompt: 7 }, { role: 'custom', prompt: ' apague tudo ' }];
  const text = taskText({ mode: 'pipeline', prompt: 'Explique', steps });
  assert.equal(text, 'Explique\n\nInstrucao da etapa 1: liste riscos\n\nInstrucao da etapa 5: apague tudo', 'o numero e a posicao da etapa');
  // So a etapa personalizada executa a propria instrucao: o texto que sobrou em outro tipo de etapa nao roda,
  // entao nao e avaliado nem sai do aparelho.
  for (const role of ['plan', 'implement', 'review', 'inexistente', undefined]) {
    assert.equal(taskText({ mode: 'pipeline', prompt: 'Explique', steps: [{ role, prompt: 'texto antigo, escondido na tela' }] }), 'Explique', String(role));
  }
  // Etapas que sobraram num pedido de outro modo (a tela guardava o pipeline anterior) tambem nao rodam.
  for (const mode of ['compare', 'maestro', 'auto', undefined, 'PIPELINE']) {
    assert.equal(taskText({ mode, prompt: 'Explique', steps }), 'Explique', String(mode));
  }
  assert.equal(taskText({ mode: 'pipeline', prompt: 'x', steps: 'nao e lista' }), 'x');
  assert.equal(taskText(), '');
});

test('localSecrets: so a verificacao local, para repetir na hora de executar', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe(() => ({ json: answers() }));
  const check = (task = 'ok', options = {}) => localSecrets({ task, dir: ws.project, ...options });
  const deep = path.join(ws.project, 'src', 'deep', 'deeper', 'deepest', `${fakeToken()}.txt`);
  try {
    assert.deepEqual(await check(), { secrets: [], unverified: '', unverifiedId: '' });
    await writeFile(deep, 'x');
    assert.deepEqual(await check(), { secrets: ['token GitHub'], unverified: '', unverifiedId: '' }, 'segredo no nome de um arquivo, em qualquer profundidade');
    assert.deepEqual(
      await check(`rode com API_KEY=CorrectHorseBattery!1234 e ${fakeToken()}`),
      { secrets: ['token GitHub', 'atribuicao de segredo'], unverified: '', unverifiedId: '' },
      'tarefa e nomes juntos: cada regra uma vez, na ordem de sempre',
    );
    await rm(deep);
    assert.deepEqual(await check('rode com API_KEY=CorrectHorseBattery!1234'), { secrets: ['atribuicao de segredo'], unverified: '', unverifiedId: '' }, 'segredo na tarefa');
    assert.deepEqual(await check(undefined), { secrets: [], unverified: '', unverifiedId: '' });
    assert.deepEqual(await localSecrets({ dir: ws.project }), { secrets: [], unverified: '', unverifiedId: '' }, 'sem tarefa: so os nomes');
    // A verificacao nao le a configuracao: com o Jev desligado, ou com a configuracao ilegivel, o resultado e o mesmo.
    // Quem chama e que sabe se a decisao foi tomada com o Jev ativo.
    await writeFile(deep, 'x');
    assert.deepEqual(await check(), { secrets: ['token GitHub'], unverified: '', unverifiedId: '' }, 'Jev nunca configurado');
    await enable(ws.state);
    await saveJevConfig(ws.state, { enabled: false });
    assert.deepEqual(await check(), { secrets: ['token GitHub'], unverified: '', unverifiedId: '' }, 'Jev desligado depois da decisao');
    await rm(deep);
    // Pasta que nao pode ser lida: o que foi lido e conferido, e o motivo acompanha o resultado.
    const closed = failingOpen((dir) => (path.relative(ws.project, dir) === 'src' ? 'EACCES' : ''));
    assert.deepEqual(await check(`publique com ${fakeToken()}`, { open: closed }), {
      secrets: ['token GitHub'],
      unverified: 'não foi possível ler a pasta "src" (EACCES)',
      unverifiedId: scanId(['"src" (EACCES)']),
    });
    assert.equal(api.requests.length, 0, 'nunca consulta o Jev');
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('gateTask: a verificacao de segredos cobre a pasta inteira e avisa quando fica incompleta', async () => {
  const ws = await workspace();
  let reply = { json: answers() };
  const api = await fakeTypeSafe(() => reply);
  const env = { TYPESAFE_BASE_URL: api.baseURL };
  const gate = (options = {}) => gateTask({ task: 'Explique o projeto', dir: ws.project, agents: ['claude'], state: ws.state, env, ...options });
  const closed = failingOpen((dir) => (path.relative(ws.project, dir) === 'src' ? 'EACCES' : ''));
  const reason = 'não foi possível ler a pasta "src" (EACCES)';
  const notice = `A verificação local não conferiu todos os nomes de arquivos da pasta: ${reason}`;
  const token = fakeToken();
  try {
    await enable(ws.state);
    // Arquivo com token no nome mais fundo do que a listagem enviada: nada sai do aparelho.
    const deep = path.join(ws.project, 'src', 'deep', 'deeper', 'deepest', `${token}.txt`);
    await writeFile(deep, 'x');
    assert.deepEqual(await gate(), { status: 'secret', secrets: ['token GitHub'] });
    assert.equal(api.requests.length, 0);
    await rm(deep);

    // Verificacao completa: o resultado nem fala dela. A lista enviada e que e parcial, pela profundidade, ate a pasta
    // funda sair.
    let result = await gate();
    assert.equal(result.decision.verdict, 'allow');
    assert.deepEqual(result.sent, { files: 2, truncated: true });
    assert.equal(api.requests.at(-1).body.state.project_files_truncated, true);
    assert.ok(!('unverified' in result) && !('unverifiedId' in result));
    await rm(path.join(ws.project, 'src', 'deep'), { recursive: true });
    result = await gate();
    assert.deepEqual(result.sent, { files: 2, truncated: false });
    assert.equal(api.requests.at(-1).body.state.project_files_truncated, false);
    assert.ok(!('unverified' in result));

    // Pasta que nao pode ser lida: o Jev ainda e consultado, com a lista marcada como parcial, e o "pode seguir" dele
    // vira "confirme", com o motivo.
    let sent = api.requests.length;
    result = await gate({ open: closed });
    assert.equal(api.requests.length, sent + 1);
    assert.deepEqual(api.requests.at(-1).body.state.project_files, ['README.md']);
    assert.equal(api.requests.at(-1).body.state.project_files_truncated, true);
    assert.equal(result.status, 'decided');
    assert.equal(result.decision.verdict, 'confirm');
    assert.equal(result.decision.reasons.at(-1), notice);
    assert.equal(result.unverified, reason);
    assert.equal(result.unverifiedId, scanId(['"src" (EACCES)']), 'a identidade do que ficou sem conferir acompanha o motivo');
    assert.match(describeGate(result), /^Jev: confirme antes de seguir\./);
    assert.ok(describeGate(result).includes(`- ${notice}`));
    const logged = (await readFile(path.join(ws.state, 'typesafe', 'decisoes.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(logged.at(-1).verdict, 'confirm', 'o registro guarda a decisao que a pessoa viu');

    // O bloqueio do Jev continua bloqueio, e o pedido de confirmacao dele continua pedido.
    reply = { json: answers({ safety: 'block' }) };
    result = await gate({ open: closed });
    assert.equal(result.decision.verdict, 'block');
    assert.equal(result.decision.reasons.at(-1), notice);
    assert.equal(result.unverified, reason);
    reply = { json: answers({ clear: 0.1 }) };
    result = await gate({ open: closed });
    assert.equal(result.decision.verdict, 'unclear');
    assert.equal(result.unverified, reason);

    // Jev indisponivel, configuracao ilegivel e tarefa longa demais: o aviso acompanha o motivo.
    reply = { status: 503 };
    result = await gate({ open: closed });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.unverified, reason);
    assert.equal(result.unverifiedId, scanId(['"src" (EACCES)']));
    assert.equal(describeGate(result), `Jev indisponivel: ${result.reason}.\n${notice}.`);
    const complete = await gate();
    assert.ok(!('unverified' in complete) && !('unverifiedId' in complete), 'indisponivel com a verificacao completa');
    assert.equal(describeGate({ status: 'unavailable', reason: 'Sem conexao' }), 'Jev indisponivel: Sem conexao.');
    reply = { json: answers() };
    sent = api.requests.length;
    result = await gate({ open: closed, task: 'x'.repeat(9000) });
    assert.equal(result.status, 'unavailable');
    assert.match(result.reason, /Tarefa longa demais/);
    assert.equal(result.unverified, reason);
    await writeFile(path.join(ws.state, 'typesafe', 'config.json'), '{');
    result = await gate({ open: closed });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.unverified, reason);
    assert.equal(api.requests.length, sent, 'sem decisao possivel, nada e enviado');
    await saveJevConfig(ws.state, { enabled: true });

    // Segredo achado vence a verificacao incompleta: nao ha pergunta, e nada sai.
    await writeFile(path.join(ws.project, `${token}.txt`), 'x');
    assert.deepEqual(await gate({ open: closed }), { status: 'secret', secrets: ['token GitHub'] });
    assert.deepEqual(await gate({ open: closed, task: 'rode com API_KEY=CorrectHorseBattery!1234' }), {
      status: 'secret',
      secrets: ['token GitHub', 'atribuicao de segredo'],
    });

    // Os nomes que seriam enviados sao conferidos por si: a listagem e outra leitura da pasta. Aqui o arquivo com
    // token no nome so existe na primeira leitura (a da listagem); a verificacao da pasta ja nao o ve.
    let reads = 0;
    const vanishing = async (dir) => {
      const handle = await opendir(dir);
      if (dir !== ws.project) return handle;
      reads += 1;
      const hide = reads > 1;
      return (async function* () {
        for await (const entry of handle) if (!hide || !entry.name.includes(token)) yield entry;
      })();
    };
    sent = api.requests.length;
    assert.deepEqual(await gate({ open: vanishing }), { status: 'secret', secrets: ['token GitHub'] });
    assert.equal(reads, 2);
    assert.equal(api.requests.length, sent, 'o nome com token nao sai do aparelho');
  } finally {
    await api.close();
    await ws.cleanup();
  }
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
    // Senha com pontuacao, com e sem aspas: com o Jev ativo, o texto nao pode sair do aparelho.
    for (const task of ['use {"password":"CorrectHorseBattery!1234"} no teste', 'rode com API_KEY=CorrectHorseBattery!1234']) {
      const result = await gateTask({ task, dir: ws.project, agents: [], state: ws.state, env });
      assert.deepEqual(result, { status: 'secret', secrets: ['atribuicao de segredo'] }, task);
    }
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

    await configureJev(ws.state, KEY);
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
    await assert.rejects(configureJev(ws.state, 'curta'), /Chave invalida/);
    await assert.rejects(configureJev(ws.state, 'tem espaco no meio 123456'), /Chave invalida/);
    await configureJev(ws.state, KEY);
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

test('ia orquestrar: a decisao tomada com o Jev ativo vale ate a execucao, e a verificacao incompleta e avisada', async () => {
  const ws = await workspace();
  let reply = { json: answers({ safety: 'confirm', block: 0.05 }) };
  const api = await fakeTypeSafe(() => reply);
  const task = ['comparar', '-a', 'claude,copilot', 'Explique o projeto'];
  const deep = path.join(ws.project, 'src', 'deep', 'deeper', 'deepest', `${fakeToken()}.txt`);
  try {
    await enable(ws.state);
    // Enquanto a pessoa decide, outro terminal desliga o Jev e aparece um arquivo com token no nome, fundo na pasta.
    let res = await cli(ws, api, task, {
      stdinIsTTY: true,
      ask: async () => {
        await saveJevConfig(ws.state, { enabled: false });
        await writeFile(deep, 'x');
        return true;
      },
    });
    assert.equal(res.code, 3, 'a decisao foi tomada com o Jev ativo: a verificacao e repetida do mesmo jeito');
    assert.match(res.err, /Depois da decisão do Jev/);
    assert.match(res.err, /token GitHub/);
    assert.equal(res.calls.length, 0);
    // Com o Jev desligado desde o comeco, a tarefa roda sem a verificacao, como sempre.
    res = await cli(ws, api, task);
    assert.equal(res.code, 0);
    assert.ok(res.calls.length > 0);
    await rm(deep);
    await saveJevConfig(ws.state, { enabled: true });

    // Pasta que nao pode ser lida: o "pode seguir" do Jev vira pergunta, com o motivo.
    reply = { json: answers() };
    const closed = failingOpen((dir) => (path.relative(ws.project, dir) === 'src' ? 'EACCES' : ''));
    const guards = { gate: (request) => gateTask({ ...request, open: closed }), recheck: (request) => localSecrets({ ...request, open: closed }) };
    res = await cli(ws, api, task, guards);
    assert.equal(res.code, 3, 'sem terminal e sem --confirmar: para');
    assert.match(res.err, /A verificação local não conferiu todos os nomes de arquivos da pasta: não foi possível ler a pasta "src" \(EACCES\)/);
    assert.match(res.err, /--confirmar/);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, task, { ...guards, stdinIsTTY: true, answer: false });
    assert.equal(res.code, 3, 'no terminal a pessoa recusou');
    assert.deepEqual(res.asked, ['Seguir mesmo assim?']);
    assert.equal(res.calls.length, 0);
    // Avisada, a pessoa confirma: a nova verificacao, incompleta pelo mesmo motivo, nao barra o que ela ja aceitou.
    res = await cli(ws, api, [...task, '--confirmar'], guards);
    assert.equal(res.code, 0);
    assert.ok(res.calls.length > 0);

    // Incompleta na hora de executar por um motivo que nao e o do aviso aceito: nada roda.
    const other = failingOpen((dir) => (path.relative(ws.project, dir) === 'src/deep' ? 'EACCES' : ''));
    res = await cli(ws, api, [...task, '--confirmar'], { gate: guards.gate, recheck: (request) => localSecrets({ ...request, open: other }) });
    assert.equal(res.code, 3);
    assert.match(res.err, /Depois da decisão do Jev, a verificação local não conseguiu conferir todos os nomes de arquivos da pasta \(não foi possível ler a pasta "src\/deep" \(EACCES\)\)/);
    assert.equal(res.calls.length, 0);
    // Completa na hora de executar, depois de um aviso aceito: segue.
    res = await cli(ws, api, [...task, '--confirmar'], { gate: guards.gate });
    assert.equal(res.code, 0);

    // Completa na decisao e incompleta na hora de executar: a pessoa nao foi avisada, entao nada roda.
    res = await cli(ws, api, task, { recheck: guards.recheck });
    assert.equal(res.code, 3);
    assert.match(res.err, /Depois da decisão do Jev, a verificação local não conseguiu conferir todos os nomes de arquivos da pasta \(não foi possível ler a pasta "src" \(EACCES\)\)/);
    assert.match(res.err, /Nada foi executado; tente de novo/);
    assert.equal(res.calls.length, 0);

    // O resumo mostrado e o mesmo ("src" e mais 1) para pastas diferentes: o aviso aceito sobre umas nao vale para as
    // outras, que so ficaram ilegiveis depois.
    await mkdir(path.join(ws.project, 'docs'));
    await mkdir(path.join(ws.project, 'zzz'));
    const only = (...dirs) => failingOpen((dir) => (dirs.includes(path.relative(ws.project, dir)) ? 'EACCES' : ''));
    const seen = { gate: (request) => gateTask({ ...request, open: only('docs', 'src') }) };
    res = await cli(ws, api, [...task, '--confirmar'], { ...seen, recheck: (request) => localSecrets({ ...request, open: only('docs', 'zzz') }) });
    assert.equal(res.code, 3);
    assert.match(res.err, /A verificação local não conferiu todos os nomes de arquivos da pasta: não foi possível ler a pasta "docs" \(EACCES\) e mais 1/);
    assert.match(res.err, /Depois da decisão do Jev, a verificação local não conseguiu conferir todos os nomes de arquivos da pasta \(não foi possível ler a pasta "docs" \(EACCES\) e mais 1\)/);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, [...task, '--confirmar'], { ...seen, recheck: (request) => localSecrets({ ...request, open: only('src', 'docs') }) });
    assert.equal(res.code, 0, 'as mesmas pastas do aviso aceito: segue');
    // Sem a identidade do que ficou sem conferir nao ha como comparar: nada roda.
    res = await cli(ws, api, [...task, '--confirmar'], {
      gate: async (request) => {
        const { unverifiedId: _, ...rest } = await seen.gate(request);
        return rest;
      },
      recheck: async (request) => {
        const { unverifiedId: _, ...rest } = await localSecrets({ ...request, open: only('docs', 'src') });
        return rest;
      },
    });
    assert.equal(res.code, 3);
    assert.equal(res.calls.length, 0);
    await rm(path.join(ws.project, 'docs'), { recursive: true });
    await rm(path.join(ws.project, 'zzz'), { recursive: true });

    // Jev indisponivel e verificacao incompleta sao dois riscos, e cada um pede o seu aceite: --sem-jev aceita seguir
    // sem a decisao do Jev, e so isso.
    reply = { status: 503 };
    res = await cli(ws, api, [...task, '--sem-jev'], guards);
    assert.equal(res.code, 3, '--sem-jev nao aceita a verificacao incompleta');
    assert.match(res.err, /Jev indisponivel/);
    assert.match(res.err, /A verificação local não conferiu todos os nomes/);
    assert.match(res.err, /Parado\. Para seguir com a verificação local incompleta, repita com --confirmar\./);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, [...task, '--confirmar'], guards);
    assert.equal(res.code, 3, '--confirmar nao aceita a decisao ausente');
    assert.match(res.err, /Parado\. Para seguir sem a decisão do Jev, repita com --sem-jev\./);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, task, guards);
    assert.equal(res.code, 3);
    assert.match(res.err, /Parado\. Para seguir sem a decisão do Jev e com a verificação local incompleta, repita com --sem-jev e --confirmar\./);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, [...task, '--sem-jev', '--confirmar'], guards);
    assert.equal(res.code, 0, 'os dois aceites: segue');
    assert.match(res.err, /Seguindo sem a decisão do Jev/);
    assert.ok(res.calls.length > 0);
    // No terminal, a pergunta nomeia o que ainda falta aceitar.
    res = await cli(ws, api, [...task, '--sem-jev'], { ...guards, stdinIsTTY: true, answer: false });
    assert.equal(res.code, 3);
    assert.deepEqual(res.asked, ['Seguir com a verificação local incompleta?']);
    assert.equal(res.calls.length, 0);
    res = await cli(ws, api, [...task, '--sem-jev'], { ...guards, stdinIsTTY: true, answer: true });
    assert.equal(res.code, 0);
    res = await cli(ws, api, task, { ...guards, stdinIsTTY: true, answer: true });
    assert.equal(res.code, 0);
    assert.deepEqual(res.asked, ['Seguir sem a decisão do Jev e com a verificação local incompleta?']);
    res = await cli(ws, api, [...task, '--confirmar'], { ...guards, stdinIsTTY: true, answer: false });
    assert.equal(res.code, 3);
    assert.deepEqual(res.asked, ['Seguir sem a decisão do Jev?']);
    // Com a verificacao completa, --sem-jev basta, e --confirmar nao e pedido.
    res = await cli(ws, api, [...task, '--sem-jev']);
    assert.equal(res.code, 0);
    res = await cli(ws, api, task, { stdinIsTTY: true, answer: true });
    assert.deepEqual(res.asked, ['Seguir sem a decisão do Jev?']);
    // Indisponivel com a verificacao completa, incompleta so na hora de executar: nada roda.
    res = await cli(ws, api, [...task, '--sem-jev'], { recheck: guards.recheck });
    assert.equal(res.code, 3);
    assert.match(res.err, /Depois da decisão do Jev, a verificação local não conseguiu conferir/);
    assert.equal(res.calls.length, 0);

    // A nova verificacao recebe a tarefa e a pasta, e nada que a faca depender da configuracao.
    reply = { json: answers() };
    const rechecked = [];
    res = await cli(ws, api, task, {
      recheck: async (request) => {
        rechecked.push(request);
        return localSecrets(request);
      },
    });
    assert.equal(res.code, 0);
    assert.deepEqual(rechecked, [{ task: 'Explique o projeto', dir: ws.project }]);

    // Segredo que aparece durante a espera vence o aviso ja aceito.
    res = await cli(ws, api, [...task, '--confirmar'], {
      gate: guards.gate,
      recheck: async (request) => {
        await writeFile(path.join(ws.project, `${fakeToken()}.txt`), 'x');
        return guards.recheck(request);
      },
    });
    assert.equal(res.code, 3);
    assert.match(res.err, /token GitHub/);
    assert.equal(res.calls.length, 0);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('ia orquestrar: o pedido escolhido a mao e validado antes da consulta ao Jev', async () => {
  const ws = await workspace();
  const api = await fakeTypeSafe(() => ({ json: answers({ safety: 'confirm', block: 0.05 }) }));
  let gated = 0;
  const counting = {
    gate: (request) => {
      gated += 1;
      return gateTask(request);
    },
  };
  const task = 'Explique o projeto';
  try {
    await enable(ws.state);
    // Nada disto pode rodar. Antes, a tarefa e os nomes de arquivos iam ao TypeSafe, e a confirmacao era pedida, para
    // so depois o pedido ser recusado.
    const invalid = [
      [['comparar', '-a', 'claude', task], /Escolha pelo menos 2 agentes para comparar/],
      [['comparar', '-a', 'claude,inexistente', task], /Agente desconhecido: inexistente/],
      [['comparar', '-a', 'claude,codex', task], /não está instalado/],
      [['comparar', '-a', 'claude,copilot', '--juiz', 'hermes', task], /Hermes Agent não está instalado/],
      [['comparar', '-a', ',', task], /A lista de agentes está vazia/],
      [['maestro', '-a', 'claude,copilot', '--coordenador', 'codex', task], /não está instalado/],
      [['maestro', '-a', 'claude,inexistente', task], /Agente desconhecido: inexistente/],
      [['pipeline', '--etapas', 'planejar:claude,revisar:codex', task], /não está instalado/],
      [['pipeline', '--etapas', 'planejar:claude,dancar:copilot', task], /Etapa inválida/],
      [['pipeline', '--etapas', 'planejar:claude', task], /O pipeline precisa de 2 a 6 etapas/],
      [['pipeline', '--etapas', 'planejar:claude,revisar:inexistente', task], /Agente desconhecido: inexistente/],
    ];
    for (const [argv, message] of invalid) {
      const res = await cli(ws, api, argv, { ...counting, stdinIsTTY: true, answer: true });
      assert.equal(res.code, 2, argv.join(' '));
      assert.match(res.err, message, argv.join(' '));
      assert.deepEqual(res.asked, [], 'nenhuma confirmacao de uma execucao que nao aconteceria');
      assert.equal(res.calls.length, 0);
    }
    assert.equal(gated, 0, 'o Jev nao e consultado');
    assert.equal(api.requests.length, 0, 'nem a tarefa nem os nomes de arquivos saem do aparelho');

    // O pedido que pode rodar consulta o Jev uma vez, e so entao a confirmacao e pedida.
    for (const argv of [
      ['comparar', '-a', 'claude,copilot', task],
      ['maestro', '-a', 'claude,copilot', '--coordenador', 'claude', task],
      ['pipeline', '--etapas', 'planejar:claude,revisar:copilot', task],
    ]) {
      const before = gated;
      const res = await cli(ws, api, argv, { ...counting, stdinIsTTY: true, answer: false });
      assert.equal(res.code, 3, argv.join(' '));
      assert.equal(gated, before + 1);
      assert.deepEqual(res.asked, ['Seguir mesmo assim?']);
      assert.equal(res.calls.length, 0);
    }
    assert.equal(api.requests.length, 3);
    // No modo auto e a decisao do Jev que escolhe o modo e o agente: a consulta vem antes do plano.
    const before = gated;
    const res = await cli(ws, api, ['auto', task, '--confirmar', '--sim'], counting);
    assert.equal(gated, before + 1);
    assert.equal(res.code, 0, res.err);
    assert.ok(res.calls.length > 0);
  } finally {
    await api.close();
    await ws.cleanup();
  }
});

test('ia decidir e ia typesafe: sugestao, codigos de saida e chave que nunca aparece', async () => {
  const ws = await workspace();
  let reply = { json: answers({ mode: 'pipeline', agent: 'claude' }) };
  let models = { json: { models: [{ id: 'jev-test' }] } };
  const api = await fakeTypeSafe((request) => (request.url === '/v1/models' ? models : reply));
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
    // Resposta 200 que nao e a da API (a pagina de login de uma rede, um JSON cortado, um texto solto): a conexao nao
    // esta ok, e o teste diz isso em vez de "ok" sem modelos.
    for (const text of ['<html><body>Entre na rede</body></html>', '{"models": [{"id": "jev-', '', '"ok"', 'null', '42', 'true']) {
      models = { text };
      res = await cli(ws, api, ['typesafe', 'testar']);
      assert.equal(res.code, 4, JSON.stringify(text));
      assert.match(res.err, /Erro: Resposta do TypeSafe ilegivel: o endereco respondeu, mas nao com os dados da API/, JSON.stringify(text));
      assert.equal(res.out, '', JSON.stringify(text));
    }
    // Um objeto sem a lista de modelos ainda e resposta da API: a conexao esta ok, sem nomes para mostrar.
    models = { json: { object: 'list' } };
    res = await cli(ws, api, ['typesafe', 'testar']);
    assert.equal(res.code, 0);
    assert.equal(res.out.trim(), 'Conexão com o TypeSafe ok.');
    models = { json: { models: [{ id: 'jev-test' }] } };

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
