#!/usr/bin/env python3
"""Renderiza os templates Jinja em HTML estático para o Workers Assets.

O Flask original renderizava as páginas em tempo de requisição. Aqui o mesmo
template, o mesmo CSS e o mesmo app.js são usados; apenas o `request.path` é
fixado no momento do build para marcar o item ativo da navegação.
"""

from __future__ import annotations

import os
import shutil
from types import SimpleNamespace

from jinja2 import Environment, FileSystemLoader, select_autoescape

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATES_DIR = os.path.join(BASE_DIR, "templates")
STATIC_DIR = os.path.join(BASE_DIR, "static")
DIST_DIR = os.path.join(BASE_DIR, "dist")

# Rotas redirecionadas (/catalogo, /cadernos, /listas, /favoritos, /estudos,
# /cursos, /ranking, /ajuda) são tratadas pelo Worker e por pages/_redirects.
PAGES = [
    ("login.html", "index.html", "/"),
    ("home.html", "home.html", "/home"),
    ("dashboard.html", "dashboard.html", "/dashboard"),
    ("questoes.html", "questoes.html", "/questoes"),
    ("colecoes.html", "colecoes.html", "/colecoes"),
    ("desempenho.html", "desempenho.html", "/desempenho"),
    ("materiais.html", "materiais.html", "/materiais"),
    ("perfil.html", "perfil.html", "/perfil"),
    ("admin.html", "admin.html", "/admin"),
    ("styleguide.html", "styleguide.html", "/styleguide"),
    ("404.html", "404.html", "/404"),
    ("500.html", "500.html", "/500"),
    ("flashcards.html", "flashcards.html", "/flashcards"),
    ("questao.html", "questao.html", "/q"),
]


def renderizar(env: Environment, template_name: str, output_name: str, path: str):
    template = env.get_template(template_name)
    html = template.render(request=SimpleNamespace(path=path))
    if "{%" in html or "{{" in html:
        raise SystemExit(f"Template {template_name} deixou marcação Jinja sem resolver.")
    destino = os.path.join(DIST_DIR, output_name)
    os.makedirs(os.path.dirname(destino), exist_ok=True)
    with open(destino, "w", encoding="utf-8", newline="\n") as f:
        f.write(html)
    return len(html.encode("utf-8"))


def main():
    if not os.path.isdir(TEMPLATES_DIR):
        raise SystemExit("Pasta templates/ não encontrada.")
    if not os.path.isdir(STATIC_DIR):
        raise SystemExit("Pasta static/ não encontrada.")

    if os.path.isdir(DIST_DIR):
        shutil.rmtree(DIST_DIR)
    os.makedirs(DIST_DIR, exist_ok=True)

    env = Environment(
        loader=FileSystemLoader(TEMPLATES_DIR),
        autoescape=select_autoescape(["html", "xml"]),
        trim_blocks=False,
        lstrip_blocks=False,
    )

    total = 0
    for template_name, output_name, path in PAGES:
        total += renderizar(env, template_name, output_name, path)

    shutil.copytree(STATIC_DIR, os.path.join(DIST_DIR, "static"))

    copiados = []
    for nome in os.listdir(BASE_DIR):
        if nome.startswith("google") and nome.endswith(".html"):
            shutil.copy2(os.path.join(BASE_DIR, nome), os.path.join(DIST_DIR, nome))
            copiados.append(nome)

    print("Páginas geradas com sucesso.")
    print(f"  páginas:          {len(PAGES)}")
    print(f"  HTML total:       {total / 1024:.1f} KB")
    print(f"  estáticos:        {sum(len(files) for _, _, files in os.walk(os.path.join(DIST_DIR, 'static')))} arquivos")
    print(f"  verificação Google: {', '.join(copiados) if copiados else 'nenhum arquivo encontrado'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
