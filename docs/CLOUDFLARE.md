# RESPdi na Cloudflare

Este documento descreve a migração do RESPdi para **Cloudflare Workers + D1 +
Static Assets**, mantendo a interface e os dados de usuário que já existem no
Firebase.

O objetivo é publicar o site em uma URL gratuita `*.workers.dev` ou
`*.pages.dev`, sem domínio próprio e sem hospedagem paga. O `main` e o deploy
antigo no Azure continuam intactos até a validação e a aprovação da migração.

Algumas redes de operadora bloqueiam o sufixo `workers.dev`. Por isso o projeto
também publica uma fachada em **Cloudflare Pages** (`pages.dev`), que serve os
arquivos estáticos e encaminha `/api/*` para o Worker existente. O Worker e o D1
continuam sendo os mesmos.

## O que muda

- As páginas HTML, o CSS e o `app.js` são servidos como arquivos estáticos.
- O banco de questões fica no **D1** (SQLite gerenciado pela Cloudflare).
- Login, cadastro, progresso, cadernos, listas, simulados, favoritos, reportes e
  configurações continuam no **Firebase Realtime Database**.
- O Google Drive continua opcional, usando uma chave de API como segredo do
  Worker.
- A URL gratuita fica no formato `https://respdi.<seu-subdominio>.workers.dev`.

## Números da base atual

| Item | Valor |
| --- | ---: |
| Registros brutos nos 15 arquivos `questao_*.json` | 44.522 |
| IDs únicos após deduplicação | 24.526 |
| Duplicatas descartadas | 19.996 |
| Questões completas com a regra atual do admin | 20.048 |
| Tamanho do SQLite gerado | ~66 MB |
| Tamanho do dump SQL | ~56 MB |

A deduplicação mantém a **primeira ocorrência** na ordem lexicográfica dos
arquivos (`questao_1.json`, `questao_10.json`, ..., `questao_15.json`,
`questao_2.json`, ...), que é a mesma ordem usada pelo Flask ao montar
`questoes_por_id` com `setdefault`.

O `filtros.json` gerado soma 24.526. Quando a configuração
`ocultar_incompletas` está ligada no Firebase, a API de questões retorna 20.048.
A configuração continua vindo do Firebase em tempo real.

## Arquitetura

```text
Navegador
   │
   ├── /, /dashboard, /questoes, ...  ──► Workers Static Assets (HTML/CSS/JS)
   │
   ├── /api/questoes, /api/categorias ──► Worker ──► D1 (questões)
   │
   └── /api/login, /api/sync, ...     ──► Worker ──► Firebase RTDB
```

- `src/index.js`: Worker com as rotas de API equivalentes ao `app.py`.
- `scripts/build_data.py`: lê os JSONs, deduplica, gera SQLite, SQL, filtros e
  metadados em `data/`.
- `scripts/build_pages.py`: renderiza os templates Jinja em `dist/` e copia
  `static/`.
- `scripts/build_pages_site.py`: copia `dist/` para `pages-dist/` e adiciona a
  fachada do Pages.
- `pages/_worker.js`: proxy de `/api/*` do Pages para o Worker.
- `pages/_routes.json`: limita o proxy às rotas de API.
- `pages/_redirects`: mantém `/catalogo` → `/questoes`.
- `wrangler.toml`: configuração do Worker, Assets e binding D1.
- `.github/workflows/cloudflare-*.yml`: validação, importação e deploy.

### Fachada em pages.dev

```text
Navegador
   │
   ├── https://respdi-pages.pages.dev  ──► Pages (HTML/CSS/JS + assets)
   │
   └── https://respdi-pages.pages.dev/api/* ──► _worker.js (Pages)
                                                   │
                                                   └──► Worker atual ──► D1/Firebase
```

O navegador só fala com `pages.dev`. O Pages encaminha as APIs para o Worker
`https://respdi.respdi-cloudflare.workers.dev` dentro da rede da Cloudflare.
Isso contorna bloqueios de operadora no sufixo `workers.dev` sem alterar o
backend, o D1 ou os dados do Firebase. A URL `workers.dev` continua ativa como
fallback.

O arquivo `pages/_worker.js` também trata o arquivo de verificação do Google
para que ele responda 200 no caminho exato com `.html`, sem o redirecionamento
automático do Pages.

Os contratos de `/api/questoes`, `/api/questao-resolucao`, `/api/categorias`,
`/api/questao-filtros`, `/api/sync`, `/api/login`, `/api/cadastro`,
`/api/reportar` e `/api/admin/*` foram mantidos para o frontend atual continuar
funcionando sem mudanças de layout.

## Custos e limites do plano gratuito

- Workers Free: 100.000 requisições por dia, 10 ms de CPU por invocação e 128 MB
  de memória.
- D1 Free: 500 MB por banco, 5 milhões de linhas lidas por dia e 100.000 linhas
  escritas por dia.
