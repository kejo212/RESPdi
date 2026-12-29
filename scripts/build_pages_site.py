#!/usr/bin/env python3
"""Monta a pasta que será publicada no Cloudflare Pages.

Copia o resultado estático de `dist/` e adiciona os arquivos específicos do
Pages em `pages/`:

- `_worker.js`: proxy de `/api/*` para o Worker atual.
- `_routes.json`: faz o proxy rodar apenas nas rotas de API.
- `_redirects`: mantém o redirecionamento de `/catalogo`.

O Worker e o D1 existentes não são alterados.
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DIST_DIR = BASE_DIR / "dist"
PAGES_DIR = BASE_DIR / "pages"
OUT_DIR = BASE_DIR / "pages-dist"


def main() -> int:
    if not (DIST_DIR / "index.html").is_file():
        print(
            "dist/index.html não encontrado. Rode `npm run build` antes.",
            file=sys.stderr,
        )
        return 1

    for arquivo in ("_worker.js", "_routes.json", "_redirects"):
        if not (PAGES_DIR / arquivo).is_file():
            print(f"pages/{arquivo} não encontrado.", file=sys.stderr)
            return 1

    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    shutil.copytree(DIST_DIR, OUT_DIR)
    for arquivo in PAGES_DIR.iterdir():
        if arquivo.is_file():
            shutil.copy2(arquivo, OUT_DIR / arquivo.name)

    total = sum(1 for item in OUT_DIR.rglob("*") if item.is_file())
    tamanho = sum(item.stat().st_size for item in OUT_DIR.rglob("*") if item.is_file())
    print("Pasta do Pages gerada com sucesso.")
    print(f"  destino:       {OUT_DIR}")
    print(f"  arquivos:      {total}")
    print(f"  tamanho:       {tamanho / 1024:.1f} KB")
    print("  proxy de API:  /api/* -> Worker atual")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
