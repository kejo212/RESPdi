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

// Busca sem acento: "metodos" acha "métodos" e vice-versa. O lower() do
// SQLite só cobre ASCII, então a cadeia de replace primeiro remove os acentos
// (maiúsculos e minúsculos) e só depois deixa tudo minúsculo.
const SEM_ACENTO = {
  Á: "A", À: "A", Â: "A", Ã: "A", Ä: "A", Å: "A",
  É: "E", È: "E", Ê: "E", Ë: "E",
  Í: "I", Ì: "I", Î: "I", Ï: "I",
  Ó: "O", Ò: "O", Ô: "O", Õ: "O", Ö: "O", Ø: "O",
  Ú: "U", Ù: "U", Û: "U", Ü: "U",
  Ç: "C", Ñ: "N", Ý: "Y",
  á: "a", à: "a", â: "a", ã: "a", ä: "a", å: "a",
  é: "e", è: "e", ê: "e", ë: "e",
  í: "i", ì: "i", î: "i", ï: "i",
  ó: "o", ò: "o", ô: "o", õ: "o", ö: "o", ø: "o",
  ú: "u", ù: "u", û: "u", ü: "u",
  ç: "c", ñ: "n", ý: "y",
};

function colunaBuscaSql(coluna) {
  const normalizada = Object.entries(SEM_ACENTO).reduce(
    (expressao, [comAcento, semAcento]) =>
      `replace(${expressao},'${comAcento}','${semAcento}')`,
    coluna,
  );
  return `lower(${normalizada})`;
}

