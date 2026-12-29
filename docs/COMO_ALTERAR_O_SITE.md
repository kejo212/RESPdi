# Como Alterar o Site RESPdi via GitHub

Este guia explica como fazer alterações no site (código, textos, questões, estilos) e publicá-las na Cloudflare usando apenas o GitHub — sem precisar de servidor próprio, Docker ou comandos locais complexos.

---

## Visão Rápida do Fluxo

```
Você edita no GitHub (ou local + push)
        │
        ▼
GitHub Actions roda o build (valida, gera páginas, importa D1)
        │
        ├── Worker (API + D1)  ──► https://respdi.respdi-cloudflare.workers.dev
        │
        └── Pages (frontend + proxy /api/*) ──► https://respdi-pages.pages.dev
```

**Nada é instalado no seu computador.** O GitHub faz tudo.

---

## O que você pode alterar

| Tipo de alteração | Onde mexer | Deploy automático? |
|---|---|---|
| Textos das páginas (HTML) | `templates/*.html` | ✅ Sim (push na `main`) |
| Estilos (CSS) | `static/css/*.css` | ✅ Sim |
| JavaScript do frontend | `static/app.js` | ✅ Sim |
| Lógica da API (Python/Worker) | `src/index.js` | ✅ Sim |
| Base de questões (JSONs) | `questao_*.json` na raiz | ⚠️ Precisa workflow **Importar** |
| Filtros/categorias | Regenerados no build a partir dos JSONs | ✅ Sim |
| Verificação do Google | `googlec8591617c3b4cf75.html` | ✅ Sim |

> **Importante:** A branch de produção é `main`. A branch `cloudflare` é onde desenvolvemos; ao aprovar, fazemos merge `cloudflare` → `main`.

---

## 1. Alterações Simples (textos, cores, CSS, JS do frontend)

### Pelo navegador (GitHub Web)

1. Abra o repositório: https://github.com/kejo212/RESPdi
2. Navegue até o arquivo (ex.: `templates/questoes.html`, `static/css/style.css`)
3. Clique no ícone de **lápis (✏️)** para editar
4. Faça a alteração
5. No rodapé, escolha **"Commit directly to the `main` branch"** (ou crie um PR se preferir revisão)
6. Clique em **Commit changes**

### Localmente (VS Code / terminal)

```bash
git clone https://github.com/kejo212/RESPdi.git
cd RESPdi
# edite os arquivos...
git add .
git commit -m "Ajuste no texto da página de questões"
git push origin main
```

### O que acontece depois do push

- O workflow **Validar Cloudflare** roda automaticamente (PR ou push na `main`)
- Se passar, o workflow **Deploy RESPdi (Cloudflare)** pode ser disparado manualmente (ação "DEPLOY")
- Em ~2 minutos o Worker e o Pages estão atualizados

---

## 2. Alterar a Base de Questões (arquivos `questao_*.json`)

Os 15 arquivos `questao_1.json` … `questao_15.json` ficam na raiz do repo. Eles **não** vão para o D1 automaticamente no push — isso evita reimportar 74 MB a cada typo no CSS.

### Passo a passo

1. Substitua/adicione os arquivos `questao_*.json` na raiz (commit + push na `main`)
2. Vá na aba **Actions** do GitHub
3. Selecione **Importar Questões (D1)** no menu lateral
4. Clique em **Run workflow**
5. No campo "Confirmar", digite exatamente: `IMPORTAR`
6. Clique em **Run workflow**

O workflow:
- Baixa os JSONs
- Roda `build_data.py` (deduplica, gera SQLite + SQL + filtros)
- Importa no D1 remoto via `wrangler d1 execute --remote --file=data/respdi.sql`
- Leva ~30–60 segundos

> **Dica:** Se quiser testar localmente antes, rode `npm run build && npm run d1:import:local && npx wrangler dev --local`.

---

## 3. Alterar a Lógica da API (Worker)

O arquivo é `src/index.js`. Ele roda no **Cloudflare Workers** (JavaScript/TypeScript, não Python).

### Exemplos comuns

| O que mudar | Onde |
|---|---|
| Adicionar endpoint | `src/index.js` → novo `case "/api/novo":` |
| Mudar query SQL no D1 | `src/index.js` → dentro do handler `/api/questoes` |
| Alterar integração Firebase | `src/index.js` → funções `firebaseGet/Post/Patch` |
| Rate limit / CORS / headers | `src/index.js` → topo do `fetch()` |

