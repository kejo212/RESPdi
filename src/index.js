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
const CAMPOS_QUESTAO_COM_RESOLUCAO = `${CAMPOS_QUESTAO}, comentario`;

const JSON_QUESTAO_CAMPOS = `
  'id', CAST(qid AS TEXT),
  'temas_dinamicos', json_array(materia, assunto, subassunto),
  'enunciado', enunciado,
  'alternativas', json(alternativas),
  'gabarito_letra', gabarito,
  'metadados', json(metadados),
  'tem_video', json(CASE WHEN tem_video THEN 'true' ELSE 'false' END),
  'tipo_questao', tipo,
  'anulada', json(CASE WHEN anulada THEN 'true' ELSE 'false' END)`;

function jsonObjetoQuestao(incluirResolucao) {
  const resolucao = incluirResolucao
    ? ",\n  'comentario', COALESCE(comentario, '')"
    : "";
  return `json_object(${JSON_QUESTAO_CAMPOS}${resolucao}\n)`;
}

const JSON_QUESTAO = jsonObjetoQuestao(false);
const JSON_QUESTAO_COM_RESOLUCAO = jsonObjetoQuestao(true);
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

function base64DecodeBin(texto) {
  try {
    const bin = atob(texto);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  } catch {
    return null;
  }
}

function binParaHex(bytes) {
  const u = new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < u.length; i += 1) out += u[i].toString(16).padStart(2, "0");
  return out;
}

async function senhaConfere(armazenada, informada) {
  const s = String(armazenada ?? "");
  const p = String(informada ?? "");
  if (!s.startsWith("pbkdf2$")) return safeEqual(s, p);
  const partes = s.split("$");
  if (partes.length !== 4) return safeEqual(s, p);
  const iteracoes = Number(partes[1]);
  const salt = base64DecodeBin(partes[2]);
  const alvo = base64DecodeBin(partes[3]);
  if (!salt || !alvo || !Number.isFinite(iteracoes) || iteracoes <= 0) return false;
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(p),
      { name: "PBKDF2" },
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: iteracoes, hash: "SHA-256" },
      key,
      new Uint8Array(alvo).byteLength * 8,
    );
    return safeEqual(binParaHex(bits), binParaHex(alvo));
  } catch {
    return false;
  }
}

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

  if (info && typeof info === "object" && (await senhaConfere(info.senha, senha))) {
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
    !(await senhaConfere(senhaCorreta, senhaInformada))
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

// As coleções guardam apenas os IDs das questões no Firebase. O conteúdo
// completo (com resolução) é carregado sob demanda pelo D1 quando a coleção é
// aberta. Isso evita cópias enormes e desatualizadas no sync do usuário.
const CAMPOS_SYNC_COLECOES = ["cadernos", "listas", "simulados"];

function limparFiltroSnapshot(filtro) {
  if (!filtro || typeof filtro !== "object" || Array.isArray(filtro)) {
    return filtro;
  }
  if (!("feitas_ids" in filtro) && !("erradas_ids" in filtro)) return filtro;
  const copia = { ...filtro };
  delete copia.feitas_ids;
  delete copia.erradas_ids;
  return copia;
}

function compactarItemColecao(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { item, mudou: false };
  }
  const original = Array.isArray(item.questoes) ? item.questoes : [];
  const ids = [];
  let mudou = !Array.isArray(item.questoes);
  for (const questao of original) {
    let id = "";
    if (typeof questao === "string" || typeof questao === "number") {
      id = String(questao);
    } else if (questao && typeof questao === "object" && questao.id != null) {
      id = String(questao.id);
      mudou = true;
    } else {
      mudou = true;
    }
    if (id) ids.push(id);
  }
  if (ids.length !== original.length) mudou = true;
  const filtroLimpo = limparFiltroSnapshot(item.filtro);
  if (filtroLimpo !== item.filtro) mudou = true;
  if (!mudou) return { item, mudou: false };
  const proximo = { ...item, questoes: ids };
  if ("filtro" in item) proximo.filtro = filtroLimpo;
  return { item: proximo, mudou: true };
}

function compactarHistorico(lista) {
  if (!Array.isArray(lista)) return { lista, mudou: false };
  let mudou = false;
  const compacta = lista.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const configLimpa = limparFiltroSnapshot(item.config);
    if (configLimpa !== item.config) {
      mudou = true;
      return { ...item, config: configLimpa };
    }
    return item;
  });
  return { lista: mudou ? compacta : lista, mudou };
}

