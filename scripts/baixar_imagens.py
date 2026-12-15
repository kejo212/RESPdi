#!/usr/bin/env python3
"""Baixa para images/ as figuras das questões referenciadas em questao_*.json.

A pasta images/ não é versionada (binários grandes); ela é necessária só
quando se publica o frontend no Cloudflare Pages, porque as imagens são
servidas como arquivos estáticos de lá. Atenção: as imagens NÃO existem no
site atual (o fallback devolve o index.html) — a origem real é a pasta
original do dono do projeto. Se ela estiver em outro servidor:

    python3 scripts/baixar_imagens.py https://outro-host

Arquivos já existentes e válidos não são baixados de novo.
"""

from __future__ import annotations

import glob
import json
import os
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMAGES_DIR = os.path.join(BASE_DIR, "images")
URL_PADRAO = "https://respdi-pages.pages.dev"


def caminhos_das_questoes() -> list[str]:
    vistos: dict[str, None] = {}
    for caminho in sorted(glob.glob(os.path.join(BASE_DIR, "questao_*.json"))):
        with open(caminho, encoding="utf-8") as f:
            dados = json.load(f)
        if not isinstance(dados, list):
            continue
        for questao in dados:
            if isinstance(questao, dict):
                imagem = questao.get("imagem")
                if isinstance(imagem, str) and imagem.startswith("/images/"):
                    vistos.setdefault(imagem, None)
    return list(vistos)


def baixar(base: str, caminho: str) -> str:
    destino = os.path.join(IMAGES_DIR, caminho[len("/images/"):])
    magicos = (b"\x89PNG", b"\xff\xd8\xff", b"GIF8", b"RIFF")
    if os.path.exists(destino) and os.path.getsize(destino) > 0:
        with open(destino, "rb") as f:
            cabecalho = f.read(4)
        if cabecalho.startswith(magicos):
            return "ok"
        os.remove(destino)  # sobra de fallback HTML: baixar de novo
    os.makedirs(os.path.dirname(destino), exist_ok=True)
    url = base.rstrip("/") + urllib.parse.quote(caminho)
    # User-Agent de navegador: a Cloudflare responde 403 para o UA padrão do
    # urllib nas rotas de imagem.
    pedido = urllib.request.Request(
        url, headers={"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) RESPdi-build"}
    )
    try:
        with urllib.request.urlopen(pedido, timeout=60) as resposta:
            status = resposta.status
            corpo = resposta.read()
        if status != 200 or not corpo:
            return f"falhou ({status}): {caminho}"
        # O Pages responde 200 com o index.html (fallback) quando o arquivo
        # não existe: aceitar isso esconderia imagens que nunca chegaram.
        if not corpo.startswith(magicos):
            return f"falhou (resposta não é imagem): {caminho}"
        with open(destino, "wb") as f:
            f.write(corpo)
        return "baixado"
    except Exception as erro:  # noqa: BLE001 - queremos seguir com os demais
        return f"falhou: {caminho} ({erro})"


def main() -> int:
    base = sys.argv[1] if len(sys.argv) > 1 else URL_PADRAO
    caminhos = caminhos_das_questoes()
    if not caminhos:
        print("Nenhuma imagem referenciada nos questao_*.json.")
        return 0
    print(f"{len(caminhos)} imagens referenciadas; origem: {base}")
    falhas = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for caminho, resultado in zip(caminhos, pool.map(lambda c: baixar(base, c), caminhos)):
            if resultado.startswith("falhou"):
                falhas.append(resultado)
    print(f"pronto: {len(caminhos) - len(falhas)}/{len(caminhos)} em {IMAGES_DIR}")
    for falha in falhas[:20]:
        print("  " + falha)
    return 1 if falhas else 0


if __name__ == "__main__":
    raise SystemExit(main())
