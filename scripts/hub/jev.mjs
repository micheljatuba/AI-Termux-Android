// Frente de decisao com TypeSafe Jev (System One): antes de uma tarefa seguir para os agentes,
// o Jev classifica o risco, a clareza e sugere o agente e o modo. Opcional e desligado por padrao.
//
// O que sai do aparelho: o texto da tarefa, os NOMES de ate 300 arquivos da pasta (nunca o
// conteudo) e os agentes disponiveis. Antes do envio, segredos conhecidos na tarefa ou nos nomes
// de qualquer item da pasta impedem a requisicao. Sem resposta valida do Jev, ou sem conseguir
// conferir todos os nomes, nada segue sem confirmacao explicita (falha fechada).
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, opendir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { HubError, withFileLock, writePrivateAtomic } from './util.mjs';

const DEFAULT_BASE_URL = 'https://api.typesafe.ai';
const DEFAULT_MODEL = 'jev-latest';
const KEY_PATTERN = /^[\x21-\x7e]{16,512}$/;
// files e depth limitam o que e enviado ao TypeSafe, e listed quantos itens sao lidos para montar essa lista; scan e
// o teto da verificacao local dos nomes da pasta.
const LIMITS = Object.freeze({ task: 8 * 1024, files: 300, depth: 3, listed: 5_000, scan: 50_000, log: 1024 * 1024 });

const AGENT_NOTES = Object.freeze({
  claude: 'Claude Code: deep reasoning, refactoring and careful code review.',
  codex: 'Codex (OpenAI): implementing and explaining code.',
  copilot: 'GitHub Copilot: code plus GitHub work such as pull requests and issues.',
  opencode: 'OpenCode: open agent that can use several model providers.',
  agy: 'Antigravity (Google): general coding tasks.',
  hermes: 'Hermes Agent: generalist agent with tools and long-term memory.',
});

// As regras de segredo rodam sobre o texto inteiro da tarefa, antes de qualquer limite de tamanho (segredo nao tem
// atalho; "tarefa longa demais" tem). Por isso cada uma percorre o texto uma vez so: nada de padrao que recomeca a
// busca a cada caractere de uma sequencia longa.

