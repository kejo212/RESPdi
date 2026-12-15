#!/usr/bin/env python3
"""Gera a base de questões para o Cloudflare D1.

Entrada:
  questao_*.json (na raiz do repositório)

Saída (em data/, ignorada pelo Git):
  respdi.sqlite        Banco SQLite local para validação e testes.
  respdi.sql           Dump SQL importável no D1.
  filtros.json         Categorias/assuntos/subassuntos com contagens reais.
  questao-filtros.json Opções de metadados usadas pela tela de questões.
  meta.json            Resumo da geração.

Regra de deduplicação:
  Os arquivos questao_*.json têm milhares de IDs repetidos (o dump antigo
  somava 44.522 registros para 24.526 IDs únicos). Mantemos a primeira
  ocorrência na mesma ordem usada pelo Flask (os.listdir + sort), que também
  é a regra de `questoes_por_id.setdefault(...)` para carregar resoluções.
"""

from __future__ import annotations

import glob
import json
import os
import sqlite3
import sys
from collections import OrderedDict
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(BASE_DIR, "data")
SQLITE_PATH = os.path.join(DATA_DIR, "respdi.sqlite")
SQL_PATH = os.path.join(DATA_DIR, "respdi.sql")
FILTROS_PATH = os.path.join(DATA_DIR, "filtros.json")
FILTROS_QUESTOES_PATH = os.path.join(DATA_DIR, "questao-filtros.json")
META_PATH = os.path.join(DATA_DIR, "meta.json")

METADATA_ALIASES = {
    "instituicao": ["instituicao", "instituição", "nome_instituicao", "instituicao_prova", "banca", "orgao", "órgão"],
    "ano": ["ano", "ano_prova", "year", "ano_concurso"],
    "regiao": ["regiao", "região", "uf", "estado", "localidade"],
    "finalidade": ["finalidade", "tipo_prova", "categoria_prova", "objetivo", "tipo_concurso"],
    "professor": ["professor", "docente", "responsavel_resolucao", "responsável_resolução"],
    "video": ["tem_video", "tem_video_resolucao", "solucao_video", "solução_video", "video_resolucao", "url_video", "video"],
    "tipo": ["tipo_questao", "tipo", "formato_questao"],
    "vigencia": ["vigencia", "vigência", "status_vigencia", "status_questao"],
}
CAMPOS_METADADOS = ["instituicao", "ano", "regiao", "finalidade", "professor"]

SCHEMA_SQL = """DROP TABLE IF EXISTS questions;
DROP TABLE IF EXISTS meta;
CREATE TABLE questions (
  qid INTEGER PRIMARY KEY,
  materia TEXT NOT NULL,
  assunto TEXT NOT NULL,
  subassunto TEXT NOT NULL,
  enunciado TEXT NOT NULL,
  alternativas TEXT NOT NULL,
  gabarito TEXT NOT NULL,
  comentario TEXT NOT NULL,
  metadados TEXT NOT NULL,
  instituicao TEXT NOT NULL DEFAULT '',
  ano TEXT NOT NULL DEFAULT '',
  regiao TEXT NOT NULL DEFAULT '',
  finalidade TEXT NOT NULL DEFAULT '',
  professor TEXT NOT NULL DEFAULT '',
  tem_video INTEGER NOT NULL DEFAULT 0,
  tipo TEXT NOT NULL,
  anulada INTEGER NOT NULL DEFAULT 0,
  vigencia TEXT NOT NULL DEFAULT '',
  completa INTEGER NOT NULL DEFAULT 0
);
"""