- Static Assets: sem cobrança no plano gratuito.
- O dump de ~56 MB cabe no limite de importação do D1 e gera cerca de 25 mil
  inserções, abaixo das 100 mil escritas diárias.

A resposta de `limite: 10000` é montada em blocos de 400 questões para respeitar
o limite de 2 MB por valor do D1. O Worker busca os IDs da página uma vez e
carrega as linhas pela chave primária, evitando repetir a varredura completa em
cada bloco.

## Pré-requisitos

- Conta gratuita na Cloudflare.
- Node.js 22 ou superior.
- Python 3.11 ou superior.
- `npm` e `npx`.
- Acesso ao repositório no GitHub.
- Opcional: `gh` autenticado para abrir o PR e configurar segredos.

## Primeira publicação

### 1. Preparar o projeto

```bash
git clone https://github.com/kejo212/RESPdi.git
cd RESPdi
git checkout cloudflare
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-build.txt
npm ci
```

### 2. Entrar na Cloudflare

```bash
npx wrangler login
```

O comando abre o navegador. Se estiver em um servidor sem navegador, crie um
token de API no painel e use `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` no
ambiente.

### 3. Criar o banco D1

```bash
npx wrangler d1 create respdi-db
```

Copie o `database_id` retornado e grave no `wrangler.toml`:

```bash
D1_DATABASE_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx python3 scripts/configure_d1.py
```

### 4. Gerar os dados e importar

```bash
npm run build
npm run d1:import:remote
```

A importação recria **somente a tabela de questões**. Os dados de usuários no
Firebase não são tocados. O comando pode demorar alguns minutos.

Se preferir fazer pela Cloudflare/GitHub Actions, use o workflow
**Importar questões no D1** com a confirmação `IMPORTAR`.

### 5. Configurar a chave do Google Drive (opcional)

Sem a chave, a página de materiais mostra a mensagem de configuração e o
endpoint `/api/materiais/drive` responde 503. Para habilitar:

```bash
npx wrangler secret put GOOGLE_DRIVE_API_KEY
```

O ID da pasta padrão está em `wrangler.toml` na variável
`GOOGLE_DRIVE_FOLDER_ID`.

### 6. Publicar

```bash
npx wrangler deploy
```

O Wrangler mostra a URL `https://respdi.<subdominio>.workers.dev`. Na primeira
publicação, a conta precisa ter um subdomínio `workers.dev` registrado. Se o
Wrangler pedir isso, registre no painel **Workers & Pages** ou rode o deploy uma
vez de forma interativa.

### 7. Validar

```bash
BASE_URL=https://respdi.<subdominio>.workers.dev npm run test:smoke
```

O teste verifica páginas, categorias, filtros, busca com acentos, resolução,
10.000 questões, login inválido e proteções administrativas. Ele não altera
dados de usuário.

### 8. Publicar a fachada em pages.dev (opcional)

Use esta etapa se alguma rede de usuário bloquear `*.workers.dev`. Ela não
substitui nem apaga o Worker; apenas publica o frontend no Pages e encaminha as
APIs para o Worker existente.

Crie o projeto uma vez. O comando de criação do Wrangler 4 pode cair no modo
unificado de Workers, então use a API de Pages:

```bash
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export CLOUDFLARE_API_TOKEN="<api-token>"

curl -s -X POST \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"respdi-pages","production_branch":"main"}'
```

A resposta traz `"subdomain": "respdi-pages.pages.dev"`. Depois, publique:

```bash
npm run deploy:pages
```

O script `deploy:pages` faz o build, gera `pages-dist/` e roda:

```bash
wrangler pages deploy pages-dist --project-name=respdi-pages --branch=main --force
```

O `--force` é **intencional**: o Wrangler 4 usa o modo unificado de Workers por
padrão e passaria a publicar em `*.workers.dev`. O `--force` mantém o projeto no
modo Pages legado, que é o que garante a URL `*.pages.dev`. Não remova essa flag
sem trocar a estratégia de acesso.

Valide a fachada:

```bash
BASE_URL=https://respdi-pages.pages.dev npm run test:smoke
```

O Pages não tem binding de D1. Ele só serve os arquivos estáticos e faz proxy de
`/api/*` para o Worker. Se o nome do projeto Pages mudar, ajuste
`deploy:pages` no `package.json`.

## Publicação pelo GitHub Actions

O deploy automático fica desligado até a aprovação. O workflow
`Deploy RESPdi (Cloudflare)` é manual e exige digitar `DEPLOY`.

### Segredos do repositório

Configure em **Settings → Secrets and variables → Actions**:

| Segredo | Como obter |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Painel da Cloudflare → My Profile → API Tokens → Create Token. Permissões: Workers Scripts Edit e D1 Edit. |
| `CLOUDFLARE_ACCOUNT_ID` | Painel da Cloudflare → Workers & Pages; o ID da conta aparece na URL. |
| `D1_DATABASE_ID` | ID retornado por `npx wrangler d1 create respdi-db`. |

