# Politica de seguranca (Security policy)

*English summary: report vulnerabilities privately through GitHub's "Report a
vulnerability" form on the Security tab, not through public issues. The sections
below describe what this project does, what it does not do, and its known
security limitations.*

## Como reportar uma vulnerabilidade

**Nao abra uma issue publica com detalhes de uma vulnerabilidade.**

1. Abra a aba **Security** do repositorio e escolha **Report a vulnerability**
   (relato privado do GitHub):
   <https://github.com/micheljatuba/AI-Termux-Android/security/advisories/new>
2. Se essa opcao nao estiver disponivel, abra uma issue pedindo um canal
   privado, **sem** detalhes tecnicos, e aguarde contato.

Inclua a versao do Android e do Termux, o comando executado, o impacto esperado
e como reproduzir. Nunca inclua credenciais reais; use valores ficticios.

O projeto e mantido de forma voluntaria: nao ha prazo garantido de resposta, mas
relatos de seguranca tem prioridade sobre qualquer outra mudanca.

## Versoes suportadas

Somente o branch `main` (e a ultima versao marcada, quando existir) recebe
correcoes de seguranca.

## O que o projeto faz

- Instala as CLIs oficiais dos agentes em um Linux dedicado (`termux-ai`), sem
  root real no Android.
- Nao pede, le, copia nem envia suas credenciais. Cada agente guarda o proprio
  login dentro do Linux dedicado.
- Nao desativa sandboxes, nao habilita aprovacao irrestrita e nao abre acesso
  SSH/ADB.
- Nao sobrescreve comandos, Linux ou configuracoes de outra origem.
- Fixa as versoes do Codex, Copilot, Claude Code e OpenCode.

## Handoff entre aparelhos (experimental)

`ia handoff` e `ia continuar` movem **trabalho em andamento** entre aparelhos
usando um branch dedicado do seu repositorio privado no GitHub.

Garantias implementadas e cobertas por testes automatizados:

- So envia depois que o GitHub confirma que o repositorio e privado. Remoto
  publico, nao verificavel ou com credenciais na URL e recusado.
- Seu branch, arquivos e indice nao sao alterados. Os commits sao montados sem
  hooks; o envio usa `git push` normal, entao um hook `pre-push` seu, se existir, roda.
- Escreve somente em `refs/heads/ia/handoff/*`, em um branch novo, sem
  force-push. Um handoff existente nunca e sobrescrito.
- Nao envia `.env*`, chaves, `.npmrc`, `.netrc`, bancos locais, pastas de
  credenciais dos agentes (`.claude`, `.codex`, `.copilot`, `.gemini`,
  `.local/share/opencode`, `.config/gh`, `.ssh`, `.aws`) nem `node_modules`.
- Varre tokens e chaves de formato conhecido nos arquivos alterados, nos commits
  locais ainda nao publicados e na nota. Ao encontrar, aborta sem imprimir o
  valor.
- Limita o envio a 2000 arquivos e 5 MiB por arquivo.
- Ao continuar, recusa handoffs de outra identidade git, nao sobrescreve
  alteracoes pendentes nem branches locais, e trata a nota como dado. Exige
  identidade git configurada (`user.name` e `user.email`).

Limites que voce precisa conhecer:

- **A varredura e uma rede de seguranca, nao uma garantia.** Segredos sem formato
  conhecido (por exemplo, uma senha em texto comum) passam. Mantenha o
  `.gitignore` em dia e use um repositorio de teste primeiro.
- **A checagem de autoria protege contra engano, nao contra um colaborador
  mal-intencionado:** o e-mail do autor de um commit pode ser forjado por quem tem
  acesso de escrita. Trate um handoff como qualquer codigo vindo do repositorio:
  revise `git diff` e `git status` antes de executar ou pedir ao agente que execute.
- Repositorio privado nao significa que so voce enxerga: colaboradores e
  integracoes com acesso ao repositorio enxergam os branches `ia/handoff/*`.
  Apague-os quando nao precisar mais: `git push origin --delete ia/handoff/<aparelho>/<data>`.
- A confirmacao de visibilidade usa o GitHub CLI e o remoto `github.com`. Outros
  remotos exigem `--allow-unverified-remote`, por sua conta e risco.
- Ainda nao foi validado em Android/PRoot.

## Servicos locais no navegador (`ia web`)

O painel (porta 7690), o terminal com menu (7680) e o EmbeddingGemma (8085)
escutam somente em `127.0.0.1`. Isso impede o acesso de outros aparelhos, mas
**nao de outros apps do mesmo Android**: qualquer app com permissao de internet
alcanca `127.0.0.1`. Por isso:

- os tres servicos exigem o mesmo token privado (`~/.local/share/termux-ai/web/token`,
  arquivo 600 em pasta 700): no caminho do link ou, no endpoint compativel com
  OpenAI, em `Authorization: Bearer <token>`. Sem token a resposta e 404;