// Mesma normalização no texto digitado, para comparar com a coluna acima.
function normalizarBusca(texto) {
  return String(texto)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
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

function firebaseUrl(env, path, comCacheBust = false) {
  const url = new URL(`${env.FIREBASE_URL}/${path}.json`);
  if (comCacheBust) url.searchParams.set("t", String(Date.now()));
  // Quando o dono fecha as regras do Firebase, o Worker passa a usar um segredo
  // de banco (wrangler secret put FIREBASE_AUTH_SECRET) para continuar lendo.
  const segredo = String(env.FIREBASE_AUTH_SECRET || "").trim();
  if (segredo) url.searchParams.set("auth", segredo);
  return url.toString();
}

async function fbGet(env, path) {
  try {
    const res = await fetchComTimeout(firebaseUrl(env, path, true), {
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
    const opcoes = { method, headers: { "Content-Type": "application/json" } };
    if (data !== undefined) opcoes.body = JSON.stringify(data);
    const res = await fetchComTimeout(firebaseUrl(env, path), opcoes);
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

function fbDelete(env, path) {
  return fbWrite(env, path, "DELETE", undefined);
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
    // Nunca criar conta administrativa com senha padrão: se o nó estiver vazio
    // é um estado que precisa ser resolvido por fora, não por código.
    throw new Error("Nenhum usuário cadastrado.");
  }
  return resposta.data;
}

async function obterCodigoCadastro(env) {
  const resposta = await fbGet(env, "config");
  const cfg =
    resposta.ok && resposta.data && typeof resposta.data === "object"
      ? resposta.data
      : {};
  // Código configurado no Firebase ou em segredo do Worker. Sem nenhum dos
  // dois o cadastro fecha para aprovação manual: nada de código fixo no repo.
  for (const candidato of [cfg.codigo_cadastro, env.CODIGO_CADASTRO_PADRAO]) {
    const codigo = String(candidato ?? "").trim();
    if (/^\d+$/.test(codigo)) return codigo;
  }
  return "";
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
/* Sessão (token assinado), senhas e limite de uso                     */
/* ------------------------------------------------------------------ */

// O plano gratuito do Workers dá ~10 ms de CPU por requisição. O PBKDF2 usa
// 5.000 iterações (≈2 ms): o bastante para deixar o texto puro inviável de
// brute force sem estourar o orçamento de CPU.
const SENHA_PBKDF2_ITERACOES = 5000;
const SENHA_PBKDF2_PREFIXO = "pbkdf2";
const SESSION_TTL_SEGUNDOS = 30 * 24 * 60 * 60;

function encoder() {
  return new TextEncoder();
}

function bytesParaB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function b64ParaBytes(texto) {
  const normalizado = String(texto).replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalizado.length % 4 ? "=".repeat(4 - (normalizado.length % 4)) : "";
  const bin = atob(normalizado + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function textoParaB64Url(texto) {
  return b64ParaB64Url(bytesParaB64(encoder().encode(texto)));
}

function b64ParaB64Url(b64) {
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function listaAdmins(env) {
  return String(env.ADMIN_USERS || "davi")
    .split(",")
    .map((nome) => nome.trim())
    .filter(Boolean);
}

function ehAdmin(env, user) {
  return listaAdmins(env).includes(user);
}

async function chaveSessao(env) {
  const segredo = String(env.SESSION_SECRET || "").trim();
  if (!segredo) return null;
  return crypto.subtle.importKey(
    "raw",
    encoder().encode(segredo),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function assinarHmac(texto, chave) {
  const assinatura = await crypto.subtle.sign("HMAC", chave, encoder().encode(texto));
  return b64ParaB64Url(bytesParaB64(new Uint8Array(assinatura)));
}

async function emitirToken(env, user) {
  const chave = await chaveSessao(env);
  if (!chave) return null;
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEGUNDOS;
  const corpo = `v1.${textoParaB64Url(user)}.${exp}`;
  return `${corpo}.${await assinarHmac(corpo, chave)}`;
}

// Devolve {user, admin} quando o token é válido, ou null. O servidor nunca
// confia no usuário que o cliente escreve na URL: ele vem do token.
async function lerSessao(request, env) {
  const chave = await chaveSessao(env);
  if (!chave) return null;

  const cabecalho = request.headers.get("Authorization") || "";
  const token = cabecalho.startsWith("Bearer ") ? cabecalho.slice(7).trim() : "";
  if (!token) return null;

  const partes = token.split(".");
  if (partes.length !== 4 || partes[0] !== "v1") return null;

  const corpo = `${partes[0]}.${partes[1]}.${partes[2]}`;
  let valido = false;
  try {
    valido = await crypto.subtle.verify(
      "HMAC",
      chave,
      b64ParaBytes(partes[3]),
      encoder().encode(corpo),
    );
  } catch {
    valido = false;
  }
  if (!valido) return null;

  const exp = Number.parseInt(partes[2], 10);
  if (!Number.isFinite(exp) || Math.floor(Date.now() / 1000) > exp) return null;

  let user;
  try {
    user = new TextDecoder().decode(b64ParaBytes(partes[1]));
  } catch {
    return null;
  }
  if (!user || user.length > 120) return null;
  return { user, admin: ehAdmin(env, user) };
}

async function chaveDerivada(senha) {
  return crypto.subtle.importKey("raw", encoder().encode(senha), "PBKDF2", false, [
    "deriveBits",
  ]);
}

async function derivarSenha(senha, salt, iteracoes) {
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: iteracoes, hash: "SHA-256" },
    await chaveDerivada(senha),
    256,
  );
  return new Uint8Array(bits);
}

async function gerarHashSenha(senha) {
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await derivarSenha(senha, salt, SENHA_PBKDF2_ITERACOES);
    return `${SENHA_PBKDF2_PREFIXO}$${SENHA_PBKDF2_ITERACOES}$${bytesParaB64(salt)}$${bytesParaB64(hash)}`;
  } catch (err) {
    console.error("gerarHashSenha", err);
    return null;
  }
}

// Aceita o formato novo (pbkdf2$...) e o legado em texto puro, para migrar
// cada conta no primeiro login sem derrubar ninguém.
async function conferirSenha(senha, armazenada) {
  const texto = String(armazenada ?? "");
  if (texto.startsWith(`${SENHA_PBKDF2_PREFIXO}$`)) {
    const [, iteracoes, saltB64, hashB64] = texto.split("$");
    const iter = Number.parseInt(iteracoes, 10);
    if (!Number.isFinite(iter) || iter < 1000 || iter > 200000 || !saltB64 || !hashB64) {
      return false;
    }
    try {
      const esperado = b64ParaBytes(hashB64);
      const obtido = await derivarSenha(senha, b64ParaBytes(saltB64), iter);
      if (esperado.length !== obtido.length) return false;
      let diff = 0;
      for (let i = 0; i < esperado.length; i += 1) diff |= esperado[i] ^ obtido[i];
      return diff === 0;
    } catch {
      return false;
    }
  }
  return texto.length > 0 && safeEqual(texto, String(senha ?? ""));
}

// Limite por isolate em memória: não é global entre réplicas, mas já corta
// força bruta e spam de cadastro/reportes no mesmo ponto de entrada.
const usoPorChave = new Map();

function limiteDeUso(request, chave, maximo, janelaMs) {
  const agora = Date.now();
  const registro = usoPorChave.get(chave);
  if (!registro || agora >= registro.fim) {
    usoPorChave.set(chave, { total: 1, fim: agora + janelaMs });
    if (usoPorChave.size > 5000) usoPorChave.clear();
    return true;
  }
  registro.total += 1;
  return registro.total <= maximo;
}

function ipDoRequest(request) {
  return String(request.headers.get("CF-Connecting-IP") || "desconhecido");
}

/* ------------------------------------------------------------------ */
/* Autenticação e administração                                        */
/* ------------------------------------------------------------------ */

async function apiLogin(request, env) {
  const dados = await lerJson(request);
  if (!dados) return json({ erro: "Requisição inválida." }, 400, NO_STORE);

  const user = String(dados.username ?? "");
  const senha = String(dados.password ?? "");
  if (!user || !senha || user.length > 120 || senha.length > 200) {
    return json({ erro: "Informe usuário e senha." }, 400, NO_STORE);
  }

  if (!limiteDeUso(request, `login:${ipDoRequest(request)}`, 12, 60000)) {
    return json(
      { erro: "Muitas tentativas de acesso. Aguarde um minuto e tente novamente." },
      429,
      NO_STORE,
    );
  }

  // Lê só o registro de quem está entrando, em vez do nó inteiro de usuários.
  const leitura = await fbGet(env, `usuarios/${encodeURIComponent(user)}`);
  if (!leitura.ok) {
    return json({ erro: "Não foi possível acessar o banco de usuários." }, 503, NO_STORE);
  }
  const info = leitura.data;
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    return json({ erro: "Usuário ou senha incorretos." }, 401, NO_STORE);
  }

  if (!(await conferirSenha(senha, info.senha))) {
    registrarLog(`LOGIN: tentativa inválida para ${user}.`);
    return json({ erro: "Usuário ou senha incorretos." }, 401, NO_STORE);
  }

  if (info.status === "pendente") {
    return json({ erro: "Cadastro em análise pelo Davi." }, 403, NO_STORE);
  }
  if (info.status === "negado") {
    return json({ erro: "Cadastro negado." }, 403, NO_STORE);
  }
  if (info.status === "bloqueado") {
    return json({ erro: "Conta bloqueada." }, 403, NO_STORE);
  }

  // Migração: conta ainda em texto puro passa a guardar o hash no primeiro
  // acesso. Falha aqui não pode derrubar o login.
  const alteracoes = { ultimo_acesso: formatDateTime() };
  if (!String(info.senha ?? "").startsWith(`${SENHA_PBKDF2_PREFIXO}$`)) {
    const hash = await gerarHashSenha(senha);
    if (hash) alteracoes.senha = hash;
  }
  if (!(await fbPatch(env, `usuarios/${encodeURIComponent(user)}`, alteracoes))) {
    console.error("apiLogin: falha ao registrar o acesso de", user);
  }

  const token = await emitirToken(env, user);
  if (!token) {
    return json(
      { erro: "Sessão não configurada no servidor (SESSION_SECRET)." },
      503,
      NO_STORE,
    );
  }

  registrarLog(`LOGIN: ${user} acessou.`);
  return json(
    { sucesso: true, admin: ehAdmin(env, user), token },
    200,
    NO_STORE,
  );
}

async function apiCadastro(request, env) {
  const dados = (await lerJson(request)) || {};
  if (!limiteDeUso(request, `cadastro:${ipDoRequest(request)}`, 8, 300000)) {
    return json(
      { erro: "Muitas tentativas de cadastro. Tente novamente em alguns minutos." },
      429,
      NO_STORE,
    );
  }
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
  if (senha.length > 200) {
    return json({ erro: "A senha é longa demais." }, 400, NO_STORE);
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

  const hash = (await gerarHashSenha(senha)) || senha;
  db[user] = {
    senha: hash,
    status,
    tags: Array.isArray(dados.tags) ? dados.tags : [],
    ultimo_acesso: "Nunca",
  };

  if (!(await fbPut(env, "usuarios", db))) {
    return json({ erro: "Erro no Firebase." }, 500, NO_STORE);
  }

  registrarLog(`CADASTRO: ${user} criado com status ${status}.`);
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

function semSenha(info) {
  if (!info || typeof info !== "object" || Array.isArray(info)) return info;
  const copia = { ...info };
  delete copia.senha;
  return copia;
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
      pendentes[usuario] = semSenha(info);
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
    if (listaAdmins(env).includes(usuario)) continue;
    if (info && typeof info === "object" && info.status !== "pendente") {
      ativos[usuario] = semSenha(info);
    }
  }
  return json(ativos, 200, NO_STORE);
}

async function apiAdminResolver(request, env, sessao) {
  const dados = (await lerJson(request)) || {};
  const acao = String(dados.acao ?? "");
  if (!["aprovado", "negado", "bloqueado"].includes(acao)) {
    return json({ erro: "Ação inválida." }, 400, NO_STORE);
  }
  const user = String(dados.username ?? "");
  if (!user || user.length > 120) {
    return json({ erro: "Usuário inválido." }, 400, NO_STORE);
  }
  if (!(await fbPatch(env, `usuarios/${encodeURIComponent(user)}`, { status: acao }))) {
    return json({ erro: "Não foi possível salvar a alteração." }, 500, NO_STORE);
  }
  registrarLog(
    `ADMIN: ${sessao.user} alterou ${user} para ${acao}.`,
  );
  return json({ sucesso: true }, 200, NO_STORE);
}

async function apiAdminExcluir(request, env, sessao) {
  const dados = (await lerJson(request)) || {};
  const user = String(dados.username ?? "");
  if (!user || user.length > 120 || user === sessao.user) {
    return json({ erro: "Não autorizado" }, 403, NO_STORE);
  }
  if (listaAdmins(env).includes(user)) {
    return json({ erro: "Não é possível excluir um administrador." }, 403, NO_STORE);
  }
  // DELETE apaga só o caminho do usuário, sem regravar o nó inteiro.
  if (!(await fbDelete(env, `usuarios/${encodeURIComponent(user)}`))) {
    return json({ erro: "Não foi possível excluir o usuário." }, 500, NO_STORE);
  }
  registrarLog(`ADMIN: Usuário ${user} EXCLUÍDO por ${sessao.user}.`);
  return json({ sucesso: true }, 200, NO_STORE);
}

function apiAdminLogs() {
  return json(sysLogs, 200, NO_STORE);
}

async function apiAdminCodigoCadastro(request, env, sessao) {
  const dados = (await lerJson(request)) || {};

  let db;
  try {
    db = await carregarUsuarios(env);
  } catch {
    return json({ erro: "Não foi possível carregar o administrador." }, 503, NO_STORE);
  }
  const admin = db[sessao.user] && typeof db[sessao.user] === "object" ? db[sessao.user] : {};
  const senhaInformada = String(dados.senha_admin ?? "");
  if (
    admin.status !== "aprovado" ||
    !senhaInformada ||
    !(await conferirSenha(senhaInformada, admin.senha))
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

async function apiAdminConfig(request, env, sessao) {
  const dados = (await lerJson(request)) || {};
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
  registrarLog(`ADMIN: ${sessao.user} alterou Ocultar Incompletas para ${novoStatus}`);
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
    if (listaAdmins(env).includes(usuario)) continue;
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

async function apiReportar(request, env, sessao) {
  const dados = (await lerJson(request)) || {};
  const id = String(dados.id ?? "").slice(0, 40);
  const motivo = String(dados.motivo ?? "").trim().slice(0, 1000);
  if (!motivo) {
    return json({ erro: "Descreva o problema encontrado." }, 400, NO_STORE);
  }
  if (!limiteDeUso(request, `reporte:${sessao.user}`, 10, 300000)) {
    return json({ erro: "Muitos reportes. Tente novamente mais tarde." }, 429, NO_STORE);
  }
  const ok = await fbPost(env, "reportes", {
    id_questao: id || "?",
    erro: motivo,
    usuario: sessao.user,
    data: formatDateTime(),
  });
  if (!ok) {
    return json({ erro: "Não foi possível registrar o reporte." }, 502, NO_STORE);
  }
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

  const palavra = normalizarBusca(body.palavraChave ?? "");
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

async function apiQuestoes(request, env, sessao) {
  const body = (await lerJson(request)) || {};
  try {
    const ocultarIncompletas = await getOcultarIncompletas(env);
    const where = montarWhere(body, ocultarIncompletas);

    const pagina = Math.max(1, Number.parseInt(body.pagina, 10) || 1);
    let limite = Number.parseInt(body.limite, 10) || 20;
    // Sem sessão o banco inteiro não sai daqui: um lote grande exportaria a
    // base e gastaria o limite de leitura do D1 em duas requisições.
    const teto = sessao ? MAX_LIMIT : 100;
    limite = Math.min(Math.max(limite, 1), teto);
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
    // 500 com corpo genérico: a mensagem crua do SQL não vai para o cliente.
    return json(
      { total: 0, questoes: [], erro: "Não foi possível carregar as questões." },
      500,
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

async function apiQuestaoResolucao(env, questaoId, sessao) {
  if (!sessao) {
    return json({ erro: "Sessão inválida. Entre novamente." }, 401, NO_STORE);
  }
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
    // Sem cache compartilhado: é o gabarito, servido só para quem tem sessão.
    NO_STORE,
  );
}

/* ------------------------------------------------------------------ */
/* Google Drive                                                        */
/* ------------------------------------------------------------------ */

// Pastas já confirmadas dentro do acervo (por isolate). Evita refazer a
// subida até a raiz a cada listagem da mesma pasta.
const pastasConfirmadas = new Map();

// Sobe a árvem de pastas até a raiz configurada. Sem isso a chave de API do
// Worker viraria um navegador de qualquer pasta pública do Google Drive.
async function pastaDoAcervo(env, parentId, apiKey) {
  const raiz = String(
    env.GOOGLE_DRIVE_FOLDER_ID || DEFAULT_DRIVE_FOLDER_ID,
  ).trim();
  if (!raiz || parentId === raiz) return true;
  if (pastasConfirmadas.get(parentId) === true) return true;

  let atual = parentId;
  for (let nivel = 0; nivel < 10; nivel += 1) {
    let resposta;
    try {
      resposta = await fetchComTimeout(
        `${GOOGLE_DRIVE_API_URL}/${encodeURIComponent(atual)}` +
          `?key=${encodeURIComponent(apiKey)}&fields=parents&supportsAllDrives=true`,
        { headers: { Accept: "application/json" } },
        8000,
      );
    } catch {
      return false;
    }
    if (!resposta.ok) return false;

    let meta;
    try {
      meta = await resposta.json();
    } catch {
      return false;
    }
    const pais = Array.isArray(meta.parents) ? meta.parents.map(String) : [];
    if (pais.length === 0) return false;
    if (pais.includes(raiz)) {
      if (pastasConfirmadas.size > 500) pastasConfirmadas.clear();
      pastasConfirmadas.set(parentId, true);
      return true;
    }
    atual = pais[0];
    if (atual === raiz) {
      if (pastasConfirmadas.size > 500) pastasConfirmadas.clear();
      pastasConfirmadas.set(parentId, true);
      return true;
    }
  }
  return false;
}

async function apiMateriaisDrive(env, url, sessao) {
  if (!sessao) {
    return json({ erro: "Sessão inválida. Entre novamente." }, 401, NO_STORE);
  }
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
  if (!(await pastaDoAcervo(env, parentId, apiKey))) {
    return json({ erro: "Pasta fora do acervo." }, 403, NO_STORE);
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
    // Só para quem tem sessão: nunca em cache compartilhado.
    { "Cache-Control": "private, max-age=60" },
  );
}

/* ------------------------------------------------------------------ */
/* Roteamento                                                          */
/* ------------------------------------------------------------------ */

async function rotearApi(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  // A sessão é calculada uma vez por requisição e só quando uma rota precisa.
  let sessaoCache;
  const sessaoDe = async () => {
    if (sessaoCache === undefined) sessaoCache = await lerSessao(request, env);
    return sessaoCache;
  };

  if (path === "/api/login" && method === "POST") return apiLogin(request, env);
  if (path === "/api/cadastro" && method === "POST") return apiCadastro(request, env);
  if (path === "/api/config" && method === "GET") return apiConfig(env);

  // Todo o painel de administração passa a exigir sessão de administrador.
  // Antes qualquer pessoa lia pendentes (com senha), aprovava, excluía e via logs.
  if (path.startsWith("/api/admin/")) {
    const sessao = await sessaoDe();
    if (!sessao || !sessao.admin) {
      return json({ erro: "Não autorizado." }, 403, NO_STORE);
    }
    if (path === "/api/admin/pendentes" && method === "GET") {
      return apiAdminPendentes(env);
    }
    if (path === "/api/admin/usuarios_ativos" && method === "GET") {
      return apiAdminUsuariosAtivos(env);
    }
    if (path === "/api/admin/resolver" && method === "POST") {
      return apiAdminResolver(request, env, sessao);
    }
    if (path === "/api/admin/excluir" && method === "POST") {
      return apiAdminExcluir(request, env, sessao);
    }
    if (path === "/api/admin/logs" && method === "GET") {
      return apiAdminLogs();
    }
    if (path === "/api/admin/codigo-cadastro" && method === "POST") {
      return apiAdminCodigoCadastro(request, env, sessao);
    }
    if (path === "/api/admin/config" && method === "POST") {
      return apiAdminConfig(request, env, sessao);
    }
    if (path === "/api/admin/estatisticas_usuarios" && method === "GET") {
      return apiAdminEstatisticasUsuarios(env);
    }
    if (path === "/api/admin/reportes" && method === "GET") {
      return apiAdminReportes(env);
    }
    return json({ erro: "Rota não encontrada." }, 404, NO_STORE);
  }

  if (path.startsWith("/api/sync/") && (method === "GET" || method === "POST")) {
    const user = decodeURIComponent(path.slice("/api/sync/".length));
    if (!user || user.length > 120 || /[\/.#$\[\]]/.test(user)) {
      return json({ erro: "Usuário inválido." }, 400, NO_STORE);
    }
    // O nome do usuário vem do token, não do endereço: sem isso qualquer pessoa
    // lia e escrevia o progresso de qualquer conta só trocando a URL.
    const sessao = await sessaoDe();
    if (!sessao) {
      return json({ erro: "Sessão inválida. Entre novamente." }, 401, NO_STORE);
    }
    if (sessao.user !== user) {
      registrarLog(`SYNC: ${sessao.user} tentou acessar dados de ${user}.`);
      return json({ erro: "Não autorizado." }, 403, NO_STORE);
    }
    return method === "GET"
      ? apiSyncGet(env, user)
      : apiSyncPost(request, env, user);
  }

  if (path === "/api/reportar" && method === "POST") {
    const sessao = await sessaoDe();
    if (!sessao) {
      return json({ erro: "Sessão inválida. Entre novamente." }, 401, NO_STORE);
    }
    return apiReportar(request, env, sessao);
  }

  if (path === "/api/categorias" && method === "GET") return apiCategorias();
  if (path === "/api/questao-filtros" && method === "GET") {
    return apiQuestaoFiltros();
  }
  if (path.startsWith("/api/questao-resolucao/") && method === "GET") {
    return apiQuestaoResolucao(
      env,
      decodeURIComponent(path.slice("/api/questao-resolucao/".length)),
      await sessaoDe(),
    );
  }
  if (path === "/api/questoes" && method === "POST") {
    return apiQuestoes(request, env, await sessaoDe());
  }
  if (path === "/api/materiais/drive" && method === "GET") {
    const sessao = await sessaoDe();
    if (!sessao) {
      return json({ erro: "Sessão inválida. Entre novamente." }, 401, NO_STORE);
    }
    if (!limiteDeUso(request, `drive:${sessao.user}`, 60, 60000)) {
      return json({ erro: "Muitas consultas. Aguarde um minuto." }, 429, NO_STORE);
    }
    return apiMateriaisDrive(env, url, sessao);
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
