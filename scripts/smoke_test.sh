#!/usr/bin/env bash
# Teste de fumaça contra um Worker local já iniciado.
#
# Uso:
#   npm run build
#   npx wrangler d1 execute respdi-db --local --file=data/respdi.sql --yes
#   npx wrangler dev --local
#   BASE_URL=http://127.0.0.1:8787 bash scripts/smoke_test.sh
#
# O script não altera dados: só usa login inválido e config de não-admin.

set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8787}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

falhar() {
  echo "FALHOU: $*" >&2
  exit 1
}

ok() {
  echo "OK: $*"
}

baixar() {
  local caminho="$1" destino="$2" esperado="${3:-200}"
  local codigo
  codigo="$(curl -sS --max-time 180 -o "$TMP_DIR/$destino" -w '%{http_code}' "$BASE_URL$caminho")"
  [ "$codigo" = "$esperado" ] || falhar "$caminho retornou HTTP $codigo (esperado $esperado)"
}

postar() {
  local caminho="$1" destino="$2" corpo="$3" esperado="${4:-200}"
  local codigo
  codigo="$(curl -sS --max-time 180 -o "$TMP_DIR/$destino" -w '%{http_code}' \
    -X POST "$BASE_URL$caminho" \
    -H 'Content-Type: application/json' \
    --data-binary "$corpo")"
  [ "$codigo" = "$esperado" ] || falhar "$caminho retornou HTTP $codigo (esperado $esperado)"
}

postar_arquivo() {
  local caminho="$1" destino="$2" arquivo="$3" esperado="${4:-200}"
  local codigo
  codigo="$(curl -sS --max-time 180 -o "$TMP_DIR/$destino" -w '%{http_code}' \
    -X POST "$BASE_URL$caminho" \
    -H 'Content-Type: application/json' \
    --data-binary "@$arquivo")"
  [ "$codigo" = "$esperado" ] || falhar "$caminho retornou HTTP $codigo (esperado $esperado)"
}

for pagina in / /dashboard /questoes /colecoes /desempenho /materiais /perfil /admin /styleguide; do
  baixar "$pagina" "pagina.html"
done
for antiga in /catalogo /cadernos /listas /favoritos /estudos /cursos /ranking /ajuda; do
  baixar "$antiga" "redirecionamento.html" 302
done
baixar /static/notion-theme.css "notion-theme.css"
baixar /static/app.js "app.js"
baixar /static/favicon.png "favicon.png"
baixar /static/icons/icon-scissors.svg "icon-scissors.svg"
ok "páginas, redirecionamentos e arquivos estáticos"

baixar /pagina-que-nao-existe "404.html" 404
grep -q "Página não encontrada" "$TMP_DIR/404.html" ||
  falhar "página 404 sem conteúdo HTML esperado"
grep -q "notion-theme.css" "$TMP_DIR/404.html" ||
  falhar "página 404 sem o tema visual"
baixar /404 "404-pagina.html"
baixar /500 "500.html"
grep -q "Erro interno" "$TMP_DIR/500.html" ||
  falhar "página 500 sem conteúdo HTML esperado"
python3 - "$TMP_DIR/favicon.png" <<'PY'
import struct
import sys
dados = open(sys.argv[1], "rb").read(24)
assert dados[:8] == b"\x89PNG\r\n\x1a\n", "favicon não é PNG"
largura, altura = struct.unpack(">II", dados[16:24])
assert largura == altura and largura >= 512, (largura, altura)
print(f"   favicon: {largura}x{altura}")
PY
ok "página 404 HTML e favicon quadrado"

baixar /googlec8591617c3b4cf75.html "google.html"
cmp -s "$TMP_DIR/google.html" "googlec8591617c3b4cf75.html" ||
  falhar "arquivo de verificação do Google com conteúdo diferente"
ok "verificação do Google"

baixar /api/categorias "categorias.json"
python3 - "$TMP_DIR/categorias.json" "data/meta.json" <<'PY'
import json
import sys

categorias = json.load(open(sys.argv[1], encoding="utf-8"))
meta = json.load(open(sys.argv[2], encoding="utf-8"))
soma = sum(item["count"] for item in categorias.values())
assert soma == meta["total_questions"], (soma, meta["total_questions"])
assert len(categorias) == 20, len(categorias)
print(f"   categorias: {len(categorias)}, soma: {soma}")
PY
ok "categorias"

baixar /api/questao-filtros "filtros.json"
python3 - "$TMP_DIR/filtros.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert "opcoes" in dados and "contagens" in dados and "disponibilidade" in dados
PY
ok "opções de filtros"

postar /api/questoes "questoes2.json" '{"pagina":1,"limite":2}'
python3 - "$TMP_DIR/questoes2.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] >= 2, dados["total"]
assert len(dados["questoes"]) == 2, len(dados["questoes"])
chaves = {
    "id", "temas_dinamicos", "enunciado", "alternativas",
    "gabarito_letra", "metadados", "tem_video", "tipo_questao", "anulada",
}
assert chaves <= set(dados["questoes"][0]), set(dados["questoes"][0])
print(f"   total: {dados['total']}")
PY
ok "questões paginadas"

python3 - "$TMP_DIR/subs.json" <<'PY'
import json
import sys

filtros = json.load(open("data/filtros.json", encoding="utf-8"))
subs = sorted({
    sub
    for materia in filtros.values()
    for assunto in materia["assuntos"].values()
    for sub in assunto["subs"]
})
json.dump(
    {"pagina": 1, "limite": 2, "subassunto": subs},
    open(sys.argv[1], "w", encoding="utf-8"),
)
print(f"   subassuntos no filtro: {len(subs)}")
PY
postar_arquivo /api/questoes "filtro_grande.json" "$TMP_DIR/subs.json"
python3 - "$TMP_DIR/filtro_grande.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] > 0, dados
assert len(dados["questoes"]) == 2, len(dados["questoes"])
PY
ok "filtro com muitos subassuntos"

