/**
 * RESPdi — Worker da Cloudflare.
 *
 * - D1: banco de questões (somente leitura).
 * - Firebase Realtime Database: usuários, progresso, cadernos, reportes e config.
 * - Workers Assets: páginas HTML, CSS, JS e arquivos estáticos.
 *
 * Os contratos de resposta foram mantidos iguais aos do app.py para que o
 * static/app.js atual continue funcionando sem alterações de interface.
 */

import filtros from "../data/filtros.json";
import filtrosQuestoes from "../data/questao-filtros.json";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };
const NO_STORE = { "Cache-Control": "no-store" };
const CACHE_PUBLIC = "public, max-age=3600, stale-while-revalidate=86400";
const MAX_LIMIT = 10000;
// O D1 limita cada string/linha a 2 MB. O JSON de uma questão é pequeno, mas
// 10.000 questões passam desse limite. 400 mantém cada bloco abaixo de 2 MB e
// deixa margem para o limite de 50 consultas por invocação no plano gratuito.
const CHUNK_SIZE = 400;

const CAMPOS_QUESTAO = `
  qid, materia, assunto, subassunto, enunciado, alternativas,
  gabarito, metadados, tem_video, tipo, anulada
`;

const JSON_QUESTAO = `json_object(
  'id', CAST(qid AS TEXT),
  'temas_dinamicos', json_array(materia, assunto, subassunto),
  'enunciado', enunciado,
  'alternativas', json(alternativas),
  'gabarito_letra', gabarito,
  'metadados', json(metadados),
  'tem_video', json(CASE WHEN tem_video THEN 'true' ELSE 'false' END),
  'tipo_questao', tipo,
  'anulada', json(CASE WHEN anulada THEN 'true' ELSE 'false' END)
)`;
const GOOGLE_DRIVE_API_URL = "https://www.googleapis.com/drive/v3/files";
const DEFAULT_DRIVE_FOLDER_ID = "13tBBSrXMsu2NGW0jCSvrzIE9epV-Bw47";

const sysLogs = [];
let configCache = { value: false, expires: 0 };

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

async function lerJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function formatDateTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function registrarLog(mensagem) {
  const linha = `[${new Date().toISOString().slice(11, 19)}] ${mensagem}`;
  console.log(linha);
  sysLogs.push(linha);
  if (sysLogs.length > 100) sysLogs.shift();
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === "" || value === "Todos") return [];
  return [value];
}

function normalizarTipo(valor) {
  const tipo = String(valor).trim().toLowerCase();
  const aliases = {
    "múltipla escolha": "multipla_escolha",
    "multipla escolha": "multipla_escolha",
    "certo/errado": "certo_errado",
    "certo e errado": "certo_errado",
  };
  return aliases[tipo] || tipo.replace(/ /g, "_");
}

// O lower() do SQLite só cobre ASCII. Estes replaces reproduzem o
// str.lower() do Flask para as letras acentuadas usadas em português.
const ACENTOS_MINUSCULOS = {
  Á: "á", À: "à", Â: "â", Ã: "ã", Ä: "ä",
  É: "é", È: "è", Ê: "ê", Ë: "ë",
  Í: "í", Ì: "ì", Î: "î", Ï: "ï",
  Ó: "ó", Ò: "ò", Ô: "ô", Õ: "õ", Ö: "ö",
  Ú: "ú", Ù: "ù", Û: "û", Ü: "ü",
  Ç: "ç", Ñ: "ñ",
};

function colunaBuscaSql(coluna) {
  const normalizada = Object.entries(ACENTOS_MINUSCULOS).reduce(
    (expressao, [maiuscula, minuscula]) =>
      `replace(${expressao},'${maiuscula}','${minuscula}')`,
    coluna,
  );
  return `lower(${normalizada})`;
}

const BUSCA_ENUNCIADO = colunaBuscaSql("enunciado");
const BUSCA_COMENTARIO = colunaBuscaSql("comentario");

/* ------------------------------------------------------------------ */
/* Firebase                                                            */
/* ------------------------------------------------------------------ */

async function fetchComTimeout(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function firebaseUrl(env, path) {
  return `${env.FIREBASE_URL}/${path}.json`;
}

async function fbGet(env, path) {
  try {
    const res = await fetchComTimeout(`${firebaseUrl(env, path)}?t=${Date.now()}`, {
      cache: "no-store",
    });
    if (!res.ok) return { ok: false, data: null };
    const data = await res.json();
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      typeof data.error === "string"
    ) {
      return { ok: false, data: null };
    }
    return { ok: true, data: data ?? null };
  } catch (err) {
    console.error("fbGet", path, err);
    return { ok: false, data: null };
  }
}

