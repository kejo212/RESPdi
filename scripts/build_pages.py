#!/usr/bin/env python3
"""Renderiza os templates Jinja atuais em HTML estático para o Workers Assets.

O Flask original renderizava as páginas em tempo de requisição. Aqui o mesmo
template, o mesmo CSS e o mesmo app.js são usados; apenas o `request.path` é
fixado no momento do build para marcar o item ativo da navegação.
"""

from __future__ import annotations

import os
import shutil
import sys
from types import SimpleNamespace

from jinja2 import Environment, FileSystemLoader, select_autoescape

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATES_DIR = os.path.join(BASE_DIR, "templates")
STATIC_DIR = os.path.join(BASE_DIR, "static")
DIST_DIR = os.path.join(BASE_DIR, "dist")

# Espelha MODULE_PAGES de app.py. Mantenha os dois em sincronia ao adicionar
# novas áreas de módulo.
MODULE_PAGES = {
    "estudos": {
        "key": "estudos",
        "title": "Estudos em andamento",
        "eyebrow": "Sua rotina",
        "description": "Retome atividades e acompanhe o que você já começou.",
        "cards": [
            {"icon": "↗", "title": "Retomar banco de questões", "description": "Continue praticando a partir do seu histórico de respostas.", "action": "questoes", "status": "Disponível"},
            {"icon": "▤", "title": "Meus cadernos", "description": "Acesse as coleções que você salvou para revisar.", "action": "cadernos", "status": "Disponível"},
            {"icon": "◷", "title": "Meu desempenho", "description": "Veja questões respondidas, acertos e erros registrados.", "action": "desempenho", "status": "Disponível"},
        ],
    },
    "cursos": {
        "key": "cursos",
        "title": "Todos os cursos",
        "eyebrow": "Conteúdo de estudo",
        "description": "Explore as áreas disponíveis no banco de questões. Cursos completos ainda não foram cadastrados.",
        "cards": [],
    },
    "desempenho": {
        "key": "desempenho",
        "title": "Meu desempenho",
        "eyebrow": "Acompanhamento",
        "description": "Acompanhe os registros reais de resolução desta conta.",
        "cards": [],
    },
    "ranking": {
        "key": "ranking",
        "title": "Ranking",
        "eyebrow": "Comparação de resultados",
        "description": "A estrutura visual está preparada. Uma classificação coletiva depende de regras e dados comparáveis.",
        "cards": [
            {"icon": "♜", "title": "Posição no ranking", "description": "Ainda não há classificação coletiva calculada para exibir.", "action": "none", "status": "Em preparação"},
            {"icon": "↗", "title": "Seu progresso", "description": "Consulte seus resultados enquanto o ranking é preparado.", "action": "desempenho", "status": "Disponível"},
        ],
    },
    "favoritos": {
        "key": "favoritos",
        "title": "Meus favoritos",
        "eyebrow": "Revisão rápida",
        "description": "As questões favoritas ficarão disponíveis aqui para consulta posterior.",
        "cards": [],
    },
    "ajuda": {
        "key": "ajuda",
        "title": "Ajuda e suporte",
        "eyebrow": "Estamos aqui",
        "description": "Reporte problemas nas próprias questões ou retorne às áreas funcionais do RESPdi.",
        "cards": [
            {"icon": "⚑", "title": "Reportar problema em questão", "description": "Use o botão de reporte junto a uma questão para enviar o problema ao painel administrativo.", "action": "questoes", "status": "Disponível"},
            {"icon": "⌂", "title": "Voltar ao início", "description": "Retorne à mesa de estudos.", "action": "dashboard", "status": "Disponível"},
        ],
    },
}

PAGES = [
    ("login.html", "index.html", "/"),
    ("dashboard.html", "dashboard.html", "/dashboard"),
    ("questoes.html", "questoes.html", "/questoes"),
    ("colecoes.html", "colecoes.html", "/colecoes"),
    ("cadernos.html", "cadernos.html", "/cadernos"),
    ("perfil.html", "perfil.html", "/perfil"),
    ("listas.html", "listas.html", "/listas"),
    ("materiais.html", "materiais.html", "/materiais"),
    ("admin.html", "admin.html", "/admin"),
]


def renderizar(env: Environment, template_name: str, output_name: str, path: str, module=None):
    template = env.get_template(template_name)
    html = template.render(
        request=SimpleNamespace(path=path),
        module=module,
    )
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
    for slug, module in MODULE_PAGES.items():
        total += renderizar(env, "module.html", f"{slug}.html", f"/{slug}", module=module)

    shutil.copytree(STATIC_DIR, os.path.join(DIST_DIR, "static"))

    copiados = []
    for nome in os.listdir(BASE_DIR):
        if nome.startswith("google") and nome.endswith(".html"):
            shutil.copy2(os.path.join(BASE_DIR, nome), os.path.join(DIST_DIR, nome))
            copiados.append(nome)

    print("Páginas geradas com sucesso.")
    print(f"  páginas:          {len(PAGES) + len(MODULE_PAGES)}")
    print(f"  HTML total:       {total / 1024:.1f} KB")
    print(f"  estáticos:        {sum(len(files) for _, _, files in os.walk(os.path.join(DIST_DIR, 'static')))} arquivos")
    print(f"  verificação Google: {', '.join(copiados) if copiados else 'nenhum arquivo encontrado'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
