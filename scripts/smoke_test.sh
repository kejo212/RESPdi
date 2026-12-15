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

# Sessão: /api/sync, /api/questao-resolucao, /api/materiais/drive e o painel
# de administração exigem o token devolvido pelo login.
TOKEN=""
obter_token() {
  local usuario="$1" senha="$2" corpo codigo
  corpo="$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' "$usuario" "$senha")"
  codigo="$(curl -sS --max-time 60 -o "$TMP_DIR/login.json" -w '%{http_code}' \
    -X POST "$BASE_URL/api/login" \
    -H 'Content-Type: application/json' \
    --data-binary "$corpo")"
  [ "$codigo" = "200" ] || falhar "login de $usuario retornou HTTP $codigo"
  TOKEN="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$TMP_DIR/login.json")"
  [ -n "$TOKEN" ] || falhar "login não devolveu token"
}

baixar_auth() {
  local caminho="$1" destino="$2" esperado="${3:-200}"
  local codigo
  codigo="$(curl -sS --max-time 180 -o "$TMP_DIR/$destino" -w '%{http_code}' \
    -H "Authorization: Bearer $TOKEN" "$BASE_URL$caminho")"
  [ "$codigo" = "$esperado" ] || falhar "$caminho retornou HTTP $codigo (esperado $esperado)"
}

postar_auth() {
  local caminho="$1" destino="$2" corpo="$3" esperado="${4:-200}"
  local codigo
  codigo="$(curl -sS --max-time 180 -o "$TMP_DIR/$destino" -w '%{http_code}' \
    -X POST "$BASE_URL$caminho" \
    -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $TOKEN" \
    --data-binary "$corpo")"
  [ "$codigo" = "$esperado" ] || falhar "$caminho retornou HTTP $codigo (esperado $esperado)"
}

for pagina in / /dashboard /questoes /cadernos /perfil /listas /materiais \
  /estudos /cursos /desempenho /ranking /favoritos /ajuda; do
  baixar "$pagina" "pagina.html"
done
baixar /static/theme.css "theme.css"
baixar /static/app.js "app.js"
baixar /catalogo "catalogo.html" 302
ok "páginas e arquivos estáticos"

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

postar_auth /api/questoes "questoes10k.json" '{"pagina":1,"limite":10000}'
python3 - "$TMP_DIR/questoes10k.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["total"] > 10000, dados["total"]
assert len(dados["questoes"]) == 10000, len(dados["questoes"])
PY
ok "resposta de 10.000 questões (com sessão)"

# Sem sessão o lote é cortado em 100: não dá para exportar a base inteira.
postar /api/questoes "questoes_sem_sessao.json" '{"pagina":1,"limite":10000}'
python3 - "$TMP_DIR/questoes_sem_sessao.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert len(dados["questoes"]) <= 100, len(dados["questoes"])
PY
ok "lote limitado sem sessão"

# Sessão: as rotas protegidas (gabarito, sync, Drive, admin) exigem o token
# do login. Informe o administrador do ambiente de teste:
#   SMOKE_ADMIN_USER=davi SMOKE_ADMIN_SENHA=... bash scripts/smoke_test.sh
: "${SMOKE_ADMIN_USER:?informe SMOKE_ADMIN_USER}"
: "${SMOKE_ADMIN_SENHA:?informe SMOKE_ADMIN_SENHA}"
obter_token "$SMOKE_ADMIN_USER" "$SMOKE_ADMIN_SENHA"

baixar_auth /api/questao-resolucao/100553 "resolucao.json"
python3 - "$TMP_DIR/resolucao.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert dados["id"] == "100553", dados
assert dados["gabarito_letra"] in list("ABCDE"), dados
assert dados["comentario"], dados
PY
baixar_auth /api/questao-resolucao/999999999 "resolucao_inexistente.json" 404
baixar /api/questao-resolucao/100553 "resolucao_sem_sessao.json" 401
ok "resolução de questão (só com sessão)"

baixar_auth "/api/sync/$SMOKE_ADMIN_USER" "sync.json"
python3 - "$TMP_DIR/sync.json" <<'PY'
import json
import sys

dados = json.load(open(sys.argv[1], encoding="utf-8"))
assert isinstance(dados, dict), type(dados)
PY
baixar /api/sync/outro-usuario "sync_sem_sessao.json" 401
ok "sincronização do usuário (só com sessão)"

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

codigo_drive_sem="$(curl -sS --max-time 60 -o /dev/null -w '%{http_code}' "$BASE_URL/api/materiais/drive")"
[ "$codigo_drive_sem" = "401" ] || falhar "Drive sem sessão retornou HTTP $codigo_drive_sem (esperado 401)"
codigo_drive="$(curl -sS --max-time 60 -o "$TMP_DIR/drive.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" "$BASE_URL/api/materiais/drive")"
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