function compactarListaColecoes(lista) {
  if (!Array.isArray(lista)) return { lista, mudou: false };
  let mudou = false;
  const compacta = lista.map((item) => {
    const resultado = compactarItemColecao(item);
    if (resultado.mudou) mudou = true;
    return resultado.item;
  });
  return { lista: mudou ? compacta : lista, mudou };
}

function compactarFavoritos(lista) {
  if (!Array.isArray(lista)) return { lista, mudou: false };
  let mudou = false;
  const compacta = [];
  for (const item of lista) {
    let id = "";
    if (typeof item === "string" || typeof item === "number") {
      id = String(item);
      mudou = true;
    } else if (item && typeof item === "object" && item.id != null) {
      id = String(item.id);
      if (Object.keys(item).some((chave) => chave !== "id")) mudou = true;
    } else {
      mudou = true;
      continue;
    }
    if (id) compacta.push({ id });
  }
  if (compacta.length !== lista.length) mudou = true;
  return { lista: mudou ? compacta : lista, mudou };
}

function compactarDadosSync(dados) {
  const resultado = { ...dados };
  const campos = {};
  let mudou = false;

  for (const campo of CAMPOS_SYNC_COLECOES) {
    if (!(campo in resultado)) continue;
    const compacto = compactarListaColecoes(resultado[campo]);
    if (compacto.mudou) {
      resultado[campo] = compacto.lista;
      campos[campo] = compacto.lista;
      mudou = true;
    }
  }
  if ("favoritos" in resultado) {
    const compacto = compactarFavoritos(resultado.favoritos);
    if (compacto.mudou) {
      resultado.favoritos = compacto.lista;
      campos.favoritos = compacto.lista;
      mudou = true;
    }
  }
  if ("historico" in resultado) {
    const compacto = compactarHistorico(resultado.historico);
    if (compacto.mudou) {
      resultado.historico = compacto.lista;
      campos.historico = compacto.lista;
      mudou = true;
    }
  }
  return { dados: resultado, campos, mudou };
}

const CAMPOS_SYNC_LEVE = [
  "progresso",
  "tentativas",
  "historico",
  "agenda",
  "anotacoes",
  "leitorConcluido",
  "favoritos",
  "avatar",
  "rankingParticipar",
  "flashcards",
  "flashcardsProgresso",
];

// A foto de perfil trafega como data URL pequena (redimensionada no cliente)
// e precisa caber com folga no limite de payload do Firebase.
const AVATAR_MAX_CHARS = 400000;
const AVATAR_DATA_URL_RE = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/;

function normalizarAvatarSync(valor) {
  if (valor === "" || valor == null) return "";
  if (typeof valor !== "string") return null;
  if (valor.length > AVATAR_MAX_CHARS || !AVATAR_DATA_URL_RE.test(valor)) {
    return null;
  }
  return valor;
}

function resumirProgressoRank(valor) {
  const progresso =
    valor && typeof valor === "object" && !Array.isArray(valor) ? valor : {};
  let questoes = 0;
  let acertos = 0;
  for (const estado of Object.values(progresso)) {
    if (!estado || typeof estado !== "object" || Array.isArray(estado)) continue;
    questoes += 1;
    if (estado.acertou === true) acertos += 1;
  }
  return {
    questoes: Math.min(questoes, 100000),
    taxa: questoes ? Math.round((acertos / questoes) * 100) : 0,
  };
}

async function atualizarParticipanteRank(env, user, participar, progressoAtual, avatarAtual) {
  const rankPath = `rankParticipants/${encodeURIComponent(user)}`;
  if (!participar) return fbPut(env, rankPath, null);

  const conta = await fbGet(env, `usuarios/${encodeURIComponent(user)}`);
  if (!conta.ok) return false;
  if (!conta.data || conta.data.status !== "aprovado") {
    return fbPut(env, rankPath, null);
  }

  let progresso = progressoAtual;
  let avatar = avatarAtual;
  if (progresso === undefined || avatar === undefined) {
    const campos = await Promise.all([
      progresso === undefined
        ? fbGet(env, `userdata/${encodeURIComponent(user)}/progresso`)
        : Promise.resolve(null),
      avatar === undefined
        ? fbGet(env, `userdata/${encodeURIComponent(user)}/avatar`)
        : Promise.resolve(null),
    ]);
    if (progresso === undefined) {
      if (!campos[0].ok) return false;
      progresso = campos[0].data;
    }
    if (avatar === undefined) {
      if (!campos[1].ok) return false;
      avatar = campos[1].data;
    }
  }
  const foto = normalizarAvatarSync(avatar);
  if (foto === null) return false;
  const resumo = resumirProgressoRank(progresso);
  return fbPut(env, rankPath, {
    nome: String(user).slice(0, 80),
    questoes: resumo.questoes,
    taxa: resumo.taxa,
    avatar: foto,
    atualizadoEm: Date.now(),
  });
}

