# RESPdi
Site

## Cloudflare (branch `cloudflare`)

A versão em Cloudflare Workers + D1 + Static Assets está documentada em
[`docs/CLOUDFLARE.md`](docs/CLOUDFLARE.md).

Ela usa a URL gratuita `https://respdi.<subdominio>.workers.dev`, mantém o
Firebase para usuários/progresso e não altera o `main` nem o deploy antigo no
Azure até a aprovação da migração.

Para redes que bloqueiam `workers.dev`, há uma fachada em
`https://respdi-pages.pages.dev`. O Pages serve os arquivos estáticos e encaminha
`/api/*` para o Worker existente, sem alterar o backend.

```bash
npm ci
npm run build
npm run d1:import:local
npx wrangler dev --local
npm run test:smoke

# Publicar a fachada pages.dev (opcional)
npm run deploy:pages
BASE_URL=https://respdi-pages.pages.dev npm run test:smoke
```