async function fbWrite(env, path, method, data) {
  try {
    const res = await fetchComTimeout(firebaseUrl(env, path), {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    return res.ok;
  } catch (err) {
    console.error(`fb${method}`, path, err);
    return false;
  }
}

function fbPut(env, path, data) {
  return fbWrite(env, path, "PUT", data);
}

function fbPatch(env, path, data) {
  return fbWrite(env, path, "PATCH", data);
}

function fbPost(env, path, data) {
  return fbWrite(env, path, "POST", data);
}

async function carregarUsuarios(env) {
  const resposta = await fbGet(env, "usuarios");
  if (!resposta.ok) {
    throw new Error("Firebase indisponível para leitura de usuários.");
  }
  if (
    !resposta.data ||
    typeof resposta.data !== "object" ||
    Array.isArray(resposta.data) ||
    Object.keys(resposta.data).length === 0
  ) {
    const padrao = { davi: { senha: "1234", status: "aprovado", tags: [] } };
    if (!(await fbPut(env, "usuarios", padrao))) {
      throw new Error("Firebase indisponível para inicializar usuários.");
    }
    return padrao;
  }
  return resposta.data;
}

async function obterCodigoCadastro(env) {
  const resposta = await fbGet(env, "config");
  const cfg =
    resposta.ok && resposta.data && typeof resposta.data === "object"
      ? resposta.data
      : {};
  const codigo = String(
    cfg.codigo_cadastro || env.CODIGO_CADASTRO_PADRAO || "78467812836",
  );
  return /^\d+$/.test(codigo)
    ? codigo
    : String(env.CODIGO_CADASTRO_PADRAO || "78467812836");
}

async function getOcultarIncompletas(env) {
  const agora = Date.now();
  if (agora < configCache.expires) return configCache.value;
  const resposta = await fbGet(env, "config");
  if (!resposta.ok) return false;
  const cfg =
    resposta.data && typeof resposta.data === "object" ? resposta.data : {};
  const valor = Boolean(cfg.ocultar_incompletas);
  configCache = { value: valor, expires: agora + 15000 };
  return valor;
}

/* ------------------------------------------------------------------ */
/* Autenticação e administração                                        */
/* ------------------------------------------------------------------ */

async function apiLogin(request, env) {
  const dados = await lerJson(request);
  if (!dados) return json({ erro: "Requisição inválida." }, 400, NO_STORE);

  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível acessar o banco de usuários." }, 503, NO_STORE);
  }

  const user = String(dados.username ?? "");
  const senha = String(dados.password ?? "");
  const info = Object.prototype.hasOwnProperty.call(db, user) ? db[user] : null;

  if (info && typeof info === "object" && String(info.senha ?? "") === senha) {
    if (info.status === "pendente") {
      return json({ erro: "Cadastro em análise pelo Davi." }, 403, NO_STORE);
    }
    if (info.status === "negado") {
      return json({ erro: "Cadastro negado." }, 403, NO_STORE);
    }
    if (info.status === "bloqueado") {
      return json({ erro: "Conta bloqueada." }, 403, NO_STORE);
    }
    info.ultimo_acesso = formatDateTime();
    if (!(await fbPut(env, "usuarios", db))) {
      return json({ erro: "Não foi possível registrar o acesso." }, 500, NO_STORE);
    }
    return json({ sucesso: true, admin: user === "davi" }, 200, NO_STORE);
  }

  return json({ erro: "Usuário ou senha incorretos." }, 401, NO_STORE);
}

async function apiCadastro(request, env) {
  const dados = (await lerJson(request)) || {};
  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível acessar o banco de usuários." }, 503, NO_STORE);
  }

  const user = String(dados.username ?? "").trim();
  const senha = String(dados.password ?? "").trim();

  if (!user || !senha) {
    return json({ erro: "Preencha o usuário e a senha." }, 400, NO_STORE);
  }
  if (
    /[.$#\[\]/]/.test(user) ||
    user === "__proto__" ||
    user === "constructor" ||
    user === "prototype"
  ) {
    return json(
      { erro: "O nome não pode conter pontos ou símbolos especiais." },
      400,
      NO_STORE,
    );
  }
  if (Object.prototype.hasOwnProperty.call(db, user)) {
    return json({ erro: "Usuário já existe." }, 400, NO_STORE);
  }

  const codigoInformado = String(dados.codigo_cadastro ?? "").trim();
  const codigoValido =
    /^\d+$/.test(codigoInformado) &&
    safeEqual(codigoInformado, await obterCodigoCadastro(env));
  const status = codigoValido ? "aprovado" : "pendente";

  db[user] = {
    senha,
    status,
    tags: Array.isArray(dados.tags) ? dados.tags : [],
    ultimo_acesso: "Nunca",
  };

  if (!(await fbPut(env, "usuarios", db))) {
    return json({ erro: "Erro no Firebase." }, 500, NO_STORE);
  }

  return json(
    {
      sucesso: true,
      aprovado_automaticamente: codigoValido,
      status,
    },
    200,
    NO_STORE,
  );
}

async function apiAdminPendentes(env) {
  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar os usuários." }, 503, NO_STORE);
  }
  const pendentes = {};
  for (const [usuario, info] of Object.entries(db)) {
    if (info && typeof info === "object" && info.status === "pendente") {
      pendentes[usuario] = info;
    }
  }
  return json(pendentes, 200, NO_STORE);
}