INDEX_SQL = """CREATE INDEX idx_questions_temas ON questions(materia, assunto, subassunto, completa);
CREATE INDEX idx_questions_assunto ON questions(assunto, completa);
CREATE INDEX idx_questions_subassunto ON questions(subassunto, completa);
CREATE INDEX idx_questions_tipo ON questions(tipo, completa);
CREATE INDEX idx_questions_completa_qid ON questions(completa, qid);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

INSERT_SQL = (
    "INSERT INTO questions ("
    "qid,materia,assunto,subassunto,enunciado,alternativas,gabarito,comentario,"
    "metadados,instituicao,ano,regiao,finalidade,professor,tem_video,tipo,anulada,vigencia,completa"
    ") VALUES ("
    "{qid},{materia},{assunto},{subassunto},{enunciado},{alternativas},{gabarito},{comentario},"
    "{metadados},{instituicao},{ano},{regiao},{finalidade},{professor},{tem_video},{tipo},{anulada},{vigencia},{completa}"
    ");\n"
)


def limpar_texto(valor) -> str:
    """Converte para texto e remove NUL, que não é seguro em dumps SQL."""
    return str(valor).replace("\x00", "")


def valor_metadado(questao: dict, campo: str) -> str:
    for chave in METADATA_ALIASES.get(campo, [campo]):
        if chave in questao and questao.get(chave) not in (None, ""):
            valor = questao.get(chave)
            if isinstance(valor, (list, tuple, set)):
                valor = ", ".join(str(x) for x in valor if x not in (None, ""))
            elif isinstance(valor, bool):
                valor = "sim" if valor else "nao"
            elif isinstance(valor, dict):
                valor = valor.get("nome", valor.get("label", valor.get("valor", "")))
            return limpar_texto(valor).strip()
    return ""


def metadados_saida(questao: dict) -> dict:
    saida = {}
    for campo in CAMPOS_METADADOS:
        valor = valor_metadado(questao, campo)
        if valor:
            saida[campo] = valor
    return saida


def tipo_da_questao(questao: dict, alternativas: list[str]) -> str:
    tipo_real = valor_metadado(questao, "tipo").casefold()
    if not tipo_real:
        if len(alternativas) >= 3:
            tipo_real = "multipla_escolha"
        elif len(alternativas) == 2:
            tipo_real = "certo_errado"
        else:
            tipo_real = "discursiva"
    aliases = {
        "múltipla escolha": "multipla_escolha",
        "multipla escolha": "multipla_escolha",
        "certo/errado": "certo_errado",
        "certo e errado": "certo_errado",
    }
    return aliases.get(tipo_real, tipo_real.replace(" ", "_"))


def tem_video(questao: dict) -> int:
    valor = valor_metadado(questao, "video").casefold()
    return int(
        valor in {"sim", "true", "1", "yes", "com", "video", "vídeo"}
        or (valor.startswith("http") and "video" in valor)
    )


def vigencia_da_questao(questao: dict) -> str:
    return valor_metadado(questao, "vigencia").casefold()


def sql_texto(valor) -> str:
    return "'" + limpar_texto(valor).replace("'", "''") + "'"


def carregar_unicas():
    arquivos = sorted(glob.glob(os.path.join(BASE_DIR, "questao_*.json")))
    if not arquivos:
        raise SystemExit("Nenhum arquivo questao_*.json encontrado na raiz do repositório.")

    brutos = 0
    por_id = OrderedDict()
    for caminho in arquivos:
        with open(caminho, "r", encoding="utf-8") as f:
            dados = json.load(f)
        if not isinstance(dados, list):
            raise SystemExit(f"{os.path.basename(caminho)} não contém uma lista JSON.")
        for questao in dados:
            if not isinstance(questao, dict):
                continue
            brutos += 1
            qid = str(questao.get("id", "X")).strip()
            if not qid.isdigit() or qid != str(int(qid)):
                raise SystemExit(
                    f"ID inesperado em {os.path.basename(caminho)}: {qid!r}. "
                    "O schema atual espera IDs inteiros positivos sem zeros à esquerda."
                )
            if qid not in por_id:
                por_id[qid] = questao
    return arquivos, brutos, por_id


def normalizar(por_id: OrderedDict):
    linhas = []
    for qid, questao in por_id.items():
        temas = questao.get("temas_dinamicos", [])
        if not isinstance(temas, (list, tuple)):
            temas = []
        temas = [limpar_texto(x).strip() for x in list(temas)[:3]]
        while len(temas) < 3:
            temas.append("Geral")
        materia, assunto, subassunto = temas

        alternativas_brutas = questao.get("alternativas", [])
        alternativas = (
            [limpar_texto(x) for x in alternativas_brutas]
            if isinstance(alternativas_brutas, list)
            else []
        )
        enunciado = limpar_texto(questao.get("enunciado", ""))
        comentario = limpar_texto(questao.get("comentario", ""))
        gabarito = limpar_texto(questao.get("gabarito_letra", "X")).strip().upper()
        metadados = metadados_saida(questao)
        # Imagem da questão (710 registros com caminho em /images/...). Fica
        # dentro do JSON de metadados, que já é devolvido pela API: evita uma
        # migração de schema no D1 e a interface renderiza esta chave.
        imagem = valor_metadado(questao, "imagem")
        if imagem:
            metadados["imagem"] = imagem
        metadados_json = json.dumps(metadados, ensure_ascii=False, separators=(",", ":"))
        alternativas_json = json.dumps(alternativas, ensure_ascii=False, separators=(",", ":"))
        tipo = tipo_da_questao(questao, alternativas)
        anulada = int(gabarito not in {"A", "B", "C", "D", "E"})
        vigencia = vigencia_da_questao(questao)
        # Mesma regra do filtro "ocultar incompletas" do Flask, calculada em
        # Python para não depender do lower() ASCII-only do SQLite.
        comentario_normalizado = comentario.strip().lower()
        palavras_proibidas = ["sem coment", "não comentada", "sem resolu", "não possui coment", "anulada"]
        completa = int(
            gabarito in {"A", "B", "C", "D", "E"}
            and len(comentario_normalizado) >= 15
            and not any(p in comentario_normalizado for p in palavras_proibidas)
        )

        linhas.append((
            int(qid),
            materia,
            assunto,
            subassunto,
            enunciado,
            alternativas_json,
            gabarito,
            comentario,
            metadados_json,
            metadados.get("instituicao", ""),
            metadados.get("ano", ""),
            metadados.get("regiao", ""),
            metadados.get("finalidade", ""),
            metadados.get("professor", ""),
            tem_video(questao),
            tipo,
            anulada,
            vigencia,
            completa,
        ))
    return linhas


def gerar_sqlite(linhas):
    if os.path.exists(SQLITE_PATH):
        os.remove(SQLITE_PATH)
    conn = sqlite3.connect(SQLITE_PATH)
    try:
        conn.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;")
        conn.executescript(SCHEMA_SQL)
        conn.executemany(
            "INSERT INTO questions ("
            "qid,materia,assunto,subassunto,enunciado,alternativas,gabarito,comentario,"
            "metadados,instituicao,ano,regiao,finalidade,professor,tem_video,tipo,anulada,vigencia,completa"
            ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            linhas,
        )
        conn.executescript(INDEX_SQL)
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?)",
            ("total_questions", str(len(linhas))),
        )
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?)",
            ("total_completas", str(sum(1 for linha in linhas if linha[18]))),
        )
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?, ?)",
            ("schema_version", "1"),
        )
        conn.commit()
        conn.execute("VACUUM")
        conn.commit()
    finally:
        conn.close()


def gerar_sql(linhas):
    maior_statement = 0
    with open(SQL_PATH, "w", encoding="utf-8", newline="\n") as f:
        f.write(SCHEMA_SQL)
        for linha in linhas:
            (
                qid, materia, assunto, subassunto, enunciado, alternativas, gabarito,
                comentario, metadados, instituicao, ano, regiao, finalidade, professor,
                video, tipo, anulada, vigencia, completa,
            ) = linha
            statement = INSERT_SQL.format(
                qid=qid,
                materia=sql_texto(materia),
                assunto=sql_texto(assunto),
                subassunto=sql_texto(subassunto),
                enunciado=sql_texto(enunciado),
                alternativas=sql_texto(alternativas),
                gabarito=sql_texto(gabarito),
                comentario=sql_texto(comentario),
                metadados=sql_texto(metadados),
                instituicao=sql_texto(instituicao),
                ano=sql_texto(ano),
                regiao=sql_texto(regiao),
                finalidade=sql_texto(finalidade),
                professor=sql_texto(professor),
                tem_video=int(video),
                tipo=sql_texto(tipo),
                anulada=int(anulada),
                vigencia=sql_texto(vigencia),
                completa=int(completa),
            )
            maior_statement = max(maior_statement, len(statement.encode("utf-8")))
            f.write(statement)
        f.write(INDEX_SQL)
        f.write(
            "INSERT INTO meta (key, value) VALUES ('total_questions', "
            + sql_texto(len(linhas))
            + ");\n"
        )
        f.write(
            "INSERT INTO meta (key, value) VALUES ('total_completas', "
            + sql_texto(sum(1 for linha in linhas if linha[18]))
            + ");\n"
        )
        f.write("INSERT INTO meta (key, value) VALUES ('schema_version', '1');\n")
    return maior_statement


def gerar_filtros(linhas):
    filtros = {}
    for linha in linhas:
        materia, assunto, subassunto = linha[1], linha[2], linha[3]
        categoria = filtros.setdefault(materia, {"count": 0, "assuntos": {}})
        categoria["count"] += 1
        topico = categoria["assuntos"].setdefault(assunto, {"count": 0, "subs": {}})
        topico["count"] += 1
        topico["subs"][subassunto] = topico["subs"].get(subassunto, 0) + 1

    with open(FILTROS_PATH, "w", encoding="utf-8") as f:
        json.dump(filtros, f, ensure_ascii=False, separators=(",", ":"))
    return filtros


def gerar_filtros_questoes(linhas):
    opcoes = {campo: set() for campo in CAMPOS_METADADOS}
    contagens = {campo: {} for campo in CAMPOS_METADADOS}
    tem_video_algum = False
    tem_vigencia_alguma = False

    for linha in linhas:
        metadados = json.loads(linha[8])
        for campo in CAMPOS_METADADOS:
            valor = metadados.get(campo, "")
            if valor:
                opcoes[campo].add(valor)
                contagens[campo][valor] = contagens[campo].get(valor, 0) + 1
        tem_video_algum = tem_video_algum or bool(linha[14])
        tem_vigencia_alguma = tem_vigencia_alguma or bool(linha[17])

    dados = {
        "opcoes": {
            campo: sorted(valores, key=str.casefold)[:500]
            for campo, valores in opcoes.items()
        },
        "contagens": contagens,
        "disponibilidade": {
            "video": tem_video_algum,
            "vigencia": tem_vigencia_alguma,
            **{campo: bool(valores) for campo, valores in opcoes.items()},
        },
    }
    with open(FILTROS_QUESTOES_PATH, "w", encoding="utf-8") as f:
        json.dump(dados, f, ensure_ascii=False, separators=(",", ":"))
    return dados


def validar_sqlite(total_esperado: int, filtros: dict):
    conn = sqlite3.connect(SQLITE_PATH)
    try:
        total = conn.execute("SELECT COUNT(*) FROM questions").fetchone()[0]
        if total != total_esperado:
            raise SystemExit(f"SQLite com {total} questões; esperado {total_esperado}.")
        soma_categorias = sum(v["count"] for v in filtros.values())
        if soma_categorias != total_esperado:
            raise SystemExit(
                f"Soma das categorias ({soma_categorias}) difere do total ({total_esperado})."
            )

        exemplo = conn.execute(
            """
            SELECT json_group_array(json_object(
              'id', CAST(qid AS TEXT),
              'temas_dinamicos', json_array(materia, assunto, subassunto),
              'enunciado', enunciado,
              'alternativas', json(alternativas),
              'gabarito_letra', gabarito,
              'metadados', json(metadados),
              'tem_video', json(CASE WHEN tem_video THEN 'true' ELSE 'false' END),
              'tipo_questao', tipo,
              'anulada', json(CASE WHEN anulada THEN 'true' ELSE 'false' END)
            )) AS questoes
            FROM (SELECT * FROM questions ORDER BY qid LIMIT 3)
            """
        ).fetchone()[0]
        json.loads(exemplo)

        sample_ids = [
            row[0] for row in conn.execute("SELECT qid FROM questions ORDER BY qid LIMIT 3")
        ]
        count_json_each = conn.execute(
            "SELECT COUNT(*) FROM questions WHERE qid IN "
            "(SELECT CAST(value AS INTEGER) FROM json_each(?))",
            (json.dumps(sample_ids),),
        ).fetchone()[0]
        count_busca = conn.execute(
            "SELECT COUNT(*) FROM questions WHERE instr(lower(enunciado), ?) > 0 "
            "OR instr(lower(comentario), ?) > 0",
            ("dor", "dor"),
        ).fetchone()[0]
        maior_comentario = conn.execute(
            "SELECT qid, length(comentario) FROM questions ORDER BY length(comentario) DESC LIMIT 1"
        ).fetchone()
        page_count = conn.execute("PRAGMA page_count").fetchone()[0]
        page_size = conn.execute("PRAGMA page_size").fetchone()[0]
        return {
            "total": total,
            "categorias": len(filtros),
            "json_group_array_bytes": len(exemplo.encode("utf-8")),
            "json_each_count": count_json_each,
            "busca_dor": count_busca,
            "maior_comentario": maior_comentario,
            "db_bytes": page_count * page_size,
        }
    finally:
        conn.close()


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    arquivos, brutos, por_id = carregar_unicas()
    linhas = normalizar(por_id)
    gerar_sqlite(linhas)
    maior_statement = gerar_sql(linhas)
    filtros = gerar_filtros(linhas)
    filtros_questoes = gerar_filtros_questoes(linhas)
    validacao = validar_sqlite(len(linhas), filtros)

    meta = {
        "total_questions": len(linhas),
        "total_completas": sum(1 for linha in linhas if linha[18]),
        "raw_records": brutos,
        "duplicate_records": brutos - len(linhas),
        "source_files": len(arquivos),
        "largest_sql_statement_bytes": maior_statement,
        "sqlite_bytes": validacao["db_bytes"],
        "sql_file_bytes": os.path.getsize(SQL_PATH),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    with open(META_PATH, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
        f.write("\n")

    print("Base gerada com sucesso.")
    print(f"  arquivos de origem: {len(arquivos)}")
    print(f"  registros brutos:   {brutos:,}".replace(",", "."))
    print(f"  questões únicas:    {len(linhas):,}".replace(",", "."))
    print(f"  duplicatas:         {brutos - len(linhas):,}".replace(",", "."))
    print(f"  categorias:         {validacao['categorias']}")
    print(f"  maior INSERT:       {maior_statement:,} bytes".replace(",", "."))
    print(f"  SQLite:             {validacao['db_bytes'] / 1024 / 1024:.2f} MB")
    print(f"  SQL:                {meta['sql_file_bytes'] / 1024 / 1024:.2f} MB")
    print(f"  teste json_each:    {validacao['json_each_count']} (esperado 3)")
    print(f"  busca 'dor':        {validacao['busca_dor']:,} questões".replace(",", "."))
    print(f"  metadados:          {json.dumps(filtros_questoes['disponibilidade'], ensure_ascii=False)}")

    if maior_statement >= 100_000:
        print("ERRO: algum INSERT passou de 100 KB e pode ser rejeitado pelo D1.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