- o painel confere `Host` e `Origin`, e o EmbeddingGemma confere `Host`, contra
  DNS rebinding; requisicoes com corpo que nao seja JSON sao recusadas;
- um servico de versao anterior que ainda rode sem token e encerrado e reiniciado
  com token no proximo `ia web start`;
- um `ia web start` ou `ia web stop` roda por vez (trava `flock` em
  `~/.local/share/termux-ai/web/lock`). Dois ao mesmo tempo viam ambos o
  servico parado e iniciavam dois processos: o que perdia a porta encerrava, e
  o arquivo de PID podia ficar com o PID dele, deixando o outro ativo e fora do
  alcance do `ia web stop`. Quem nao consegue a vez em 2 minutos desiste com
  um erro, sem mexer em nada. Onde o `flock` nao funcionar o comando segue sem
  a trava, como antes dela; nesse caso so a chamada que iniciou o processo do
  painel grava com que codigo ele subiu, para o aviso de painel desatualizado
  nao sumir por engano.

Quem tiver o link com token controla os agentes e os terminais: trate-o como uma
senha. O historico do navegador guarda o link; para trocar o token, siga a secao
"Acesso pelo navegador" do README.

## Frente de decisao com TypeSafe Jev (opcional, desligada por padrao)

Quando ativada (`ia typesafe configurar`), cada orquestracao consulta a API
externa do TypeSafe (`https://api.typesafe.ai`) antes de rodar os agentes:

- sai do aparelho: o texto da tarefa e os nomes de ate 300 arquivos da pasta
  (ate 3 niveis), nunca o conteudo; nomes de credenciais, pastas ocultas e
  `node_modules` ficam de fora; um segredo conhecido na tarefa ou num nome
  impede o envio; quando a lista vai parcial (limite de quantidade, pasta
  alem da profundidade ou pasta que nao pode ser lida), isso e dito ao Jev.
  Para montar essa lista sao lidos no maximo 5 mil itens, somando todas as
  pastas: uma pasta com dezenas de milhares de arquivos nao e carregada na
  memoria para dela sairem 300 nomes, e a lista sai marcada como parcial.
  Atingido esse numero, as pastas que sobraram nem sao abertas;
- o pedido escolhido a mao (comparar, pipeline, maestro) e conferido antes
  da consulta ao Jev: agente desconhecido ou nao instalado, comparacao com um
  agente so ou etapa invalida param ali, sem enviar a tarefa nem os nomes de
  arquivos e sem pedir confirmacao de uma execucao que nao aconteceria. No
  modo auto a consulta vem antes, porque e a decisao que escolhe o plano;
- cada motivo de um pedido de confirmacao aparece com o numero que o
  provocou. Uma tarefa com 20% de chance de ser das que devem ser bloqueadas
  mostra esses 20%, e nao so a confianca alta da classificacao;