async function apiRankingGet(env) {
  const [ranking, usuarios] = await Promise.all([
    fbGet(env, "rankParticipants"),
    fbGet(env, "usuarios"),
  ]);
  if (!ranking.ok || !usuarios.ok) {
    return json({ erro: "Não foi possível carregar o rank agora." }, 503, NO_STORE);
  }
  const registros =
    ranking.data && typeof ranking.data === "object" && !Array.isArray(ranking.data)
      ? ranking.data
      : {};
  const contas =
    usuarios.data && typeof usuarios.data === "object" && !Array.isArray(usuarios.data)
      ? usuarios.data
      : {};
  const participantes = [];
  for (const [id, registro] of Object.entries(registros)) {
    if (!registro || typeof registro !== "object" || Array.isArray(registro)) continue;
    if (!contas[id] || contas[id].status !== "aprovado") continue;
    const avatar = normalizarAvatarSync(registro.avatar);
    const questoes = Number(registro.questoes);
    const taxa = Number(registro.taxa);
    if (avatar === null || !Number.isFinite(questoes) || !Number.isFinite(taxa)) continue;
    participantes.push({
      id: String(id).slice(0, 120),
      nome: String(registro.nome || id).slice(0, 80),
      questoes: Math.max(0, Math.min(100000, Math.floor(questoes))),
      taxa: Math.max(0, Math.min(100, Math.round(taxa))),
      avatar,
    });
  }
  participantes.sort((a, b) => b.questoes - a.questoes || b.taxa - a.taxa);
  return json({ participantes: participantes.slice(0, 60), total: participantes.length }, 200, NO_STORE);
}

async function apiSyncGet(env, user, url) {
  const escopo = url ? url.searchParams.get("escopo") : "";
  const basePath = `userdata/${encodeURIComponent(user)}`;

  if (escopo === "leve") {
    // Lê apenas os nós leves em paralelo, evitando baixar megabytes de coleções
    // quando a página precisa só de estatísticas, histórico ou favoritos.
    const resultados = await Promise.all(
      CAMPOS_SYNC_LEVE.map(async (campo) => ({
        campo,
        resposta: await fbGet(env, `${basePath}/${campo}`),
      })),
    );
    if (resultados.some((item) => !item.resposta.ok)) {
      return json(
        { erro: "Não foi possível carregar os dados da conta." },
        503,
        NO_STORE,
      );
    }
    const bruto = {};
    for (const { campo, resposta } of resultados) {
      if (resposta.data != null) bruto[campo] = resposta.data;
    }
    const { dados } = compactarDadosSync(bruto);
    return json(dados, 200, NO_STORE);
  }

  const resposta = await fbGet(env, basePath);
  if (!resposta.ok) {
    return json(
      { erro: "Não foi possível carregar os dados da conta." },
      503,
      NO_STORE,
    );
  }
  const bruto =
    resposta.data &&
    typeof resposta.data === "object" &&
    !Array.isArray(resposta.data)
      ? resposta.data
      : {};

  // Compacta apenas a resposta HTTP; não reescreve o Firebase em requisições GET.
  const { dados } = compactarDadosSync(bruto);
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
  let valor = dados.dados;
  if (CAMPOS_SYNC_COLECOES.includes(tipo)) {
    valor = compactarListaColecoes(valor).lista;
  } else if (tipo === "favoritos") {
    valor = compactarFavoritos(valor).lista;
  } else if (tipo === "historico") {
    valor = compactarHistorico(valor).lista;
  } else if (tipo === "avatar") {
    const avatar = normalizarAvatarSync(valor);
    if (avatar === null) {
      return json({ erro: "Foto de perfil inválida." }, 400, NO_STORE);
    }
    valor = avatar;
  } else if (tipo === "rankingParticipar") {
    if (typeof valor !== "boolean") {
      return json({ erro: "Preferência de participação inválida." }, 400, NO_STORE);
    }
    if (valor) {
      const conta = await fbGet(env, `usuarios/${encodeURIComponent(user)}`);
      if (!conta.ok) {
        return json({ erro: "Não foi possível validar a conta." }, 503, NO_STORE);
      }
      if (!conta.data || conta.data.status !== "aprovado") {
        return json({ erro: "Somente contas aprovadas podem participar do rank." }, 403, NO_STORE);
      }
    }
  }
  const userPath = `userdata/${encodeURIComponent(user)}`;
  const ok = await fbPatch(env, userPath, { [tipo]: valor });
  if (!ok) {
    return json({ erro: "Não foi possível salvar os dados." }, 502, NO_STORE);
  }

  if (tipo === "rankingParticipar") {
    const sincronizado = await atualizarParticipanteRank(env, user, valor);
    if (!sincronizado) {
      return json(
        { erro: "A preferência foi salva, mas o mapa do rank não sincronizou." },
        502,
        NO_STORE,
      );
    }
  } else if (tipo === "progresso" || tipo === "avatar") {
    const optIn = await fbGet(env, `${userPath}/rankingParticipar`);
    if (!optIn.ok) {
      return json({ erro: "Não foi possível atualizar o mapa do rank." }, 502, NO_STORE);
    }
    if (optIn.data === true) {
      const sincronizado = await atualizarParticipanteRank(
        env,
        user,
        true,
        tipo === "progresso" ? valor : undefined,
        tipo === "avatar" ? valor : undefined,
      );
      if (!sincronizado) {
        return json({ erro: "Não foi possível atualizar o mapa do rank." }, 502, NO_STORE);
      }
    }
  }
  return json({ sucesso: true }, 200, NO_STORE);
}