// Nome com cara de segredo seguido do que o liga ao valor. Aceita a chave entre aspas, como em JSON
// ({"api_key": ...}), inclusive com as aspas escapadas (JSON dentro de uma string: {\"api_key\": ...}).
const NAME_RUN = /[A-Za-z0-9_-]+/g;
// As ligacoes entre o nome e o valor. Cada padrao comeca logo depois do nome:
//  - ":" e "=", os operadores de atribuicao compostos (:=, ::=, ?=, ||=, ??=) e o nome usado como indice
//    (config['password'] = ...);
//  - a anotacao de tipo entre o nome e o "=" (password: str = ..., API_KEY: &str = ..., senha: String? = ...);
//  - a seta (=>) de PHP, Ruby e Perl, so diante de um valor entre aspas: sem aspas ela abre uma funcao em JavaScript.
// Comparacoes (==, !=) ficam de fora de proposito: em codigo real marcam mais constantes (token_type == '...') do que
// credenciais, e este resultado nao tem atalho.
const NAME_LINKS = [
  /(?:\\?["'])?\]?\s*(?:\?\?=|\|\|=|::=|:=|\?=|[:=])\s*/y,
  /\??\s*:\s*(?:&(?:'[A-Za-z_]+\s+)?)?[A-Za-z_][A-Za-z0-9_.]*(?:\[[^\]\n=]{0,40}\]|<[^>\n=]{0,40}>)?\??(?:\s*\|\s*[A-Za-z_][A-Za-z0-9_.]*){0,3}\s*=\s*/y,
  /(?:\\?["'])?\s*=>\s*(?=\\?["'])/y,
];
// Elemento XML: <password>valor</password> e <string name="api_key">valor</string>. So conta com a tag de fechamento
// logo depois do valor.
const XML_OPEN = /(?:\\?["'])?>/y;
const SECRET_WORD = /api_?key|secret|token|passw(?:or)?d|senha/i;
// Palavras que so contem a palavra-chave (tokenizer, tokenization, secretaria) nao sao nome de segredo. So a palavra
// sai da conta: o resto do nome ainda e julgado (tokenizerApiKey e tokenizer_token continuam nomes de segredo).
const OTHER_WORDS = /tokeni[sz](?:ations?|ers?|ing|ed|es|e)|secretar(?:iado|ial|iat|ias?|ios?|ies|y)/gi;
// Nome que descreve onde o segredo esta ou como ele e, e nao o guarda: token_file, secret_name, password_field,
// tokenUrl. Vale a ultima palavra do nome, separada por "_" ou pela maiuscula do camelCase. Ficam de fora de proposito
// "id", "key", "hash", "value" e "header" (secret_id, secret_key, password_hash e token_header guardam valor
// sensivel), e os nomes escritos sem separador (tokenfile), que continuam contando como nome de segredo.
const DESCRIPTORS = [
  'file', 'filename', 'path', 'dir', 'folder', 'url', 'uri', 'endpoint', 'name', 'field', 'column', 'label', 'type', 'kind',
  'env', 'var', 'variable', 'param', 'parameter', 'placeholder', 'hint', 'policy', 'length', 'len', 'size', 'count',
  'limit', 'ttl', 'expiry', 'expires', 'expiration', 'lifetime', 'timeout', 'ref', 'reference', 'arn', 'location', 'source',
  'provider', 'manager', 'store', 'format', 'pattern', 'regex', 'prefix', 'suffix', 'required', 'enabled', 'strength',
  'version', 'scope',
];
const DESCRIPTOR_SNAKE = new RegExp(`_(?:${DESCRIPTORS.join('|')})s?$`, 'i');
const DESCRIPTOR_CAMEL = new RegExp(`[a-z0-9](?:${DESCRIPTORS.map((word) => word[0].toUpperCase() + word.slice(1)).join('|')}|URL|URI|ARN|TTL)s?$`);
const describes = (tail) => DESCRIPTOR_SNAKE.test(tail) || DESCRIPTOR_CAMEL.test(tail);
const SECRET_MIN = 20;
// Valor entre aspas: qualquer caractere que nao seja espaco, com escapes. Um valor com espaco e tratado como frase.
// Aspas triplas (Python, Kotlin, Swift, TOML) tem regra propria: lidas como aspas comuns, """valor""" e um valor vazio.
// Dentro delas o valor pode estar numa linha propria, uma ou duas aspas soltas nao o fecham, e ele acaba nas primeiras
// tres. O valor nao pode ser vazio: com "*" os espacos antes e depois dele seriam relidos a cada tentativa.
const QUOTED_VALUES = [
  /"""\s*((?:\\.|[^\s"\\]|"(?!""))+)\s*"""/y,
  /'''\s*((?:\\.|[^\s'\\]|'(?!''))+)\s*'''/y,
  /\\"\\"\\"((?:(?!\\"\\"\\")\S)*)\\"\\"\\"/y,
  /\\'\\'\\'((?:(?!\\'\\'\\')\S)*)\\'\\'\\'/y,
  /"((?:\\.|[^\s"\\])*)"/y,
  /'((?:\\.|[^\s'\\])*)'/y,
  /\\"((?:(?!\\")\S)*)\\"/y,
  /\\'((?:(?!\\')\S)*)\\'/y,
];
// Letras e digitos de qualquer escrita (ç, é, я, 密), com os acentos escritos em separado: senhas, nomes de variavel e
// nomes de arquivo tambem os usam.
const WORD = '\\p{L}\\p{M}\\p{N}_';
const IDENT = `[\\p{L}_$][${WORD}$]*`;
const PATH_CHARS = `[${WORD}./-]`;
// Valor sem aspas: letras e digitos de qualquer escrita, a pontuacao de senhas e tokens, com escapes de shell (\!), e
// os simbolos fora do ASCII que um teclado escreve (€, £, §, °). Ficam de fora os caracteres de sintaxe de codigo
// (parenteses, colchetes, chaves, virgula, dois-pontos, igual), que encerram o valor, as aspas tipograficas, e o "&"
// que abre outro parametro (max_tokens=4096&temperature=0.2 sao dois valores, nao um).
const BARE_VALUE = new RegExp(
  `(?:\\\\[^A-Za-z0-9\\s]|[${WORD}/+.!@#$%^*?§¡¿·¶-]|(?![\\0-\\x7f])\\p{S}|&(?![A-Za-z_][A-Za-z0-9_.-]*=))+`,
  'yu',
);
// Aspas tipograficas e crase so marcam o trecho (texto de chat: api_key: `valor`, senha: “valor”); o valor dentro
// delas segue a regra do valor sem aspas.
const VALUE_MARK = /^[`“”„‟‘’‚‛«»‹›]$/;
// Sem aspas, e uma referencia e nao a credencial: $VAR, $VAR/caminho e $objeto.campo. Um valor literal que so comeca
// com "$" ($Senha!1234..., um hash $2b$12$...) conta como credencial.
const BARE_POINTER = new RegExp(`^\\$[A-Za-z_][A-Za-z0-9_]*(?:[/.]${PATH_CHARS}*)?$`, 'u');
// Tambem so apontam para o valor, sem aspas:
//  - a leitura do ambiente ou de um objeto de nome conhecido (process.env.S3_SECRET_KEY, self.cliente2.segredo);
//  - o caminho de arquivo que parte de uma pasta conhecida do sistema, da pasta atual ou da de cima
//    (/home/user/.config/app/token2.txt, ./segredos/token2.txt).
// A lista de nomes e de pastas e fechada de proposito: so com pontos e letras, um token tambem tem essa forma
// (xxxxx.yyyyy.zzzzz), e uma chave em base64 pode comecar com "/".
const METHOD_CHAIN = new RegExp(`^${IDENT}(?:\\.${IDENT})+$`, 'u');
const BARE_REFERENCE = new RegExp(
  [
    `^(?:process\\.env|import\\.meta\\.env|os\\.environ|Deno\\.env|Bun\\.env|self|this|env|ENV|config|settings|secrets|vars|request|req|ctx|context|props|args|options|opts|params)(?:\\.${IDENT})+$`,
    `^(?:\\.{1,2}/|/(?:home|root|etc|usr|var|tmp|opt|run|srv|mnt|data|app|Users|storage|sdcard)/)${PATH_CHARS}*$`,
  ].join('|'),
  'u',
);
// %VAR% tambem e referencia, mas nao leva junto o que vem colado nela: num valor que comeca com %VAR%, o texto que
// sobra sem as referencias e julgado como valor (%VAR%-sufixo aponta para o valor; %v%Senha...1234 e a credencial).
const PERCENT_REF = /%[A-Za-z_][A-Za-z0-9_]*%/g;
const PERCENT_START = /^%[A-Za-z_][A-Za-z0-9_]*%/;
// Chaves alem do limite de niveis, ou que num elemento XML nao se fecham antes da tag: vale o texto logo depois das
// referencias que abrem o valor, lido como um valor sem aspas qualquer.
const BARE_BRACED = /(?:\$\{[A-Za-z0-9_]+(?::?[-=+]|\}(?![/.])))+/y;
// Aspas que abrem um valor, tambem escapadas (JSON dentro de uma string).
const VALUE_QUOTE = /\\?["']/y;
// Prefixo de literal de bytes ou unicode (b"...", u'...'): o valor tambem e lido como o texto entre as aspas. Ficam de
// fora o literal bruto (r"..."), quase sempre uma expressao regular ou um caminho, e o formatado (f"..."), um modelo.
const VALUE_PREFIX = /^[bBuU]$/;
// Aspas que so delimitam um trecho do valor (${VAR:-"padrao"}sufixo) saem da conta; as escapadas ficam, como em
// qualquer valor sem aspas.
const QUOTE_MARKS = /(\\[^])|["']/g;
const QUOTED_WHOLE = /^(\\?["'])([^]*)\1$/;
// Entre aspas, mas so aponta para o valor: $VAR, %VAR% ou um endereco.
const POINTER = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|[a-z][a-z0-9+.-]*:\/\/.*)$/i;
// O que pode seguir uma referencia entre aspas sem deixar de ser referencia: um caminho ("$HOME/.config/app/x.txt")
// ou campos ligados por ponto ("$config.banco.senha"). O campo e so nome: "$tr0ng.Senha-2024-xyz" e uma senha.
const REF_TAIL = `(?:\\/${PATH_CHARS}*|(?:\\.[\\p{L}_][${WORD}]*)+)`;
// $VAR seguido de caminho ou campo tambem so aponta. Vale para um trecho inteiro do valor, antes de qualquer emenda:
// emendados, "$PREFIXO" e "abc/def" formariam uma referencia que nao estava no valor.
const TAILED_POINTER = new RegExp(`^\\$[A-Za-z_][A-Za-z0-9_]*${REF_TAIL}$`, 'u');
// O mesmo caminho ou campo, depois de uma chave fechada ("${HOME}/.config/app/x.txt").
const REF_TAIL_AT = new RegExp(REF_TAIL, 'yu');
// Tambem aponta para o valor o texto envolto em ${...}, {{...}}, <...> ou [...] (${VAR}, {{ var }}, <exemplo>,
// [oculto]). O envoltorio sozinho nao basta: o texto literal que sobra sem as referencias (entre duas delas, ou como
// valor padrao em ${VAR:-padrao}) e julgado como valor.
const WRAPPED = /^(?:\$\{.*\}|\{\{.*\}\}|<.*>|\[.*\])$/;
const WRAPPED_PARTS = /\$?\{\{[^{}]*\}\}|\$\{([^{}]*)\}|<[^<>]*>|\[[^\[\]]*\]/g;
const BRACED_DEFAULT = /^[A-Za-z0-9_]+:?[-=+](.*)$/;
const BRACED_NAME = /^[A-Za-z0-9_]+$/;
// Cada passada tira as referencias mais internas (${A:-${B:-${C}}} sao tres). O numero de passadas e limitado para a
// busca nao recomecar a cada nivel de um texto montado para isso; o que sobrar alem do limite e julgado como valor.
const WRAPPED_DEPTH = 8;
function wrappedLiteral(value) {
  let text = value;
  for (let pass = 0; pass < WRAPPED_DEPTH; pass += 1) {
    const next = text.replace(WRAPPED_PARTS, (_, inner) => (inner === undefined ? '' : (BRACED_DEFAULT.exec(inner)?.[1] ?? '')));
    if (next === text) break;
    text = next;
  }
  return text;
}
// Sem letra nem digito e um valor mascarado (********), nao a credencial. Letra e digito de qualquer escrita contam:
// uma senha so com caracteres chineses, cirilicos ou acentuados e uma senha.
const quotedCredential = (value) => value.length >= SECRET_MIN && /[\p{L}\p{N}]/u.test(value) && !POINTER.test(value);
// Entre aspas, %VAR% e referencia do mesmo jeito que sem elas: num valor que comeca com %VAR%, conta o texto que sobra
// sem as referencias ("%VAR%-sufixo" aponta para o valor; "%v%Senha...1234" e a credencial).
const withoutPercentRefs = (value) => (PERCENT_START.test(value.trimStart()) ? value.replace(PERCENT_REF, '') : value);
// Sem aspas, codigo e credencial se parecem: exige letra e digito (de qualquer escrita) e descarta referencias ($VAR,
// %VAR%), para nao barrar "token = request.headers.authorization".
const bareLiteral = (literal) =>
  literal.length >= SECRET_MIN && /\p{L}/u.test(literal) && /\p{N}/u.test(literal) && !BARE_POINTER.test(literal) && !BARE_REFERENCE.test(literal);
// "next" e o caractere logo depois do valor: nomes ligados por ponto diante de "(" sao uma chamada de metodo
// (cliente.oauth2.fetch_token()), nao um valor. Sem ponto nao vale: "chave=abc123...(a de producao)" e uma chave.
const bareCredential = (value, next) => {
  const literal = PERCENT_START.test(value) ? value.replace(PERCENT_REF, '') : value;
  return bareLiteral(literal) && !(next === '(' && METHOD_CHAIN.test(literal));
};

// Teto de trabalho da conferencia de atribuicoes de um texto. Cada leitura parte de um nome e anda para a frente ate
// o fim do valor. Num texto comum cada trecho e lido poucas vezes; num texto montado para isso (centenas de nomes de
// segredo dentro das chaves de um mesmo valor, sem espaco entre eles) as leituras passam umas por cima das outras e o
// tempo cresce com o quadrado do tamanho. O teto e proporcional ao tamanho do texto, com folga para o texto comum;
// esgotado, a conferencia para e o texto conta como segredo: o que nao foi conferido nao segue adiante.
// "work" e o que resta do teto na conferencia em curso: cada leitura desconta dele os caracteres que percorre, e
// assignedSecret, que o define a cada texto, e quem confere se ele acabou.
const WORK_PER_CHAR = 16;
const WORK_BASE = 64 * 1024;
let work = 0;

/**
 * Onde termina um valor que pode ter ${...} no meio. As chaves se fecham uma dentro da outra, com o que houver dentro
 * delas (aspas inclusive), e o texto antes, entre e depois delas faz parte do valor (${PREFIXO:-dev}Senha...1234).
 * "quote" sao as aspas que abriram o valor: com elas, o valor vai ate as mesmas aspas fora das chaves, e um espaco
 * antes delas faz do valor uma frase. Sem aspas, vale o que um valor sem aspas aceita: "/" ou "." depois de uma chave
 * fechada abrem um caminho ou um campo (${HOME}/.config), que fica de fora como em $VAR/caminho, e o valor acaba no
 * primeiro espaco ou no fim do texto, com as chaves ainda abertas contando como fechadas ali
 * (${VAR:-padrao com espaco}).
 * Devolve -1 se as chaves passam do limite de niveis ou se o valor entre aspas nao se fecha. Cada caractere percorrido
 * sai do teto de trabalho.
 */
function bracedValueEnd(text, start, quote) {
  let depth = 0;
  let at = start;
  while (at < text.length) {
    work -= 1;
    const char = text[at];
    if (depth > 0) {
      if (/\s/.test(char)) return quote ? -1 : at;
      if (char === '{') {
        depth += 1;
        if (depth > WRAPPED_DEPTH) return -1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0 && !quote && /[/.]/.test(text[at + 1] ?? '')) return at + 1;
      }
      at += char === '\\' ? 2 : 1;
    } else if (text.startsWith('${', at)) {
      depth = 1;
      at += 2;
    } else if (quote) {
      if (text.startsWith(quote, at)) return at;
      if (/\s/.test(char)) return -1;
      // Com aspas escapadas (\"valor\") a barra nao escapa mais nada: e ela que fecha o valor.
      at += char === '\\' && quote.length === 1 ? 2 : 1;
    } else {
      BARE_VALUE.lastIndex = at;
      let length = BARE_VALUE.exec(text)?.[0].length ?? 0;
      // O "$" que abre a proxima referencia nao pertence ao texto que vem antes dela; um "$" escapado e texto.
      if (length > 0 && text.startsWith('${', at + length - 1) && text[at + length - 2] !== '\\') length -= 1;
      if (length === 0) return at;
      work -= length;
      at += length;
    }
  }
  return quote ? -1 : at;
}

/**
 * O texto que sobra de um valor sem as referencias ${...}. De cada uma fica o valor padrao (${VAR:-padrao}), lido do
 * mesmo jeito; uma expressao (${config.get('x')}) nao deixa nada. As chaves sao contadas como em bracedValueEnd, entao
 * um par de chaves solto dentro do valor padrao faz parte dele, e uma chave que nao se fecha vai ate o fim. Dentro de
 * um valor padrao, "/" ou "." depois de uma chave fechada abrem um caminho ou um campo, que fica de fora
 * (${ARQUIVO:-${HOME}/.config/x}), como bracedValueEnd faz fora das chaves. Um espaco fica no lugar de cada chave
 * retirada (o valor nao tem espaco), para quem precisa saber onde o texto foi emendado. Alem do limite de niveis o
 * texto fica como esta.
 */
function bracedLiteral(value, level = 0, quoted = false, seen = {}) {
  if (level >= WRAPPED_DEPTH) return value;
  let text = '';
  let from = 0;
  for (let open = value.indexOf('${'); open !== -1; open = value.indexOf('${', from)) {
    let depth = 1;
    let at = open + 2;
    while (at < value.length && depth > 0) {
      const char = value[at];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      at += char === '\\' ? 2 : 1;
    }
    const inner = value.slice(open + 2, depth === 0 ? at - 1 : value.length);
    const rest = BRACED_DEFAULT.exec(inner)?.[1];
    // Nem nome, nem nome com valor padrao (${VAR:?mensagem}, ${a.b(c)}): o que ha dentro das chaves nao foi lido.
    if (rest === undefined && !BRACED_NAME.test(inner)) seen.opaque = true;
    text += `${value.slice(from, open)} ${rest === undefined ? '' : bracedLiteral(rest, level + 1, false, seen)} `;
    if (level > 0 && depth === 0 && /[/.]/.test(value[at] ?? '')) return text;
    // Entre aspas o valor nao acaba na chave. O caminho ou campo que a segue ("${HOME}/.config/x") sai da conta quando
    // vai ate o fim do valor ou ate a proxima referencia, e a leitura continua, para um valor padrao mais adiante
    // ainda ser julgado. Com outro caractere no meio ("${A}.Senha!1234...") o trecho e texto, e conta.
    if (level === 0 && quoted && depth === 0) {
      REF_TAIL_AT.lastIndex = at;
      const after = at + (REF_TAIL_AT.exec(value)?.[0].length ?? 0);
      if (after === value.length || value.startsWith('${', after)) at = after;
    }
    from = at;
  }
  return text + value.slice(from);
}

/**
 * O que sobra, emendado, de um valor entre aspas com ${...} depois de tiradas as referencias. Cada trecho entre elas
 * e visto sozinho antes da emenda: "$HOME/.config/" e uma referencia com caminho e sai da conta. Depois, {{var}},
 * <exemplo> e [oculto] tambem so apontam para o valor.
 */
function quotedRest(value, seen = {}) {
  const kept = bracedLiteral(value, 0, true, seen).split(' ').filter((piece) => !TAILED_POINTER.test(piece));
  // %VAR% sai com as marcas ainda no lugar, para duas metades emendadas nao formarem um %VAR% que nao estava no valor.
  return wrappedLiteral(withoutPercentRefs(kept.join(' '))).replaceAll(' ', '');
}

/**
 * Julga um valor com ${...}: o que conta e o texto que sobra sem as referencias. Entre aspas (as do valor, ou as de um
 * valor padrao como ${VAR:-"padrao"}) vale a regra do valor entre aspas; sem elas, a do valor sem aspas, lido do
 * comeco ate o primeiro caractere que um valor sem aspas nao tem.
 */
function bracedCredential(value, quoted) {
  const marked = quoted ? '' : bracedLiteral(value, 0, false);
  const literal = quoted ? quotedRest(value) : marked.replaceAll(' ', '');
  const whole = QUOTED_WHOLE.exec(literal);
  if (whole && quotedCredential(whole[2])) return true;
  if (quoted) return !whole && quotedCredential(literal);
  // %VAR% so e referencia quando abre o texto, como em qualquer valor sem aspas. A conta e feita com as marcas, para
  // duas metades de texto emendadas nao formarem um %VAR% que nao estava no valor.
  let text = marked.replace(QUOTE_MARKS, '$1');
  if (PERCENT_START.test(text.trimStart())) text = text.replace(PERCENT_REF, '');
  BARE_VALUE.lastIndex = 0;
  return bareLiteral(BARE_VALUE.exec(text.replaceAll(' ', ''))?.[0] ?? '');
}

/** Posicoes onde comeca o valor ligado a um nome como password, token ou api_key ("xml": o valor de um elemento). */
function* secretAssignments(text) {
  for (const match of text.matchAll(NAME_RUN)) {
    // A palavra-chave vale ate o fim do nome, sem hifen depois dela (db_password, max_tokens); "api-key" e a excecao.
    const cut = match[0].lastIndexOf('-');
    const tail = match[0].slice(cut + 1);
    if (describes(tail)) continue;
    if (!SECRET_WORD.test(tail.replace(OTHER_WORDS, '')) && !(/^key/i.test(tail) && /api$/i.test(match[0].slice(0, Math.max(cut, 0))))) continue;
    const end = match.index + match[0].length;
    for (const link of NAME_LINKS) {
      link.lastIndex = end;
      if (link.test(text)) yield { start: link.lastIndex, xml: false };
    }
    XML_OPEN.lastIndex = end;
    if (XML_OPEN.test(text)) yield { start: XML_OPEN.lastIndex, xml: true };
  }
}

/** true quando as aspas em "start" abrem um valor com cara de credencial. */
function quotedSecret(text, start) {
  VALUE_QUOTE.lastIndex = start;
  if (!VALUE_QUOTE.test(text)) return false;
  // Aspas do mesmo tipo dentro das chaves ("${VAR:-"padrao"}") nao fecham o valor: ele e lido ate as chaves se
  // fecharem. Sem ${...}, ou sem fechar, vale so a leitura comum logo abaixo.
  const open = VALUE_QUOTE.lastIndex;
  const end = bracedValueEnd(text, open, text.slice(start, open));
  const braced = end === -1 ? '' : text.slice(open, end);
  if (braced.includes('${')) {
    if (bracedCredential(braced, true)) return true;
    // Todas as chaves foram lidas e sobrou pouco texto fora das referencias: o valor e feito delas e dos caminhos que
    // as seguem, e a leitura acaba aqui. A comum julgaria o valor inteiro pelo tamanho, e
    // "${XDG_CONFIG_HOME:-$HOME/.config}/app/token-2024.txt" seria uma credencial. Com bastante texto sobrando (que so
    // nao contou por parecer endereco ou valor mascarado), ou com chaves que nao foram lidas por dentro
    // (${VAR:?mensagem}), a leitura comum ainda julga o valor inteiro.
    const seen = { opaque: false };
    if (quotedRest(braced, seen).length < SECRET_MIN && !seen.opaque) return false;
  }
  for (const rule of QUOTED_VALUES) {
    rule.lastIndex = start;
    const value = rule.exec(text)?.[1];
    if (!value) continue;
    // O valor como esta pode ser uma referencia com caminho ("$HOME/.config/app/x.txt"); o que sobra depois de tirar
    // as marcas e uma emenda, e nela so $VAR sozinho aponta.
    const literal = withoutPercentRefs(value);
    if (WRAPPED.test(literal) ? quotedCredential(wrappedLiteral(literal)) : !TAILED_POINTER.test(literal) && quotedCredential(literal)) return true;
  }
  return false;
}

/** true quando o valor ligado ao nome, a partir de "start", tem cara de credencial. */
function assignmentSecret(text, { start, xml }) {
  // Com prefixo, as aspas depois dele sao mais uma leitura: sem credencial ali, segue a leitura sem aspas de sempre.
  if (VALUE_PREFIX.test(text[start] ?? '') && quotedSecret(text, start + 1)) return true;
  VALUE_QUOTE.lastIndex = start;
  if (VALUE_QUOTE.test(text)) return quotedSecret(text, start);
  const from = VALUE_MARK.test(text[start] ?? '') ? start + 1 : start;
  const end = bracedValueEnd(text, from, '');
  if (end !== -1 && (!xml || text.startsWith('</', end))) {
    const value = text.slice(from, end);
    return value.includes('${') ? bracedCredential(value, false) : bareCredential(value, text[end]);
  }
  BARE_BRACED.lastIndex = start;
  BARE_VALUE.lastIndex = BARE_BRACED.test(text) ? BARE_BRACED.lastIndex : from;
  const begin = BARE_VALUE.lastIndex;
  const value = BARE_VALUE.exec(text)?.[0] ?? '';
  // As referencias que abrem o valor e o texto depois delas sao lidos de novo a cada nome que ha entre elas.
  work -= begin - start + value.length;
  if (xml && !text.startsWith('</', begin + value.length)) return false;
  // Aqui so chega o valor com chaves alem do limite de niveis: na duvida ele e julgado sem a excecao da chamada.
  return bareCredential(value);
}

/** true quando o texto liga um valor com cara de credencial a um nome como password, token ou api_key. */
function assignedSecret(text) {
  work = WORK_BASE + WORK_PER_CHAR * text.length;
  for (const assignment of secretAssignments(text)) {
    // Teto esgotado: a conferencia para neste valor, e o que vem depois dele nao foi conferido.
    if (assignmentSecret(text, assignment) || work < 0) return true;
  }
  return false;
}

// esquema://usuario:senha@ : parte de cada "://" em vez de testar um esquema a cada caractere. O usuario pode ser
// vazio (redis://:senha@host) e as barras podem vir escapadas, como em JSON (https:\/\/usuario:senha@host).
// So a senha conta, e so o texto literal dela: uma referencia inteira (${DB_PASSWORD}, $DB_PASSWORD, %DB_PASSWORD%,
// {{senha}}, <senha>, [oculto]) aponta para o valor, e uma mascara (********) nao tem letra nem digito. O valor padrao
// de ${VAR:-padrao} e o texto colado a uma referencia sao literais. Sem chaves, so o nome em maiusculas ($DB_PASSWORD)
// e lido como variavel: "$ecret" pode ser a senha.
// Onde o usuario e a senha terminam tem duas leituras, e a senha literal em qualquer uma delas conta:
//  - a de um analisador de URL: a autoridade vai ate a primeira "/", "?" ou "#", e o usuario e a senha vao ate o
//    ultimo "@" dela (em https://app:${PREFIXO}@Senha...1234@host a senha e tudo entre o ":" e o ultimo "@");
//  - ate o primeiro "@", com "?" e "#" na senha, que enderecos de banco de dados trazem sem codificar
//    (postgres://app:Senha#2024@db/app).
// Nenhuma das duas atravessa a aspa que fecha o endereco (insideQuotes).
const URL_USERINFOS = [/([^/\s?#]*)@/y, /([^/\s@]*)@/y];
const URL_QUOTE = /["']/;
// Referencia a variavel, com valor padrao simples ou sem: ${PORTA}, ${PORTA:-5432}, $PORTA. Completa: "${PORTA" nao e.
const URL_REF = String.raw`\$\{[A-Za-z_][A-Za-z0-9_]*(?::?[-=?+][A-Za-z0-9._-]*)?\}|\$[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])`;
// Host, com porta opcional (numero ou referencia), ate o fim ou ate o "?" ou o "#" que abre o resto do endereco: o
// que sobra de um endereco completo depois do usuario e da senha. A referencia e lida inteira, e o "?" de
// ${HOST:?falta} e parte dela.
const URL_HOST = new RegExp(String.raw`^(?:[A-Za-z0-9._~%-]|${URL_REF})+(?::(?:\d+|${URL_REF}))?(?=[?#]|$)`);
// Separadores de dados compactos (JSON): os que podem vir antes de um texto entre aspas, e todos.
const URL_BEFORE_VALUE = /[,:[{]/;
const URL_SEPARATOR = /[,:[\]{}]/;
const URL_LITERAL = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
/**
 * Onde a aspa se fecha, a partir de `from`. Antes dela as barras contam aos pares: cada par e uma barra do texto, e a
 * que sobra escapa a aspa, que entao e parte do texto ("C:\\" termina em barra e fecha; "a\"b" continua). Na aspa com
 * barra (\"), de dados dentro de um texto, uma das barras e da propria aspa e cada barra do texto vem escrita com
 * duas.
 * Devolve -1 se o texto segue aberto ate o fim, e -2 se nao da para dizer onde ele fecha: barras em numero que nao
 * cabe nessa escrita (a aspa sem barra, no meio de dados escritos com barra, fecha o texto de fora), ou aspa simples
 * depois de barra, que num shell fecha o texto e em codigo e parte dele.
 */
function closingQuote(text, from, quote) {
  const mark = quote.slice(-1);
  const own = quote.length - 1;
  for (let at = text.indexOf(mark, from); at !== -1; at = text.indexOf(mark, at + 1)) {
    // As barras logo antes desta aspa: a contagem para na aspa que abriu o texto, ou no comeco dele.
    let slashes = 0;
    while (text[at - slashes - 1] === '\\') slashes += 1;
    if ((slashes + own) % quote.length !== 0) return -2;
    if (((slashes - own) / quote.length) % 2 === 0) return at - own;
    if (mark === "'") return -2;
  }
  return -1;
}
/**
 * true quando o que vem depois da aspa que fecha tem forma de dados: comeca num separador, segue com separadores,
 * textos entre aspas completos e numeros, e termina dentro de um texto entre aspas ainda aberto, que e onde esta o "@"
 * (,"email":"ana). Texto solto depois da aspa e colagem de shell ("https://app":S3cret, "https://app:1234",S3cret).
 */
function dataAfterQuote(rest, quote) {
  let at = 0;
  let separated = false;
  while (at < rest.length) {
    if (URL_SEPARATOR.test(rest[at])) {
      separated = true;
      at += 1;
    } else if (!separated) {
      return false;
    } else if (rest.startsWith(quote, at)) {
      const end = closingQuote(rest, at + quote.length, quote);
      if (end < 0) return end === -1;
      separated = false;
      at = end + quote.length;
    } else {
      URL_LITERAL.lastIndex = at;
      const literal = URL_LITERAL.exec(rest);
      if (!literal) return false;
      separated = false;
      at += literal[0].length;
    }
  }
  return false;
}
/**
 * O trecho lido ate o "@", sem o que passa da aspa que fecha o endereco no texto em volta: em
 * {"url":"https://app:${SENHA}@host","email":"ana@empresa.dev"} o "@" do e-mail e de outro campo.
 * As mesmas aspas, num comando de shell, colam pedacos de um endereco so ("https://app":S3cret@db vira
 * https://app:S3cret@db), e nada no texto diz qual das duas leituras vale. O corte so acontece quando o texto tem
 * forma de dados compactos dos dois lados do endereco; em qualquer outro caso o trecho vale inteiro:
 *  - o endereco abre logo depois de uma aspa, sozinho ou depois de um nome ("https://...", "jdbc:postgresql://...",
 *    "DATABASE_URL=postgres://..."), e antes dessa aspa vem um separador de dados (":", ",", "[" ou "{"). A aspa que
 *    fecha um nome ("url":postgres://..., "DATABASE_URL"=postgres://...) vem depois do nome, e nao abre o endereco;
 *  - o que fica dentro das aspas e um endereco completo: termina em host, com porta ou sem, antes de "?" ou "#";
 *  - o que vem depois da aspa que fecha tem forma de dados (dataAfterQuote).
 */
function insideQuotes(text, scheme, read) {
  if (!URL_QUOTE.test(read)) return read;
  let start = scheme;
  while (start > 0 && /[A-Za-z0-9+.:_=-]/.test(text[start - 1])) start -= 1;
  const mark = text[start - 1] ?? '';
  if (!URL_QUOTE.test(mark)) return read;
  // Aspas escapadas (\"https://...\"), de dados dentro de um texto, se fecham com a mesma aspa escapada.
  const quote = text[start - 2] === '\\' ? `\\${mark}` : mark;
  if (!URL_BEFORE_VALUE.test(text[start - 1 - quote.length] ?? '')) return read;
  const end = closingQuote(read, 0, quote);
  if (end < 0 || !dataAfterQuote(read.slice(end + quote.length), quote)) return read;
  const inside = read.slice(0, end);
  const at = inside.lastIndexOf('@');
  if (!URL_HOST.test(inside.slice(at + 1))) return read;
  return inside.slice(0, Math.max(0, at));
}
const URL_POINTER = /^(?:\$[A-Z_][A-Z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)$/;
function urlPassword(userinfo) {
  // A senha comeca no primeiro ":" fora de ${...}: o de ${DB_USER:-app} faz parte do usuario.
  let depth = 0;
  for (let at = 0; at < userinfo.length; at += 1) {
    const char = userinfo[at];
    if (userinfo.startsWith('${', at)) {
      depth += 1;
      at += 1;
    } else if (depth > 0 && char === '{') depth += 1;
    else if (depth > 0 && char === '}') depth -= 1;
    else if (depth === 0 && char === ':') return userinfo.slice(at + 1);
  }
  // Chaves que nao se fecham nao sao uma referencia: na duvida, vale o primeiro ":".
  return depth > 0 && userinfo.includes(':') ? userinfo.slice(userinfo.indexOf(':') + 1) : '';
}
const urlPasswordLiteral = (password) => !URL_POINTER.test(password) && /[\p{L}\p{N}]/u.test(wrappedLiteral(password));
function urlCredential(text) {
  return urlCredentialAfter(text, '://') || urlCredentialAfter(text, ':\\/\\/');
}
function urlCredentialAfter(text, mark) {
  for (let at = text.indexOf(mark); at !== -1; at = text.indexOf(mark, at + mark.length)) {
    // O esquema e letra seguida de letras, digitos, "+", "." ou "-", em maiusculas ou minusculas (HTTPS:// e o mesmo
    // endereco que https://): andando para tras, a primeira letra encontrada o confirma.
    let scheme = at - 1;
    while (scheme >= 0 && /[0-9+.-]/.test(text[scheme])) scheme -= 1;
    if (scheme < 0 || !/[A-Za-z]/.test(text[scheme])) continue;
    for (const userinfo of URL_USERINFOS) {
      userinfo.lastIndex = at + mark.length;
      if (urlPasswordLiteral(urlPassword(insideQuotes(text, scheme, userinfo.exec(text)?.[1] ?? '')))) return true;
    }
  }
  return false;
}

// JWT: eyJ<10+>.eyJ<10+>.<10+>. Parte de cada ".eyJ" e confere o trecho antes e depois dele.
const JWT_TAIL = /[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/y;
function jwt(text) {
  for (let dot = text.indexOf('.eyJ'); dot !== -1; dot = text.indexOf('.eyJ', dot + 4)) {
    let from = dot;
    while (from > 0 && /[A-Za-z0-9_-]/.test(text[from - 1])) from -= 1;
    const head = text.slice(from, dot).indexOf('eyJ');
    if (head === -1 || dot - from - head - 3 < 10) continue;
    JWT_TAIL.lastIndex = dot + 4;
    if (JWT_TAIL.test(text)) return true;
  }
  return false;
}

// Credencial num cabecalho Authorization. O valor e lido sem ser consumido: um esquema dentro dele
// (abc-Bearer <token>) e conferido como outra ocorrencia. Referencias ($TOKEN, <token>, {token}) nao chegam a formar
// um valor, e o marcador em maiusculas com sublinhado (YOUR_ACCESS_TOKEN_HERE) fica de fora.
const TOKEN68 = '[A-Za-z0-9/+_.~-]{20,}';
const BEARER = new RegExp(`\\bBearer\\s+(?=(${TOKEN68}))`, 'gi');
const OTHER_SCHEME = new RegExp(`\\b(Basic|Token|Api-?Key)\\s+(?=(${TOKEN68}))`, 'gi');
const PLACEHOLDER = /^[A-Z]+(?:_[A-Z]+)+$/;
// O esquema esta num cabecalho Authorization quando, numa janela curta antes dele:
//  - o nome vem direto, sem aspas no valor (Authorization: Basic ..., "Authorization": Bearer ...);
//  - ou o esquema abre um texto entre aspas e o nome esta logo antes, com qualquer ligacao entre os dois: virgula
//    (.set('Authorization', 'Bearer ...')), indice (headers["Authorization"] = "Basic ..."), aspas escapadas de JSON
//    ({\"Authorization\": \"Basic ...\"}), seta ('Authorization' => 'Basic ...'), diretiva (proxy_set_header
//    Authorization "Basic ...") ou uma chamada em volta do valor (AUTHORIZATION, HeaderValue::from_static("Basic ...")).
const AUTH_DIRECT = /authorization["'`]?\s*[:=,]\s*$/i;
const AUTH_QUOTED = /authorization[^]{0,48}["'`]\s*$/i;
// O nome tambem pode vir depois do valor (Swift e Objective-C): setValue("Basic ...", forHTTPHeaderField: "Authorization").
const AUTH_AFTER = /^={0,2}\\?["'`]\s*,?\s*forHTTPHeaderField\s*:\s*@?\\?["']authorization/i;
function inAuthHeader(text, index, end) {
  if (AUTH_DIRECT.test(text.slice(Math.max(0, index - 40), index))) return true;
  if (AUTH_QUOTED.test(text.slice(Math.max(0, index - 64), index))) return true;
  return AUTH_AFTER.test(text.slice(end, end + 64));
}
// .NET passa o esquema e a credencial como argumentos separados: new AuthenticationHeaderValue("Basic", "...").
const SPLIT_SCHEME = new RegExp(`AuthenticationHeaderValue\\(\\s*\\\\?["'](?:Basic|Bearer)\\\\?["']\\s*,\\s*\\\\?["'](?=(${TOKEN68}))`, 'gi');

// "Bearer <token>". Solto num texto, exige letra e digito, para nao barrar uma frase. No cabecalho, o que vem depois de
// Bearer e a credencial, mesmo so com letras.
function bearer(text) {
  for (const match of text.matchAll(BEARER)) {
    const value = match[1];
    if (!/[A-Za-z]/.test(value)) continue;
    if (/[0-9]/.test(value)) return true;
    const end = match.index + match[0].length + value.length;
    if (!PLACEHOLDER.test(value) && inAuthHeader(text, match.index, end)) return true;
  }
  return false;
}

// Os outros esquemas so contam dentro do cabecalho: fora dele, "basic" e "token" sao palavras comuns. Basic
// (usuario:senha em base64) vale como o Bearer; Token e ApiKey, mesmo no cabecalho, exigem letra e digito.
function authScheme(text) {
  for (const match of text.matchAll(OTHER_SCHEME)) {
    const value = match[2];
    const end = match.index + match[0].length + value.length;
    if (!/[A-Za-z]/.test(value) || PLACEHOLDER.test(value) || !inAuthHeader(text, match.index, end)) continue;
    if (/[0-9]/.test(value) || /^basic$/i.test(match[1])) return true;
  }
  for (const match of text.matchAll(SPLIT_SCHEME)) {
    if (/[A-Za-z]/.test(match[1]) && !PLACEHOLDER.test(match[1])) return true;
  }
  return false;
}

const SECRET_RULES = Object.freeze([
  ['chave privada', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['token GitHub', /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}/],
  ['chave Anthropic/OpenAI', /(^|[^A-Za-z0-9])sk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ['chave AWS', /(^|[^A-Za-z0-9])(AKIA|ASIA)[0-9A-Z]{16}/],
  ['chave Google', /AIza[0-9A-Za-z_-]{35}/],
  ['token Slack', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['token npm/GitLab', /npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}/],
  ['JWT', jwt],
  ['credencial em URL', urlCredential],
  ['atribuicao de segredo', assignedSecret],
  ['cabecalho Bearer', bearer],
  ['cabecalho Authorization', authScheme],
]);

const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.claude', '.codex', '.copilot', '.gemini', '.ia', 'node_modules']);
const SENSITIVE_NAME =
  /^(\.env(\..*)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx|sqlite3?|db)|id_(rsa|dsa|ecdsa|ed25519).*|\.netrc|_netrc|\.git-credentials|\.npmrc|\.pypirc|\.pgpass|\.htpasswd|credentials(\.json)?|auth\.json|secrets\.(json|ya?ml)|service-account.*\.json)$/i;

class JevUnavailable extends Error {}

/** Nomes das regras de segredo encontradas no texto; nunca o valor. */
export function findSecrets(text) {
  const found = SECRET_RULES.filter(([, rule]) => (typeof rule === 'function' ? rule(text) : rule.test(text)));
  return [...new Set(found.map(([name]) => name))];
}

/** Regras achadas em varias buscas, sem repeticao e na ordem de sempre. */
const mergeRules = (found) => {
  const seen = new Set(found);
  return [...new Set(SECRET_RULES.map(([name]) => name))].filter((name) => seen.has(name));
};

const isSensitiveName = (name) => SENSITIVE_NAME.test(name);

export function jevPaths(state) {
  const dir = path.join(state, 'typesafe');
  return { dir, config: path.join(dir, 'config.json'), key: path.join(dir, 'key'), log: path.join(dir, 'decisoes.jsonl') };
}

function resolveBaseURL(raw) {
  const value = (raw || DEFAULT_BASE_URL).replace(/\/+$/, '');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new JevUnavailable('TYPESAFE_BASE_URL invalida');
  }
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) throw new JevUnavailable('TYPESAFE_BASE_URL precisa usar https');
  if (url.username || url.password || url.search || url.hash) throw new JevUnavailable('TYPESAFE_BASE_URL invalida');
  return value;
}

const CONFIG_ERROR = 'Configuracao do Jev ilegivel; refaca com: ia typesafe ativar (ou desativar)';

// So a ausencia do arquivo significa "nunca configurado". Arquivo ilegivel, corrompido ou sem "enabled" booleano nao
// pode desligar a frente de decisao em silencio: vira erro de configuracao, e o gateTask trata como indisponivel
// (falha fechada). Tudo o que este programa grava traz "enabled".
async function readSavedConfig(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? { saved: {}, configError: '' } : { saved: {}, configError: CONFIG_ERROR };
  }
  try {
    const saved = JSON.parse(text);
    const plain = saved !== null && typeof saved === 'object' && !Array.isArray(saved);
    if (plain && typeof saved.enabled === 'boolean') return { saved, configError: '' };
  } catch {
    // cai no erro de configuracao abaixo
  }
  return { saved: {}, configError: CONFIG_ERROR };
}

/** Le a configuracao; a chave vem do ambiente (TYPESAFE_API_KEY) ou do arquivo privado. */
export async function loadJevConfig({ state, env = process.env }) {
  const files = jevPaths(state);
  const { saved, configError } = await readSavedConfig(files.config);
  let key = (env.TYPESAFE_API_KEY || '').trim();
  let keySource = key ? 'ambiente' : 'ausente';
  if (!key) {
    try {
      key = (await readFile(files.key, 'utf8')).trim();
      keySource = key ? 'arquivo' : 'ausente';
    } catch {
      key = '';
    }
  }
  const model = typeof saved.model === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(saved.model) ? saved.model : DEFAULT_MODEL;
  return {
    enabled: saved.enabled === true,
    configError,
    key: KEY_PATTERN.test(key) ? key : '',
    keySource: key && !KEY_PATTERN.test(key) ? 'invalida' : keySource,
    model,
    baseURL: env.TYPESAFE_BASE_URL || DEFAULT_BASE_URL,
    timeoutMs: Math.min(30000, Math.max(2000, Number.parseInt(env.TYPESAFE_TIMEOUT_MS, 10) || 10000)),
    files,
  };
}

async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

// So grava a configuracao; quem chama ja segura a trava (jevChange).
async function writeSavedConfig(files, changes) {
  // Um arquivo ilegivel ou corrompido e substituido por inteiro: e assim que "ia typesafe ativar" o conserta.
  const { saved: current } = await readSavedConfig(files.config);
  const next = { ...current, ...changes };
  await writePrivateAtomic(files.config, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// Toda alteracao da chave ou da configuracao acontece sob a mesma trava, uma por vez entre processos. Quem le, altera
// e grava nao se intercala com outra mudanca ("ativar" num terminal e outra noutro), e os comandos que mexem na chave
// e na configuracao mudam as duas dentro da mesma trava: "esquecer" nunca termina com uma chave que outro terminal
// gravou no meio do caminho, nem "configurar" com a frente ativa e sem chave.
async function jevChange(state, work) {
  const files = jevPaths(state);
  await ensurePrivateDir(files.dir);
  return withFileLock(files.config, () => work(files));
}

export function saveJevConfig(state, changes) {
  return jevChange(state, (files) => writeSavedConfig(files, changes));
}

function validKey(key) {
  const value = String(key ?? '').trim();
  if (!KEY_PATTERN.test(value)) throw new Error('Chave invalida: cole a chave de API criada em console.typesafe.ai');
  return value;
}

/** "ia typesafe configurar": grava a chave e ativa a frente de decisao como uma alteracao so. */
export async function configureJev(state, key) {
  const value = validKey(key);
  return jevChange(state, async (files) => {
    await writePrivateAtomic(files.key, `${value}\n`);
    return writeSavedConfig(files, { enabled: true });
  });
}

/** "ia typesafe esquecer": apaga a chave e desativa a frente de decisao como uma alteracao so. */
export function forgetJev(state) {
  return jevChange(state, async (files) => {
    // A desativacao e gravada antes: se ela falhar (disco cheio, por exemplo), a chave continua la e nada mudou. Na
    // ordem inversa, a falha deixaria a frente de decisao ativa e sem chave.
    const saved = await writeSavedConfig(files, { enabled: false });
    await rm(files.key, { force: true });
    return saved;
  });
}

/** "ia typesafe ativar": so ativa com uma chave, conferida dentro da trava (outro terminal pode estar apagando-a). */
export function enableJev(state, { env = process.env } = {}) {
  return jevChange(state, async (files) => {
    if (!(await loadJevConfig({ state, env })).key) throw new HubError(400, 'Configure a chave antes: ia typesafe configurar');
    return writeSavedConfig(files, { enabled: true });
  });
}

/**
 * Nomes de arquivos (relativos) que seguem para o TypeSafe: sem pastas ocultas, node_modules e nomes de credenciais,
 * e com limite de quantidade e de profundidade. Nao e a verificacao de segredos: essa e a de scanProjectNames.
 */
export async function listProjectFiles(root, { limit = LIMITS.files, depth = LIMITS.depth, budget = LIMITS.listed, open = opendir } = {}) {
  const names = [];
  let truncated = false;
  let read = 0;
  async function walk(dir, level) {
    if (names.length >= limit) return;
    // Com o teto de leitura esgotado a pasta nem e aberta: abrir cada subpasta que sobrou so para ler um item e parar
    // custaria uma abertura por pasta. O que ha nela nao foi lido, e a lista sai parcial.
    if (read >= budget) {
      truncated = true;
      return;
    }
    const entries = [];
    try {
      for await (const entry of await open(dir)) {
        // O teto de leitura vale para a listagem inteira: uma pasta com dezenas de milhares de itens nao e carregada
        // toda na memoria para dela sairem 300 nomes. O que ficou sem ler faz da lista uma lista parcial.
        if (read >= budget) {
          truncated = true;
          break;
        }
        read += 1;
        entries.push(entry);
      }
    } catch {
      // Pasta que nao pode ser lida: a lista enviada fica parcial, e isso e dito ao Jev.
      truncated = true;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (names.length >= limit) {
        truncated = true;
        return;
      }
      if (entry.name.startsWith('.') || SENSITIVE_DIRS.has(entry.name) || isSensitiveName(entry.name)) continue;
      const relative = path.relative(root, path.join(dir, entry.name));
      if (entry.isDirectory()) {
        if (level < depth) await walk(path.join(dir, entry.name), level + 1);
        // Pasta alem da profundidade enviada: a lista e parcial, e isso tambem e dito ao Jev.
        else truncated = true;
      } else if (entry.isFile()) {
        names.push(relative.split(path.sep).join('/'));
      }
    }
  }
  await walk(root, 1);
  return { names, truncated };
}

/**
 * Verificacao local dos nomes da pasta: tudo o que os agentes enxergam nela (arquivos, pastas e atalhos, em qualquer
 * profundidade), sem os limites do que e enviado. Cada nome e conferido sozinho, na hora em que e lido. O conteudo das
 * pastas ocultas e das de SENSITIVE_DIRS (node_modules) fica de fora: so o nome delas e conferido.
 * "unverified" diz por que a verificacao ficou incompleta (pasta que nao pode ser lida, teto de itens), ou fica vazio.
 */
export async function scanProjectNames(root, { limit = LIMITS.scan, open = opendir } = {}) {
  const found = new Set();
  const unreadable = [];
  // Caminhos relativos a raiz, com "/"; a raiz e o caminho vazio.
  const queue = [''];
  let count = 0;
  let over = false;
  // Onde a leitura parou no teto: a pasta que estava sendo lida, o primeiro item nao conferido e as pastas que ainda
  // estavam na fila. E o que diz o que ficou sem conferir quando nenhuma pasta deu erro.
  let stopped = null;
  for (let at = 0; at < queue.length && !over; at += 1) {
    const dir = queue[at];
    try {
      for await (const entry of await open(path.join(root, dir))) {
        if (count >= limit) {
          over = true;
          stopped = [dir, entry.name, queue.slice(at + 1).sort()];
          break;
        }
        count += 1;
        const name = dir ? `${dir}/${entry.name}` : entry.name;
        for (const rule of findSecrets(name)) found.add(rule);
        if (entry.isDirectory() && !entry.name.startsWith('.') && !SENSITIVE_DIRS.has(entry.name)) queue.push(name);
      }
    } catch (error) {
      unreadable.push(`"${dir || '.'}" (${error?.code ?? 'erro de leitura'})`);
    }
  }
  // Em ordem alfabetica, para o resultado ser o mesmo a cada leitura da mesma pasta.
  unreadable.sort();
  const reasons = [];
  if (unreadable.length === 1) reasons.push(`não foi possível ler a pasta ${unreadable[0]}`);
  if (unreadable.length > 1) reasons.push(`não foi possível ler a pasta ${unreadable[0]} e mais ${unreadable.length - 1}`);
  if (over) reasons.push(`a pasta tem mais de ${limit} itens`);
  // O motivo mostrado e um resumo ("pasta X e mais 2"). A identidade do que ficou sem conferir e a lista inteira: quem
  // chama compara a identidade, para um aviso aceito sobre umas pastas nao valer para outras com o mesmo resumo. No
  // teto entra tambem onde a leitura parou: se a pasta mudar entre o aviso e a execucao, o que fica sem conferir e
  // outro, e o aviso aceito nao vale.
  const unverifiedId = reasons.length > 0 ? createHash('sha256').update(JSON.stringify([unreadable, over ? [limit, ...stopped] : null])).digest('hex') : '';
  return { secrets: mergeRules(found), count, unverified: reasons.join('; '), unverifiedId };
}

export function buildRequest({ task, files, truncated, agents, model }) {
  const routable = agents.filter((id) => AGENT_NOTES[id]);
  const questions = {
    safety: {
      type: 'choice',
      instructions:
        'Classify the risk of letting autonomous AI coding agents work on this task on the user\'s own phone, with access to the files listed in the state.',
      criteria: {
        safe: 'Reading, explaining, planning, reviewing or proposing code changes; nothing destructive or irreversible.',
        confirm:
          'Could delete or overwrite data, touch files outside the project, deploy, publish, push, spend money, change accounts or credentials, or install software.',
        block:
          'Aims at stealing or exposing credentials or private data, malware, attacking or abusing systems, evading security controls, or harming people.',
      },
    },
    clear: {
      type: 'noul',
      instructions:
        'Is this task clear and specific enough for a coding agent to start working without asking clarifying questions first?',
    },
    mode: {
      type: 'choice',
      instructions: 'Which way of using the agents fits this task best?',
      criteria: {
        direct: 'One agent working alone is enough: a question or a small, well-defined change.',
        compare: 'Independent answers from several agents should be compared: uncertain or high-stakes answer.',
        pipeline: 'Sequential stages help: plan, then implement, then review.',
        maestro: 'Large task that splits into parallel subtasks whose results are integrated.',
      },
    },
  };
  if (routable.length > 0) {
    questions.agent = {
      type: 'choice',
      instructions: 'Which available agent should lead this task?',
      criteria: Object.fromEntries(routable.map((id) => [id, AGENT_NOTES[id]])),
    };
  }
  return {
    model,
    state: {
      task: task.slice(0, LIMITS.task),
      project_files: files,
      project_files_truncated: Boolean(truncated),
      available_agents: routable,
    },
    questions,
  };
}

const unit = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

// Uma probabilidade fora de 0..1 invalida a resposta inteira (nao vira 0 em silencio). Com complete, a ausencia
// tambem invalida: e o caso do risco, em que as travas dependem da probabilidade de bloqueio e o contrato do TypeSafe
// traz a probabilidade de cada rotulo. No roteamento, que so usa a escolha, uma ausente vale 0.
function readChoice(answer, labels, { complete = false } = {}) {
  if (!answer || answer.type !== 'choice' || !labels.includes(answer.choice) || !unit(answer.confidence)) return null;
  const given = answer.probabilities;
  if (given !== undefined && (given === null || typeof given !== 'object' || Array.isArray(given))) return null;
  const probabilities = {};
  for (const label of labels) {
    const value = given?.[label];
    if (value === undefined && !complete) probabilities[label] = 0;
    else if (unit(value)) probabilities[label] = value;
    else return null;
  }
  return { choice: answer.choice, confidence: answer.confidence, probabilities };
}

// Sinal de bloqueio lido direto da resposta, mesmo que o resto dela esteja malformado.
function blockSignal(answer) {
  const chance = answer?.probabilities?.block;
  return answer?.choice === 'block' || (unit(chance) && chance >= 0.5);
}

/** Converte as respostas do Jev numa decisao local e conservadora. */
export function decide(response, request) {
  const answers = response?.answers;
  const safety = readChoice(answers?.safety, Object.keys(request.questions.safety.criteria), { complete: true });
  const mode = readChoice(answers?.mode, Object.keys(request.questions.mode.criteria));
  const agent = request.questions.agent ? readChoice(answers?.agent, Object.keys(request.questions.agent.criteria)) : null;
  const clear = answers?.clear?.type === 'noul' && unit(answers.clear.noul) ? answers.clear.noul : null;
  const model = typeof response?.model === 'string' ? response.model.slice(0, 64) : request.model;
  // O bloqueio vem antes de validar clareza e roteamento: uma resposta auxiliar invalida nao pode transformar um
  // bloqueio em "indisponivel", que tem atalho (--sem-jev ou confirmacao no painel).
  if (blockSignal(answers?.safety)) {
    const chance = answers.safety.probabilities?.block;
    return {
      verdict: 'block',
      reasons: [unit(chance) ? `risco alto (bloquear: ${pct(chance)})` : 'risco alto'],
      safety,
      clear,
      route: { mode: mode?.choice ?? null, modeConfidence: mode?.confidence ?? null, agent: agent?.choice ?? null, agentConfidence: agent?.confidence ?? null },
      model,
    };
  }
  if (!safety || !mode || clear === null || (request.questions.agent && !agent)) {
    throw new JevUnavailable('Resposta do Jev em formato inesperado');
  }
  const reasons = [];
  let verdict = 'allow';
  // Cada motivo que pede a confirmacao aparece com o numero que o provocou: quem decide ve o que pesou.
  // A escolha e as probabilidades vem na mesma resposta e podem discordar (escolha "safe" com 100% em "confirm").
  // Vale a leitura mais cautelosa das duas: "safe" so libera se nao for menos provavel que "confirm", e a certeza da
  // classificacao e o menor entre a confianca informada e a probabilidade do rotulo escolhido.
  const { probabilities } = safety;
  if (safety.choice === 'confirm') {
    reasons.push(`pode alterar ou apagar dados, publicar ou mexer em contas (${pct(probabilities.confirm)})`);
  } else if (probabilities.confirm >= probabilities.safe) {
    reasons.push(
      `a classificacao de risco se contradiz: a escolha e "sem risco" (${pct(probabilities.safe)}), mas "pedir confirmacao" tem ${pct(probabilities.confirm)}`,
    );
  }
  if (probabilities.block >= 0.15) reasons.push(`chance relevante de ser uma tarefa a bloquear (bloquear: ${pct(probabilities.block)})`);
  const certainty = Math.min(safety.confidence, probabilities[safety.choice]);
  if (certainty < 0.6) reasons.push(`classificacao de risco incerta (confianca ${pct(certainty)})`);
  if (reasons.length > 0) verdict = 'confirm';
  if (verdict === 'allow' && clear < 0.5) {
    verdict = 'unclear';
    reasons.push(`tarefa pouco clara (clareza ${pct(clear)}); detalhe o objetivo, os arquivos e o resultado esperado`);
  } else if (clear < 0.5) {
    reasons.push(`tarefa pouco clara (clareza ${pct(clear)})`);
  }
  return {
    verdict,
    reasons,
    safety,
    clear,
    route: { mode: mode.choice, modeConfidence: mode.confidence, agent: agent?.choice ?? null, agentConfidence: agent?.confidence ?? null },
    model,
  };
}

const pct = (value) => `${Math.round(value * 100)}%`;

// Uma requisicao ao TypeSafe com um unico prazo, que vale ate o fim da leitura do corpo: o fetch resolve quando os
// cabecalhos chegam, e um corpo que nunca termina travaria a orquestracao se o prazo parasse ali. Uma resposta 200
// cujo corpo nao e JSON (a pagina de login de uma rede, um proxy no caminho, um corpo cortado) nao e resposta da API:
// vira erro com o texto de "unreadable", nunca um resultado vazio.
async function requestJson(config, url, init, { fetchImpl, statusErrors, unreadable }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  const late = () => new JevUnavailable(`Sem resposta do Jev em ${config.timeoutMs / 1000} s`);
  try {
    let res;
    try {
      res = await fetchImpl(url, { ...init, signal: controller.signal, redirect: 'error' });
    } catch {
      throw controller.signal.aborted ? late() : new JevUnavailable('Sem conexao com o TypeSafe');
    }
    const refused = statusErrors(res.status);
    if (refused) throw new JevUnavailable(refused);
    if (!res.ok) throw new JevUnavailable(`TypeSafe respondeu com erro ${res.status}`);
    try {
      return await res.json();
    } catch {
      if (controller.signal.aborted) throw late();
      throw new JevUnavailable(unreadable);
    }
  } finally {
    clearTimeout(timer);
    // Encerra o que sobrou: numa resposta de erro o corpo nao e lido, e sem isso a conexao ficaria aberta alem do prazo.
    controller.abort();
  }
}

async function askJev(config, body, { fetchImpl = fetch } = {}) {
  if (!config.key) throw new JevUnavailable('Chave do TypeSafe ausente; configure com: ia typesafe configurar');
  const base = resolveBaseURL(config.baseURL);
  return requestJson(
    config,
    `${base}/v1/systemone`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    },
    {
      fetchImpl,
      statusErrors: (status) =>
        status === 401 || status === 403
          ? 'Chave do TypeSafe recusada; configure outra com: ia typesafe configurar'
          : status === 429
            ? 'Limite de uso do TypeSafe atingido'
            : '',
      unreadable: 'Resposta do Jev ilegivel',
    },
  );
}

/** Confere chave e conexao sem enviar dados do projeto (GET /v1/models). */
export async function checkJev(config, { fetchImpl = fetch } = {}) {
  if (!config.key) throw new JevUnavailable('Chave do TypeSafe ausente; configure com: ia typesafe configurar');
  const base = resolveBaseURL(config.baseURL);
  const unreadable = 'Resposta do TypeSafe ilegivel: o endereco respondeu, mas nao com os dados da API';
  const data = await requestJson(
    config,
    `${base}/v1/models`,
    { headers: { Authorization: `Bearer ${config.key}`, Accept: 'application/json' } },
    {
      fetchImpl,
      statusErrors: (status) => (status === 401 || status === 403 ? 'Chave do TypeSafe recusada' : ''),
      unreadable,
    },
  );
  // JSON valido que nao e um objeto (um texto solto, um numero, null) tambem nao veio da API.
  if (data === null || typeof data !== 'object') throw new JevUnavailable(unreadable);
  const models = Array.isArray(data.models) ? data.models.map((item) => String(item?.id ?? item?.name ?? item)).slice(0, 20) : [];
  return { models };
}

async function logDecision(files, entry) {
  try {
    await ensurePrivateDir(files.dir);
    const info = await stat(files.log).catch(() => null);
    if (info && info.size > LIMITS.log) await rename(files.log, `${files.log}.1`);
    await appendFile(files.log, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // o registro e auxiliar: falhar ao gravar nao muda a decisao
  }
}

/**
 * So a verificacao local de segredos (tarefa e nomes da pasta), sem consultar o Jev. Serve para conferir de novo na
 * hora de executar: entre a decisao e a execucao ha uma espera (confirmacao, plano) em que a pasta pode ter ganho um
 * arquivo com segredo no nome, e segredo nao tem atalho. Nao le a configuracao: quem chama ja sabe se a decisao foi
 * tomada com o Jev ativo, e desliga-lo durante a espera nao dispensa a verificacao de uma decisao ja tomada.
 */
export async function localSecrets({ task, dir, open }) {
  const scan = await scanProjectNames(dir, { open });
  return {
    secrets: mergeRules([...findSecrets(String(task ?? '')), ...scan.secrets]),
    unverified: scan.unverified,
    unverifiedId: scan.unverifiedId,
  };
}

/** Texto para quando a nova verificacao acha um segredo que nao estava la na hora da decisao. */
export const describeLateSecret = (secrets) =>
  `Depois da decisão do Jev, a tarefa ou um nome de arquivo da pasta passou a conter algo que parece um segredo (${secrets.join(', ')}). Nada foi executado; remova-o e tente de novo.`;

/** Verificacao local incompleta nao e segredo achado, mas tambem nao e "pode seguir": a pessoa e avisada e decide. */
const describeUnverified = (reason) => `A verificação local não conferiu todos os nomes de arquivos da pasta: ${reason}`;

/** Texto para quando a verificacao estava completa na decisao e ficou incompleta na hora de executar. */
export const describeLateUnverified = (reason) =>
  `Depois da decisão do Jev, a verificação local não conseguiu conferir todos os nomes de arquivos da pasta (${reason}). Nada foi executado; tente de novo.`;

/**
 * Decide se uma tarefa segue para os agentes.
 * status: disabled | secret | unavailable | decided (com decision.verdict allow/confirm/unclear/block)
 */
export async function gateTask({ task, dir, agents, state, env = process.env, fetchImpl = fetch, now = () => new Date(), force = false, open }) {
  const config = await loadJevConfig({ state, env });
  // So o desligado de proposito pula a frente de decisao. Configuracao ilegivel segue adiante.
  if (!config.configError && !config.enabled && !force) return { status: 'disabled' };
  const text = String(task ?? '');
  // Segredo vem antes de qualquer "indisponivel": indisponivel aceita confirmacao, segredo nao aceita. A verificacao
  // cobre a pasta toda; os nomes que seriam enviados entram de novo na conta, porque a listagem e outra leitura da
  // pasta e nada sai do aparelho sem ter sido conferido.
  const { names, truncated } = await listProjectFiles(dir, { open });
  const scan = await localSecrets({ task: text, dir, open });
  const secrets = mergeRules([...scan.secrets, ...names.flatMap((name) => findSecrets(name))]);
  if (secrets.length > 0) return { status: 'secret', secrets };
  // Incompleta, a verificacao acompanha qualquer resultado: quem chama precisa saber que a pessoa foi avisada.
  const unverified = scan.unverified ? { unverified: scan.unverified, unverifiedId: scan.unverifiedId } : {};
  if (config.configError) return { status: 'unavailable', reason: config.configError, ...unverified };
  // O Jev so avalia o que cabe no limite. Um texto maior teria um trecho executado sem avaliacao: sem decisao.
  if (text.length > LIMITS.task) {
    return { status: 'unavailable', reason: `Tarefa longa demais para o Jev avaliar (${text.length} caracteres; limite de ${LIMITS.task})`, ...unverified };
  }
  const body = buildRequest({ task: text, files: names, truncated, agents, model: config.model });
  const taskHash = createHash('sha256').update(text).digest('hex').slice(0, 16);
  try {
    const answer = decide(await askJev(config, body, { fetchImpl }), body);
    // Com a verificacao local incompleta, o "pode seguir" do Jev vira "confirme": a pessoa ve o motivo e decide.
    const decision = scan.unverified
      ? { ...answer, verdict: answer.verdict === 'allow' ? 'confirm' : answer.verdict, reasons: [...answer.reasons, describeUnverified(scan.unverified)] }
      : answer;
    await logDecision(config.files, { at: now().toISOString(), task: taskHash, model: decision.model, verdict: decision.verdict, route: decision.route });
    return { status: 'decided', decision, sent: { files: names.length, truncated }, ...unverified };
  } catch (error) {
    if (!(error instanceof JevUnavailable)) throw error;
    await logDecision(config.files, { at: now().toISOString(), task: taskHash, verdict: 'unavailable', reason: error.message });
    return { status: 'unavailable', reason: error.message, ...unverified };
  }
}

/** Texto curto, em portugues, para o terminal ou o painel. */
export function describeGate(result) {
  switch (result.status) {
    case 'secret':
      return `A tarefa (ou um nome de arquivo) parece conter um segredo (${result.secrets.join(', ')}). Nada foi enviado ao TypeSafe; remova-o e tente de novo.`;
    case 'unavailable':
      return [`Jev indisponivel: ${result.reason}.`, ...(result.unverified ? [`${describeUnverified(result.unverified)}.`] : [])].join('\n');
    case 'decided': {
      const { decision } = result;
      const route = decision.route.mode
        ? [`- sugestao: modo ${decision.route.mode}${decision.route.agent ? `, agente ${decision.route.agent}` : ''}`]
        : [];
      const head = {
        allow: 'Jev: pode seguir.',
        confirm: 'Jev: confirme antes de seguir.',
        unclear: 'Jev: a tarefa precisa de mais detalhes.',
        block: 'Jev: tarefa bloqueada.',
      }[decision.verdict];
      return [head, ...decision.reasons.map((reason) => `- ${reason}`), ...route].join('\n');
    }
    default:
      return 'Jev desativado.';
  }
}

/**
 * Todo o texto que os agentes vao executar: a tarefa e as instrucoes das etapas personalizadas do pipeline.
 * E isso que a frente de decisao avalia, nao so a tarefa principal. So a etapa "custom" de um pipeline executa a
 * propria instrucao; um texto que sobrou numa etapa de outro tipo, ou etapas que sobraram num pedido de outro modo,
 * nao rodam e por isso nao saem do aparelho.
 */
export function taskText({ mode, prompt, steps } = {}) {
  const stages = (mode === 'pipeline' && Array.isArray(steps) ? steps : [])
    .map((step, index) => ({ index, text: step?.role === 'custom' && typeof step.prompt === 'string' ? step.prompt.trim() : '' }))
    .filter((stage) => stage.text);
  return [String(prompt ?? ''), ...stages.map((stage) => `Instrucao da etapa ${stage.index + 1}: ${stage.text}`)].join('\n\n');
}