- a resposta de risco traz a escolha e a probabilidade de cada rotulo, e as
  duas podem discordar (escolha "sem risco" com 100% em "pedir
  confirmacao"). Vale a leitura mais cautelosa: a escolha "sem risco" so
  libera quando ela nao e menos provavel que "pedir confirmacao", e a
  certeza usada e a menor entre a confianca informada e a probabilidade do
  rotulo escolhido. Uma resposta que se contradiz pede confirmacao e mostra
  os dois numeros; o bloqueio continua vindo antes de tudo;
- a verificacao de segredos nos nomes nao usa esses limites de envio: ela
  confere o nome de tudo o que aparece na pasta (arquivos, pastas, itens
  ocultos, arquivos de credencial e atalhos), em qualquer profundidade, ate
  50 mil itens. So o conteudo das pastas ocultas e de `node_modules` nao e
  percorrido, e um atalho nao e seguido;
- quando essa verificacao nao consegue terminar (uma pasta que nao pode ser
  lida, ou mais de 50 mil itens), a pasta nao e tratada como vazia: o motivo
  aparece junto com a decisao, o "pode seguir" do Jev vira pedido de
  confirmacao e nada roda sem a pessoa aceitar (no terminal sem teclado,
  `--confirmar`). Um segredo encontrado no que foi lido continua sem atalho.
  A confirmacao vale para o que ficou sem conferir na hora do aviso: se, na
  hora de executar, a verificacao ficar incompleta por outro motivo, deixar
  outras pastas sem conferir (ou ficar incompleta depois de uma decisao em
  que estava completa), nada roda, porque a pessoa nao tinha sido avisada
  disso. A comparacao usa a lista inteira de pastas e erros, e nao o resumo
  mostrado ("pasta X e mais 1"), que seria igual para pastas diferentes.
  Quando o motivo e o teto de 50 mil itens, entra tambem onde a leitura
  parou: a pasta que estava sendo lida, o primeiro item nao conferido e as
  pastas que ainda faltavam. Se a pasta mudar entre o aviso e a execucao e a
  leitura parar em outro ponto, o que fica sem conferir e outro e nada roda
  ate um novo aviso ser aceito;
- seguir sem a decisao do Jev e seguir com a verificacao local incompleta sao
  dois riscos, e cada um pede o seu aceite: `--sem-jev` aceita so o primeiro.
  Com o Jev indisponivel e a verificacao incompleta, sem terminal e preciso
  `--sem-jev` e `--confirmar`; no terminal, a pergunta nomeia o que falta
  aceitar;
- a chave fica em arquivo 600 (pasta 700) ou em `TYPESAFE_API_KEY`, nunca e
  exibida, e so vai no cabecalho `Authorization` para o endereco HTTPS
  configurado; redirecionamentos sao recusados;
- a chave e so do hub. Os agentes da orquestracao e as sessoes abertas pelo
  painel (inclusive o terminal) recebem o ambiente sem `TYPESAFE_API_KEY` e
  sem `TERMUX_AI_HUB_TOKEN`, mesmo quando o tmux ja estava rodando com elas:
  o programa de outro provedor nao precisa dessas credenciais. Limite: se a
  chave e exportada no `~/.profile` ou no `~/.bashrc`, o shell de cada sessao
  le o arquivo de novo e a variavel volta. Prefira `ia typesafe configurar`,
  que guarda a chave em arquivo privado;
- falha fechada: sem decisao valida do Jev, nada segue sem confirmacao
  explicita; um bloqueio nao tem atalho para ignorar, mesmo que o resto da
  resposta do Jev venha malformado; a verificacao do painel e feita no servidor,
  nao so na interface;
- contam como "sem decisao valida": configuracao do Jev ilegivel (so a ausencia
  do arquivo significa desligado), tarefa acima de 8.192 caracteres (nada e
  avaliado pela metade), probabilidade fora de 0 a 1 ou ausente na avaliacao
  de risco e resposta que nao chega inteira dentro do prazo; o modo auto nao
  roda sem decisao;
- um painel aberto antes de uma atualizacao segue com o codigo antigo (sem a
  frente de decisao) ate ser reiniciado; o instalador, `ia web start`,
  `ia web status` e `ia typesafe configurar` avisam, comparando o codigo
  instalado com o que o painel carregou ao subir. Ele nao e reiniciado
  sozinho, porque isso encerraria as sessoes de agente abertas. Se uma
  atualizacao trocar arquivos enquanto o painel sobe, nao da para saber qual
  codigo ele carregou: o painel fica marcado como desatualizado ate ser
  reiniciado;
- a lista de modelos permitidos (`ia orquestrar modelos`) vale em todos os
  modos, no terminal e no painel: agente com lista nunca roda no modelo padrao
  da conta, e o navegador nao consegue mudar a lista. Se o arquivo da lista
  ficar ilegivel ou tiver uma entrada invalida, nenhuma execucao comeca (e a
  tarefa nao e enviada ao TypeSafe) ate a lista ser refeita; so a falta do
  arquivo significa "sem lista". O reparo e `ia orquestrar modelos limpar`,
  que apaga todas as listas de proposito;
- alterar a lista de modelos ou a configuracao do Jev le o arquivo, muda e
  grava de volta. Isso acontece sob uma trava, e cada gravacao usa um arquivo
  temporario so dela: dois comandos ao mesmo tempo (dois terminais) nao gravam
  um por cima do outro, o que tiraria em silencio a lista de um agente ou
  desfaria a ativacao do Jev. A trava de um processo que morreu e retirada
  sozinha; qualquer outra nao e tocada, e depois de 5 segundos o comando para
  sem alterar nada e mostra como remove-la. Quem le (uma execucao comecando)
  nao espera a trava: ve o arquivo antigo ou o novo, sempre inteiro;
- os comandos que mexem na chave do TypeSafe e na configuracao
  (`ia typesafe configurar`, `esquecer` e `ativar`) mudam as duas coisas
  dentro dessa mesma trava, como uma alteracao so. Com dois terminais ao mesmo
  tempo, `esquecer` nunca avisa "chave apagada" com uma chave que o outro
  gravou no meio do caminho, e a frente de decisao nao fica ativa sem chave:
  um comando entra inteiro antes ou inteiro depois do outro. Se a trava nao
  sair, o comando para sem apagar nem gravar nada. `esquecer` grava a
  desativacao antes de apagar a chave: se a gravacao falhar (disco cheio),
  nada mudou, e se a chave nao puder ser apagada a frente fica desligada,
  nunca ativa e sem chave;
- a deteccao de segredos roda antes de qualquer resultado "sem decisao",
  inclusive o de configuracao ilegivel: `--sem-jev` e a confirmacao do painel
  nunca liberam uma tarefa com credencial. So o Jev desligado de proposito
  (`ia typesafe desativar`) roda sem essa verificacao;
- a deteccao de segredos cobre tambem chaves JSON entre aspas, valores sem
  aspas (`API_KEY=...`) e cabecalhos `Bearer`, inclusive valores com pontuacao
  (`!`, `@`, `#`, `$`, `&`) e com escapes (`\"`, `\!`). Referencias como
  `${VAR}`, `<sua-chave>` e valores mascarados (`********`) nao contam. Letra
  e digito de qualquer escrita contam: uma senha so com caracteres chineses,
  cirilicos ou acentuados e uma senha, e so um valor feito apenas de sinais e
  tratado como mascarado. Vale com e sem aspas: sem elas, o valor e lido com
  as letras e os digitos de qualquer escrita e com os simbolos fora do ASCII
  que um teclado escreve (`€`, `£`, `§`, `°`), e continua precisando de letra
  e digito e de 20 caracteres. Aspas tipograficas (`senha: “valor”`, texto
  colado de um documento) so marcam o trecho, como a crase: o valor dentro
  delas segue a regra do valor sem aspas;
- o nome precisa guardar o segredo, e nao descreve-lo. Nome que termina numa
  palavra como `file`, `path`, `url`, `name`, `field`, `type`, `ref` ou
  `version`, separada por `_` ou pela maiuscula (`token_file`, `secret_name`,
  `password_field`, `tokenUrl`), diz onde o segredo esta ou como ele e, e o
  valor dele nao e julgado. Ficam fora dessa lista, de proposito, `id`,
  `key`, `hash`, `value` e `header`, e o nome escrito sem separador
  (`tokenfile`). Palavras que so contem a palavra-chave (`tokenizer`,
  `tokenization`, `secretaria`) tambem nao sao nome de segredo, mas o resto
  do nome ainda conta (`tokenizerApiKey`, `tokenizer_token`);
- o nome do campo e ligado ao valor por `:` ou `=`, pelos operadores de
  atribuicao compostos (`:=`, `::=`, `?=`, `||=`, `??=`), pelo nome usado como
  indice (`config['password'] = ...`), por uma anotacao de tipo
  (`password: str = ...`, `API_KEY: &str = ...`), pela seta de PHP e Ruby
  diante de um valor entre aspas (`'password' => '...'`) e por um elemento XML
  (`<password>...</password>`, `<string name="api_key">...</string>`);
- o valor entre aspas triplas (`password = """Senha...1234"""`, tambem com
  `'''`, escapadas dentro de JSON e com o valor numa linha propria) e o
  literal de bytes ou unicode (`SECRET_KEY = b"Senha...1234"`, `u'...'`)
  seguem a regra do valor entre aspas;
- um valor sem aspas que so comeca com `$` ou `%` (`token: $Senha!1234...`,
  um hash `$2b$12$...`) conta como credencial. So fica de fora a referencia
  simples a variavel: `$NOME`, `$NOME/caminho`, `$objeto.campo` e `%NOME%`;
- tambem so apontam para o valor, sem aspas: a leitura do ambiente ou de um
  objeto de nome conhecido (`process.env.S3_SECRET_KEY`, `os.environ.X`,
  `self.cliente.token`, `config.x`), a chamada de metodo
  (`cliente.oauth2.fetch_token()`: nomes ligados por ponto diante de `(`) e o
  caminho de arquivo que parte da pasta atual, da de cima ou de uma pasta
  conhecida do sistema (`./segredos/token2.txt`,
  `/home/user/.config/app/token2.txt`). As duas listas sao fechadas: um
  token tambem pode ter so pontos e letras, e uma chave em base64 pode
  comecar com `/`, e esses continuam detectados;
- entre aspas, a referencia seguida de caminho ou de campos tambem so aponta
  (`"$HOME/.config/app/token-2024.txt"`, `"${HOME}/.config/..."`,
  `"$config.banco.senha"`). O campo e so nome: `"$tr0ng.Senha-2024-xyz"`
  continua sendo uma senha. Cada trecho do valor e visto sozinho, antes de
  qualquer emenda, e o que vem depois de outra referencia ainda e julgado
  (`"$HOME/pasta${A}Senha...1234"`). Quando todas as chaves foram lidas e
  sobram menos de 20 caracteres fora das referencias, o valor e feito de
  referencias e nao conta (`"${XDG_CONFIG_HOME:-$HOME/.config}/app/x.txt"`);
  com chaves que a leitura nao entende (`${VAR:?mensagem}`), o valor inteiro
  continua julgado pelo tamanho, como antes;
- uma referencia nao leva junto o texto literal colado nela: o que sobra do
  valor sem as referencias e julgado como qualquer outro valor. Vale para
  `%NOME%Senha...1234` (com ou sem aspas: num valor que comeca com `%NOME%`,
  conta o texto que sobra sem as referencias, entao `"%NOME%-sufixo"` so
  aponta para o valor), para o texto entre duas referencias
  (`"${A}Senha...1234${B}"`, tambem com `{{a}}`, `<a>` e `[a]`) e para o
  valor padrao de `${NOME:-padrao}`, inclusive um dentro do outro (ate 8
  niveis; alem disso o valor e tratado como credencial). Um valor com
  `${...}` e lido inteiro, ate as chaves se fecharem: contam o valor padrao
  entre aspas (`${PGPASS:-"Senha...1234"}`, tambem quando as mesmas aspas
  envolvem o valor todo) e o texto antes, entre e depois das chaves
  (`${PREFIXO:-dev}Senha...1234`, `dev${NOME:-Senha...1234}`), com ou sem
  aspas, dentro de crases e num elemento XML. Sem aspas, o valor acaba no
  primeiro espaco ou no fim do texto, e as chaves ainda abertas contam como
  fechadas ali. Continuam de fora o separador curto entre referencias
  (`%USUARIO%-%DOMINIO%`, `"${A}:${B}"`), o valor padrao curto
  (`${PGPASS:-postgres}`), o que e outra referencia, um endereco ou um
  comando (`${TOKEN:-$(comando)}`), e o caminho ou campo depois da chave
  (`${NOME}/caminho`, `${NOME}.campo`, tambem dentro de um valor padrao:
  `${ARQUIVO:-${HOME}/.config/x}`);
- num cabecalho `Authorization`, o que vem depois de `Bearer` ou de `Basic`
  conta como credencial mesmo so com letras, com 20 caracteres ou mais; depois
  de `Token` ou `ApiKey`, que tambem sao palavras comuns, conta com letra e
  digito. Fica de fora o marcador em maiusculas com sublinhado
  (`YOUR_ACCESS_TOKEN_HERE`). Fora de um cabecalho, so `Bearer` seguido de um
  valor com letra e digito e credencial, para uma frase nao ser barrada;
- o cabecalho e reconhecido na forma direta (`Authorization: Basic ...`) e
  quando o esquema abre um texto entre aspas com o nome logo antes, qualquer
  que seja a ligacao: virgula (`.set('Authorization', 'Bearer ...')`), indice
  (`headers["Authorization"] = "Basic ..."`), aspas escapadas de JSON, seta
  (`'Authorization' => '...'`), diretiva de nginx ou Apache
  (`proxy_set_header Authorization "Basic ..."`) ou uma chamada em volta do
  valor. Valem tambem o nome depois do valor em Swift e Objective-C
  (`setValue("Basic ...", forHTTPHeaderField: "Authorization")`) e o esquema
  separado da credencial em .NET
  (`new AuthenticationHeaderValue("Basic", "...")`);
- credencial em endereco (`esquema://usuario:senha@host`) e detectada com o
  esquema em maiusculas ou minusculas, com o usuario vazio
  (`redis://:senha@host`) e com as barras escapadas de JSON (`https:\/\/...`).
  So o texto literal da senha conta: uma referencia inteira
  (`${DB_PASSWORD}`, `$DB_PASSWORD`, `%DB_PASSWORD%`, `{{senha}}`, `<senha>`,
  `[oculto]`) e um valor mascarado (`********`) nao sao a credencial. O texto
  colado a uma referencia (`${DB_PASSWORD}S3cret`) e o valor padrao
  (`${DB_PASSWORD:-postgres}`) contam, e a senha comeca no primeiro `:` fora
  de `${...}` (o de `${DB_USER:-app}` faz parte do usuario). Sem chaves, so o
  nome em maiusculas e lido como variavel: `$ecret` pode ser a senha e conta.
  Com mais de um `@`, o usuario e a senha vao ate o ultimo `@` antes da
  primeira `/`, `?` ou `#`, como um analisador de URL le: em
  `https://app:${PREFIXO}@Senha2024@host` a senha e `${PREFIXO}@Senha2024`,
  e o texto literal dela conta. A leitura ate o primeiro `@` tambem vale,
  porque aceita `?` e `#` na senha (`postgres://app:Senha#2024@db`). O
  endereco entre aspas termina na aspa que o fecha: em
  `{"url":"https://app:${SENHA}@host","email":"ana@empresa.dev"}` o `@` do
  e-mail e de outro campo e nao conta. As mesmas aspas, num comando de shell,
  colam pedacos de um endereco so (`curl "https://app":Senha@db` abre
  `https://app:Senha@db`), e nada no texto diz qual das duas leituras vale.
  Por isso o corte so acontece quando o texto tem forma de dados compactos
  (JSON) dos dois lados do endereco, e em qualquer outro caso o trecho e lido
  inteiro: a aspa que abre o endereco vem logo depois de `:`, `,`, `[` ou
  `{`; dentro das aspas ha um endereco completo, terminado em host com porta
  ou sem; e depois da aspa que fecha vem um separador seguido de outros
  textos entre aspas ou numeros, com o `@` dentro de um texto entre aspas.
  Onde cada texto fecha segue a escrita do JSON: antes da aspa as barras
  contam aos pares (`"C:\\"` termina em barra e fecha ali; em `"a\"b"` a
  aspa e parte do texto), e nos dados escritos com barra (`\"url\":...`)
  cada barra vem dobrada. Quando a conta nao fecha, o trecho e lido inteiro:
  aspa simples depois de barra (num shell ela fecha o texto, em codigo e
  parte dele) e aspa sem barra no meio de dados escritos com barra.
  Consequencia aceita: em `{"url":"https://app:1234","senha":"Senha@db"}` o
  segundo texto e lido como outro campo, e nao como o resto de uma senha.
  Limites conhecidos, que seguem barrados: o endereco sem aspas e sem espaco
  depois dele (`url=https://app:${SENHA}@host,email=ana@empresa.dev`), o
  endereco no meio de um texto entre aspas, a aspa que abre depois de espaco
  ou de `=`, codigo e HTML (`abrir("https://...");avisar("ana@empresa.dev")`),
  o apostrofo com barra entre aspas simples (`'it\'s'`) e o host IPv6 entre
  colchetes;
- limites conhecidos dessa deteccao, que e uma lista de formatos e nao uma
  garantia: valor com menos de 20 caracteres, senha com espacos, nome de
  campo fora da lista (`password`, `passwd`, `senha`, `secret`, `token`,
  `api_key`), senha passada como opcao de comando separada por espaco
  (`--password valor`, `curl -u usuario:senha`), valor passado como argumento
  separado do nome (`define('DB_PASSWORD', '...')`), comparacao com um valor
  literal (`password == "..."`, que em codigo real compara constantes e por
  isso nao e barrada), chave posta direto no
  cabecalho `Authorization`, sem esquema e sem um formato conhecido,
  credencial passada a uma funcao que monta o cabecalho
  (`setBearerAuth("...")`, `HTTPBasicAuth("usuario", "senha")`), senha
  com a forma exata de uma referencia, com ou sem aspas (`$` seguido so de
  letras, digitos e sublinhado, e tambem `$nome/caminho` e `$nome.campo`),
  valor entre aspas que comeca com `%NOME%` e tem menos de 20 caracteres
  fora das referencias (`"%NOME%Senha2024"`), senha de endereco com a forma
  de uma variavel em maiusculas (`$SENHA`), escrita inteira dentro de um
  marcador (`<Senha2024>`, `[Senha2024]`) ou feita so de sinais,
  valor sem aspas que comeca como leitura de objeto conhecido (`self.`,
  `config.`, `process.env.`) ou como caminho (`./`, `../`, `/home/`, `/etc/`
  e as outras pastas da lista), nomes ligados por ponto seguidos de `(`,
  valor guardado num nome que termina em palavra descritiva
  (`token_file = "Senha...1234"`), valor escrito inteiro dentro de um marcador de
  exemplo (`"<Senha...1234>"`, `"[Senha...1234]"`, `"{{Senha...1234}}"`),
  valor que comeca como endereco (`"esquema://..."`, sem usuario e senha),
  texto depois de `${NOME}/` ou `${NOME}.` (lido como caminho ou campo),
  texto entre aspas colado a uma referencia, fora das chaves
  (`${NOME}"Senha...1234"`, `$NOME"Senha...1234"`) e o que vem depois de um
  espaco dentro das chaves (`${NOME:-duas palavras}Senha...1234`), literal
  bruto ou formatado (`r"Senha...1234"`, `f"Senha...1234"`, quase sempre uma
  expressao regular ou um modelo) e outros prefixos e delimitadores de texto
  (`@"..."`, `r#"..."#`, `%q(...)`) passam. No sentido contrario, um trecho
  sem espacos com 20 caracteres ou mais, letra e digito, logo depois de um
  nome como `senha:` ou `token:`, e barrado mesmo sendo uma frase: acontece
  em linguas escritas sem espaco entre as palavras, e a saida e reescrever o
  trecho. Nao cole credenciais na tarefa;
- segredo nao tem atalho em nenhum momento: a verificacao local (tarefa e
  nomes de arquivos) e repetida logo antes de iniciar, sem nova consulta ao
  Jev, tanto na tarefa que o Jev liberou quanto na que a pessoa confirmou, no
  painel e no terminal. Um arquivo com token no nome que aparecer na pasta
  enquanto o TypeSafe responde, ou enquanto a pessoa decide, impede a
  execucao. So o Jev desligado de proposito roda sem essa verificacao, e o
  que vale e o estado dele na hora da decisao: desliga-lo em outro terminal
  durante a espera nao dispensa a verificacao de uma decisao ja tomada. No
  painel, um pedido que chega com uma confirmacao que nao vale mais (vencida,
  ja usada ou de outro pedido) e encontra o Jev desligado e recusado, em vez
  de virar um pedido novo sem verificacao: quem confirma acha que esta
  aceitando a decisao que viu. Enviado de novo, sem confirmacao, ele segue
  como qualquer pedido com o Jev desligado;
- o Hermes nao le arquivos, mas pode receber texto que veio deles: como juiz
  de uma comparacao, ao integrar as subtarefas do maestro e nas etapas de um
  pipeline depois da primeira, o pedido traz respostas de agentes que leram o
  projeto. Nesses papeis ele roda sem nenhuma ferramenta de rede (so a lista
  de tarefas interna, `-t todo`), para que uma instrucao plantada num arquivo
  nao consiga mandar o trecho citado para um endereco externo. As ferramentas
  `web` e `search` ficam so para os papeis em que o pedido e a tarefa escrita
  pela pessoa (plano do maestro, primeira etapa). A subtarefa do maestro
  tambem entra nessa regra quando o coordenador le arquivos
  (`maestro -a hermes -c claude`): o texto dela foi escrito por quem leu o
  projeto, e o Hermes que a recebe roda sem rede; com o Hermes coordenando,
  o texto da subtarefa nao tem como trazer o que esta no projeto. Alem
  disso, ele roda numa pasta vazia, criada para cada execucao e apagada no
  fim, e nao na pasta do projeto: dentro dela ele carregaria o `AGENTS.md`
  do repositorio como instrucao, que ele le da raiz Git ate a pasta de
  trabalho. Por isso a pasta vazia precisa ficar fora do projeto e de
  qualquer repositorio Git, com os atalhos ja resolvidos: se `TMPDIR`
  aponta para dentro do projeto (ou de um repositorio), o Hermes nao roda e
  a mensagem diz para apontar `TMPDIR` para outro lugar. Se a pasta nao
  puder ser criada, ele tambem nao roda, e uma execucao cancelada antes de
  o processo comecar (inclusive enquanto a pasta e criada) nao o inicia.
  Limites: isso
  nao foi validado com um Hermes de verdade (a leitura foi do codigo-fonte
  da versao 1.0.6); uma pasta de trabalho configurada no proprio Hermes
  (`terminal.cwd`) continua valendo; os outros agentes leem o projeto por
  desenho, com as ferramentas de rede que a CLI de cada um tiver; e tudo isso
  vale para a orquestracao (`ia orquestrar` e a aba Orquestrar do painel). A
  sessao interativa do Hermes (`ia hermes`, a opcao do menu ou um cartao do
  painel) abre na pasta escolhida, com as ferramentas dele;
- no painel, a confirmacao vale so para o que foi mostrado: o mesmo pedido,
  a mesma pasta e a mesma lista de modelos dos agentes que participam. Se a
  lista mudar entre o aviso e a confirmacao (outro modelo, outra ordem, lista
  apagada ou criada), o codigo antigo nao serve e a decisao e refeita: sem
  isso a tarefa iria para um modelo, e no OpenCode para um provedor, que nao
  estava em vigor quando a pessoa confirmou. Isso vale tambem quando a
  decisao refeita libera o pedido: uma confirmacao que nao vale mais (vencida,
  ja usada, ou de outro pedido ou outra lista) nunca inicia uma execucao. O
  pedido volta com a decisao nova para confirmar ou, se ela libera, com o
  aviso para enviar de novo. No terminal a lista e lida uma vez, antes da
  decisao, e e essa que a execucao usa;
- a busca de segredos tem trabalho limitado, entao uma tarefa enorme colada ou
  recebida por pipe nao trava o terminal nem o painel. No terminal, a entrada
  padrao e lida ate 1 MB e a tarefa acima de 32 KB para antes da busca, em
  todos os comandos (no painel o pedido ja era validado antes). As regras
  percorrem o texto uma vez; a que le o valor ligado a um nome de segredo
  parte de cada nome e anda ate o fim do valor, e num texto montado para isso
  (centenas de nomes de segredo dentro das chaves de um mesmo valor, sem
  espaco) essas leituras passariam umas por cima das outras, com o tempo
  crescendo com o quadrado do tamanho. Elas tem um teto de trabalho
  proporcional ao tamanho do texto, com folga de mais de dez vezes sobre o que
  um texto comum gasta. Esgotado o teto, a busca para e o texto conta como
  segredo: o que nao foi conferido nao segue;
- no terminal, as opcoes de escolha manual (`-a`, `-j`, `-e`, `-c`, `-n`)
  valem so no modo a que pertencem. Em outro modo, inclusive no auto, o
  comando para antes de consultar o Jev em vez de ignora-las: quem passa
  `-a claude` nao tem a tarefa enviada a outros provedores;
- no painel, o Jev avalia exatamente o que sera executado: o pedido e
  validado antes do envio (um pedido invalido nao sai do aparelho) e so entram
  a tarefa e as instrucoes das etapas personalizadas de um pipeline. O texto
  de uma etapa de outro tipo, ou etapas que sobraram num pedido de outro
  modo, nao rodam e nao sao enviados. A confirmacao e um codigo de uso unico, com validade de 5
  minutos, preso ao pedido e a decisao mostrados: o servidor nao aceita um
  "confirmado" generico nem reaproveita o codigo em outro pedido;
- nenhuma instrucao e cortada em silencio: a instrucao de uma etapa
  personalizada com mais de 4000 caracteres e recusada (antes era cortada, e o
  agente nao recebia o final dela, onde costumam ficar as restricoes), e uma
  subtarefa do coordenador acima desse limite invalida o plano. O que voce
  escreveu e o que o Jev avalia chega ao agente inteiro, ate o fim;
- os marcadores de uma etapa personalizada (`{{tarefa}}`, `{{anterior}}`,
  `{{passoN}}`) sao preenchidos na hora de rodar, e so o texto inserido por
  eles pode encolher, com o aviso `[... truncado ...]`: a instrucao
  preenchida tem 40 KB, e o espaco que sobra do seu texto e dividido em
  partes iguais entre os marcadores. Uma instrucao com marcadores demais
  (menos de 2 KB para cada um) e recusada antes de qualquer agente rodar. A
  tarefa e o resultado da etapa anterior ja vao inteiros no mesmo pedido;
- a decisao e um filtro adicional, **nao uma garantia**: a classificacao de um
  modelo pode errar. Ela nao substitui as permissoes dos agentes nem a sua
  revisao.

## Limitacoes conhecidas da instalacao

Descritas aqui para que voce possa decidir com informacao completa:

- **PRoot nao e um sandbox de seguranca.** Os agentes acessam os arquivos
  disponiveis ao Termux. Mantenha backups.
- **Claude Code:** o instalador baixa `https://claude.ai/install.sh` por HTTPS e
  o executa, pedindo uma versao fixa. Nao ha verificacao de hash desse script:
  a confianca esta no TLS e no dominio do fornecedor.
- **Antigravity:** a URL do pacote e restrita ao dominio oficial e o SHA-512 do
  manifesto e conferido com o binario. Manifesto e pacote vem da mesma origem:
  isso protege contra corrupcao e desvio de dominio, **nao** contra o
  comprometimento da propria origem.
- **Hermes Agent (opcional):** instalado pelo script oficial
  `https://hermes-agent.nousresearch.com/install.sh`, por HTTPS e sem verificacao
  de hash, como o do Claude Code.
- **EmbeddingGemma (opcional):** `sentence-transformers`, `fastapi`, `uvicorn` e
  todas as dependencias deles sao instalados pelo pip a partir de
  `scripts/embeddinggemma-requirements.txt`: cada pacote na versao exata, com o
  hash do arquivo conferido antes de instalar, e nada e compilado no aparelho.
  O PyTorch e o unico que nao vem do PyPI: vem do site oficial dele
  (`download.pytorch.org`), na versao so de CPU, pelo endereco direto de cada
  arquivo e com o hash conferido do mesmo jeito. O do PyPI exige cerca de 3 GiB
  de bibliotecas de GPU que o aparelho nao usa.
  Cada execucao reinstala todos os pacotes da lista, inclusive sobre um ambiente
  criado antes de a lista existir: o pip, sozinho, aceitaria sem conferir o que
  ja estivesse instalado na versao fixada. Pacotes de fora da lista que ja
  estivessem em `~/.venv-ai` sao removidos, inclusive os que a lista so preve
  para outra versao do Python, e a lista e instalada de novo em seguida: o
  ambiente fica so com pacotes de hash conferido, mais o pip e o que veio com
  o proprio ambiente.
  Isso protege contra uma publicacao trocada ou adulterada depois que a lista
  foi gerada, **nao** contra um pacote que ja estivesse comprometido na versao
  fixada. A lista envelhece: as correcoes de seguranca desses pacotes so chegam
  quando ela e gerada de novo.
- **Pacotes npm** (Codex, Copilot, OpenCode) usam versao fixa e a verificacao de
  integridade do registro npm, sem lockfile proprio.
- **Imagem base:** `node:24-bookworm-slim` e referenciada por tag, nao por
  digest.
- Atualizacoes dos fornecedores (`claude update`, `agy update`, `opencode upgrade`)
  executam codigo deles, fora do controle deste projeto.

## Boas praticas para quem usa

- Revise `install.sh` e `scripts/` antes de executar; clone o repositorio completo.
- Digite chaves somente no prompt oficial do agente. Nao as coloque em arquivos
  do projeto.
- Nao publique backups do Linux dedicado: eles podem conter credenciais.
- Use `ia handoff --dry-run` para ver exatamente o que seria enviado.