async function apiReportar(request, env) {
  const dados = (await lerJson(request)) || {};
  const id = String(dados.id ?? "").trim();
  const motivo = String(dados.motivo ?? "").trim();
  if (!id || !motivo) {
    return json({ erro: "Informe a questão e descreva o problema." }, 400, NO_STORE);
  }
  const salvo = await fbPost(env, "reportes", {
    id_questao: id.slice(0, 100),
    erro: motivo.slice(0, 3000),
    usuario: String(dados.usuario ?? "visitante").slice(0, 120),
    data: formatDateTime(),
  });
  if (!salvo) return json({ erro: "Não foi possível salvar o reporte. Tente novamente." }, 502, NO_STORE);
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
    const somenteTotal = body.somente_total === true;
    const somenteIds = !somenteTotal && body.somente_ids === true;
    const incluirResolucao =
      !somenteTotal &&
      !somenteIds &&
      (body.incluir_comentario === true || body.incluir_resolucao === true);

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

    if (somenteTotal) {
      if (total == null) {
        const contagem = await env.DB.prepare(
          `SELECT COUNT(*) AS total FROM questions${where.sql}`,
        )
          .bind(...where.params)
          .first();
        total = contagem ? Number(contagem.total) : 0;
      }
      return new Response(`{"total":${Number(total) || 0},"questoes":[]}`, {
        status: 200,
        headers: { ...JSON_HEADERS, ...NO_STORE },
      });
    }

    const parseIds = (valor) => {
      try {
        const ids = JSON.parse(valor || "[]");
        return Array.isArray(ids) ? ids : [];
      } catch {
        return [];
      }
    };

    if (somenteIds) {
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
      return new Response(
        `{"total":${Number(total) || 0},"ids":${JSON.stringify(ids.map(String))}}`,
        {
          status: 200,
          headers: { ...JSON_HEADERS, ...NO_STORE },
        },
      );
    }

    const jsonQuestao = incluirResolucao
      ? JSON_QUESTAO_COM_RESOLUCAO
      : JSON_QUESTAO;
    const camposQuestao = incluirResolucao
      ? CAMPOS_QUESTAO_COM_RESOLUCAO
      : CAMPOS_QUESTAO;
    // Com resolução, cada linha pode ser bem maior; acima de 50 questões
    // buscamos linha a linha para nunca ultrapassar o limite de 2 MB por célula.
    const blocoQuestoes = incluirResolucao ? 50 : CHUNK_SIZE;

    const paginaSql = `
      SELECT json_group_array(${jsonQuestao}) AS questoes
      FROM (
        SELECT ${camposQuestao}
        FROM questions${where.sql}
        ORDER BY qid
        LIMIT ? OFFSET ?
      )`;

    const paginaPorIdsSql = `
      SELECT json_group_array(${jsonQuestao}) AS questoes
      FROM (
        SELECT ${camposQuestao}
        FROM questions
        WHERE qid IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        ORDER BY qid
      )`;

    let questoes;
    if (limite <= blocoQuestoes) {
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
    } else if (incluirResolucao) {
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
        for (let i = 0; i < ids.length; i += 500) {
          statements.push(
            env.DB.prepare(
              `SELECT ${JSON_QUESTAO_COM_RESOLUCAO} AS questao FROM questions ` +
                "WHERE qid IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) ORDER BY qid",
            ).bind(JSON.stringify(ids.slice(i, i + 500))),
          );
        }
        const resultados = await env.DB.batch(statements);
        const partes = [];
        for (const resultado of resultados) {
          for (const linha of resultado?.results || []) {
            if (linha && typeof linha.questao === "string") {
              partes.push(linha.questao);
            }
          }
        }
        questoes = `[${partes.join(",")}]`;
      }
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
        for (let i = 0; i < ids.length; i += blocoQuestoes) {
          statements.push(
            env.DB.prepare(paginaPorIdsSql).bind(
              JSON.stringify(ids.slice(i, i + blocoQuestoes)),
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

async function apiQuestoesPorIds(request, env) {
  const body = (await lerJson(request)) || {};
  const ids = [];
  const vistos = new Set();
  for (const valor of Array.isArray(body.ids) ? body.ids : []) {
    const id = String(valor ?? "").trim();
    if (!/^\d+$/.test(id) || vistos.has(id)) continue;
    vistos.add(id);
    ids.push(id);
    if (ids.length >= 4000) break;
  }
  if (ids.length === 0) return json({ questoes: [] }, 200, NO_STORE);

  try {
    const blocos = [];
    for (let i = 0; i < ids.length; i += 500) {
      const bloco = ids.slice(i, i + 500).map((id) => Number.parseInt(id, 10));
      blocos.push(
        env.DB.prepare(
          `SELECT CAST(qid AS TEXT) AS id, ${JSON_QUESTAO_COM_RESOLUCAO} AS questao ` +
            "FROM questions WHERE qid IN (SELECT value FROM json_each(?))",
        ).bind(JSON.stringify(bloco)),
      );
    }
    const resultados = await env.DB.batch(blocos);
    const porId = new Map();
    for (const resultado of resultados) {
      for (const linha of resultado?.results || []) {
        if (!linha || linha.id == null || !linha.questao) continue;
        porId.set(String(linha.id), linha.questao);
      }
    }
    const partes = ids.map((id) => porId.get(id)).filter(Boolean);
    return new Response(`{"questoes":[${partes.join(",")}]}`, {
      status: 200,
      headers: { ...JSON_HEADERS, ...NO_STORE },
    });
  } catch (err) {
    console.error("apiQuestoesPorIds", err);
    return json(
      { questoes: [], erro_interno: err instanceof Error ? err.message : String(err) },
      500,
      NO_STORE,
    );
  }
}

async function apiQuestaoPorId(env, questaoId) {
  const id = Number.parseInt(questaoId, 10);
  if (!Number.isFinite(id)) {
    return json({ erro: "Questão não encontrada." }, 404, NO_STORE);
  }
  const row = await env.DB.prepare(
    `SELECT ${JSON_QUESTAO_COM_RESOLUCAO} AS questao FROM questions WHERE qid = ?`,
  )
    .bind(id)
    .first();
  if (!row || !row.questao) {
    return json({ erro: "Questão não encontrada." }, 404, NO_STORE);
  }
  try {
    const questao =
      typeof row.questao === "string" ? JSON.parse(row.questao) : row.questao;
    return json(questao, 200, NO_STORE);
  } catch (err) {
    console.error("apiQuestaoPorId", err);
    return json({ erro: "Questão não encontrada." }, 500, NO_STORE);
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

async function apiMateriaisDriveHtml(env, url) {
  const apiKey = String(env.GOOGLE_DRIVE_API_KEY || "").trim();
  if (!apiKey) return new Response("Biblioteca não configurada.", { status: 503 });
  const fileId = String(url.searchParams.get("id") || "").trim();
  const resourceKey = String(url.searchParams.get("resourceKey") || "").trim();
  if (!fileId || fileId.length > 200 || !/^[A-Za-z0-9_-]+$/.test(fileId)) {
    return new Response("Identificador de arquivo inválido.", { status: 400 });
  }
  if (resourceKey && !/^[A-Za-z0-9_-]+$/.test(resourceKey)) {
    return new Response("Chave de recurso inválida.", { status: 400 });
  }
  const apiUrl = new URL(`${GOOGLE_DRIVE_API_URL}/${encodeURIComponent(fileId)}`);
  apiUrl.searchParams.set("alt", "media");
  apiUrl.searchParams.set("key", apiKey);
  const headers = { Accept: "text/html,application/xhtml+xml" };
  if (resourceKey) headers["X-Goog-Drive-Resource-Keys"] = `${fileId}/${resourceKey}`;
  let resposta;
  try {
    resposta = await fetchComTimeout(apiUrl.toString(), { headers }, 20000);
  } catch {
    return new Response("Não foi possível carregar a apostila.", { status: 502 });
  }
  if (!resposta.ok) {
    return new Response("O Google Drive não permitiu abrir esta apostila.", {
      status: resposta.status === 404 ? 404 : 502,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  return new Response(resposta.body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, max-age=60",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src data: https:; style-src 'unsafe-inline' https:; font-src data: https:; media-src https:; frame-src https:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    },
  });
}

async function apiMateriaisDriveTexto(env, url) {
  const apiKey = String(env.GOOGLE_DRIVE_API_KEY || "").trim();
  if (!apiKey) return new Response("Biblioteca não configurada.", { status: 503 });
  const fileId = String(url.searchParams.get("id") || "").trim();
  const resourceKey = String(url.searchParams.get("resourceKey") || "").trim();
  if (!fileId || fileId.length > 200 || !/^[A-Za-z0-9_-]+$/.test(fileId)) {
    return new Response("Identificador de arquivo inválido.", { status: 400 });
  }
  if (resourceKey && !/^[A-Za-z0-9_-]+$/.test(resourceKey)) {
    return new Response("Chave de recurso inválida.", { status: 400 });
  }
  const apiUrl = new URL(`${GOOGLE_DRIVE_API_URL}/${encodeURIComponent(fileId)}`);
  apiUrl.searchParams.set("alt", "media");
  apiUrl.searchParams.set("key", apiKey);
  const headers = { Accept: "text/plain,text/*;q=0.9,*/*;q=0.1" };
  if (resourceKey) headers["X-Goog-Drive-Resource-Keys"] = `${fileId}/${resourceKey}`;
  let resposta;
  try {
    resposta = await fetchComTimeout(apiUrl.toString(), { headers }, 20000);
  } catch {
    return new Response("Não foi possível carregar o arquivo.", { status: 502 });
  }
  if (!resposta.ok) {
    return new Response("O Google Drive não permitiu abrir este arquivo.", {
      status: resposta.status === 404 ? 404 : 502,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  return new Response(resposta.body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "private, max-age=60",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
    },
  });
}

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
      "nextPageToken,files(id,name,mimeType,modifiedTime,size,thumbnailLink,resourceKey,shortcutDetails(targetId,targetMimeType,targetResourceKey))",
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
    shortcutDetails: arquivo.shortcutDetails
      ? {
          targetId: arquivo.shortcutDetails.targetId ?? null,
          targetMimeType: arquivo.shortcutDetails.targetMimeType ?? null,
          targetResourceKey: arquivo.shortcutDetails.targetResourceKey ?? null,
        }
      : null,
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

async function rotearApi(request, env, url, ctx) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/login" && method === "POST") return apiLogin(request, env);
  if (path === "/api/cadastro" && method === "POST") return apiCadastro(request, env);
  if (path === "/api/config" && method === "GET") return apiConfig(env);
  if (path === "/api/ranking" && method === "GET") return apiRankingGet(env);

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
      ? apiSyncGet(env, user, url)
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
  if (path === "/api/questoes/por-ids" && method === "POST") {
    return apiQuestoesPorIds(request, env);
  }
  if (path.startsWith("/api/questoes/") && method === "GET") {
    return apiQuestaoPorId(
      env,
      decodeURIComponent(path.slice("/api/questoes/".length)),
    );
  }
  if (path === "/api/materiais/drive/html" && method === "GET") {
    return apiMateriaisDriveHtml(env, url);
  }
  if (path === "/api/materiais/drive/text" && method === "GET") {
    return apiMateriaisDriveTexto(env, url);
  }
  if (path === "/api/materiais/drive" && method === "GET") {
    return apiMateriaisDrive(env, url);
  }

  return json({ erro: "Rota não encontrada." }, 404, NO_STORE);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const redirecionamentos = {
      "/catalogo": "/questoes",
      "/cadernos": "/colecoes",
      "/listas": "/colecoes",
      "/favoritos": "/colecoes",
      "/estudos": "/dashboard",
      "/cursos": "/questoes",
      "/ranking": "/desempenho",
      "/ajuda": "/dashboard",
    };
    if (Object.prototype.hasOwnProperty.call(redirecionamentos, url.pathname)) {
      return Response.redirect(
        new URL(redirecionamentos[url.pathname], url).toString(),
        302,
      );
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

    // Rota para questão compartilhada: /q/:qid -> serve questao.html
    // O JavaScript da página lê o qid da URL e carrega a questão via API.
    // Usa redirect: "manual" para evitar o redirect automático .html -> sem extensão.
    if (url.pathname.startsWith("/q/")) {
      const questaoHtml = new URL("/questao.html", url);
      try {
        const asset = await env.ASSETS.fetch(new Request(questaoHtml, { ...request, redirect: "manual" }));
        if (asset.status !== 404) {
          // Se for redirect (307/308), segue manualmente para obter o conteúdo
          if ([301, 302, 303, 307, 308].includes(asset.status)) {
            const location = asset.headers.get("location");
            if (location) {
              const redirectUrl = new URL(location, url);
              const finalAsset = await env.ASSETS.fetch(new Request(redirectUrl, { ...request, redirect: "manual" }));
              if (finalAsset.status !== 404) return finalAsset;
            }
          } else {
            return asset;
          }
        }
      } catch (err) {
        console.error("Erro ao carregar questao.html", err);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      try {
        return await rotearApi(request, env, url, ctx);
      } catch (err) {
        console.error("Erro não tratado na API", url.pathname, err);
        return json({ erro: "Erro interno do servidor." }, 500, NO_STORE);
      }
    }

    if (env.ASSETS) {
      try {
        const asset = await env.ASSETS.fetch(request);
        if (asset.status !== 404) return asset;
      } catch (err) {
        console.error("Erro ao carregar arquivo estático", url.pathname, err);
        return paginaDeErro(env, url, "/500.html", 500);
      }
      return paginaDeErro(env, url, "/404.html", 404);
    }

    return paginaDeErro(env, url, "/404.html", 404);
  },
};

// Retorna uma página HTML desenhada para 404/500. Usa os templates gerados em
// dist/ (404.html e 500.html) e mantém um fallback mínimo se o asset faltar.
async function paginaDeErro(env, url, arquivo, status) {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (env.ASSETS) {
    try {
      const resposta = await env.ASSETS.fetch(new URL(arquivo, url));
      if (resposta.ok) {
        return new Response(resposta.body, { status, headers });
      }
    } catch (err) {
      console.error("Falha ao carregar a página de erro", arquivo, err);
    }
  }
  const titulo = status === 500 ? "Erro interno do servidor" : "Página não encontrada";
  const codigo = status === 500 ? "500" : "404";
  return new Response(
    `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>RESPdi — ${titulo}</title><link rel="stylesheet" href="/static/notion-theme.css"><link rel="icon" type="image/png" href="/static/favicon.png"></head><body class="error-page"><main class="error-shell"><a class="error-brand" href="/"><img src="/static/favicon.png" alt=""><span>RESPdi</span></a><section class="error-card"><div class="error-illustration" aria-hidden="true"><span class="error-code">${codigo}</span></div><h1>${titulo}</h1><p class="error-desc">O endereço solicitado não pôde ser exibido.</p><div class="error-actions"><a class="btn btn-primary" href="/">Voltar ao início</a></div></section></main></body></html>`,
    { status, headers },
  );
}
