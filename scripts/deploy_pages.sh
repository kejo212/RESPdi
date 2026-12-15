#!/usr/bin/env bash
# Publica o frontend no Cloudflare Pages (upload direto, sem Git).
#
# Uso:
#   bash scripts/deploy_pages.sh                # produção
#   bash scripts/deploy_pages.sh --branch=teste # ramo de preview (não mexe no site)
#
# Monta o diretório de upload:
#   dist/      HTML + static gerados por `npm run build`
#   pages/     _worker.js (proxy de /api para o Worker), _routes.json e _redirects
#   images/    figuras das questões (não versionadas; gere com
#              `python3 scripts/baixar_imagens.py` se a pasta não existir)
#
# Requer CLOUDFLARE_API_TOKEN e CLOUDFLARE_ACCOUNT_ID no ambiente.
set -euo pipefail
cd "$(dirname "$0")/.."

npm run build

UPLOAD="$(mktemp -d)"
trap 'rm -rf "$UPLOAD"' EXIT

cp -r dist/. "$UPLOAD/"
cp pages/_worker.js pages/_routes.json pages/_redirects "$UPLOAD/"

if [ -d images ]; then
  cp -r images "$UPLOAD/images"
  echo "images/: $(find "$UPLOAD/images" -type f | wc -l) arquivos"
else
  echo "AVISO: pasta images/ ausente — as imagens das questões não sobem." >&2
  echo "       Rode: python3 scripts/baixar_imagens.py" >&2
fi

npx wrangler pages deploy "$UPLOAD" --project-name=respdi-pages "$@"