async function apiAdminUsuariosAtivos(env) {
  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar os usuários." }, 503, NO_STORE);
  }
  const ativos = {};
  for (const [usuario, info] of Object.entries(db)) {
    if (usuario === "davi") continue;
    if (info && typeof info === "object" && info.status !== "pendente") {
      ativos[usuario] = info;
    }
  }
  return json(ativos, 200, NO_STORE);
}

async function apiAdminResolver(request, env) {
  const dados = (await lerJson(request)) || {};
  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar os usuários." }, 503, NO_STORE);
  }
  const user = String(dados.username ?? "");
  if (Object.prototype.hasOwnProperty.call(db, user) && db[user] && typeof db[user] === "object") {
    db[user].status = dados.acao;
    if (!(await fbPut(env, "usuarios", db))) {
      return json({ erro: "Não foi possível salvar a alteração." }, 500, NO_STORE);
    }
    registrarLog(`ADMIN: Usuário ${user} alterado para ${dados.acao}.`);
    return json({ sucesso: true }, 200, NO_STORE);
  }
  return json({ erro: "Não encontrado" }, 404, NO_STORE);
}

async function apiAdminExcluir(request, env) {
  const dados = (await lerJson(request)) || {};
  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar os usuários." }, 503, NO_STORE);
  }
  const user = String(dados.username ?? "");
  if (user !== "davi" && Object.prototype.hasOwnProperty.call(db, user)) {
    delete db[user];
    if (!(await fbPut(env, "usuarios", db))) {
      return json({ erro: "Não foi possível excluir o usuário." }, 500, NO_STORE);
    }
    registrarLog(`ADMIN: Usuário ${user} EXCLUÍDO.`);
    return json({ sucesso: true }, 200, NO_STORE);
  }
  return json({ erro: "Não autorizado" }, 403, NO_STORE);
}

function apiAdminLogs() {
  return json(sysLogs, 200, NO_STORE);
}

async function apiAdminCodigoCadastro(request, env) {
  const dados = (await lerJson(request)) || {};
  if (dados.username !== "davi") {
    return json({ erro: "Não autorizado" }, 403, NO_STORE);
  }

  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar o administrador." }, 503, NO_STORE);
  }
  const admin = db.davi && typeof db.davi === "object" ? db.davi : {};
  const senhaInformada = String(dados.senha_admin ?? "");
  const senhaCorreta = String(admin.senha ?? "");
  if (
    admin.status !== "aprovado" ||
    !senhaCorreta ||
    !safeEqual(senhaInformada, senhaCorreta)
  ) {
    return json(
      { erro: "Confirme a senha do administrador para continuar." },
      403,
      NO_STORE,
    );
  }

  const acao = dados.acao || "salvar";
  if (acao === "consultar") {
    return json({ codigo: await obterCodigoCadastro(env) }, 200, NO_STORE);
  }
  if (acao !== "salvar") {
    return json({ erro: "Ação inválida." }, 400, NO_STORE);
  }

  const codigo = String(dados.codigo ?? "").trim();
  if (!/^\d+$/.test(codigo) || codigo.length > 20) {
    return json(
      { erro: "Informe um código composto somente por números (até 20 dígitos)." },
      400,
      NO_STORE,
    );
  }

  const respostaConfig = await fbGet(env, "config");
  const cfg =
    respostaConfig.ok && respostaConfig.data && typeof respostaConfig.data === "object"
      ? respostaConfig.data
      : {};
  cfg.codigo_cadastro = codigo;
  if (!(await fbPut(env, "config", cfg))) {
    return json({ erro: "Não foi possível salvar o código." }, 500, NO_STORE);
  }
  registrarLog("ADMIN: Código de cadastro atualizado.");
  return json({ sucesso: true }, 200, NO_STORE);
}