O segredo `GOOGLE_DRIVE_API_KEY` não é usado pelo workflow; configure-o com
`wrangler secret put` uma vez.

### Ordem recomendada

1. Rodar **Importar questões no D1** com `IMPORTAR`.
2. Rodar **Deploy RESPdi (Cloudflare)** com `DEPLOY`.
3. Abrir a URL e validar login, questões, cadernos e materiais.

Os dois workflows usam o mesmo grupo de concorrência, então não rodam ao mesmo
tempo.

### Depois da aprovação

Quando a migração estiver aprovada:

1. Descomente o gatilho `push: branches: [main]` em
   `.github/workflows/cloudflare.yml`.
2. Remova ou desative `.github/workflows/main_respdi.yml` (Azure) para não
   publicar nos dois lugares.
3. Faça o merge da branch `cloudflare` na `main`.

Enquanto isso não acontece, o `main` e o Azure continuam como estão.

## Atualizar o banco de questões

1. Adicione ou substitua os arquivos `questao_*.json` na raiz.
2. Rode `npm run build`.
3. Rode o workflow **Importar questões no D1** com `IMPORTAR`, ou
   `npm run d1:import:remote`.

A importação usa `DROP TABLE` e recria a tabela de questões. Ela não mexe no
Firebase. Cadernos/listas antigos que guardaram uma cópia da questão continuam
no Firebase, mas questões removidas do arquivo deixam de aparecer na busca do
banco.

## Desenvolvimento local

```bash
npm ci
source .venv/bin/activate
pip install -r requirements-build.txt
npm run build
npm run d1:import:local
npx wrangler dev --local
```

Em outro terminal:

```bash
npm run test:smoke
```

`npm run dev` gera os dados e sobe o Worker, mas não importa o D1 local. Rode
`npm run d1:import:local` pelo menos uma vez depois de cada `npm run build` que
alterar o SQL.

## Estrutura de arquivos gerados

- `data/respdi.sqlite`: banco local para validação.
- `data/respdi.sql`: dump importável no D1.
- `data/filtros.json`: categorias, assuntos e subassuntos com contagens.
- `data/questao-filtros.json`: opções de metadados (vazio nesta base).
- `data/meta.json`: totais e tamanhos da geração.
- `dist/`: páginas renderizadas e cópia de `static/`.
- `pages-dist/`: cópia de `dist/` com `_worker.js`, `_routes.json` e
  `_redirects` para publicar no Pages.

`data/`, `dist/`, `pages-dist/`, `node_modules/` e `.wrangler/` são ignorados
pelo Git.

O `filtros.json` da raiz continua sendo o arquivo usado pelo Flask no Azure. O
Worker usa `data/filtros.json`, gerado no build. Não edite os dois à mão.

## Limitações conhecidas e fase 2

- As rotas `/api/admin/*` herdadas do Flask não têm autenticação administrativa
  completa. A senha do admin é comparada apenas em
  `/api/admin/codigo-cadastro`; as demais rotas confiam no nome de usuário.
- As senhas continuam em texto puro no Firebase, como no sistema atual.
- O Firebase Realtime Database continua com as regras existentes; não houve
  migração de autenticação.
- O plano gratuito do D1 tem limite de linhas lidas por dia. Filtros por
  palavra-chave varrem a base; para um uso pequeno isso é suficiente, mas um uso
  intenso pode exigir cache ou um índice de busca.
- O Worker não usa Containers, R2, KV ou Durable Objects.
- A resposta de 10.000 questões pode levar alguns segundos e é destinada à
  criação de cadernos/listas, não à navegação comum.

A fase 2 recomendada é: autenticação de admin por token, hash de senhas,
regras de segurança no Firebase e limites de abuso nos endpoints públicos.

## Rollback

- O Azure e o `main` não foram alterados.
- A URL `workers.dev` é independente do domínio antigo.
- Para desfazer, basta não usar o Worker ou remover o deploy da Cloudflare.
- O Firebase não é alterado pela importação do D1.

## Checklist final

- [ ] `npm run build` termina sem erro.
- [ ] `npm run check` passa.
- [ ] `npm run test:smoke` passa com o Worker local.
- [ ] D1 remoto tem 24.526 questões e 20.048 completas.
- [ ] `/api/questoes` com `limite: 10000` retorna 10.000 itens.
- [ ] Login, cadastro e progresso continuam funcionando no Firebase.
- [ ] A URL `workers.dev` abre sem domínio próprio.
- [ ] A URL `pages.dev` abre e as APIs respondem pelo proxy.
- [ ] O arquivo de verificação do Google responde 200 no Pages.
- [ ] O `main` e o Azure continuam intactos até a aprovação.
