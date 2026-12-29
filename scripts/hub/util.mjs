// Utilitarios compartilhados do painel (sem dependencias externas).
import { randomBytes } from 'node:crypto';
import { chmod, readlink, realpath, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HubError';
    this.status = status;
  }
}

// Credenciais que so o hub usa: a chave do TypeSafe (consultas ao Jev) e o token do painel. Um agente e o programa
// de outro provedor e nao precisa delas: recebe uma copia do ambiente sem essas variaveis. O ambiente do hub nao e
// alterado, entao as consultas ao Jev continuam com a chave.
export const HUB_ONLY_ENV = Object.freeze(['TYPESAFE_API_KEY', 'TERMUX_AI_HUB_TOKEN']);

export function agentEnv(env = process.env) {
  const copy = { ...env };
  for (const name of HUB_ONLY_ENV) delete copy[name];
  return copy;
}

const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
// Controles C0 (exceto tab e quebra de linha), DEL e controles C1.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function stripControls(text) {
  return String(text).replace(CONTROLS, '');
}

// Remove sequencias ANSI e simula o efeito de "\r" (barras de progresso).
export function stripAnsi(text) {
  let value = String(text);
  // uma sequencia aninhada (ESC [ 2 0 ESC M 1 ~) so se forma depois da primeira passada
  for (let pass = 0; pass < 8; pass += 1) {
    const next = value.replace(ANSI, '');
    if (next === value) break;
    value = next;
  }
  return stripControls(
    value
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => (line.includes('\r') ? line.slice(line.lastIndexOf('\r') + 1) : line))
      .join('\n'),
  );
}

export function truncateBytes(text, maxBytes, marker = '\n[... truncado ...]') {
  const value = String(text);
  if (Buffer.byteLength(value) <= maxBytes) return value;
  const room = Math.max(0, maxBytes - Buffer.byteLength(marker));
  let cut = Buffer.from(value).subarray(0, room).toString('utf8');
  if (cut.endsWith('\uFFFD')) cut = cut.slice(0, -1);
  return cut + marker;
}

export function clampInt(value, min, max, fallback) {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function randomId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/**
 * Grava um arquivo privado (600) de uma vez: escreve num temporario que so esta gravacao usa e o troca pelo definitivo.
 * Duas gravacoes ao mesmo tempo nunca dividem o temporario, e quem le ve o arquivo antigo ou o novo, inteiro.
 */
export async function writePrivateAtomic(file, text) {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export async function writeJsonAtomic(file, data) {
  await writePrivateAtomic(file, JSON.stringify(data));
}

const LOCK_WAIT_MS = 5000;
const LOCK_POLL_MS = 20;

// A trava e um link simbolico cujo destino diz quem a segura ("<pid>.<aleatorio>"): criar o link e exclusivo e ja
// traz o dono, sem um instante em que a trava existe vazia.
const lockOwner = async (lock) => {
  try {
    return await readlink(lock);
  } catch {
    return null;
  }
};

// Trava abandonada e a de um processo que nao existe mais. Dono fora do formato que este programa grava conta como
// vivo: nao se mexe numa trava que nao da para reconhecer.
const LOCK_OWNER = /^[1-9][0-9]{0,6}\.[0-9a-f]{16}$/;
function ownerAlive(owner) {
  if (!LOCK_OWNER.test(owner)) return true;
  const pid = Number.parseInt(owner, 10);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * Remove a trava de um processo que morreu; devolve true se removeu. Quem remove segura antes uma segunda trava: sem
 * ela, dois que esperam poderiam remover, um a trava morta e o outro a trava nova de quem acabou de entrar. Com ela, a
 * trava morta so sai pelas maos de um processo por vez, e so se ainda for a mesma que ele viu.
 */
async function removeDeadLock(lock, me, beforeRemove) {
  const seen = await lockOwner(lock);
  if (seen === null || ownerAlive(seen)) return false;
  const guard = `${lock}.limpando`;
  try {
    await symlink(me, guard);
  } catch {
    return false;
  }
  try {
    await beforeRemove?.();
    if ((await lockOwner(lock)) !== seen) return false;
    await unlink(lock);
    return true;
  } catch {
    return false;
  } finally {
    await unlink(guard).catch(() => {});
  }
}

/**
 * Executa "work" com exclusividade sobre "file", entre processos: quem le, altera e grava de volta nao se intercala
 * com outra alteracao. Se a trava nao sair no prazo, nada e alterado e o erro diz como remove-la.
 * "beforeRemove" existe para os testes: roda logo antes de uma trava morta ser removida, onde outro processo poderia
 * ter entrado.
 */
export async function withFileLock(file, work, { waitMs = LOCK_WAIT_MS, beforeRemove } = {}) {
  const lock = `${file}.lock`;
  const me = `${process.pid}.${randomBytes(8).toString('hex')}`;
  const limit = Date.now() + waitMs;
  for (;;) {
    try {
      await symlink(me, lock);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new HubError(500, `Não foi possível criar a trava de ${path.basename(file)} (${lock}): ${error?.code ?? 'erro'}`);
      }
    }
    if (await removeDeadLock(lock, me, beforeRemove)) continue;
    if (Date.now() >= limit) {
      throw new HubError(
        503,
        `Outra alteração de ${path.basename(file)} está em andamento ou foi interrompida; nada foi alterado. ` +
          `Se nenhum outro comando "ia" estiver rodando, apague a trava e tente de novo: rm -f '${lock}' '${lock}.limpando'`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS + Math.floor(Math.random() * LOCK_POLL_MS)));
  }
  try {
    return await work();
  } finally {
    if ((await lockOwner(lock)) === me) await unlink(lock).catch(() => {});
  }
}

// Resolve "candidate" (relativo a root ou absoluto) e garante que fica dentro de root.
export async function resolveWithin(root, candidate) {
  const base = await realpath(root);
  let target;
  try {
    target = await realpath(path.resolve(base, candidate || '.'));
  } catch {
    throw new HubError(400, 'Pasta não encontrada');
  }
  const rel = path.relative(base, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new HubError(400, 'Pasta fora da raiz permitida');
  }
  const info = await stat(target);
  if (!info.isDirectory()) throw new HubError(400, 'O caminho não é uma pasta');
  return target;
}

export class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.waiters = [];
  }

  // Com "signal", quem espera na fila desiste ao cancelar, sem ocupar uma vaga.
  acquire(signal) {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('cancelado'));
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const position = this.waiters.indexOf(waiter);
        if (position !== -1) this.waiters.splice(position, 1);
        reject(signal.reason ?? new Error('cancelado'));
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }

  async run(task) {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