async function apiAdminConfig(request, env) {
  const dados = (await lerJson(request)) || {};
  if (dados.username !== "davi") {
    return json({ erro: "Não autorizado" }, 403, NO_STORE);
  }
  const novoStatus = Boolean(dados.ocultar_incompletas);
  const respostaConfig = await fbGet(env, "config");
  const cfg =
    respostaConfig.ok && respostaConfig.data && typeof respostaConfig.data === "object"
      ? respostaConfig.data
      : {};
  cfg.ocultar_incompletas = novoStatus;
  if (!(await fbPut(env, "config", cfg))) {
    return json({ erro: "Erro ao salvar a configuração." }, 500, NO_STORE);
  }
  configCache = { value: novoStatus, expires: Date.now() + 15000 };
  registrarLog(`ADMIN: Ocultar Incompletas alterado para = ${novoStatus}`);
  return json({ sucesso: true }, 200, NO_STORE);
}

async function apiConfig(env) {
  const resposta = await fbGet(env, "config");
  const cfg =
    resposta.ok && resposta.data && typeof resposta.data === "object"
      ? resposta.data
      : {};
  return json({ ocultar_incompletas: Boolean(cfg.ocultar_incompletas) }, 200, NO_STORE);
}

async function apiAdminEstatisticasUsuarios(env) {
  let dbUsers;
  try {
    dbUsers = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar os usuários." }, 503, NO_STORE);
  }
  const respostaUserdata = await fbGet(env, "userdata");
  const allUserdata = respostaUserdata.ok ? respostaUserdata.data : null;
  const stats = [];
  for (const [usuario, info] of Object.entries(dbUsers)) {
    if (usuario === "davi") continue;
    let respondidas = 0;
    if (
      allUserdata &&
      typeof allUserdata === "object" &&
      allUserdata[usuario] &&
      allUserdata[usuario].progresso
    ) {
      respondidas = Object.keys(allUserdata[usuario].progresso).length;
    }
    stats.push({
      usuario,
      status: (info && info.status) || "pendente",
      ultimo_acesso: (info && info.ultimo_acesso) || "Nunca",
      questoes_respondidas: respondidas,
    });
  }
  return json(stats, 200, NO_STORE);
}

async function apiAdminReportes(env) {
  const resposta = await fbGet(env, "reportes");
  if (!resposta.ok) return json([], 200, NO_STORE);
  const reps = resposta.data;
  if (reps && typeof reps === "object" && !Array.isArray(reps)) {
    return json(Object.values(reps), 200, NO_STORE);
  }
  return json(Array.isArray(reps) ? reps : [], 200, NO_STORE);
}

/* ------------------------------------------------------------------ */
/* Sincronização do usuário                                            */
/* ------------------------------------------------------------------ */

function coletarIdsQuestoes(valor, ids) {
  if (Array.isArray(valor)) {
    for (const filho of valor) coletarIdsQuestoes(filho, ids);
    return;
  }
  if (!valor || typeof valor !== "object") return;
  const id = valor.id != null ? String(valor.id) : "";
  if (
    /^\d+$/.test(id) &&
    "enunciado" in valor &&
    ("alternativas" in valor || "gabarito_letra" in valor)
  ) {
    ids.add(id);
  }
  for (const filho of Object.values(valor)) coletarIdsQuestoes(filho, ids);
}

function removerComentarios(valor, existentes) {
  if (Array.isArray(valor)) {
    for (const filho of valor) removerComentarios(filho, existentes);
    return;
  }
  if (!valor || typeof valor !== "object") return;
  const id = valor.id != null ? String(valor.id) : "";
  if (
    existentes.has(id) &&
    "enunciado" in valor &&
    ("alternativas" in valor || "gabarito_letra" in valor)
  ) {
    delete valor.comentario;
  }
  for (const filho of Object.values(valor)) removerComentarios(filho, existentes);
}

async function buscarIdsExistentes(env, ids) {
  const numeros = [...ids]
    .map((id) => Number.parseInt(id, 10))
    .filter((id) => Number.isFinite(id));
  if (numeros.length === 0) return new Set();

  const row = await env.DB.prepare(
    "SELECT json_group_array(qid) AS ids FROM questions " +
      "WHERE qid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))",
  )
    .bind(JSON.stringify(numeros))
    .first();

  const existentes = new Set();
  if (row && row.ids) {
    try {
      for (const id of JSON.parse(row.ids)) existentes.add(String(id));
    } catch (err) {
      console.error("Falha ao interpretar IDs existentes", err);
    }
  }
  return existentes;
}