### Testar localmente antes de subir

```bash
npm ci
npm run build          # gera data/ e dist/
npm run d1:import:local
npx wrangler dev --local
# abra http://localhost:8787
npm run test:smoke     # roda testes contra o local
```

Se passar, faça commit + push. O deploy manual (`DEPLOY`) publica no Worker remoto.

---

## 4. Publicar a Fachada Pages (pages.dev)

A fachada em `https://respdi-pages.pages.dev` serve o frontend e faz proxy de `/api/*` para o Worker. Ela **não** tem banco D1 — só arquivos estáticos.

### Quando republicar

- Mudou `static/` ou `templates/` (HTML/CSS/JS)
- Mudou `pages/_worker.js`, `_routes.json` ou `_redirects`
- **Não** precisa republicar se só mudou o Worker (`src/index.js`) ou o D1

### Como republicar (duas formas)

#### A) Pelo GitHub Actions (recomendado)

1. Aba **Actions** → **Deploy Pages (Cloudflare)**
2. **Run workflow**
3. Digite `PAGES` no campo de confirmação
4. **Run workflow**

#### B) Localmente (se tiver Node + Wrangler logado)

```bash
npm run deploy:pages
# faz build + build:pages-site + wrangler pages deploy pages-dist --project-name=respdi-pages --branch=main --force
```

> O `--force` é **intencional**: mantém o Pages no modo legado (URL `*.pages.dev`). Sem ele, o Wrangler 4 tenta unificar com Workers e publica em `*.workers.dev`.

---

## 5. Deploy do Worker (API + D1)

### Pelo GitHub Actions

1. Aba **Actions** → **Deploy RESPdi (Cloudflare)**
2. **Run workflow**
3. Digite `DEPLOY` no campo de confirmação
4. **Run workflow**

### Localmente

```bash
npm run deploy
# faz build + wrangler deploy
```

---

## 6. Segredos Necessários no GitHub

Configure em **Settings → Secrets and variables → Actions → Repository secrets**:

| Segredo | Para que serve | Como obter |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Deploy Worker + Pages + D1 | Painel Cloudflare → My Profile → API Tokens → Create Token (permissões: Workers Scripts Edit, D1 Edit, Pages Edit) |
| `CLOUDFLARE_ACCOUNT_ID` | Identifica a conta | Painel Cloudflare → Workers & Pages → URL contém `accounts/<ID>` |
| `D1_DATABASE_ID` | Identifica o banco D1 | `npx wrangler d1 create respdi-db` (ou `wrangler d1 list`) |

> **Não** coloque `GOOGLE_DRIVE_API_KEY` no GitHub. Configure uma vez via CLI: `npx wrangler secret put GOOGLE_DRIVE_API_KEY`.

---

## 7. Checklist Antes de Fazer Merge na `main`

- [ ] `npm run check` passa (sintaxe JS do Worker, frontend e Pages)
- [ ] `npm run build` termina sem erro
- [ ] `npm run test:smoke` passa localmente (ou no PR via Actions)
- [ ] Se mexeu em `questao_*.json`: testou importação local (`npm run d1:import:local`)
- [ ] PR tem descrição clara do que mudou
- [ ] Workflow **Validar Cloudflare** está verde no PR

---

## 8. Rollback (Voltar Atrás)

| O que reverter | Como |
|---|---|
| Código (Worker/Pages) | `git revert <commit>` + push → roda deploy novamente |
| Base de questões | Suba os JSONs antigos → rode workflow **Importar** (`IMPORTAR`) |
| Worker apenas | No painel Cloudflare → Workers → Deployments → "Rollback to this version" |
| Pages apenas | Painel Cloudflare → Pages → Deployments → "Rollback" |

---

## 9. Estrutura de Pastas Relevante

