// Modelos permitidos por agente na orquestracao, em todos os modos: o coordenador (ex.: Hermes) so escolhe dentro desta
// lista e, onde ninguem escolhe (comparar, pipeline, juiz, coordenador), vale o primeiro dela.
// Um agente sem lista usa o modelo padrao da conta. Guardado em <estado>/modelos.json (arquivo 600).
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { MODEL_NAME, supportsModel } from './agents.mjs';
import { HubError, withFileLock, writePrivateAtomic } from './util.mjs';

export const MAX_MODELS = 8;

const policyFile = (state) => path.join(state, 'modelos.json');

/** Mantem so agentes que aceitam modelo e nomes validos, sem repeticao. */
export function sanitizePolicy(raw) {
  const policy = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return policy;
  for (const [agent, list] of Object.entries(raw)) {
    if (!supportsModel(agent) || !Array.isArray(list)) continue;
    const names = [...new Set(list.map((item) => String(item ?? '').trim()).filter((item) => MODEL_NAME.test(item)))].slice(0, MAX_MODELS);
    if (names.length > 0) policy[agent] = names;
  }
  return policy;
}

const unreadable = (why) =>
  new HubError(
    500,
    `A lista de modelos permitidos está ilegível (${why}); nada roda até ela ser refeita. ` +
      'Apague-a com "ia orquestrar modelos limpar" (todos os agentes voltam ao modelo padrão da conta) e defina de novo com "ia orquestrar modelos <agente> <modelos>".',
  );

/**
 * Le a lista gravada. So a ausencia do arquivo significa "sem lista". Arquivo ilegivel, corrompido ou com uma entrada
 * que nao e uma lista valida nao pode liberar o modelo padrao da conta em silencio: interrompe a execucao (falha
 * fechada). Tudo o que este programa grava passa por sanitizePolicy, entao o arquivo valido e igual ao proprio saneado.
 */
export async function loadModelPolicy(state) {
  let text;
  try {
    text = await readFile(policyFile(state), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw unreadable(`não foi possível ler o arquivo: ${error?.code ?? 'erro'}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw unreadable('o arquivo não é um JSON válido');
  }
  const policy = sanitizePolicy(raw);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw unreadable('o arquivo não tem o formato esperado');
  const wrong = Object.keys(raw).find((agent) => !Object.hasOwn(policy, agent) || JSON.stringify(policy[agent]) !== JSON.stringify(raw[agent]));
  if (wrong !== undefined) throw unreadable(`entrada inválida para "${String(wrong).slice(0, 40)}"`);
  return policy;
}

/** Apaga todas as listas: os agentes voltam ao modelo padrao da conta. E o reparo de um arquivo ilegivel. */
export async function clearModelPolicy(state, { waitMs } = {}) {
  const file = policyFile(state);
  await mkdir(state, { recursive: true });
  await withFileLock(
    file,
    async () => {
      try {
        await rm(file, { force: true });
      } catch (error) {
        throw new HubError(500, `Não foi possível apagar a lista de modelos (${file}): ${error?.code ?? 'erro'}`);
      }
    },
    { waitMs },
  );
}

export async function saveModelPolicy(state, policy) {
  await mkdir(state, { recursive: true });
  await writePrivateAtomic(policyFile(state), `${JSON.stringify(sanitizePolicy(policy), null, 2)}\n`);
}

/**
 * Le a lista, aplica "change" e grava, tudo sob a mesma trava: duas alteracoes ao mesmo tempo (dois terminais) nao
 * gravam uma por cima da outra, o que tiraria em silencio a lista de um agente. Devolve a lista gravada.
 */
export async function updateModelPolicy(state, change, { waitMs } = {}) {
  await mkdir(state, { recursive: true });
  return withFileLock(
    policyFile(state),
    async () => {
      const next = sanitizePolicy(change(await loadModelPolicy(state)));
      await saveModelPolicy(state, next);
      return next;
    },
    { waitMs },
  );
}

/** Nova politica com a lista de um agente trocada (lista vazia remove o agente). */
export function withAgentModels(policy, agent, names) {
  if (!supportsModel(agent)) throw new HubError(400, `${agent} não aceita escolher o modelo; use claude, codex, copilot ou opencode`);
  const cleaned = [...new Set(names.map((item) => String(item ?? '').trim()).filter(Boolean))];
  const invalid = cleaned.filter((item) => !MODEL_NAME.test(item));
  if (invalid.length > 0) throw new HubError(400, `Nome de modelo inválido: ${invalid[0].slice(0, 40)}`);
  if (cleaned.length > MAX_MODELS) throw new HubError(400, `No máximo ${MAX_MODELS} modelos por agente`);
  const next = { ...policy };
  if (cleaned.length === 0) delete next[agent];
  else next[agent] = cleaned;
  return next;
}