async function apiSyncGet(env, user) {
  const resposta = await fbGet(env, `userdata/${encodeURIComponent(user)}`);
  if (!resposta.ok) {
    return json(
      { erro: "Não foi possível carregar os dados da conta." },
      503,
      NO_STORE,
    );
  }
  const dados =
    resposta.data && typeof resposta.data === "object" ? resposta.data : {};

  const ids = new Set();
  coletarIdsQuestoes(dados, ids);
  if (ids.size > 0) {
    try {
      const existentes = await buscarIdsExistentes(env, ids);
      removerComentarios(dados, existentes);
    } catch (err) {
      // Em falha do D1, devolve os dados como estão em vez de perder a sessão.
      console.error("Falha ao remover comentários do sync", err);
    }
  }
  return json(dados, 200, NO_STORE);
}

async function apiSyncPost(request, env, user) {
  const dados = await lerJson(request);
  if (!dados || typeof dados !== "object") {
    return json({ erro: "Requisição inválida." }, 400, NO_STORE);
  }
  const tipo = String(dados.tipo ?? "");
  if (
    !/^[A-Za-z0-9_-]+$/.test(tipo) ||
    tipo.length > 80 ||
    ["__proto__", "constructor", "prototype"].includes(tipo)
  ) {
    return json({ erro: "Tipo de dado inválido." }, 400, NO_STORE);
  }
  const ok = await fbPatch(env, `userdata/${encodeURIComponent(user)}`, {
    [tipo]: dados.dados,
  });
  if (!ok) {
    return json({ erro: "Não foi possível salvar os dados." }, 502, NO_STORE);
  }
  return json({ sucesso: true }, 200, NO_STORE);
}

async function apiReportar(request, env) {
  const dados = (await lerJson(request)) || {};
  await fbPost(env, "reportes", {
    id_questao: dados.id ?? "?",
    erro: dados.motivo ?? "?",
    usuario: dados.usuario ?? "visitante",
    data: formatDateTime(),
  });
  return json({ sucesso: true }, 200, NO_STORE);
}

/* ------------------------------------------------------------------ */
/* Questões                                                            */
/* ------------------------------------------------------------------ */