```
RESPdi/
├── .github/workflows/
│   ├── cloudflare-check.yml      # Valida build + sintaxe (roda em PR/push)
│   ├── cloudflare.yml            # Deploy Worker (manual: DEPLOY)
│   ├── cloudflare-import.yml     # Importa questões no D1 (manual: IMPORTAR)
│   └── cloudflare-pages.yml      # Deploy fachada Pages (manual: PAGES)
├── src/index.js                  # Worker Cloudflare (API + D1 + Firebase)
├── static/                       # CSS, JS, imagens servidos como assets
│   ├── app.js                    # Frontend (inalterado na migração)
│   └── css/
├── templates/                    # Jinja2 → renderizados em build para dist/
│   ├── questoes.html
│   ├── materiais.html
│   └── sidebar.html
├── pages/                        # Config da fachada Pages
│   ├── _worker.js                # Proxy /api/* → Worker
│   ├── _routes.json              # Limita proxy a /api/* e /google*.html
│   └── _redirects                # /catalogo → /questoes
├── scripts/
│   ├── build_data.py             # Gera SQLite, SQL, filtros, meta
│   ├── build_pages.py            # Renderiza templates → dist/
│   └── build_pages_site.py       # Copia dist/ → pages-dist/ + pages/
├── questao_*.json                # 15 arquivos de questões (origem dos dados)
├── data/                         # Gerado no build (ignorado no Git)
│   ├── respdi.sqlite
│   ├── respdi.sql
│   ├── filtros.json
│   └── meta.json
├── dist/                         # Páginas estáticas renderizadas (ignorado)
├── pages-dist/                   # Pasta publicada no Pages (ignorado)
├── wrangler.toml                 # Config Worker + D1 + Assets
└── package.json                  # Scripts npm (build, deploy, test)
```

---

## 10. Comandos Úteis (Referência Rápida)

```bash
# Desenvolvimento local
npm ci
npm run build
npm run d1:import:local
npx wrangler dev --local
npm run test:smoke

# Validação rápida
npm run check

# Deploy Worker (precisa segredos no .env ou Wrangler logado)
npm run deploy

# Deploy fachada Pages
npm run deploy:pages

# Importar questões no D1 local
npm run d1:import:local

# Importar questões no D1 remoto (precisa segredos)
npx wrangler d1 execute respdi-db --remote --file=data/respdi.sql
```

---

## 11. URLs de Produção Atuais

| Ambiente | URL | Função |
|---|---|---|
| Worker (API + D1) | https://respdi.respdi-cloudflare.workers.dev | Backend principal |
| Pages (frontend + proxy) | https://respdi-pages.pages.dev | **URL recomendada para usuários** (contorna bloqueio de operadora no `workers.dev`) |

Ambas apontam para o mesmo banco D1 e Firebase. O Pages apenas encaminha `/api/*` para o Worker.

---

## 12. Próximos Passos (Fase 2 — após merge na `main`)

- [ ] Autenticação admin por token (JWT ou segredo compartilhado)
- [ ] Hash de senhas no Firebase (bcrypt/Argon2 via Worker)
- [ ] Regras de segurança Firebase (restringir leitura/escrita por usuário)
- [ ] Rate limiting em endpoints públicos (`/api/questoes`, `/api/login`, etc.)
- [ ] Domínio próprio gratuito (`eu.org`) ou barato para eliminar dependência de `*.workers.dev`/`*.pages.dev`

---

## Dúvidas Comuns

**P: Preciso instalar Python/Node/Wrangler no meu PC?**  
R: Não. Tudo roda no GitHub Actions. Só instale se quiser testar localmente antes de subir.

**P: O que acontece se eu quebrar o `src/index.js`?**  
R: O workflow `cloudflare-check.yml` falha no PR. O deploy manual (`DEPLOY`) não roda se a validação não passar. O Worker antigo continua no ar até um deploy bem-sucedido.

**P: Posso editar o `filtros.json` na raiz?**  
R: **Não.** Ele é usado pelo Flask antigo (Azure). O Worker usa `data/filtros.json` gerado no build. Edite os `questao_*.json` e rode o build/importação.

**P: O Google Search Console pede verificação.**  
R: O arquivo `googlec8591617c3b4cf75.html` na raiz já está configurado. O `_worker.js` do Pages garante que ele responda **200** (sem redirect 308). Não apague esse arquivo.

**P: Quantas questões cabem no D1 gratuito?**  
R: Limite é 500 MB / banco. Hoje o SQL tem ~56 MB (24.526 questões). Cabe ~200k questões. Escritas: 100k/dia — a importação gasta ~24k escritas (uma por INSERT em lote).

---

## Contato / Suporte

- Issues: https://github.com/kejo212/RESPdi/issues
- Documentação técnica: `docs/CLOUDFLARE.md`
- Este guia: `docs/COMO_ALTERAR_O_SITE.md`

---

> **Resumo:** Edite no GitHub → push na `main` → Actions validam → clique em **Deploy** (Worker) ou **Deploy Pages** (fachada) → pronto. Para questões: suba JSONs → rode **Importar**.