postar /api/questoes "busca_acento.json" '{"pagina":1,"limite":2,"palavraChave":"métodos"}'
python3 - "$TMP_DIR/busca_acento.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] > 0, dados
assert dados["questoes"], dados
PY
ok "busca com acentos"

postar /api/questoes "questoes10k.json" '{"pagina":1,"limite":10000}'
python3 - "$TMP_DIR/questoes10k.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] > 10000, dados["total"]
assert len(dados["questoes"]) == 10000, len(dados["questoes"])
PY
ok "resposta de 10.000 questões"

baixar /api/questao-resolucao/100553 "resolucao.json"
python3 - "$TMP_DIR/resolucao.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["id"] == "100553", dados
assert dados["gabarito_letra"] in list("ABCDE"), dados
assert dados["comentario"], dados
PY
baixar /api/questao-resolucao/999999999 "resolucao_inexistente.json" 404
ok "resolução de questão"

postar /api/questoes "questoes_total.json" '{"pagina":1,"limite":1,"somente_total":true}'
python3 - "$TMP_DIR/questoes_total.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] > 10000, dados
assert dados["questoes"] == [], dados
PY
postar /api/questoes "questoes_ids.json" '{"pagina":1,"limite":5,"somente_ids":true}'
python3 - "$TMP_DIR/questoes_ids.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] > 10000, dados
assert len(dados["ids"]) == 5 and all(isinstance(x, str) for x in dados["ids"]), dados
PY
postar /api/questoes "questoes_com_resolucao.json" '{"pagina":1,"limite":5,"incluir_comentario":true}'
python3 - "$TMP_DIR/questoes_com_resolucao.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert len(dados["questoes"]) == 5, dados
assert all("comentario" in q for q in dados["questoes"]), dados
PY
postar /api/questoes "questoes_com_resolucao_60.json" '{"pagina":1,"limite":60,"incluir_comentario":true}'
python3 - "$TMP_DIR/questoes_com_resolucao_60.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert len(dados["questoes"]) == 60, len(dados["questoes"])
assert all("comentario" in q for q in dados["questoes"]), "comentario ausente em lote >50"
PY
postar /api/questoes/por-ids "questoes_por_ids.json" '{"ids":["100553","134676"]}'
python3 - "$TMP_DIR/questoes_por_ids.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert [q["id"] for q in dados["questoes"]] == ["100553", "134676"], dados
assert all("comentario" in q for q in dados["questoes"]), dados
PY
baixar /api/questoes/100553 "questao_100553.json"
python3 - "$TMP_DIR/questao_100553.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["id"] == "100553" and "comentario" in dados, dados
PY
baixar /api/questoes/999999999 "questao_inexistente.json" 404
ok "endpoints rápidos de contagem, IDs e questões com resolução"

baixar /api/sync/davi?escopo=leve "sync_leve.json"
python3 - "$TMP_DIR/sync_leve.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert isinstance(dados, dict), type(dados)
for pesado in ("cadernos", "listas", "simulados"):
    assert pesado not in dados, f"sync leve trouxe {pesado}"
if isinstance(dados.get("favoritos"), list):
    assert all(set(x.keys()) <= {"id"} for x in dados["favoritos"] if isinstance(x, dict)), dados["favoritos"]
if isinstance(dados.get("historico"), list):
    for h in dados["historico"]:
        cfg = (h or {}).get("config") or {}
        assert "feitas_ids" not in cfg and "erradas_ids" not in cfg, cfg
print(f"   sync leve bytes: {len(json.dumps(dados, ensure_ascii=False).encode())}")
PY
baixar /api/sync/davi "sync.json"
python3 - "$TMP_DIR/sync.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert isinstance(dados, dict), type(dados)
for k in ("cadernos", "listas", "simulados"):
    for item in dados.get(k) or []:
        qs = item.get("questoes") or []
        assert all(isinstance(q, str) for q in qs), (k, item.get("id"), qs[:2])
        filtro = item.get("filtro") or {}
        if isinstance(filtro, dict):
            assert "feitas_ids" not in filtro and "erradas_ids" not in filtro, (k, item.get("id"))
print(f"   sync compacto bytes: {len(json.dumps(dados, ensure_ascii=False).encode())}")
PY
ok "sincronização leve e compacta do usuário"

postar /api/login "login_invalido.json" '{"username":"usuario-inexistente","password":"x"}' 401
postar /api/admin/config "config_nao_admin.json" '{"username":"x","ocultar_incompletas":false}' 403
baixar /api/config "config.json"
python3 - "$TMP_DIR/config.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert isinstance(dados.get("ocultar_incompletas"), bool), dados
print(f"   ocultar_incompletas: {dados['ocultar_incompletas']}")
PY
ok "login e proteções administrativas"

codigo_drive="$(curl -sS --max-time 60 -o "$TMP_DIR/drive.json" -w '%{http_code}' "$BASE_URL/api/materiais/drive")"
case "$codigo_drive" in
  200) python3 - "$TMP_DIR/drive.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados.get("configurado") is True, dados
PY
  ;;
  503) python3 - "$TMP_DIR/drive.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados.get("configurado") is False, dados
PY
  ;;
  *) falhar "Drive retornou HTTP $codigo_drive" ;;
esac
ok "Google Drive (chave opcional)"

echo
echo "Todos os testes passaram em $BASE_URL"