function montarWhere(body, ocultarIncompletas) {
  const clauses = [];
  const params = [];
  let temFiltro = false;

  const materias = toArray(body.materia)
    .map((v) => String(v))
    .filter((v) => v && v !== "Todos");
  const assuntos = toArray(body.assunto)
    .map((v) => String(v))
    .filter((v) => v && v !== "Todos");
  const subassuntos = toArray(body.subassunto)
    .map((v) => String(v))
    .filter((v) => v && v !== "Todos");

  // json_each mantém um único parâmetro por filtro, independentemente de
  // quantos itens o usuário marcar. O D1 limita a 100 parâmetros por consulta.
  if (materias.length) {
    temFiltro = true;
    clauses.push("materia IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(materias));
  }
  if (assuntos.length) {
    temFiltro = true;
    clauses.push("assunto IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(assuntos));
  }
  if (subassuntos.length) {
    temFiltro = true;
    clauses.push("subassunto IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(subassuntos));
  }

  const palavra = String(body.palavraChave ?? "").toLowerCase();
  if (palavra) {
    temFiltro = true;
    clauses.push(
      `(instr(${BUSCA_ENUNCIADO}, ?) > 0 OR instr(${BUSCA_COMENTARIO}, ?) > 0)`,
    );
    params.push(palavra, palavra);
  }

  const metadados =
    body.metadados && typeof body.metadados === "object" ? body.metadados : {};
  for (const campo of ["instituicao", "ano", "regiao", "finalidade", "professor"]) {
    const valores = toArray(metadados[campo])
      .map((v) => String(v).trim().toLowerCase())
      .filter(Boolean);
    if (valores.length) {
      temFiltro = true;
      clauses.push(
        `lower(${campo}) IN (SELECT value FROM json_each(?))`,
      );
      params.push(JSON.stringify(valores));
    }
  }

  const avancados =
    body.filtrosAvancados && typeof body.filtrosAvancados === "object"
      ? body.filtrosAvancados
      : {};

  const tipos = toArray(avancados.tipos)
    .map(normalizarTipo)
    .filter(Boolean);
  if (tipos.length) {
    temFiltro = true;
    clauses.push("tipo IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(tipos));
  }

  const solucaoTexto = String(avancados.solucaoTexto ?? "").toLowerCase();
  if (solucaoTexto === "com") {
    temFiltro = true;
    clauses.push("length(trim(comentario, char(9,10,13,32))) > 0");
  } else if (solucaoTexto === "sem") {
    temFiltro = true;
    clauses.push("length(trim(comentario, char(9,10,13,32))) = 0");
  }

  const video = String(avancados.video ?? "").toLowerCase();
  if (video === "com") {
    temFiltro = true;
    clauses.push("tem_video = 1");
  } else if (video === "sem") {
    temFiltro = true;
    clauses.push("tem_video = 0");
  }

  const vigencia = String(avancados.vigencia ?? "").toLowerCase();
  if (vigencia === "anuladas") {
    temFiltro = true;
    clauses.push("anulada = 1");
  } else if (vigencia === "validas") {
    temFiltro = true;
    clauses.push("anulada = 0");
  } else if (vigencia === "desatualizadas") {
    temFiltro = true;
    clauses.push(
      "vigencia IN ('desatualizada','desatualizadas','inativa','obsoleta','obsoleto')",
    );
  }

  const statusProgresso = String(body.statusProgresso ?? "todas");
  if (statusProgresso === "feitas" || statusProgresso === "erradas") {
    temFiltro = true;
    const ids = toArray(
      statusProgresso === "erradas" ? body.erradas_ids : body.feitas_ids,
    )
      .map((id) => Number.parseInt(id, 10))
      .filter((id) => Number.isFinite(id));
    clauses.push("qid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))");
    params.push(JSON.stringify(ids));
  } else if (statusProgresso === "ineditas") {
    const ids = toArray(body.feitas_ids)
      .map((id) => Number.parseInt(id, 10))
      .filter((id) => Number.isFinite(id));
    if (ids.length) {
      temFiltro = true;
      clauses.push("qid NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))");
      params.push(JSON.stringify(ids));
    }
  }

  if (ocultarIncompletas) {
    clauses.push("completa = 1");
  }

  return {
    sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "",
    params,
    temFiltro,
  };
}

async function apiQuestoes(request, env) {
  const body = (await lerJson(request)) || {};
  try {
    const ocultarIncompletas = await getOcultarIncompletas(env);
    const where = montarWhere(body, ocultarIncompletas);

    const pagina = Math.max(1, Number.parseInt(body.pagina, 10) || 1);
    let limite = Number.parseInt(body.limite, 10) || 20;
    limite = Math.min(Math.max(limite, 1), MAX_LIMIT);
    const offset = (pagina - 1) * limite;

    let total = null;
    if (!where.temFiltro) {
      const chave = ocultarIncompletas ? "total_completas" : "total_questions";
      const meta = await env.DB.prepare(
        "SELECT value FROM meta WHERE key = ?",
      )
        .bind(chave)
        .first();
      if (meta) total = Number.parseInt(meta.value, 10);
    }

    const paginaSql = `
      SELECT json_group_array(${JSON_QUESTAO}) AS questoes
      FROM (
        SELECT ${CAMPOS_QUESTAO}
        FROM questions${where.sql}
        ORDER BY qid
        LIMIT ? OFFSET ?
      )`;

    const paginaPorIdsSql = `
      SELECT json_group_array(${JSON_QUESTAO}) AS questoes
      FROM (
        SELECT ${CAMPOS_QUESTAO}
        FROM questions
        WHERE qid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        ORDER BY qid
      )`;

    const parseIds = (valor) => {
      try {
        const ids = JSON.parse(valor || "[]");
        return Array.isArray(ids) ? ids : [];
      } catch {
        return [];
      }
    };

    let questoes;
    if (limite <= CHUNK_SIZE) {
      if (total == null) {
        const contagem = await env.DB.prepare(
          `SELECT COUNT(*) AS total FROM questions${where.sql}`,
        )
          .bind(...where.params)
          .first();
        total = contagem ? Number(contagem.total) : 0;
      }
      const resultado = await env.DB.prepare(paginaSql)
        .bind(...where.params, limite, offset)
        .first();
      questoes = resultado && resultado.questoes ? resultado.questoes : "[]";
    } else {
      // Para páginas grandes, primeiro buscamos apenas os IDs da página (uma
      // varredura) e depois carregamos as linhas pela chave primária. Repetir
      // OFFSET em cada bloco faria a busca completa ser refeita dezenas vezes.
      let ids;
      if (total == null) {
        const paginaIds = await env.DB.prepare(`
          SELECT json_group_array(qid) AS ids, MAX(total) AS total
          FROM (
            SELECT qid, COUNT(*) OVER() AS total
            FROM questions${where.sql}
            ORDER BY qid
            LIMIT ? OFFSET ?
          )`)
          .bind(...where.params, limite, offset)
          .first();
        ids = parseIds(paginaIds && paginaIds.ids);
        if (paginaIds && paginaIds.total != null) {
          total = Number(paginaIds.total);
        }
      } else {
        const paginaIds = await env.DB.prepare(`
          SELECT json_group_array(qid) AS ids
          FROM (
            SELECT qid
            FROM questions${where.sql}
            ORDER BY qid
            LIMIT ? OFFSET ?
          )`)
          .bind(...where.params, limite, offset)
          .first();
        ids = parseIds(paginaIds && paginaIds.ids);
      }

      if (total == null) {
        const contagem = await env.DB.prepare(
          `SELECT COUNT(*) AS total FROM questions${where.sql}`,
        )
          .bind(...where.params)
          .first();
        total = contagem ? Number(contagem.total) : 0;
      }

      if (ids.length === 0) {
        questoes = "[]";
      } else {
        const statements = [];
        for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
          statements.push(
            env.DB.prepare(paginaPorIdsSql).bind(
              JSON.stringify(ids.slice(i, i + CHUNK_SIZE)),
            ),
          );
        }
        const resultados = await env.DB.batch(statements);
        const partes = [];
        for (const resultado of resultados) {
          const bruto = resultado?.results?.[0]?.questoes;
          if (!bruto || bruto === "[]") continue;
          partes.push(bruto.slice(1, -1));
        }
        questoes = `[${partes.join(",")}]`;
      }
    }

    return new Response(
      `{"total":${Number(total) || 0},"questoes":${questoes}}`,
      {
        status: 200,
        headers: { ...JSON_HEADERS, ...NO_STORE },
      },
    );
  } catch (err) {
    console.error("apiQuestoes", err);
    return json(
      {
        total: 0,
        questoes: [],
        erro_interno: err instanceof Error ? err.message : String(err),
      },
      200,
      NO_STORE,
    );
  }
}

function apiCategorias() {
  return json(filtros, 200, { "Cache-Control": CACHE_PUBLIC });
}

function apiQuestaoFiltros() {
  return json(filtrosQuestoes, 200, { "Cache-Control": CACHE_PUBLIC });
}

async function apiQuestaoResolucao(env, questaoId) {
  const id = Number.parseInt(questaoId, 10);
  if (!Number.isFinite(id)) {
    return json({ erro: "Questão não encontrada." }, 404, NO_STORE);
  }
  const row = await env.DB.prepare(
    "SELECT qid, gabarito, comentario FROM questions WHERE qid = ?",
  )
    .bind(id)
    .first();
  if (!row) {
    return json({ erro: "Questão não encontrada." }, 404, NO_STORE);
  }
  return json(
    {
      id: String(row.qid),
      gabarito_letra: String(row.gabarito ?? "X").trim().toUpperCase(),
      comentario: String(row.comentario ?? ""),
    },
    200,
    { "Cache-Control": CACHE_PUBLIC },
  );
}

/* ------------------------------------------------------------------ */
/* Google Drive                                                        */
/* ------------------------------------------------------------------ */

async function apiMateriaisDrive(env, url) {
  const apiKey = String(env.GOOGLE_DRIVE_API_KEY || "").trim();
  if (!apiKey) {
    return json(
      {
        configurado: false,
        erro: "A biblioteca precisa ser configurada no servidor com uma chave de API do Google Drive.",
      },
      503,
      NO_STORE,
    );
  }

  const folderPadrao = String(
    env.GOOGLE_DRIVE_FOLDER_ID || DEFAULT_DRIVE_FOLDER_ID,
  ).trim();
  const parentId = String(url.searchParams.get("parentId") || folderPadrao).trim();
  if (!parentId || parentId.length > 200 || !/^[A-Za-z0-9_-]+$/.test(parentId)) {
    return json({ erro: "Identificador de pasta inválido." }, 400, NO_STORE);
  }

  const params = new URLSearchParams({
    key: apiKey,
    q: `'${parentId}' in parents and trashed = false`,
    pageSize: "100",
    orderBy: "folder,name",
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
    fields:
      "nextPageToken,files(id,name,mimeType,modifiedTime,size,thumbnailLink,resourceKey)",
  });

  const pageToken = String(url.searchParams.get("pageToken") || "").trim();
  if (pageToken) {
    if (pageToken.length > 4096) {
      return json({ erro: "Token de paginação inválido." }, 400, NO_STORE);
    }
    params.set("pageToken", pageToken);
  }

  let resposta;
  try {
    resposta = await fetchComTimeout(
      `${GOOGLE_DRIVE_API_URL}?${params.toString()}`,
      { headers: { Accept: "application/json" } },
      12000,
    );
  } catch {
    return json(
      { erro: "Não foi possível consultar o Google Drive agora." },
      502,
      NO_STORE,
    );
  }

  if (resposta.status === 403) {
    return json(
      {
        erro: "O Google recusou a listagem. Confirme se a Drive API está ativada e se a chave de API está configurada corretamente.",
      },
      502,
      NO_STORE,
    );
  }
  if (resposta.status === 404) {
    return json(
      { erro: "A pasta não foi encontrada ou não está acessível por link público." },
      404,
      NO_STORE,
    );
  }
  if (!resposta.ok) {
    return json(
      { erro: "Não foi possível consultar o Google Drive agora." },
      502,
      NO_STORE,
    );
  }

  let dados;
  try {
    dados = await resposta.json();
  } catch {
    return json(
      { erro: "O Google Drive retornou uma resposta inválida." },
      502,
      NO_STORE,
    );
  }

  const arquivos = (dados.files || []).map((arquivo) => ({
    id: arquivo.id || "",
    name: arquivo.name || "Arquivo sem nome",
    mimeType: arquivo.mimeType || "application/octet-stream",
    modifiedTime: arquivo.modifiedTime ?? null,
    size: arquivo.size ?? null,
    thumbnailLink: arquivo.thumbnailLink ?? null,
    resourceKey: arquivo.resourceKey ?? null,
  }));

  return json(
    {
      configurado: true,
      folderId: parentId,
      files: arquivos,
      nextPageToken: dados.nextPageToken ?? null,
    },
    200,
    { "Cache-Control": "public, max-age=60, stale-while-revalidate=300" },
  );
}

/* ------------------------------------------------------------------ */
/* Roteamento                                                          */
/* ------------------------------------------------------------------ */

async function rotearApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/login" && method === "POST") return apiLogin(request, env);
  if (path === "/api/cadastro" && method === "POST") return apiCadastro(request, env);
  if (path === "/api/config" && method === "GET") return apiConfig(env);

  if (path === "/api/admin/pendentes" && method === "GET") {
    return apiAdminPendentes(env);
  }
  if (path === "/api/admin/usuarios_ativos" && method === "GET") {
    return apiAdminUsuariosAtivos(env);
  }
  if (path === "/api/admin/resolver" && method === "POST") {
    return apiAdminResolver(request, env);
  }
  if (path === "/api/admin/excluir" && method === "POST") {
    return apiAdminExcluir(request, env);
  }
  if (path === "/api/admin/logs" && method === "GET") {
    return apiAdminLogs();
  }
  if (path === "/api/admin/codigo-cadastro" && method === "POST") {
    return apiAdminCodigoCadastro(request, env);
  }
  if (path === "/api/admin/config" && method === "POST") {
    return apiAdminConfig(request, env);
  }
  if (path === "/api/admin/estatisticas_usuarios" && method === "GET") {
    return apiAdminEstatisticasUsuarios(env);
  }
  if (path === "/api/admin/reportes" && method === "GET") {
    return apiAdminReportes(env);
  }

  if (path.startsWith("/api/sync/") && (method === "GET" || method === "POST")) {
    const user = decodeURIComponent(path.slice("/api/sync/".length));
    if (!user || user.length > 120 || /[\/.#$\[\]]/.test(user)) {
      return json({ erro: "Usuário inválido." }, 400, NO_STORE);
    }
    return method === "GET"
      ? apiSyncGet(env, user)
      : apiSyncPost(request, env, user);
  }

  if (path === "/api/reportar" && method === "POST") {
    return apiReportar(request, env);
  }
  if (path === "/api/categorias" && method === "GET") return apiCategorias();
  if (path === "/api/questao-filtros" && method === "GET") {
    return apiQuestaoFiltros();
  }
  if (path.startsWith("/api/questao-resolucao/") && method === "GET") {
    return apiQuestaoResolucao(
      env,
      decodeURIComponent(path.slice("/api/questao-resolucao/".length)),
    );
  }
  if (path === "/api/questoes" && method === "POST") return apiQuestoes(request, env);
  if (path === "/api/materiais/drive" && method === "GET") {
    return apiMateriaisDrive(env, url);
  }

  return json({ erro: "Rota não encontrada." }, 404, NO_STORE);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/catalogo") {
      return Response.redirect(new URL("/dashboard", url).toString(), 302);
    }

    // O Assets redireciona /arquivo.html para /arquivo. O Google exige o
    // arquivo de verificação no caminho exato, então servimos o conteúdo sem
    // depender desse redirecionamento.
    if (/^\/google[\w.-]*\.html$/.test(url.pathname)) {
      const semExtensao = new URL(url.pathname.slice(0, -5), url);
      const verificacao = await env.ASSETS.fetch(semExtensao);
      if (verificacao.ok) {
        return new Response(verificacao.body, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=3600",
          },
        });
      }
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        return await rotearApi(request, env, url);
      } catch (err) {
        console.error("Erro não tratado na API", url.pathname, err);
        return json({ erro: "Erro interno do servidor." }, 500, NO_STORE);
      }
    }

    if (env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
    }

    return new Response("Página não encontrada", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};
