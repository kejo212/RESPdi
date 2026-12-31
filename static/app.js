let rawUser = localStorage.getItem('currentUser');
let path = window.location.pathname;

if (!rawUser && path !== '/' && path !== '/home') window.location.replace('/');
if (rawUser && path === '/') window.location.replace('/dashboard');

let currentUser = rawUser || 'visitante';
let progressoUsuario = {};
let cadernosUsuario = [];
let historicoUsuario = [];
let paginaAtual = 1;
let listasUsuario = [];
let simuladosUsuario = [];
let favoritosUsuario = [];
let tentativasUsuario = [];
let anotacoesUsuario = [];
let agendaUsuario = [];
let leitorConcluidoUsuario = false;
let fonteLeitorUsuario = 16;
let avatarUsuario = '';
let rankingParticiparUsuario = false;
let flashcardsUsuario = [];
let flashcardsProgressoUsuario = {};
let flashcardsOficiais = [];
let temporizadorSimulado = null;

// O cache local mostra o último estado conhecido na hora e é revalidado em
// segundo plano com o sync compacto (apenas IDs nas coleções).
const RESP_USER_DATA_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const RESP_USER_DATA_DEFAULTS = {
    progresso: {}, cadernos: [], historico: [], listas: [], simulados: [],
    favoritos: [], tentativas: [], anotacoes: [], agenda: [], leitorConcluido: false,
    avatar: '', rankingParticipar: false, flashcards: [], flashcardsProgresso: {}
};
const RESP_USER_DATA_CAMPOS_LEVES = [
    'progresso', 'tentativas', 'historico', 'agenda', 'anotacoes', 'leitorConcluido', 'favoritos', 'avatar', 'rankingParticipar', 'flashcards', 'flashcardsProgresso'
];
let respSyncCompletoCarregado = false;
let respSyncCompletoPromise = null;
function respUserDataCacheKey(field) {
    return `respUserData:v2:${currentUser}:${field}`;
}
function respValorPadraoUsuario(field) {
    const padrao = RESP_USER_DATA_DEFAULTS[field];
    if (Array.isArray(padrao)) return [];
    if (padrao && typeof padrao === 'object') return {};
    return padrao;
}
function respWriteUserDataField(field, value) {
    if (!Object.prototype.hasOwnProperty.call(RESP_USER_DATA_DEFAULTS, field)) return;
    try {
        localStorage.setItem(respUserDataCacheKey(field), JSON.stringify({savedAt: Date.now(), value: value}));
    } catch (e) {}
}
function respWriteUserDataCache(data, campos) {
    const lista = Array.isArray(campos) ? campos : Object.keys(RESP_USER_DATA_DEFAULTS);
    lista.forEach(field => {
        const value = data && Object.prototype.hasOwnProperty.call(data, field)
            ? data[field] : respValorPadraoUsuario(field);
        respWriteUserDataField(field, value);
    });
}
function respReadUserDataCache() {
    const data = {};
    let encontrou = false;
    const agora = Date.now();
    try {
        for (const field of Object.keys(RESP_USER_DATA_DEFAULTS)) {
            const raw = localStorage.getItem(respUserDataCacheKey(field));
            if (!raw) continue;
            const entry = JSON.parse(raw);
            if (!entry || !Number.isFinite(entry.savedAt) || agora < entry.savedAt
                || agora - entry.savedAt > RESP_USER_DATA_CACHE_TTL
                || !Object.prototype.hasOwnProperty.call(entry, 'value')) continue;
            data[field] = entry.value;
            encontrou = true;
        }
    } catch (e) {
        return null;
    }
    if (!encontrou) return null;
    return data;
}
function respLimparCacheUsuario() {
    ['localStorage', 'sessionStorage'].forEach(nome => {
        try {
            const store = window[nome];
            Object.keys(store).filter(k => k.startsWith('respUserData:')).forEach(k => store.removeItem(k));
        } catch (e) {}
    });
}

// Uma gravação por campo fica em andamento; respostas seguidas são agrupadas
// para enviar sempre o estado mais recente sem bloquear a interface.
const respSyncEstado = new Map();
function syncDB(tipo, dados) {
    if (currentUser === 'visitante') return Promise.resolve(true);
    respWriteUserDataField(tipo, dados);
    return new Promise(resolve => {
        let estado = respSyncEstado.get(tipo);
        if (!estado) {
            estado = { enviando: false, pendente: false, dados: null, resolvers: [] };
            respSyncEstado.set(tipo, estado);
        }
        estado.dados = dados;
        estado.pendente = true;
        estado.resolvers.push(resolve);
        if (!estado.enviando) respEnviarSyncCampo(tipo, estado);
    });
}
async function respEnviarSyncCampo(tipo, estado) {
    estado.enviando = true;
    while (estado.pendente) {
        const dados = estado.dados;
        const resolvers = estado.resolvers;
        estado.pendente = false;
        estado.dados = null;
        estado.resolvers = [];
        let ok = false;
        try {
            const response = await fetch(`/api/sync/${encodeURIComponent(currentUser)}`, {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({tipo: tipo, dados: dados})
            });
            ok = response.ok;
        } catch (e) {}
        resolvers.forEach(resolve => resolve(ok));
    }
    estado.enviando = false;
    respSyncEstado.delete(tipo);
}

function respIdQuestao(valor) {
    if (valor == null) return '';
    if (typeof valor === 'object') return valor.id != null ? String(valor.id) : '';
    return String(valor);
}
function respIdsColecao(item) {
    const lista = item && Array.isArray(item.questoes) ? item.questoes : [];
    return lista.map(respIdQuestao).filter(Boolean);
}
function respNormalizarColecaoItem(item) {
    if (!item || typeof item !== 'object') return item;
    return Object.assign({}, item, { questoes: respIdsColecao(item) });
}
function respNormalizarColecaoLista(lista) {
    return Array.isArray(lista) ? lista.map(respNormalizarColecaoItem) : [];
}
function respNormalizarFavoritos(lista) {
    if (!Array.isArray(lista)) return [];
    const resultado = [];
    const vistos = new Set();
    lista.forEach(item => {
        const id = respIdQuestao(item);
        if (id && !vistos.has(id)) {
            vistos.add(id);
            resultado.push({ id: id });
        }
    });
    return resultado;
}
function respLimparFiltroSnapshot(filtro) {
    if (!filtro || typeof filtro !== 'object' || Array.isArray(filtro)) return filtro;
    const copia = Object.assign({}, filtro);
    delete copia.feitas_ids;
    delete copia.erradas_ids;
    return copia;
}
function respAplicarDadosUsuario(data, campos) {
    const dados = data && typeof data === 'object' ? data : {};
    const deveAplicar = (campo) => Array.isArray(campos)
        ? campos.includes(campo)
        : Object.prototype.hasOwnProperty.call(dados, campo);
    if (deveAplicar('progresso')) progressoUsuario = dados.progresso && typeof dados.progresso === 'object' ? dados.progresso : {};
    if (deveAplicar('cadernos')) cadernosUsuario = respNormalizarColecaoLista(dados.cadernos);
    if (deveAplicar('historico')) historicoUsuario = Array.isArray(dados.historico) ? dados.historico : [];
    if (deveAplicar('listas')) listasUsuario = respNormalizarColecaoLista(dados.listas);
    if (deveAplicar('simulados')) simuladosUsuario = respNormalizarColecaoLista(dados.simulados);
    if (deveAplicar('favoritos')) favoritosUsuario = respNormalizarFavoritos(dados.favoritos);
    if (deveAplicar('tentativas')) tentativasUsuario = Array.isArray(dados.tentativas) ? dados.tentativas : [];
    if (deveAplicar('anotacoes')) anotacoesUsuario = dados.anotacoes || [];
    if (deveAplicar('agenda')) agendaUsuario = Array.isArray(dados.agenda) ? dados.agenda : [];
    if (deveAplicar('leitorConcluido')) leitorConcluidoUsuario = Boolean(dados.leitorConcluido);
    if (deveAplicar('avatar')) avatarUsuario = respNormalizarAvatar(dados.avatar);
    if (deveAplicar('rankingParticipar')) rankingParticiparUsuario = Boolean(dados.rankingParticipar);
    if (deveAplicar('flashcards')) flashcardsUsuario = Array.isArray(dados.flashcards) ? dados.flashcards : [];
    if (deveAplicar('flashcardsProgresso')) flashcardsProgressoUsuario = dados.flashcardsProgresso && typeof dados.flashcardsProgresso === 'object' ? dados.flashcardsProgresso : {};
}

const RESP_AVATAR_MAX_CHARS = 400000;
const RESP_AVATAR_DATAURL_RE = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/;
function respNormalizarAvatar(valor) {
    if (typeof valor !== 'string') return '';
    const texto = valor.trim();
    if (!texto || texto.length > RESP_AVATAR_MAX_CHARS) return '';
    return RESP_AVATAR_DATAURL_RE.test(texto) ? texto : '';
}

function alternarTela(alvo) {
    ['form-login', 'form-cadastro-1', 'form-cadastro-2'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('hidden', id !== alvo);
    });
    limparErrosForm();
}

// ==== Validação inline e estados de carregamento ====

function marcarErroCampo(input, mensagem) {
    if (!input) return;
    const field = input.closest('.field');
    if (field) field.classList.add('has-error');
    input.setAttribute('aria-invalid', 'true');
    const erro = field ? field.querySelector('.field-error') : null;
    if (erro) {
        if (!erro.id && input.id) erro.id = input.id + '-erro';
        erro.textContent = mensagem;
        if (erro.id) input.setAttribute('aria-describedby', erro.id);
    }
}

function limparErroCampo(input) {
    if (!input) return;
    const field = input.closest('.field');
    if (field) field.classList.remove('has-error');
    input.removeAttribute('aria-invalid');
    const descrito = input.getAttribute('aria-describedby');
    if (descrito && /-erro$/.test(descrito)) input.removeAttribute('aria-describedby');
    if (field) {
        const erro = field.querySelector('.field-error');
        if (erro) erro.textContent = '';
    }
}

function limparErrosForm(escopo) {
    const raiz = escopo || document;
    raiz.querySelectorAll('.field.has-error').forEach(f => f.classList.remove('has-error'));
    raiz.querySelectorAll('.field-error').forEach(e => { e.textContent = ''; });
    raiz.querySelectorAll('.form-error').forEach(e => { e.textContent = ''; });
    raiz.querySelectorAll('[aria-invalid="true"]').forEach(el => {
        el.removeAttribute('aria-invalid');
        const descrito = el.getAttribute('aria-describedby');
        if (descrito && /-erro$/.test(descrito)) el.removeAttribute('aria-describedby');
    });
}

function definirErroForm(id, mensagem) {
    const el = document.getElementById(id);
    if (el) el.textContent = mensagem || '';
}

function focarPrimeiroErro(escopo) {
    const raiz = escopo || document;
    const alvo = raiz.querySelector('[aria-invalid="true"]');
    if (alvo && typeof alvo.focus === 'function') alvo.focus();
}

function definirCarregandoBotao(btn, carregando, texto) {
    if (!btn) return;
    btn.disabled = Boolean(carregando);
    btn.classList.toggle('is-loading', Boolean(carregando));
    if (carregando) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
    if (texto) btn.textContent = texto;
}

function avisar(titulo, mensagem) {
    if (typeof mostrarToast === 'function') mostrarToast(mensagem, { titulo: titulo || 'RESPdi' });
    else alert(mensagem);
}

async function fazerLogin() {
    const uEl = document.getElementById('username');
    const pEl = document.getElementById('password');
    if (!uEl || !pEl) return;
    limparErrosForm(document.getElementById('form-login'));
    const u = uEl.value.trim();
    const p = pEl.value.trim();
    let valido = true;
    if (!u) { marcarErroCampo(uEl, 'Informe seu usuário.'); valido = false; }
    if (!p) { marcarErroCampo(pEl, 'Informe sua senha.'); valido = false; }
    if (!valido) { focarPrimeiroErro(document.getElementById('form-login')); return; }
    const btn = document.getElementById('btn-login');
    definirCarregandoBotao(btn, true, 'Entrando…');
    try {
        const res = await fetch('/api/login', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({username: u, password: p}) });
        const data = await res.json();
        if (res.ok && data.sucesso) {
            localStorage.setItem('currentUser', u);
            // Respeita parâmetro ?next= na URL para redirecionar após login
            const params = new URLSearchParams(window.location.search);
            const next = params.get('next');
            const destino = next && next.startsWith('/') ? next : '/dashboard';
            window.location.replace(destino);
            return;
        }
        definirErroForm('login-erro', data.erro || 'Usuário ou senha inválidos.');
    } catch (e) {
        definirErroForm('login-erro', 'Erro de conexão. Verifique sua internet e tente novamente.');
    } finally {
        definirCarregandoBotao(btn, false, 'Entrar');
    }
}

function avancarCadastro() {
    const uEl = document.getElementById('new-user');
    const pEl = document.getElementById('new-pass');
    if (!uEl || !pEl) return;
    limparErrosForm(document.getElementById('form-cadastro-1'));
    let valido = true;
    if (!uEl.value.trim()) { marcarErroCampo(uEl, 'Escolha um nome de usuário.'); valido = false; }
    if (!pEl.value.trim()) { marcarErroCampo(pEl, 'Crie uma senha.'); valido = false; }
    if (!valido) { focarPrimeiroErro(document.getElementById('form-cadastro-1')); return; }
    alternarTela('form-cadastro-2');
}

async function enviarCadastro() {
    const uEl = document.getElementById('new-user');
    const pEl = document.getElementById('new-pass');
    const codigoInput = document.getElementById('codigo-cadastro');
    if (!uEl || !pEl) return;
    limparErrosForm(document.getElementById('form-cadastro-2'));
    limparErrosForm(document.getElementById('form-cadastro-1'));
    const u = uEl.value.trim();
    const p = pEl.value.trim();
    const tags = Array.from(document.querySelectorAll('.tag-check:checked')).map(el => el.value);
    const codigo = codigoInput ? codigoInput.value.trim() : '';
    let valido = true;
    if (!u) { marcarErroCampo(uEl, 'Escolha um nome de usuário.'); valido = false; }
    if (!p) { marcarErroCampo(pEl, 'Crie uma senha.'); valido = false; }
    if (!valido) {
        alternarTela('form-cadastro-1');
        marcarErroCampo(uEl, u ? '' : 'Escolha um nome de usuário.');
        marcarErroCampo(pEl, p ? '' : 'Crie uma senha.');
        focarPrimeiroErro(document.getElementById('form-cadastro-1'));
        return;
    }
    if (codigo && !/^\d{1,20}$/.test(codigo)) {
        marcarErroCampo(codigoInput, 'O código de acesso deve conter somente números (até 20 dígitos).');
        focarPrimeiroErro(document.getElementById('form-cadastro-2'));
        return;
    }
    const btn = document.getElementById('btn-enviar-cadastro');
    definirCarregandoBotao(btn, true, 'Enviando…');
    try {
        const res = await fetch('/api/cadastro', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({username: u, password: p, tags: tags, codigo_cadastro: codigo})
        });
        const data = await res.json();
        if (res.ok && data.sucesso) {
            if (data.aprovado_automaticamente) {
                avisar('Cadastro', 'Cadastro aprovado automaticamente! Você já pode entrar com seu usuário e senha.');
            } else if (codigo) {
                avisar('Cadastro', 'Código não reconhecido. Sua solicitação foi enviada para aprovação do administrador.');
            } else {
                avisar('Cadastro', 'Cadastro enviado! Aguarde a aprovação.');
            }
            if (codigoInput) codigoInput.value = '';
            alternarTela('form-login');
        } else {
            definirErroForm('cadastro-erro', data.erro || 'Não foi possível concluir o cadastro.');
        }
    } catch (e) {
        definirErroForm('cadastro-erro', 'Erro de conexão ao enviar o cadastro.');
    } finally {
        definirCarregandoBotao(btn, false, 'Enviar solicitação');
    }
}

function alternarTemas() {
    const check = document.getElementById('toggle-temas'); const dot = document.querySelector('.toggle-dot');
    if(check && check.checked) {
        document.body.classList.add('hide-temas'); if(dot) dot.style.transform = 'translateX(100%)'; localStorage.setItem('hideTemas', 'true');
    } else {
        document.body.classList.remove('hide-temas'); if(dot) dot.style.transform = 'translateX(0)'; localStorage.setItem('hideTemas', 'false');
    }
}

// ==========================================
// PAINEL DE ADMINISTRAÇÃO AVANÇADO (DAVI)
// ==========================================
async function carregarConfigGlobal() {
    try {
        const res = await fetch('/api/config');
        const config = await res.json();
        const toggle = document.getElementById('toggle-ocultar-incompletas');
        if (toggle) toggle.checked = config.ocultar_incompletas || false;
    } catch(e) {}
}

async function carregarCodigoCadastro() {
    const input = document.getElementById('codigo-cadastro-admin');
    const senha = document.getElementById('senha-admin-codigo');
    const status = document.getElementById('status-codigo-cadastro');
    const button = document.getElementById('btn-consultar-codigo-cadastro');
    if (!input || !senha) return;
    limparErroCampo(senha);
    limparErroCampo(input);
    if (!senha.value) {
        marcarErroCampo(senha, 'Digite a senha do administrador antes de consultar o código.');
        senha.focus();
        return;
    }
    definirCarregandoBotao(button, true, 'Consultando…');
    try {
        const res = await fetch('/api/admin/codigo-cadastro', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({username: currentUser, senha_admin: senha.value, acao: 'consultar'})
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.erro || 'Não foi possível carregar o código atual.');
        input.value = String(data.codigo || '');
        if (status) status.textContent = 'Código atual carregado. Você pode alterá-lo abaixo.';
    } catch (error) {
        if (status) status.textContent = error.message || 'Erro ao carregar o código.';
    } finally {
        definirCarregandoBotao(button, false, 'Consultar código');
    }
}

async function salvarCodigoCadastro() {
    const input = document.getElementById('codigo-cadastro-admin');
    const senha = document.getElementById('senha-admin-codigo');
    const status = document.getElementById('status-codigo-cadastro');
    const button = document.getElementById('btn-salvar-codigo-cadastro');
    if (!input || !senha) return;
    limparErroCampo(senha);
    limparErroCampo(input);
    const codigo = input.value.trim();
    if (!senha.value) {
        marcarErroCampo(senha, 'Digite a senha do administrador para salvar o código.');
        senha.focus();
        return;
    }
    if (!/^\d{1,20}$/.test(codigo)) {
        marcarErroCampo(input, 'Digite somente números (de 1 a 20 dígitos).');
        input.focus();
        return;
    }
    definirCarregandoBotao(button, true, 'Salvando…');
    try {
        const res = await fetch('/api/admin/codigo-cadastro', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({username: currentUser, senha_admin: senha.value, acao: 'salvar', codigo: codigo})
        });
        const data = await res.json();
        if (!res.ok || !data.sucesso) throw new Error(data.erro || 'Não foi possível salvar o código.');
        if (status) status.textContent = 'Código atualizado. Novos cadastros usarão o novo código.';
        mostrarToast('Código de cadastro atualizado.');
    } catch (error) {
        if (status) status.textContent = error.message || 'Erro ao salvar o código.';
    } finally {
        definirCarregandoBotao(button, false, 'Salvar código');
    }
}

async function salvarConfigGlobal() {
    const toggle = document.getElementById('toggle-ocultar-incompletas');
    if (!toggle) return;
    const ocultar = toggle.checked;
    try {
        const res = await fetch('/api/admin/config', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({username: currentUser, ocultar_incompletas: ocultar})
        });
        if (!res.ok) throw new Error('Não foi possível salvar a configuração.');
        mostrarToast(`Ocultar questões incompletas: ${ocultar ? 'ligado' : 'desligado'}.`, { titulo: 'Configuração' });
    } catch (e) {
        toggle.checked = !ocultar;
        mostrarToast(e.message || 'Erro ao salvar a configuração.', { titulo: 'Configuração' });
    }
}

function adminEscapar(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}

async function carregarPainelAdmin() {
    try {
        const resP = await fetch('/api/admin/pendentes');
        const dataP = await resP.json();
        const usersP = dataP && !Array.isArray(dataP) ? Object.keys(dataP) : [];
        const contador = document.getElementById('contador-pendentes');
        if (contador) contador.textContent = `${usersP.length} na fila`;
        const contP = document.getElementById('lista-pendentes');
        if (contP) contP.innerHTML = usersP.length === 0
            ? '<p class="admin-empty">Nenhuma aprovação pendente.</p>'
            : usersP.map(u => {
                const nome = adminEscapar(u);
                const jsNome = nome.replace(/'/g, "\\'");
                return `<div class="admin-item"><span class="admin-item-name">${nome}</span><div class="admin-item-actions"><button type="button" class="btn btn-sm" onclick="resolverPendente('${jsNome}', 'aprovado')">Aprovar</button><button type="button" class="btn btn-sm btn-danger" onclick="resolverPendente('${jsNome}', 'negado')">Recusar</button></div></div>`;
            }).join('');
    } catch (e) {}

    try {
        const resA = await fetch('/api/admin/usuarios_ativos');
        const dataA = await resA.json();
        const usersA = dataA && !Array.isArray(dataA) ? Object.keys(dataA) : [];
        const contA = document.getElementById('lista-ativos');
        if (contA) contA.innerHTML = usersA.length === 0
            ? '<p class="admin-empty">Nenhum outro usuário cadastrado.</p>'
            : usersA.map(u => {
                const info = dataA[u] || {};
                const block = info.status === 'bloqueado';
                const nome = adminEscapar(u);
                const jsNome = nome.replace(/'/g, "\\'");
                return `<div class="admin-item ${block ? 'is-blocked' : ''}"><div><div class="admin-item-name">${nome}</div><div class="admin-item-sub">${block ? 'Bloqueado' : 'Ativo'}</div></div><div class="admin-item-actions"><button type="button" class="btn btn-sm" onclick="resolverPendente('${jsNome}', '${block ? 'aprovado' : 'bloqueado'}')">${block ? 'Desbloquear' : 'Bloquear'}</button><button type="button" class="btn btn-sm btn-danger" onclick="excluirUsuario('${jsNome}')">Excluir</button></div></div>`;
            }).join('');
    } catch (e) {}

    try {
        const resR = await fetch('/api/admin/reportes');
        const reps = await resR.json();
        const contR = document.getElementById('lista-reportes');
        if (contR) contR.innerHTML = !Array.isArray(reps) || reps.length === 0
            ? '<p class="admin-empty">Nenhum reporte registrado.</p>'
            : reps.slice().reverse().map(r => `
                <article class="report-item">
                    <div class="report-item-head"><span>Questão ${adminEscapar(r.id_questao)}</span><span>${adminEscapar(r.data)}</span></div>
                    <p><strong>${adminEscapar(r.usuario)}</strong>: ${adminEscapar(r.erro)}</p>
                </article>`).join('');
    } catch (e) {}

    try {
        const resE = await fetch('/api/admin/estatisticas_usuarios');
        const stats = await resE.json();
        const contE = document.getElementById('tabela-usuarios-body');
        if (contE) {
            contE.innerHTML = !Array.isArray(stats) || stats.length === 0
                ? '<tr><td colspan="4" class="table-empty">Nenhum usuário cadastrado.</td></tr>'
                : stats.map(s => {
                    const status = String(s.status || '');
                    const cls = status === 'aprovado' ? 'badge-success' : (status === 'bloqueado' ? 'badge-error' : 'badge-warning');
                    return `<tr>
                        <td><strong>${adminEscapar(s.usuario)}</strong></td>
                        <td><span class="badge ${cls}">${adminEscapar(status || '—')}</span></td>
                        <td>${adminEscapar(s.questoes_respondidas)}</td>
                        <td class="muted">${adminEscapar(s.ultimo_acesso)}</td>
                    </tr>`;
                }).join('');
        }
    } catch (e) {}
}

async function resolverPendente(user, acao) {
    try {
        const res = await fetch('/api/admin/resolver', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({username: user, acao: acao}) });
        if (!res.ok) throw new Error('Não foi possível concluir a ação.');
        mostrarToast('Usuário atualizado.', { titulo: 'Administração' });
    } catch (e) {
        mostrarToast(e.message || 'Erro ao atualizar usuário.', { titulo: 'Administração' });
    }
    carregarPainelAdmin();
}

async function excluirUsuario(user) {
    if (!confirm(`Apagar '${user}'?`)) return;
    try {
        const res = await fetch('/api/admin/excluir', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({username: user}) });
        if (!res.ok) throw new Error('Não foi possível excluir o usuário.');
        mostrarToast('Usuário excluído.', { titulo: 'Administração' });
    } catch (e) {
        mostrarToast(e.message || 'Erro ao excluir usuário.', { titulo: 'Administração' });
    }
    carregarPainelAdmin();
}

async function carregarLogsServidor() {
    try {
        const res = await fetch('/api/admin/logs');
        if (!res.ok) return;
        const logs = await res.json();
        const container = document.getElementById('server-logs');
        if (!container) return;
        const isAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 8;
        const linhas = Array.isArray(logs) ? logs : [];
        container.innerHTML = '';
        if (!linhas.length) {
            const vazio = document.createElement('div');
            vazio.className = 'log-empty';
            vazio.textContent = 'Aguardando registros…';
            container.appendChild(vazio);
        } else {
            linhas.forEach(linha => {
                const div = document.createElement('div');
                const texto = String(linha);
                div.className = 'log-line' + ((texto.includes('EXCLUÍDO') || texto.includes('[ERRO CRÍTICO]')) ? ' is-error' : (texto.includes('[OK]') ? ' is-ok' : ''));
                div.textContent = texto;
                container.appendChild(div);
            });
        }
        if (isAtBottom) container.scrollTop = container.scrollHeight;
    } catch (e) {}
}

// ==========================================
// FILTROS AVANÇADOS
// ==========================================
let categoriasDB = {};
const getSelectedValues = (id) => { const el = document.getElementById(id); return el ? Array.from(el.selectedOptions).map(opt => opt.value).filter(v => v !== 'todas') : []; };

function renderizarHistoricoFiltros() {
    const ctr1 = document.getElementById('historico-container');
    const ctr2 = document.getElementById('historico-container-mobile');
    const vazio = '<p class="question-recent-filter-empty">Nenhum filtro recente</p>';
    const html = !historicoUsuario.length ? vazio : historicoUsuario.map((h, i) => {
        const resumo = resumoVisualFiltroRecente(h.config || {});
        const titulo = textoSeguro(resumo.titulo);
        const detalhe = textoSeguro(resumo.detalhe);
        return '<button type="button" onclick="aplicarHistorico(' + i + ')" class="question-recent-filter" title="' + titulo + '" aria-label="Reaplicar filtros: ' + titulo + '">' +
            '<span class="question-recent-filter-title">' + titulo + '</span>' +
            (detalhe ? '<span class="question-recent-filter-detail">' + detalhe + '</span>' : '') +
            '</button>';
    }).join('');
    if (ctr1) ctr1.innerHTML = html;
    if (ctr2) ctr2.innerHTML = html;
}

// ==========================================
// CADERNOS (criação a partir dos filtros)
// ==========================================
function abrirModalCaderno() {
    const modal = document.getElementById('modal-caderno');
    if (!modal) return;
    modal.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
    document.getElementById('nome-caderno')?.focus();
}
function fecharModalCaderno() {
    const modal = document.getElementById('modal-caderno');
    if (modal) modal.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
    const nome = document.getElementById('nome-caderno');
    const qtd = document.getElementById('qtd-caderno');
    if (nome) nome.value = '';
    if (qtd) qtd.value = '';
}

async function salvarCaderno() {
    const nomeEl = document.getElementById('nome-caderno');
    const qtdEl = document.getElementById('qtd-caderno');
    const nome = nomeEl ? nomeEl.value.trim() : '';
    const qtd = qtdEl ? parseInt(qtdEl.value, 10) : NaN;
    limparErroCampo(nomeEl);
    limparErroCampo(qtdEl);
    let valido = true;
    if (!nome) { marcarErroCampo(nomeEl, 'Informe um nome para o caderno.'); valido = false; }
    if (!qtd || qtd <= 0) { marcarErroCampo(qtdEl, 'Informe uma quantidade maior que zero.'); valido = false; }
    else if (qtd > 60) { marcarErroCampo(qtdEl, 'A quantidade máxima é 60 questões por caderno.'); valido = false; }
    if (!valido) { focarPrimeiroErro(document.getElementById('modal-caderno')); return; }
    const btn = document.getElementById('btn-salvar-caderno');
    definirCarregandoBotao(btn, true, 'Processando…');
    try {
        const carregou = await respGarantirColecoesCarregadas();
        if (!carregou) throw new Error('Não foi possível sincronizar seus cadernos antes de salvar.');
        const payload = montarPayloadFiltroCompleto(Math.min(10000, Math.max(qtd * 5, 1000)));
        payload.somente_ids = true;
        const resposta = await fetch('/api/questoes', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload) });
        const dados = await resposta.json();
        if (!resposta.ok || dados.erro_interno) throw new Error(dados.erro_interno || 'Não foi possível buscar questões.');
        const encontradas = respIdsDaRespostaQuestoes(dados);
        if (!encontradas.length) return mostrarToast('Nenhuma questão encontrada para este filtro.', { titulo: 'Caderno' });
        const sorteio = encontradas.slice().sort(() => 0.5 - Math.random()).slice(0, qtd);
        cadernosUsuario.push({ id: Date.now().toString(), nome: nome, data: new Date().toLocaleDateString('pt-BR'), criadaEm: Date.now(), questoes: sorteio });
        syncDB('cadernos', cadernosUsuario);
        fecharModalCaderno();
        mostrarToast(`Caderno "${nome}" criado com ${sorteio.length} questões.`, { titulo: 'Caderno' });
        if (document.getElementById('colecoes-browse')) renderizarColecoes();
    } catch (e) {
        mostrarToast(e.message || 'Erro ao criar caderno.', { titulo: 'Caderno' });
    } finally {
        definirCarregandoBotao(btn, false, 'Criar caderno');
    }
}

// ==========================================
// RENDERIZAÇÃO MESTRE & ESTATÍSTICAS
// ==========================================
function renderizarQuestoesUI(questoes) {
    const container = document.getElementById('questoes-container');
    if (!container) return;
    window.respQuestionCache = window.respQuestionCache || {};
    const lista = Array.isArray(questoes) ? questoes : [];
    lista.forEach(q => { if (q && q.id != null) window.respQuestionCache[String(q.id)] = q; });

    if (!lista.length) {
        container.innerHTML = '<div class="empty-state"><strong>Nenhuma questão encontrada</strong><p>Ajuste ou limpe os filtros para ver outras questões.</p></div>';
        return;
    }

    const html = lista.map(q => {
        const id = textoSeguro(q.id);
        const status = progressoUsuario[q.id];
        const respondida = Boolean(status && status.timestamp && status.escolhida && status.escolhida !== '-');
        const enunciado = limparQuebrasTexto(String(q.enunciado || '')).replace(/^Enunciado\s*:\s*/i, '');
        const alternativas = Array.isArray(q.alternativas) ? q.alternativas.map(a => limparQuebrasTexto(String(a))) : [];
        const gabarito = String(q.gabarito_letra || '').trim();
        const temas = Array.isArray(q.temas_dinamicos) ? q.temas_dinamicos.filter(Boolean) : [];
        const favorito = favoritosUsuario.some(item => String(item.id) === String(q.id));
        const tipoLabels = { multipla_escolha: 'Múltipla escolha', certo_errado: 'Certo / Errado', discursiva: 'Discursiva' };
        const tipo = tipoLabels[String(q.tipo_questao || '')] || '';
        const anulada = q.anulada === true || q.anulada === 'true';

        const letras = alternativas.map(alt => {
            const texto = alt;
            const letra = texto.trim().charAt(0);
            let classe = 'question-option';
            let extra = '';
            if (respondida) {
                if (letra === gabarito) classe += ' is-correct';
                else if (letra === status.escolhida) classe += ' is-wrong';
                else classe += ' is-dimmed';
                extra = ' disabled';
            }
            const eliminada = Boolean((eliminadasMestre[String(q.id)] || new Set()).has(letra));
            if (eliminada) { classe += ' is-eliminated'; extra = ' disabled'; }
            return `<button type="button" id="btn-${id}-${textoSeguro(letra)}" class="${classe}" data-question-id="${id}" data-alternative-letter="${textoSeguro(letra)}"${extra} onclick="responderMestre('${id}', '${textoSeguro(letra)}', '${textoSeguro(gabarito)}')">${textoSeguro(texto)}</button>`;
        }).join('');

        const resultadoTag = respondida
            ? `<span id="resultado-questao-${id}" class="question-result-tag ${status.acertou ? 'question-result-correct' : 'question-result-wrong'}" role="status" aria-live="polite">${status.acertou ? 'Você acertou' : 'Você errou'}</span>`
            : `<span id="resultado-questao-${id}" class="question-result-tag hidden" role="status" aria-live="polite"></span>`;

        const selo = [
            tipo ? `<span class="badge badge-neutral">${textoSeguro(tipo)}</span>` : '',
            anulada ? '<span class="badge badge-warning">Anulada</span>' : ''
        ].filter(Boolean).join('');

        return `<article class="question-card" data-question-id="${id}">
            <div class="question-meta">
                <div class="chips">
                    ${temas.map(t => `<span class="tema-dinamico-badge">${textoSeguro(t)}</span>`).join('')}
                    ${selo}
                </div>
                ${resultadoTag}
            </div>
            <div class="question-statement"><span class="question-number">#${id}</span>${textoSeguro(enunciado)}</div>
            <div id="alts-${id}" class="question-options">${letras}</div>
            <div class="question-controls-footer">
                <div class="resp-question-actions">
                    <button type="button" class="resp-question-action" onclick="mostrarResolucao('${id}', false)">Ver resolução</button>
                    <button type="button" class="resp-question-action" onclick="document.getElementById('report-box-${id}').classList.toggle('hidden')">Reportar</button>
                </div>
                <div class="resp-question-actions">
                    <button type="button" class="resp-question-action" data-question-action="history" data-question-id="${id}" title="Ver histórico da questão ${id}" aria-label="Ver histórico da questão ${id}">Histórico</button>
                    <button type="button" class="resp-question-favorite${favorito ? ' is-favorite' : ''}" data-question-action="favorite" data-question-id="${id}" aria-pressed="${favorito}" aria-label="${favorito ? 'Remover dos favoritos' : 'Favoritar questão'}"><img src="/static/icons/icon-${favorito ? 'star-filled' : 'star'}.svg" alt=""></button>
                    <button type="button" class="resp-question-action" onclick="compartilharQuestao('${id}')" aria-label="Compartilhar questão"><img src="/static/icons/icon-share.svg" alt="" style="width:18px;height:18px;"></button>
                </div>
            </div>
            <div id="report-box-${id}" class="report-box hidden">
                <p>Reportar problema nesta questão</p>
                <textarea id="texto-report-${id}" rows="2" placeholder="Ex.: gabarito incorreto, enunciado incompleto..."></textarea>
                <div class="report-actions">
                    <button type="button" class="btn btn-sm" onclick="document.getElementById('report-box-${id}').classList.add('hidden')">Cancelar</button>
                    <button type="button" class="btn btn-sm btn-danger" onclick="enviarReporte('${id}')">Enviar reporte</button>
                </div>
            </div>
            <div id="com-${id}" class="question-resolution hidden"><p class="question-resolution-title">Resolução</p><p id="comentario-${id}" class="question-resolution-body"></p></div>
        </article>`;
    }).join('');

    container.innerHTML = html;
    window.ultimasQuestoesFiltradas = lista;
}

// Alternativas riscadas na lista de questões (right-click / menu de contexto).
const eliminadasMestre = Object.create(null);

// ==========================================
// MODO QUESTÃO INDIVIDUAL (uma por vez)
// ==========================================
let modoFazendoQuestoes = false;
let origemQuizQuestoes = 'filtros';
let idsFazendoQuestoes = [];
let indiceFazendoQuestoes = 0;
let eliminadasQuiz = {};   // id -> Set de letras eliminadas (tesoura)
let escolhaQuiz = {};      // id -> letra escolhida
let quizAcertou = null;

function iniciarFazerQuestoes(listaInformada, origem = 'filtros') {
    const lista = Array.isArray(listaInformada) ? listaInformada : (window.ultimasQuestoesFiltradas || []);
    if (!lista.length) { mostrarToast('Aplique filtros primeiro para ter questões para fazer.', { titulo: 'Questões' }); return; }
    idsFazendoQuestoes = lista.map(q => String(q.id));
    indiceFazendoQuestoes = 0;
    modoFazendoQuestoes = true;
    origemQuizQuestoes = origem === 'colecao' ? 'colecao' : 'filtros';
    escolhaQuiz = {}; eliminadasQuiz = {}; quizAcertou = null;
    // Popula o cache para que cada questão individual encontre seus dados (enunciado, gabarito, comentário).
    lista.forEach(q => { if (q && q.id != null) { window.respQuestionCache = window.respQuestionCache || {}; window.respQuestionCache[String(q.id)] = q; } });
    const panel = document.getElementById('question-filter-panel');
    const container = document.getElementById('questoes-container');
    const pag = document.getElementById('paginacao-container');
    const modo = document.getElementById('modo-fazer-questoes');
    const btnRetomar = document.getElementById('btn-retomar-quiz');
    const cabecalhoColecao = document.querySelector('#colecao-ativa .active-collection-head');
    const voltarLabel = document.getElementById('quiz-voltar-label');
    if (voltarLabel) voltarLabel.textContent = origemQuizQuestoes === 'colecao' ? 'Voltar ao caderno' : 'Voltar aos filtros';
    if (panel) panel.classList.add('hidden');
    if (container) container.classList.add('hidden');
    if (pag) pag.classList.add('hidden');
    if (cabecalhoColecao && origemQuizQuestoes === 'colecao') cabecalhoColecao.classList.add('hidden');
    if (modo) modo.classList.remove('hidden');
    if (btnRetomar) btnRetomar.hidden = true;
    renderizarQuestaoQuiz();
}

function sairFazerQuestoes() {
    // Não reseta o quiz em andamento: apenas volta para a tela de filtros.
    modoFazendoQuestoes = false;
    const panel = document.getElementById('question-filter-panel');
    const container = document.getElementById('questoes-container');
    const pag = document.getElementById('paginacao-container');
    const modo = document.getElementById('modo-fazer-questoes');
    const btnRetomar = document.getElementById('btn-retomar-quiz');
    const cabecalhoColecao = document.querySelector('#colecao-ativa .active-collection-head');
    if (panel) panel.classList.remove('hidden');
    if (container) container.classList.remove('hidden');
    if (pag) pag.classList.remove('hidden');
    if (modo) modo.classList.add('hidden');
    if (cabecalhoColecao && origemQuizQuestoes === 'colecao') cabecalhoColecao.classList.remove('hidden');
    if (btnRetomar && idsFazendoQuestoes && idsFazendoQuestoes.length) btnRetomar.hidden = false;
}

function voltarFazerQuestoes() {
    // Retorna ao quiz em andamento sem resetar nada.
    if (!idsFazendoQuestoes || !idsFazendoQuestoes.length) return;
    modoFazendoQuestoes = true;
    const panel = document.getElementById('question-filter-panel');
    const container = document.getElementById('questoes-container');
    const pag = document.getElementById('paginacao-container');
    const modo = document.getElementById('modo-fazer-questoes');
    const btnRetomar = document.getElementById('btn-retomar-quiz');
    if (panel) panel.classList.add('hidden');
    if (container) container.classList.add('hidden');
    if (pag) pag.classList.add('hidden');
    if (modo) modo.classList.remove('hidden');
    if (btnRetomar) btnRetomar.hidden = true;
    renderizarQuestaoQuiz();
}

// Garante que a página de questões abra sempre na tela de filtros,
// descartando qualquer quiz anterior (inclusive ao voltar pelo histórico/bfcache).
function resetarModoQuestoesParaFiltros() {
    modoFazendoQuestoes = false;
    origemQuizQuestoes = 'filtros';
    idsFazendoQuestoes = [];
    indiceFazendoQuestoes = 0;
    escolhaQuiz = {}; eliminadasQuiz = {}; quizAcertou = null;
    const btnRetomar = document.getElementById('btn-retomar-quiz');
    if (btnRetomar) btnRetomar.hidden = true;
    const modo = document.getElementById('modo-fazer-questoes');
    if (modo) modo.classList.add('hidden');
    const panel = document.getElementById('question-filter-panel');
    if (panel) panel.classList.remove('hidden');
    const container = document.getElementById('questoes-container');
    if (container) container.classList.remove('hidden');
    const pag = document.getElementById('paginacao-container');
    if (pag) pag.classList.remove('hidden');
}

async function renderizarQuestaoQuiz() {
    const id = idsFazendoQuestoes[indiceFazendoQuestoes];
    const total = idsFazendoQuestoes.length;
    const elIndice = document.getElementById('quiz-indice');
    const elTotal = document.getElementById('quiz-total');
    if (elIndice) elIndice.textContent = indiceFazendoQuestoes + 1;
    if (elTotal) elTotal.textContent = total;
    const btnAnt = document.getElementById('btn-quiz-anterior');
    const btnProx = document.getElementById('btn-quiz-proximo');
    if (btnAnt) btnAnt.disabled = indiceFazendoQuestoes === 0;
    if (btnProx) btnProx.disabled = indiceFazendoQuestoes === total - 1;
    const btnResp = document.getElementById('btn-quiz-responder');
    if (btnResp) btnResp.disabled = false;
    const boxRes = document.getElementById('quiz-resolucao');
    if (boxRes) boxRes.classList.add('hidden');
    const fb = document.getElementById('quiz-feedback');
    if (fb) fb.classList.add('hidden');
    const tag = document.getElementById('quiz-status-tag');
    if (tag) tag.classList.add('hidden');

    let q = (window.respQuestionCache || {})[String(id)];
    if (!q) {
        q = (window.ultimasQuestoesFiltradas || []).find(x => String(x.id) === String(id)) || null;
    }
    if (!q) {
        try {
            const r = await fetch(`/api/questoes/${encodeURIComponent(String(id))}`);
            if (r.ok) {
                q = await r.json();
                window.respQuestionCache = window.respQuestionCache || {};
                window.respQuestionCache[String(id)] = q;
            }
        } catch {}
    }
    if (!q) return;

    const enunciado = limparQuebrasTexto(String(q.enunciado || '')).replace(/^Enunciado\s*:\s*/i, '');
    const alternativas = Array.isArray(q.alternativas) ? q.alternativas.map(a => limparQuebrasTexto(String(a))) : [];
    const gabarito = String(q.gabarito_letra || '').trim();
    const tipoLabels = { multipla_escolha: 'Múltipla escolha', certo_errado: 'Certo / Errado', discursiva: 'Discursiva' };
    const tipo = tipoLabels[String(q.tipo_questao || '')] || '';
    const favorito = favoritosUsuario.some(item => String(item.id) === String(q.id));

    document.getElementById('quiz-enunciado').textContent = enunciado;
    document.getElementById('quiz-tipo').textContent = tipo || 'Questão';
    const btnFav = document.getElementById('btn-quiz-favorito');
    if (btnFav) {
        btnFav.innerHTML = `<img src="/static/icons/icon-${favorito ? 'star-filled' : 'star'}.svg" alt="">`;
        btnFav.setAttribute('aria-label', favorito ? 'Remover dos favoritos' : 'Favoritar questão');
        btnFav.onclick = alternarFavoritoQuiz;
    }

    const elim = eliminadasQuiz[String(id)] || new Set();
    const st = progressoUsuario[String(id)];
    const respondida = Boolean(st && st.timestamp && st.escolhida && st.escolhida !== '-');
    const escolhida = respondida ? String(st.escolhida) : escolhaQuiz[String(id)];

    const html = alternativas.map((alt) => {
        const texto = String(alt);
        const letra = texto.trim().charAt(0);
        const eliminada = elim.has(letra);
        const selecionada = escolhida === letra;
        let classe = 'quiz-option';
        let extra = '';
        if (respondida) {
            if (letra === gabarito) classe += ' is-correct';
            else if (letra === String(st.escolhida)) classe += ' is-wrong';
            else classe += ' is-dimmed';
            extra = ' disabled';
        } else {
            if (eliminada) { classe += ' is-dimmed'; extra = ' disabled'; }
            if (selecionada) classe += ' is-selected';
        }
        return `<div style="display:flex;align-items:center;position:relative;"><button type="button" class="${classe}" data-question-id="${textoSeguro(id)}" data-alternative-letter="${textoSeguro(letra)}" onclick="selecionarAlternativaQuiz('${textoSeguro(id)}', '${textoSeguro(letra)}')"${extra}>${textoSeguro(texto)}</button><button type="button" class="tesoura${eliminada ? ' eliminada' : ''}" onclick="eliminarAlternativaQuiz('${textoSeguro(id)}', '${textoSeguro(letra)}')" aria-label="Eliminar alternativa ${letra}"><img src="/static/icons/icon-scissors.svg" alt=""></button></div>`;
    }).join('');

    document.getElementById('quiz-alternativas').innerHTML = html;
    aplicarEstadoRespondidoQuiz(id, q);
}

function aplicarEstadoRespondidoQuiz(id, q) {
    const st = progressoUsuario[String(id)];
    if (!st || !st.timestamp || !st.escolhida || st.escolhida === '-') return false;
    const gabarito = String((q || {}).gabarito_letra || '').trim();
    const acertou = Boolean(st.acertou);
    const tag = document.getElementById('quiz-status-tag');
    if (tag) {
        tag.className = 'question-result-tag ' + (acertou ? 'question-result-correct' : 'question-result-wrong');
        tag.textContent = acertou ? 'Você acertou' : 'Você errou';
        tag.classList.remove('hidden');
    }
    const btnResp = document.getElementById('btn-quiz-responder');
    if (btnResp) btnResp.disabled = true;
    const fb = document.getElementById('quiz-feedback');
    if (fb) {
        fb.className = 'callout callout-' + (acertou ? 'green' : 'red');
        fb.innerHTML = `<strong>${acertou ? 'Correto!' : 'Errou.'}</strong> Gabarito: <strong>${textoSeguro(gabarito)}</strong>.`;
        fb.classList.remove('hidden');
    }
    return true;
}

function selecionarAlternativaQuiz(id, letra) {
    escolhaQuiz[String(id)] = letra;
    const btnResp = document.getElementById('btn-quiz-responder');
    if (btnResp) btnResp.disabled = false;
    renderizarQuestaoQuiz();
}

function eliminarAlternativaQuiz(id, letra) {
    const key = String(id);
    if (!eliminadasQuiz[key]) eliminadasQuiz[key] = new Set();
    if (eliminadasQuiz[key].has(letra)) eliminadasQuiz[key].delete(letra);
    else eliminadasQuiz[key].add(letra);
    if (eliminadasQuiz[key].has(letra)) delete escolhaQuiz[key];
    renderizarQuestaoQuiz();
}

function alternarEliminacaoAlternativa(botao) {
    const id = String(botao.dataset.questionId || '');
    const letra = String(botao.dataset.alternativeLetter || '');
    if (!id || !letra) return;
    if (botao.classList.contains('quiz-option')) {
        eliminarAlternativaQuiz(id, letra);
        return;
    }
    if (!eliminadasMestre[id]) eliminadasMestre[id] = new Set();
    const set = eliminadasMestre[id];
    if (set.has(letra)) set.delete(letra);
    else set.add(letra);
    const status = progressoUsuario[id];
    const respondida = Boolean(status && status.timestamp && status.escolhida && status.escolhida !== '-');
    document.querySelectorAll('.question-option[data-question-id="' + CSS.escape(id) + '"][data-alternative-letter="' + CSS.escape(letra) + '"]').forEach(opcao => {
        const eliminada = set.has(letra);
        opcao.classList.toggle('is-eliminated', eliminada);
        if (!respondida) opcao.disabled = eliminada;
    });
}

function responderQuestaoAtual() {
    const id = idsFazendoQuestoes[indiceFazendoQuestoes];
    let q = (window.respQuestionCache || {})[String(id)];
    if (!q) q = (window.ultimasQuestoesFiltradas || []).find(x => String(x.id) === String(id)) || null;
    if (!q) return;
    const gabarito = String(q.gabarito_letra || '').trim();
    const escolhida = escolhaQuiz[String(id)];
    if (!escolhida) { mostrarToast('Escolha uma alternativa antes de responder.', { titulo: 'Questão' }); return; }
    const acertou = escolhida === gabarito;
    quizAcertou = acertou;
    const agora = Date.now();
    progressoUsuario[id] = { acertou, escolhida, timestamp: agora };
    tentativasUsuario.unshift({ id: String(id), escolhida, correta: gabarito, acertou, timestamp: agora });
    if (tentativasUsuario.length > 1000) tentativasUsuario = tentativasUsuario.slice(0, 1000);
    // Atualiza a tela imediatamente e sincroniza em segundo plano.
    atualizarNumerosEstatisticas();
    renderizarQuestaoQuiz();
    syncDB('progresso', progressoUsuario);
    syncDB('tentativas', tentativasUsuario);
}

async function mostrarResolucaoAtual() {
    const id = idsFazendoQuestoes[indiceFazendoQuestoes];
    let q = (window.respQuestionCache || {})[String(id)];
    if (!q) q = (window.ultimasQuestoesFiltradas || []).find(x => String(x.id) === String(id)) || null;
    if (!q) return;
    const host = document.getElementById('quiz-comentario');
    const box = document.getElementById('quiz-resolucao');
    if (box) box.classList.remove('hidden');
    if (Object.prototype.hasOwnProperty.call(q, 'comentario')) {
        const comentario = String(q.comentario || '').trim();
        if (host) host.textContent = comentario ? limparQuebrasTexto(comentario) : 'Não há resolução cadastrada para esta questão.';
        return;
    }
    if (host) host.textContent = 'Carregando resolução…';
    try {
        const response = await fetch(`/api/questao-resolucao/${encodeURIComponent(String(id))}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.erro || 'Não foi possível carregar a resolução.');
        const comentario = String(data.comentario || '').trim();
        q.comentario = comentario;
        if (host) host.textContent = comentario ? limparQuebrasTexto(comentario) : 'Não há resolução cadastrada para esta questão.';
    } catch (error) {
        if (host) host.textContent = 'Não foi possível carregar a resolução. Tente novamente.';
    }
}

function proximaQuestao() {
    if (indiceFazendoQuestoes < idsFazendoQuestoes.length - 1) {
        indiceFazendoQuestoes += 1;
        renderizarQuestaoQuiz();
    }
}

function questaoAnterior() {
    if (indiceFazendoQuestoes > 0) {
        indiceFazendoQuestoes -= 1;
        renderizarQuestaoQuiz();
    }
}

function alternarFavoritoQuiz() {
    const id = idsFazendoQuestoes[indiceFazendoQuestoes];
    alternarFavoritoQuestao(id);
    renderizarQuestaoQuiz();
}

function reportarQuestaoAtual() {
    const id = idsFazendoQuestoes[indiceFazendoQuestoes];
    const article = document.getElementById('questao-individual');
    if (!id || !article) return;
    let box = document.getElementById(`report-box-${id}`);
    if (!box) {
        box = document.createElement('div');
        box.id = `report-box-${id}`;
        box.className = 'report-box hidden';
        box.innerHTML = `<p>Reportar problema nesta questão</p><textarea id="texto-report-${textoSeguro(id)}" rows="2" placeholder="Ex.: gabarito incorreto, enunciado incompleto..."></textarea><div class="report-actions"><button type="button" class="btn btn-sm" data-report-cancel>Cancelar</button><button type="button" class="btn btn-sm btn-danger" data-report-submit>Enviar reporte</button></div>`;
        article.appendChild(box);
        box.querySelector('[data-report-cancel]').addEventListener('click', () => box.classList.add('hidden'));
        box.querySelector('[data-report-submit]').addEventListener('click', () => enviarReporte(id));
    }
    box.classList.toggle('hidden');
}

function compartilharQuestaoAtual() {
    const id = idsFazendoQuestoes[indiceFazendoQuestoes];
    if (!id) return;
    compartilharQuestao(id);
}

function compartilharQuestao(id) {
    const url = `${window.location.origin}/q/${encodeURIComponent(id)}`;
    const titulo = 'Questão RESPdi';
    const texto = `Confira esta questão do RESPdi: ${url}`;

    if (navigator.share && navigator.canShare({ title: titulo, text: texto, url })) {
        navigator.share({ title: titulo, text: texto, url }).catch(() => {});
        return;
    }

    // Fallback: copia para a área de transferência
    navigator.clipboard.writeText(url).then(() => {
        mostrarToast('Link copiado para a área de transferência!', { titulo: 'Compartilhar' });
    }).catch(() => {
        // Fallback final: prompt com o link
        prompt('Copie o link abaixo:', url);
    });
}

// ==========================================
// PÁGINA DE QUESTÃO COMPARTILHADA (/q/:qid)
// ==========================================
function inicializarQuestaoCompartilhada() {
    // Só roda na página de questão compartilhada
    if (!document.getElementById('questao-shared-content')) return;

    // Extrai o qid da URL: /q/12345 ou /q/12345?...
    const pathParts = window.location.pathname.split('/');
    const questaoId = pathParts[pathParts.length - 1] || new URLSearchParams(window.location.search).get('qid');

    // Configura links de login/cadastro com parâmetro next para voltar à questão
    // A página de login está em / (root), renderizada a partir de login.html -> index.html
    const loginLink = document.getElementById('questao-login-link');
    const registerLink = document.getElementById('questao-register-link');
    const backUrl = `/q/${encodeURIComponent(questaoId)}`;
    if (loginLink) loginLink.href = `/?next=${encodeURIComponent(backUrl)}`;
    if (registerLink) registerLink.href = `/?next=${encodeURIComponent(backUrl)}&register=1`;

    const loginEl = document.getElementById('questao-shared-login');
    const contentEl = document.getElementById('questao-shared-content');

    // Verifica se está logado: usa variável global currentUser + fallback direto no localStorage
    // (o currentUser é setado no topo do script, mas leitura direta garante estado atual)
    const userFromStorage = localStorage.getItem('currentUser');
    const isLoggedIn = (currentUser && currentUser !== 'visitante') || (userFromStorage && userFromStorage !== 'visitante');

    if (!isLoggedIn) {
        if (loginEl) {
            loginEl.hidden = false;
            loginEl.classList.remove('hidden');
        }
        if (contentEl) {
            contentEl.hidden = true;
            contentEl.classList.add('hidden');
        }
        return;
    }

    if (loginEl) {
        loginEl.hidden = true;
        loginEl.classList.add('hidden');
    }
    if (contentEl) {
        contentEl.hidden = false;
        contentEl.classList.remove('hidden');
    }

    if (!questaoId) {
        const enunciadoEl = document.getElementById('questao-shared-enunciado');
        if (enunciadoEl) enunciadoEl.textContent = 'ID da questão não encontrado na URL.';
        return;
    }

    // Carrega a questão
    fetch(`/api/questoes/${encodeURIComponent(questaoId)}`, { cache: 'no-store' })
        .then(r => r.ok ? r.json() : Promise.reject())
        .then(q => renderizarQuestaoShared(q))
        .catch(() => {
            const enunciadoEl = document.getElementById('questao-shared-enunciado');
            if (enunciadoEl) enunciadoEl.textContent = 'Não foi possível carregar a questão.';
        });
}

function renderizarQuestaoShared(q) {
    const enunciado = limparQuebrasTexto(String(q.enunciado || '')).replace(/^Enunciado\s*:\s*/i, '');
    const alternativas = Array.isArray(q.alternativas) ? q.alternativas.map(a => limparQuebrasTexto(String(a))) : [];
    const gabarito = String(q.gabarito_letra || '').trim();
    const tipoLabels = { multipla_escolha: 'Múltipla escolha', certo_errado: 'Certo / Errado', discursiva: 'Discursiva' };
    const tipo = tipoLabels[String(q.tipo_questao || '')] || '';

    const tipoEl = document.getElementById('questao-shared-tipo');
    if (tipoEl) tipoEl.textContent = tipo || 'Questão';

    const enunciadoEl = document.getElementById('questao-shared-enunciado');
    if (enunciadoEl) enunciadoEl.innerHTML = `<span class="question-number">#${q.id}</span>${textoSeguro(enunciado)}`;

    // Hierarquia: tema > assunto > subassunto (vem em temas_dinamicos: [tema, assunto, subassunto])
    const hierarquiaEl = document.getElementById('questao-shared-hierarquia');
    if (hierarquiaEl && Array.isArray(q.temas_dinamicos) && q.temas_dinamicos.length) {
        const partes = q.temas_dinamicos.filter(Boolean).map(p => textoSeguro(String(p).trim()));
        if (partes.length) {
            hierarquiaEl.innerHTML = partes.map((p, i) =>
                i > 0 ? `<span class="hierarchy-sep">›</span><span>${p}</span>` : `<span>${p}</span>`
            ).join('');
        }
    }

    const html = alternativas.map((alt) => {
        const texto = String(alt);
        const letra = texto.trim().charAt(0);
        return `<button type="button" class="quiz-option" data-alternative-letter="${textoSeguro(letra)}" onclick="questaoSharedSelecionar('${textoSeguro(q.id)}', '${textoSeguro(letra)}')">${textoSeguro(texto)}</button>`;
    }).join('');

    const alternativasEl = document.getElementById('questao-shared-alternativas');
    if (alternativasEl) alternativasEl.innerHTML = html;

    // Armazena para uso posterior
    window.questaoSharedData = { id: String(q.id), gabarito, comentario: q.comentario || '' };
}

// ==========================================
// AÇÕES DA PÁGINA DE QUESTÃO COMPARTILHADA
// ==========================================
function compartilharQuestaoShared() {
    const data = window.questaoSharedData;
    if (!data || !data.id) return;
    compartilharQuestao(data.id);
}

function alternarFavoritoShared() {
    const data = window.questaoSharedData;
    if (!data || !data.id) return;
    alternarFavoritoQuestao(data.id);
    // Atualiza visual do botão de favorito
    const btn = document.getElementById('btn-quiz-compartilhar');
    // O alternarFavoritoQuestao já atualiza favoritosUsuario, mas precisamos dar feedback visual
    const isFav = favoritosUsuario.includes(String(data.id));
    if (btn) {
        const img = btn.querySelector('img');
        if (img) img.style.filter = isFav ? 'invert(54%) sepia(96%) saturate(500%) hue-rotate(330deg) brightness(95%) contrast(90%)' : '';
    }
}

function reportarQuestaoShared() {
    const data = window.questaoSharedData;
    if (!data || !data.id) return;
    const article = document.getElementById('questao-shared-content');
    if (!article) return;
    let box = document.getElementById(`report-box-shared-${data.id}`);
    if (!box) {
        box = document.createElement('div');
        box.id = `report-box-shared-${data.id}`;
        box.className = 'report-box hidden';
        box.innerHTML = `<p>Reportar problema nesta questão</p><textarea id="texto-report-shared-${textoSeguro(data.id)}" rows="2" placeholder="Ex.: gabarito incorreto, enunciado incompleto..."></textarea><div class="report-actions"><button type="button" class="btn btn-sm" data-report-cancel>Cancelar</button><button type="button" class="btn btn-sm btn-danger" data-report-submit>Enviar reporte</button></div>`;
        article.appendChild(box);
        box.querySelector('[data-report-cancel]').addEventListener('click', () => box.classList.add('hidden'));
        box.querySelector('[data-report-submit]').addEventListener('click', () => enviarReporte(data.id));
    }
    box.classList.toggle('hidden');
}

window.questaoSharedSelecionar = function(id, letra) {
    const escolhas = document.querySelectorAll('#questao-shared-alternativas .quiz-option');
    escolhas.forEach(btn => btn.classList.remove('is-selected'));
    const btn = document.querySelector(`#questao-shared-alternativas .quiz-option[data-alternative-letter="${letra}"]`);
    if (btn) btn.classList.add('is-selected');
    window.questaoSharedEscolha = letra;
    const btnResp = document.getElementById('btn-questao-shared-responder');
    if (btnResp) btnResp.disabled = false;
};

window.questaoSharedResponder = function() {
    const data = window.questaoSharedData;
    const escolha = window.questaoSharedEscolha;
    if (!data || !escolha) return;

    const acertou = escolha === data.gabarito;

    // Atualiza UI
    const escolhas = document.querySelectorAll('#questao-shared-alternativas .quiz-option');
    escolhas.forEach(btn => {
        btn.disabled = true;
        const letra = btn.dataset.alternativeLetter;
        btn.classList.remove('is-correct', 'is-wrong', 'is-dimmed', 'is-selected');
        if (letra === data.gabarito) btn.classList.add('is-correct');
        else if (letra === escolha) btn.classList.add('is-wrong');
        else btn.classList.add('is-dimmed');
    });

    const tag = document.getElementById('questao-shared-status');
    if (tag) {
        tag.className = 'question-result-tag ' + (acertou ? 'question-result-correct' : 'question-result-wrong');
        tag.textContent = acertou ? 'Você acertou' : 'Você errou';
        tag.classList.remove('hidden');
    }

    const fb = document.getElementById('questao-shared-feedback');
    if (fb) {
        fb.className = 'callout callout-' + (acertou ? 'green' : 'red');
        fb.innerHTML = `<strong>${acertou ? 'Correto!' : 'Errou.'}</strong> Gabarito: <strong>${textoSeguro(data.gabarito)}</strong>.`;
        fb.classList.remove('hidden');
    }

    const btnResp = document.getElementById('btn-questao-shared-responder');
    if (btnResp) btnResp.disabled = true;
    questaoSharedMostrarResolucao(true);
};

window.questaoSharedMostrarResolucao = function(auto = false) {
    const box = document.getElementById('questao-shared-resolucao');
    const host = document.getElementById('questao-shared-comentario');
    if (!box) return;
    if (!auto) box.classList.toggle('hidden');
    else box.classList.remove('hidden');
    if (host && !host.dataset.loaded) {
        host.textContent = window.questaoSharedData?.comentario ? limparQuebrasTexto(window.questaoSharedData.comentario) : 'Não há resolução cadastrada para esta questão.';
        host.dataset.loaded = 'true';
    }
};

function atualizarTagResultadoQuestao(id) {
    const tag = document.getElementById(`resultado-questao-${id}`);
    const status = progressoUsuario[id];
    if (!tag || !status || !status.escolhida || status.escolhida === '-') return;
    tag.className = 'question-result-tag ' + (status.acertou ? 'question-result-correct' : 'question-result-wrong');
    tag.textContent = status.acertou ? 'Você acertou' : 'Você errou';
}

function responderMestre(id, escolhida, correta) {
    const acertou = escolhida === correta;
    tentativasUsuario.unshift({ id: String(id), escolhida: escolhida, correta: correta, acertou: acertou, timestamp: Date.now() });
    if (tentativasUsuario.length > 1000) tentativasUsuario = tentativasUsuario.slice(0, 1000);
    syncDB('tentativas', tentativasUsuario);
    progressoUsuario[id] = { acertou: acertou, escolhida: escolhida, timestamp: Date.now() };
    syncDB('progresso', progressoUsuario);
    atualizarTagResultadoQuestao(id);
    const alts = document.getElementById(`alts-${id}`);
    if (alts) {
        Array.from(alts.querySelectorAll('button')).forEach(btn => {
            btn.disabled = true;
            const letra = btn.id.split('-').pop();
            btn.classList.remove('is-correct', 'is-wrong', 'is-dimmed');
            if (letra === correta) btn.classList.add('is-correct');
            else if (letra === escolhida) btn.classList.add('is-wrong');
            else btn.classList.add('is-dimmed');
        });
    }
    mostrarResolucao(id, true);
    atualizarNumerosEstatisticas();
}

async function mostrarResolucao(id, autoAberta = false) {
    const box = document.getElementById(`com-${id}`);
    if (!box) return;
    box.classList.remove('hidden');
    const host = document.getElementById(`comentario-${id}`);
    if (!host || host.dataset.resolutionLoaded === 'true' || host.dataset.resolutionLoading === 'true') return;
    const cachedQuestion = (window.respQuestionCache || {})[String(id)];
    if (cachedQuestion && Object.prototype.hasOwnProperty.call(cachedQuestion, 'comentario')) {
        const savedComment = String(cachedQuestion.comentario || '').trim();
        host.textContent = savedComment ? limparQuebrasTexto(savedComment) : 'Não há resolução cadastrada para esta questão.';
        host.dataset.resolutionLoaded = 'true';
        return;
    }
    host.textContent = 'Carregando resolução…';
    host.dataset.resolutionLoading = 'true';
    try {
        const response = await fetch(`/api/questao-resolucao/${encodeURIComponent(String(id))}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.erro || 'Não foi possível carregar a resolução.');
        const comentario = String(data.comentario || '').trim();
        host.textContent = comentario ? limparQuebrasTexto(comentario.trim()) : 'Não há resolução cadastrada para esta questão.';
        if (cachedQuestion) cachedQuestion.comentario = comentario;
        host.dataset.resolutionLoaded = 'true';
    } catch (error) {
        host.textContent = 'Não foi possível carregar a resolução. Tente novamente.';
    } finally {
        host.dataset.resolutionLoading = 'false';
    }
}

async function enviarReporte(id) {
    const tb = document.getElementById(`texto-report-${id}`);
    if (!tb) return;
    const motivo = tb.value.trim();
    if (!motivo) return mostrarToast('Descreva o problema encontrado.', { titulo: 'Reporte' });
    try {
        const res = await fetch('/api/reportar', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ id: id, motivo: motivo, usuario: currentUser }) });
        if (!res.ok) throw new Error('Não foi possível enviar o reporte.');
        document.getElementById(`report-box-${id}`)?.classList.add('hidden');
        tb.value = '';
        mostrarToast('Reporte enviado com sucesso.', { titulo: 'Reporte' });
    } catch (e) {
        mostrarToast(e.message || 'Erro ao enviar o reporte.', { titulo: 'Reporte' });
    }
}

function atualizarNumerosEstatisticas() {
    const ids = Object.keys(progressoUsuario || {});
    let acertos = 0;
    ids.forEach(id => { if (progressoUsuario[id] && progressoUsuario[id].acertou) acertos++; });
    const erros = ids.length - acertos;
    const taxa = ids.length > 0 ? Math.round((acertos / ids.length) * 100) : 0;
    const setText = (id, valor) => { const el = document.getElementById(id); if (el) el.textContent = valor; };
    setText('stat-total', ids.length);
    setText('stat-acertos', acertos);
    setText('stat-erros', erros);
    setText('stat-taxa', `${taxa}%`);
    setText('perfil-stat-total', ids.length);
    setText('perfil-stat-taxa', `${taxa}%`);
    const gauge = document.getElementById('gauge-arc');
    if (gauge) {
        gauge.style.strokeDashoffset = 125.6 - (125.6 * (taxa / 100));
        gauge.setAttribute('stroke', taxa < 50 ? '#CF5148' : (taxa < 75 ? '#D27B2D' : '#50946E'));
    }
}

function renderizarPaginacaoUI(total, limit) {
    const container = document.getElementById('paginacao-container');
    if (!container) return;
    container.innerHTML = '';
    const totalPags = Math.ceil(Number(total || 0) / Number(limit || 20));
    if (totalPags <= 1) return;
    const partes = [];
    if (paginaAtual > 1) partes.push(`<button type="button" class="page-btn" onclick="aplicarFiltros(${paginaAtual - 1})" aria-label="Página anterior"><img src="/static/icons/icon-arrow-left.svg" alt=""> Anterior</button>`);
    let anterior = 0;
    for (let i = 1; i <= totalPags; i++) {
        const mostrar = i <= 2 || i === totalPags || Math.abs(i - paginaAtual) <= 1;
        if (!mostrar) continue;
        if (anterior && i - anterior > 1) partes.push('<span class="page-ellipsis">…</span>');
        partes.push(`<button type="button" class="page-btn${i === paginaAtual ? ' is-active' : ''}" onclick="aplicarFiltros(${i})"${i === paginaAtual ? ' aria-current="page"' : ''}>${i}</button>`);
        anterior = i;
    }
    if (paginaAtual < totalPags) partes.push(`<button type="button" class="page-btn" onclick="aplicarFiltros(${paginaAtual + 1})" aria-label="Próxima página">Próxima <img src="/static/icons/icon-arrow-right.svg" alt=""></button>`);
    container.innerHTML = partes.join('');
}

async function gerarPDF() {
    if (!window.jspdf || !window.jspdf.jsPDF || !window.jspdf.jsPDF.API.autoTable) {
        mostrarToast('Geração de PDF não está disponível nesta versão.', { titulo: 'PDF' });
        return;
    }
    mostrarToast('Gerando PDF do simulado…', { titulo: 'PDF' });
}

async function carregarDadosUsuarioRemoto(opcoes = {}) {
    if (currentUser === 'visitante') return false;
    const completo = Boolean(opcoes.completo);
    if (completo && respSyncCompletoPromise) return respSyncCompletoPromise;
    const url = completo
        ? `/api/sync/${encodeURIComponent(currentUser)}`
        : `/api/sync/${encodeURIComponent(currentUser)}?escopo=leve`;
    const campos = completo ? Object.keys(RESP_USER_DATA_DEFAULTS) : RESP_USER_DATA_CAMPOS_LEVES;
    const tarefa = (async () => {
        try {
            const res = await fetch(url, { cache: 'no-store' });
            if (!res.ok) throw new Error('Não foi possível carregar os dados da conta.');
            const data = await res.json();
            if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
            respAplicarDadosUsuario(data, campos);
            respWriteUserDataCache(data, campos);
            if (completo) respSyncCompletoCarregado = true;
            return true;
        } catch (e) {
            return false;
        } finally {
            if (completo) respSyncCompletoPromise = null;
        }
    })();
    if (completo) respSyncCompletoPromise = tarefa;
    return tarefa;
}
async function respGarantirColecoesCarregadas() {
    if (currentUser === 'visitante' || respSyncCompletoCarregado) return true;
    return carregarDadosUsuarioRemoto({ completo: true });
}

function respRenderizarDadosUsuario() {
    atualizarNumerosEstatisticas();
    atualizarIdentidadeNaTela();
    if (typeof window.respAtualizarDashboardProgresso === 'function') window.respAtualizarDashboardProgresso();
    renderizarAgendaDashboard();
    renderizarSugestaoRevisaoDashboard();
    renderizarAssuntoFracoDashboard();
    renderizarResumoDesempenho();
    renderizarGraficoDesempenho();
    renderizarRankDesempenho();
    renderizarHistoricoFiltros();
    if (document.getElementById('colecoes-browse')) renderizarColecoes();
    const status = document.getElementById('f-status');
    if (status && status.value && status.value !== 'todas') {
        // Filtros de status dependem do progresso que acabou de chegar.
        respAgendarContagemFiltros(0);
    }
}

function respAtualizarAvatarElemento(elemento, url, inicial, alt) {
    if (!elemento) return;
    const urlAtual = elemento.getAttribute('data-avatar-src') || '';
    if (!url) {
        elemento.classList.remove('has-image');
        if (urlAtual || elemento.querySelector('img')) {
            elemento.removeAttribute('data-avatar-src');
            elemento.textContent = inicial;
        } else if (elemento.textContent !== inicial) {
            elemento.textContent = inicial;
        }
        return;
    }
    elemento.classList.add('has-image');
    if (urlAtual === url && elemento.querySelector('img')) return;
    elemento.setAttribute('data-avatar-src', url);
    elemento.textContent = '';
    const imagem = document.createElement('img');
    imagem.src = url;
    imagem.alt = alt || '';
    imagem.decoding = 'async';
    imagem.draggable = false;
    elemento.appendChild(imagem);
}

function atualizarIdentidadeNaTela() {
    const inicial = (currentUser || 'U').charAt(0).toUpperCase();
    const nome = currentUser === 'visitante' ? 'Estudante' : currentUser;
    const avatarUrl = respNormalizarAvatar(avatarUsuario);
    const sidebarAvatar = document.getElementById('sidebar-avatar');
    respAtualizarAvatarElemento(sidebarAvatar, avatarUrl, inicial, '');
    const sidebarUsername = document.getElementById('sidebar-username');
    if (sidebarUsername) sidebarUsername.textContent = nome;
    const nomeUser = document.getElementById('nome-user');
    if (nomeUser) nomeUser.textContent = nome;
    const bigAvatar = document.getElementById('big-avatar');
    respAtualizarAvatarElemento(bigAvatar, avatarUrl, inicial, 'Foto de perfil de ' + nome);
    const removerAvatar = document.getElementById('avatar-remove-btn');
    if (removerAvatar) removerAvatar.classList.toggle('hidden', !avatarUrl);
    const adminLink = document.getElementById('sidebar-admin-link');
    if (adminLink) adminLink.classList.toggle('hidden', currentUser !== 'davi');
    const adminLinkDash = document.getElementById('admin-link');
    if (adminLinkDash) adminLinkDash.classList.toggle('hidden', currentUser !== 'davi');
}

// ==== Foto de perfil: otimização no navegador + sync leve ====

const RESP_AVATAR_TAMANHO = 256;
const RESP_AVATAR_MAX_ARQUIVO = 15 * 1024 * 1024;
const RESP_AVATAR_LIMITE_BYTES = 90 * 1024;
let respAvatarProcessando = false;

function respAvatarDefinirStatus(mensagem, estado) {
    const alvo = document.getElementById('avatar-status');
    if (!alvo) return;
    alvo.textContent = mensagem || '';
    alvo.classList.toggle('is-error', estado === 'error');
    alvo.classList.toggle('is-success', estado === 'success');
    alvo.classList.toggle('is-loading', estado === 'loading');
}

function respAvatarDefinirCarregando(carregando) {
    ['avatar-upload-btn', 'avatar-remove-btn', 'avatar-trigger'].forEach(function (id) {
        const botao = document.getElementById(id);
        if (botao) botao.disabled = Boolean(carregando);
    });
    const wrap = document.getElementById('avatar-drop');
    if (wrap) wrap.classList.toggle('is-loading', Boolean(carregando));
}

async function respCarregarFonteAvatar(arquivo) {
    if (typeof createImageBitmap === 'function') {
        try {
            return await createImageBitmap(arquivo, { imageOrientation: 'from-image' });
        } catch (e) {
            try {
                return await createImageBitmap(arquivo);
            } catch (e2) {}
        }
    }
    return await new Promise(function (resolve, reject) {
        const url = URL.createObjectURL(arquivo);
        const imagem = new Image();
        imagem.onload = function () { URL.revokeObjectURL(url); resolve(imagem); };
        imagem.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Formato de imagem não suportado pelo navegador.')); };
        imagem.src = url;
    });
}

function respAvatarCanvasParaBlob(canvas, tipo, qualidade) {
    return new Promise(function (resolve) {
        try {
            canvas.toBlob(function (blob) { resolve(blob || null); }, tipo, qualidade);
        } catch (e) {
            resolve(null);
        }
    });
}

function respAvatarBlobParaDataUrl(blob) {
    return new Promise(function (resolve, reject) {
        const leitor = new FileReader();
        leitor.onload = function () { resolve(String(leitor.result || '')); };
        leitor.onerror = function () { reject(new Error('Não foi possível preparar a imagem.')); };
        leitor.readAsDataURL(blob);
    });
}

async function respOtimizarAvatar(arquivo) {
    const fonte = await respCarregarFonteAvatar(arquivo);
    const largura = Number(fonte.width || fonte.naturalWidth || 0);
    const altura = Number(fonte.height || fonte.naturalHeight || 0);
    if (!largura || !altura) {
        if (typeof fonte.close === 'function') fonte.close();
        throw new Error('Não foi possível ler a imagem.');
    }
    const lado = Math.min(largura, altura);
    const origemX = Math.floor((largura - lado) / 2);
    const origemY = Math.floor((altura - lado) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = RESP_AVATAR_TAMANHO;
    canvas.height = RESP_AVATAR_TAMANHO;
    const contexto = canvas.getContext('2d');
    if (!contexto) {
        if (typeof fonte.close === 'function') fonte.close();
        throw new Error('Seu navegador não suporta processamento de imagem.');
    }
    contexto.imageSmoothingEnabled = true;
    contexto.imageSmoothingQuality = 'high';
    contexto.fillStyle = '#ffffff';
    contexto.fillRect(0, 0, RESP_AVATAR_TAMANHO, RESP_AVATAR_TAMANHO);
    contexto.drawImage(fonte, origemX, origemY, lado, lado, 0, 0, RESP_AVATAR_TAMANHO, RESP_AVATAR_TAMANHO);
    if (typeof fonte.close === 'function') fonte.close();

    let blob = await respAvatarCanvasParaBlob(canvas, 'image/webp', 0.82);
    if (!blob || blob.type !== 'image/webp') {
        blob = await respAvatarCanvasParaBlob(canvas, 'image/jpeg', 0.82);
    }
    if (!blob) throw new Error('Não foi possível otimizar a imagem.');
    const qualidades = [0.72, 0.62, 0.5];
    for (let i = 0; i < qualidades.length && blob.size > RESP_AVATAR_LIMITE_BYTES; i += 1) {
        const tipo = blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
        const menor = await respAvatarCanvasParaBlob(canvas, tipo, qualidades[i]);
        if (!menor) break;
        blob = menor;
    }
    const dataUrl = await respAvatarBlobParaDataUrl(blob);
    if (!RESP_AVATAR_DATAURL_RE.test(dataUrl) || dataUrl.length > RESP_AVATAR_MAX_CHARS) {
        throw new Error('A imagem ficou acima do limite permitido.');
    }
    return dataUrl;
}

async function respProcessarAvatarArquivo(arquivo) {
    if (respAvatarProcessando) return;
    if (!arquivo || !/^image\/(?:jpeg|jpg|png|webp|gif|avif)$/i.test(String(arquivo.type || ''))) {
        respAvatarDefinirStatus('Escolha uma imagem JPG, PNG ou WebP.', 'error');
        return;
    }
    if (arquivo.size > RESP_AVATAR_MAX_ARQUIVO) {
        respAvatarDefinirStatus('A imagem deve ter no máximo 15 MB.', 'error');
        return;
    }
    respAvatarProcessando = true;
    respAvatarDefinirCarregando(true);
    respAvatarDefinirStatus('Otimizando foto…', 'loading');
    try {
        const dataUrl = await respOtimizarAvatar(arquivo);
        avatarUsuario = dataUrl;
        atualizarIdentidadeNaTela();
        respAvatarDefinirStatus('Sincronizando foto…', 'loading');
        const ok = await syncDB('avatar', avatarUsuario);
        if (ok) respAvatarDefinirStatus('Foto de perfil atualizada.', 'success');
        else respAvatarDefinirStatus('Foto salva neste dispositivo, mas não sincronizada. Tente novamente.', 'error');
    } catch (erro) {
        respAvatarDefinirStatus(erro && erro.message ? erro.message : 'Não foi possível processar a imagem.', 'error');
    } finally {
        respAvatarProcessando = false;
        respAvatarDefinirCarregando(false);
        const input = document.getElementById('avatar-file');
        if (input) input.value = '';
    }
}

async function respRemoverAvatar() {
    if (respAvatarProcessando || !avatarUsuario) return;
    respAvatarProcessando = true;
    respAvatarDefinirCarregando(true);
    avatarUsuario = '';
    atualizarIdentidadeNaTela();
    respAvatarDefinirStatus('Removendo foto…', 'loading');
    try {
        const ok = await syncDB('avatar', '');
        respAvatarDefinirStatus(
            ok ? 'Foto removida.' : 'Foto removida neste dispositivo, mas não sincronizada.',
            ok ? 'success' : 'error'
        );
    } finally {
        respAvatarProcessando = false;
        respAvatarDefinirCarregando(false);
        atualizarIdentidadeNaTela();
    }
}

function inicializarPerfilAvatar() {
    const input = document.getElementById('avatar-file');
    if (!input) return;
    const abrirSeletor = function () {
        if (!respAvatarProcessando) input.click();
    };
    ['avatar-upload-btn', 'avatar-trigger'].forEach(function (id) {
        const botao = document.getElementById(id);
        if (botao) botao.addEventListener('click', abrirSeletor);
    });
    input.addEventListener('change', function () {
        const arquivo = input.files && input.files[0];
        if (arquivo) respProcessarAvatarArquivo(arquivo);
    });
    const remover = document.getElementById('avatar-remove-btn');
    if (remover) remover.addEventListener('click', respRemoverAvatar);
    const wrap = document.getElementById('avatar-drop');
    if (wrap) {
        let arrastando = 0;
        const temArquivos = function (evento) {
            return Boolean(evento.dataTransfer && Array.from(evento.dataTransfer.types || []).indexOf('Files') !== -1);
        };
        wrap.addEventListener('dragenter', function (evento) {
            if (!temArquivos(evento)) return;
            evento.preventDefault();
            arrastando += 1;
            wrap.classList.add('is-dragover');
        });
        wrap.addEventListener('dragover', function (evento) {
            if (!temArquivos(evento)) return;
            evento.preventDefault();
        });
        wrap.addEventListener('dragleave', function (evento) {
            if (!temArquivos(evento)) return;
            arrastando = Math.max(0, arrastando - 1);
            if (!arrastando) wrap.classList.remove('is-dragover');
        });
        wrap.addEventListener('drop', function (evento) {
            if (!temArquivos(evento)) return;
            evento.preventDefault();
            arrastando = 0;
            wrap.classList.remove('is-dragover');
            const arquivo = evento.dataTransfer.files && evento.dataTransfer.files[0];
            if (arquivo) respProcessarAvatarArquivo(arquivo);
        });
    }
    atualizarIdentidadeNaTela();
}

function configurarTemaAntiSpoiler() {
    const toggle = document.getElementById('toggle-temas');
    if (!toggle) return;
    const salvo = localStorage.getItem('hideTemas') === 'true';
    toggle.checked = salvo;
    document.body.classList.toggle('hide-temas', salvo);
    toggle.addEventListener('change', () => {
        document.body.classList.toggle('hide-temas', toggle.checked);
        localStorage.setItem('hideTemas', toggle.checked ? 'true' : 'false');
    });
}

async function inicializarAdmin() {
    if (!document.body.classList.contains('page-admin')) return;
    if (currentUser !== 'davi') {
        document.getElementById('admin-restrito')?.classList.remove('hidden');
        document.getElementById('admin-panel')?.classList.add('hidden');
        return;
    }
    document.getElementById('admin-panel')?.classList.remove('hidden');
    await carregarConfigGlobal();
    carregarPainelAdmin();
    carregarLogsServidor();
    setInterval(carregarLogsServidor, 3000);
}

async function inicializarQuestoes() {
    if (!document.getElementById('f-mat')) return;
    // Ao entrar na página de questões, reseta qualquer estado de quiz anterior
    // para nunca continuar automaticamente um quiz já iniciado.
    resetarModoQuestoesParaFiltros();
    const p = new URLSearchParams(location.search);

    // A contagem inicial não depende do sync nem da árvore de filtros.
    if (!p.get('materia') && !p.get('status')) atualizarContagemFiltros();
    await Promise.all([carregarFiltros(), carregarOpcoesMetadados()]);
    bindQuestionFilterInterface();
    let filtrosUrlAplicados = false;
    const mat = p.get('materia');
    if (mat) {
        const el = document.getElementById('f-mat');
        if (el) Array.from(el.options).forEach(o => { o.selected = o.value === mat; });
        respAtualizarInterfaceFiltros();
        filtrosUrlAplicados = true;
    }
    const status = p.get('status');
    if (status) {
        const el = document.getElementById('f-status');
        if (el) el.value = status;
        respAtualizarInterfaceFiltros();
        filtrosUrlAplicados = true;
    }
    const assunto = p.get('assunto');
    if (assunto) {
        const el = document.getElementById('f-ass');
        if (el) Array.from(el.options).forEach(o => { o.selected = o.value === assunto; });
        respAtualizarInterfaceFiltros();
        filtrosUrlAplicados = true;
    }
    const subassunto = p.get('subassunto');
    if (subassunto) {
        const el = document.getElementById('f-sub');
        if (el) Array.from(el.options).forEach(o => { o.selected = o.value === subassunto; });
        respAtualizarInterfaceFiltros();
        filtrosUrlAplicados = true;
    }
    const palavraChave = p.get('busca');
    if (palavraChave) {
        const el = document.getElementById('f-busca');
        if (el) el.value = palavraChave;
        respAtualizarInterfaceFiltros();
        filtrosUrlAplicados = true;
    }
    if (filtrosUrlAplicados) respAgendarContagemFiltros(0);
    const pending = p.get('acao') || localStorage.getItem('respPendingCollection');
    if (pending === 'caderno') setTimeout(abrirModalCaderno, 150);
    localStorage.removeItem('respPendingCollection');
}

window.addEventListener('pageshow', evento => {
    if (!evento.persisted || !document.getElementById('f-mat')) return;
    resetarModoQuestoesParaFiltros();
    respAgendarContagemFiltros(0);
});

// ==========================================
// FLASHCARDS — repetição espaçada (estilo Anki / SM-2)
// Cards oficiais definidos pelo admin (static/flashcards-oficiais.json).
// Cada aluno tem seu próprio progresso individual salvo no Firebase.
// ==========================================

let flashcardSessao = {
    cards: [],
    indice: 0,
    virado: false,
    inicioSessao: 0,
};

/* Algoritmo SM-2 (base do Anki).
   qualidade: 0=novo (errou), 1=difícil, 2=bom, 3=fácil */
function flashcardsSM2(card, qualidade) {
    const agora = Date.now();
    const umDia = 86400000;

    let { repeticao = 0, intervalo = 1, fator = 2.5 } = card;

    if (qualidade < 3) {
        // Errou ou achou difícil: reinicia repetição e reduz intervalo.
        repeticao = 0;
        intervalo = qualidade === 0 ? 1 : Math.max(1, Math.round(intervalo * 0.5));
        fator = Math.max(1.3, fator - 0.2);
    } else {
        repeticao += 1;
        if (repeticao === 1) intervalo = 1;
        else if (repeticao === 2) intervalo = 6;
        else intervalo = Math.round(intervalo * fator);
        fator = Math.min(3.5, fator + (0.1 - (3 - qualidade) * (0.08 + (3 - qualidade) * 0.02)));
    }

    return {
        repeticao,
        intervalo,
        fator: Math.round(fator * 100) / 100,
        proximaRevisao: agora + intervalo * umDia,
        ultimaRevisao: agora,
        totalRevisoes: (card.totalRevisoes || 0) + 1,
        acertos: qualidade >= 2 ? (card.acertos || 0) + 1 : (card.acertos || 0),
    };
}

function flashcardsNovoEstado() {
    return {
        repeticao: 0,
        intervalo: 1,
        fator: 2.5,
        proximaRevisao: Date.now(),
        ultimaRevisao: 0,
        totalRevisoes: 0,
        acertos: 0,
    };
}

function flashcardsMesclarOficiaisComProgresso(oficiais, progresso) {
    return oficiais.map(c => ({
        id: c.id,
        frente: c.frente,
        verso: c.verso,
        tags: c.tags || '',
        deck: c.deck || 'Padrão',
        ...(progresso[c.id] || flashcardsNovoEstado()),
    }));
}

function flashcardsCardsDevidos(cards) {
    const agora = Date.now();
    return cards.filter(c => c.proximaRevisao <= agora).sort((a, b) => a.proximaRevisao - b.proximaRevisao);
}

async function flashcardsCarregarOficiais() {
    try {
        const resposta = await fetch('/static/flashcards-oficiais.json', { cache: 'no-store' });
        if (!resposta.ok) throw new Error('Não foi possível carregar os flashcards oficiais.');
        const dados = await resposta.json();
        if (!dados || !Array.isArray(dados.cards)) throw new Error('Formato de flashcards inválido.');
        flashcardsOficiais = dados.cards;
    } catch (e) {
        console.error('flashcardsCarregarOficiais', e);
        flashcardsOficiais = [];
    }
}

function flashcardsSincronizarProgresso() {
    if (currentUser === 'visitante') return Promise.resolve(true);
    return syncDB('flashcardsProgresso', flashcardsProgressoUsuario);
}

function flashcardsCarregarDaSessao() {
    const cards = flashcardsMesclarOficiaisComProgresso(flashcardsOficiais, flashcardsProgressoUsuario);
    const sessao = flashcardsCardsDevidos(cards);
    flashcardSessao.cards = sessao;
    flashcardSessao.indice = 0;
    flashcardSessao.virado = false;
    flashcardSessao.inicioSessao = Date.now();

    const contador = document.getElementById('flashcards-contador');
    if (contador) contador.textContent = `${sessao.length} card${sessao.length !== 1 ? 's' : ''} para revisar hoje`;

    const secao = document.getElementById('flashcards-revisao-section');
    const secaoEstat = document.getElementById('flashcards-estatistica-section');
    const secaoVazio = document.getElementById('flashcards-vazio');
    const cardsEl = document.getElementById('flashcards-cards');

    if (secao) secao.hidden = false;
    if (secaoEstat) secaoEstat.hidden = false;

    flashcardsAtualizarEstatisticas(cards);

    if (sessao.length === 0) {
        if (secaoVazio) secaoVazio.hidden = false;
        if (cardsEl) cardsEl.innerHTML = '';
        return;
    }
    if (secaoVazio) secaoVazio.hidden = true;
    flashcardsMostrarCardAtual();
}

function flashcardsMostrarCardAtual() {
    const card = flashcardSessao.cards[flashcardSessao.indice];
    const cardsEl = document.getElementById('flashcards-cards');
    const progresso = document.querySelector('.flashcards-progresso');

    if (!card) {
        cardsEl.innerHTML = '<div class="flashcards-vazio"><p>Sessão encerrada. Todos os cards devidos foram revisados.</p></div>';
        if (progresso) progresso.textContent = '';
        return;
    }

    const html = `
        <div class="flashcard-card" id="flashcard-card-el" onclick="flashcardsVirarCard()">
            <div class="flashcard-frente" id="flashcard-frente">${textoSeguro(card.frente)}</div>
            <div class="flashcard-verso hidden" id="flashcard-verso">${textoSeguro(card.verso)}</div>
        </div>
        <div class="flashcards-progresso">Card ${flashcardSessao.indice + 1} de ${flashcardSessao.cards.length} · Clique para virar</div>
        <div class="flashcards-acoes hidden" id="flashcards-acoes-avaliacao">
            <button type="button" class="btn-avaliar novamente" onclick="flashcardsAvaliar(0)" aria-label="Novo (1 dia)">Novamente</button>
            <button type="button" class="btn-avaliar dificil" onclick="flashcardsAvaliar(1)" aria-label="Difícil">Difícil</button>
            <button type="button" class="btn-avaliar bom" onclick="flashcardsAvaliar(2)" aria-label="Bom">Bom</button>
            <button type="button" class="btn-avaliar facil" onclick="flashcardsAvaliar(3)" aria-label="Fácil">Fácil</button>
        </div>
    `;
    cardsEl.innerHTML = html;
}

function flashcardsVirarCard() {
    const frente = document.getElementById('flashcard-frente');
    const verso = document.getElementById('flashcard-verso');
    const cardEl = document.getElementById('flashcard-card-el');
    const acoes = document.getElementById('flashcards-acoes-avaliacao');

    if (!frente || !verso) return;

    if (!flashcardSessao.virado) {
        frente.classList.add('hidden');
        verso.classList.remove('hidden');
        verso.classList.add('visivel');
        flashcardSessao.virado = true;
        if (cardEl) cardEl.classList.add('is-flipping');
        if (acoes) acoes.classList.remove('hidden');
    }
}

function flashcardsAvaliar(qualidade) {
    const card = flashcardSessao.cards[flashcardSessao.indice];
    if (!card) return;

    const atualizado = flashcardsSM2(card, qualidade);
    flashcardsProgressoUsuario[card.id] = atualizado;

    flashcardSessao.indice += 1;
    flashcardSessao.virado = false;

    // Persiste imediatamente o progresso individual
    flashcardsSincronizarProgresso();

    flashcardsMostrarCardAtual();
    flashcardsAtualizarEstatisticas(flashcardsMesclarOficiaisComProgresso(flashcardsOficiais, flashcardsProgressoUsuario));
}

function flashcardsResetarSessao() {
    flashcardSessao = { cards: [], indice: 0, virado: false, inicioSessao: 0 };
    flashcardsCarregarDaSessao();
}

function flashcardsMostrarTodos() {
    const cardsEl = document.getElementById('flashcards-cards');
    const secaoVazio = document.getElementById('flashcards-vazio');
    if (!cardsEl) return;
    const cards = flashcardsMesclarOficiaisComProgresso(flashcardsOficiais, flashcardsProgressoUsuario);
    if (cards.length === 0) {
        cardsEl.innerHTML = '<div class="flashcards-vazio"><p>Nenhum flashcard disponível.</p></div>';
        return;
    }
    const html = cards.map(c => `
        <div class="flashcard-card" style="cursor:default;" onclick="event.stopPropagation()">
            <div class="flashcard-frente">${textoSeguro(c.frente)}</div>
            <div class="flashcard-verso visivel">${textoSeguro(c.verso)}</div>
            <div class="flashcards-progresso" style="margin-top:10px;">${c.tags ? `Tags: ${c.tags} · ` : ''}Deck: ${c.deck}</div>
        </div>
    `).join('');
    cardsEl.innerHTML = html;
    if (secaoVazio) secaoVazio.hidden = true;
}

function flashcardsAtualizarEstatisticas(cards) {
    const total = cards.length;
    const devidos = flashcardsCardsDevidos(cards).length;
    const aprendidos = cards.filter(c => c.repeticao >= 1).length;
    const totalAcertos = cards.reduce((s, c) => s + (c.acertos || 0), 0);
    const totalRevisoes = cards.reduce((s, c) => s + (c.totalRevisoes || 0), 0);
    const reten = totalRevisoes > 0 ? Math.round((totalAcertos / totalRevisoes) * 100) : 0;

    const elTotal = document.getElementById('flashcards-stat-total');
    const elDevidos = document.getElementById('flashcards-stat-devidos');
    const elAprendidos = document.getElementById('flashcards-stat-aprendidos');
    const elReten = document.getElementById('flashcards-stat-retencao');

    if (elTotal) elTotal.textContent = total;
    if (elDevidos) elDevidos.textContent = devidos;
    if (elAprendidos) elAprendidos.textContent = aprendidos;
    if (elReten) elReten.textContent = reten + '%';
}

function inicializarFlashcards() {
    if (!document.getElementById('flashcards-cards')) return;

    // Remove UI de importação (alunos não enviam cards)
    const secaoImport = document.querySelector('#flashcards-import-title')?.closest('.card');
    if (secaoImport) secaoImport.hidden = true;

    flashcardsCarregarOficiais().then(() => {
        flashcardsCarregarDaSessao();
    });
}

document.addEventListener('DOMContentLoaded', () => {
    document.addEventListener('contextmenu', event => {
        const alternativa = event.target.closest('.question-option[data-alternative-letter], .quiz-option[data-alternative-letter]');
        if (!alternativa) return;
        event.preventDefault();
        alternarEliminacaoAlternativa(alternativa);
    });
    document.addEventListener('input', (event) => {
        const alvo = event.target;
        if (!alvo || !alvo.matches || !alvo.matches('input, select, textarea')) return;
        limparErroCampo(alvo);
        const escopo = alvo.closest('form, section, .modal-card');
        if (escopo) escopo.querySelectorAll('.form-error').forEach(e => { e.textContent = ''; });
    });

    // Página de login: se ?register=1 na URL, abre direto no cadastro
    if (document.body.classList.contains('login-page')) {
        const params = new URLSearchParams(window.location.search);
        if (params.get('register') === '1') {
            alternarTela('form-cadastro-1');
        }
    }

    // 1) Mostra na hora o que já está no cache local (sem esperar rede).
    const cache = respReadUserDataCache();
    if (cache) respAplicarDadosUsuario(cache);
    respRenderizarDadosUsuario();
    atualizarIdentidadeNaTela();
    configurarTemaAntiSpoiler();
    inicializarPerfilAvatar();
    inicializarRankDesempenho();
    if (document.getElementById('colecoes-browse')) inicializarColecoes();
    if (document.body.classList.contains('page-admin')) inicializarAdmin();
    inicializarQuestoes();
    inicializarFlashcards();

    // 2) Atualiza em segundo plano com o sync compacto (coleções completas só em /colecoes).
    const precisaColecoes = Boolean(document.getElementById('colecoes-browse'));
    carregarDadosUsuarioRemoto({ completo: precisaColecoes }).then(atualizado => {
        if (atualizado) respRenderizarDadosUsuario();
    });

    const logout = document.getElementById('logout-btn');
    if (logout) logout.addEventListener('click', () => {
        localStorage.removeItem('currentUser');
        respLimparCacheUsuario();
        window.location.replace('/');
    });
});



function textoSeguro(v){return String(v==null?'':v).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
function valorSelecionado(id){const el=document.getElementById(id);return el?String(el.value||'').trim():'';}

const MINUSCULA = /[a-zà-úáâãêẽëìíîïòóôõöùúûüç]/;
function limparQuebrasTexto(texto) {
    if (!texto) return texto;
    const chars = String(texto).split('');
    const resultado = [];
    for (let i = 0; i < chars.length; i++) {
        const c = chars[i];
        if (c === '\n' || c === '\r') {
            const antes = i > 0 ? chars[i - 1] : '';
            const depois = i < chars.length - 1 ? chars[i + 1] : '';
            const antesMin = MINUSCULA.test(antes);
            const depoisMin = MINUSCULA.test(depois);
            const pontoPerto = antes === '.' || depois === '.';
            if (antesMin && depoisMin && !pontoPerto) {
                resultado.push(' ');
            } else {
                resultado.push(' ');
            }
        } else {
            resultado.push(c);
        }
    }
    return resultado.join('').replace(/[ \t]{2,}/g, ' ').replace(/ \n/g, '\n').trim();
}
function valoresSelecionados(id){const el=document.getElementById(id);return el?Array.from(el.selectedOptions).map(o=>o.value).filter(Boolean):[];}
function mostrarToast(msg, opcoes = {}) {
    let host = document.getElementById('resp-notification-stack');
    if (!host) {
        host = document.createElement('div');
        host.id = 'resp-notification-stack';
        host.setAttribute('aria-live', 'polite');
        host.setAttribute('aria-relevant', 'additions');
        host.setAttribute('aria-atomic', 'false');
        document.body.appendChild(host);
    }
    const card = document.createElement('article');
    card.className = 'resp-notification';
    card.setAttribute('role', 'status');
    card.innerHTML = `
        <span class="resp-notification-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path><path d="M10 21h4"></path></svg></span>
        <span class="resp-notification-copy"><strong class="resp-notification-title"></strong><span class="resp-notification-message"></span></span>
        <button type="button" class="resp-notification-close" aria-label="Fechar notificação"><img class="icon icon-sm" src="/static/icons/icon-close.svg" alt=""></button>`;
    card.querySelector('.resp-notification-title').textContent = String(opcoes.titulo || 'RESPdi');
    card.querySelector('.resp-notification-message').textContent = String(msg == null ? '' : msg);
    let removendo = false;
    const remover = () => {
        if (removendo) return;
        removendo = true;
        clearTimeout(card._respNotificationTimer);
        card.classList.add('is-leaving');
        setTimeout(() => card.remove(), 220);
    };
    card.querySelector('.resp-notification-close').addEventListener('click', remover);
    card._respNotificationTimer = setTimeout(remover, 4500);
    host.appendChild(card);
    while (host.children.length > 4) host.firstElementChild.remove();
}
function executarAcaoModulo(acao) {
    const routes = { questoes: '/questoes', cadernos: '/colecoes', listas: '/colecoes', desempenho: '/desempenho', favoritos: '/colecoes', cursos: '/questoes', ldi: '/materiais' };
    if (routes[acao]) { window.location.href = routes[acao]; return; }
    mostrarNotificacoes();
}
function mostrarNotificacoes() { mostrarToast('Você não tem notificações novas.'); }
function coletarMetadadosSelecionados() {
    return { instituicao: valoresSelecionados('f-inst'), ano: valoresSelecionados('f-ano'), regiao: valoresSelecionados('f-regiao'), finalidade: valoresSelecionados('f-finalidade'), professor: valoresSelecionados('f-professor') };
}
function coletarFiltrosAvancados() {
    return { tipos: Array.from(document.querySelectorAll('input[name="f-tipo"]:checked')).map(e => e.value), solucaoTexto: valorSelecionado('f-solucao-texto'), video: valorSelecionado('f-video'), vigencia: valorSelecionado('f-vigencia') };
}

function montarPayloadFiltroCompleto(limite){
 const st=document.getElementById('f-status');
 const status=st&&st.value?st.value:'todas';
 const feitas=Object.keys(progressoUsuario||{});
 const precisaErradas=status==='erradas';
 const precisaFeitas=status==='feitas'||status==='erradas'||status==='ineditas';
 const erradas=precisaErradas?feitas.filter(id=>progressoUsuario[id]&&progressoUsuario[id].acertou===false):[];
 return{pagina:1,limite:limite||1000,materia:getSelectedValues('f-mat'),assunto:getSelectedValues('f-ass'),subassunto:getSelectedValues('f-sub'),palavraChave:valorSelecionado('f-busca'),statusProgresso:status,feitas_ids:precisaFeitas?feitas:[],erradas_ids:erradas,metadados:coletarMetadadosSelecionados(),filtrosAvancados:coletarFiltrosAvancados()};
}
function respIdsDaRespostaQuestoes(data) {
 const lista = Array.isArray(data && data.ids) ? data.ids : (Array.isArray(data && data.questoes) ? data.questoes : []);
 return lista.map(respIdQuestao).filter(Boolean);
}
async function carregarQuestoesComFiltros(limit, opcoes = {}) {
 const payload = montarPayloadFiltroCompleto(limit);
 if (opcoes.somenteIds) payload.somente_ids = true;
 const r = await fetch('/api/questoes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
 const d = await r.json();
 if(!r.ok||d.erro_interno) throw new Error(d.erro_interno||'Não foi possível carregar questões.');
 return d;
}
function abrirModalLista() {
    const el = document.getElementById('modal-lista');
    if (!el) return;
    el.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
    document.getElementById('nome-lista')?.focus();
}
function fecharModalLista() {
    const el = document.getElementById('modal-lista');
    if (el) el.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
}
async function salvarListaAtual() {
    const input = document.getElementById('nome-lista');
    const nome = input ? input.value.trim() : '';
    if (!nome) { mostrarToast('Informe um nome para a lista.', { titulo: 'Lista' }); input?.focus(); return; }
    const btn = document.getElementById('btn-criar-lista');
    if (btn) { btn.disabled = true; btn.textContent = 'Criando…'; }
    try {
        const carregou = await respGarantirColecoesCarregadas();
        if (!carregou) throw new Error('Não foi possível sincronizar suas listas antes de salvar.');
        const data = await carregarQuestoesComFiltros(1000, { somenteIds: true });
        const ids = respIdsDaRespostaQuestoes(data);
        if (!ids.length) { mostrarToast('Nenhuma questão corresponde aos filtros atuais.', { titulo: 'Lista' }); return; }
        const folder = localStorage.getItem('respPastaDestino') || null;
        listasUsuario.push({ id: Date.now().toString(), tipo: 'lista', nome, data: new Date().toLocaleDateString('pt-BR'), criadaEm: Date.now(), questoes: ids, filtro: respLimparFiltroSnapshot(montarPayloadFiltroCompleto(1000)), pasta_id: folder || null });
        syncDB('listas', listasUsuario);
        localStorage.removeItem('respPendingCollection');
        localStorage.removeItem('respPastaDestino');
        fecharModalLista();
        if (input) input.value = '';
        mostrarToast('Lista criada com ' + ids.length + ' questões.', { titulo: 'Lista' });
    } catch (e) {
        mostrarToast(e.message || 'Erro ao criar a lista.', { titulo: 'Lista' });
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Salvar lista'; }
    }
}

function abrirModalSimulado() {
    const el = document.getElementById('modal-simulado');
    if (!el) return;
    el.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
    document.getElementById('nome-simulado')?.focus();
}
function fecharModalSimulado() {
    const el = document.getElementById('modal-simulado');
    if (el) el.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
}
async function salvarSimuladoAtual() {
    const n = document.getElementById('nome-simulado');
    const nome = n ? n.value.trim() : '';
    const h = parseInt(valorSelecionado('tempo-simulado-h') || '0', 10);
    const m = parseInt(valorSelecionado('tempo-simulado-m') || '0', 10);
    const q = parseInt(valorSelecionado('qtd-simulado') || '0', 10);
    const duration = h * 60 + m;
    if (!nome) { mostrarToast('Informe um nome para o simulado.', { titulo: 'Simulado' }); n?.focus(); return; }
    if (duration <= 0 || m < 0 || m > 59 || h < 0 || q < 1 || q > 1000) { mostrarToast('Revise o tempo e a quantidade de questões.', { titulo: 'Simulado' }); return; }
    const btn = document.getElementById('btn-criar-simulado');
    if (btn) { btn.disabled = true; btn.textContent = 'Criando…'; }
    try {
        const carregou = await respGarantirColecoesCarregadas();
        if (!carregou) throw new Error('Não foi possível sincronizar seus simulados antes de salvar.');
        const data = await carregarQuestoesComFiltros(Math.min(q, 1000), { somenteIds: true });
        const todas = respIdsDaRespostaQuestoes(data);
        if (!todas.length) { mostrarToast('Nenhuma questão corresponde aos filtros atuais.', { titulo: 'Simulado' }); return; }
        const folder = localStorage.getItem('respPastaDestino') || null;
        const questoes = todas.slice(0, q);
        simuladosUsuario.push({ id: Date.now().toString(), tipo: 'simulado', nome, data: new Date().toLocaleDateString('pt-BR'), criadaEm: Date.now(), duracaoMinutos: duration, questoes, filtro: respLimparFiltroSnapshot(montarPayloadFiltroCompleto(Math.min(q, 1000))), pasta_id: folder || null });
        syncDB('simulados', simuladosUsuario);
        localStorage.removeItem('respPendingCollection');
        localStorage.removeItem('respPastaDestino');
        fecharModalSimulado();
        if (n) n.value = '';
        mostrarToast('Simulado criado com ' + questoes.length + ' questões.', { titulo: 'Simulado' });
    } catch (e) {
        mostrarToast(e.message || 'Erro ao criar o simulado.', { titulo: 'Simulado' });
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Criar simulado'; }
    }
}

function abrirCriacaoPorFiltro(tipo) {
    localStorage.setItem('respPendingCollection', tipo);
    const params = new URLSearchParams(location.search);
    localStorage.setItem('respPastaDestino', params.get('pasta') || '');
    window.location.href = '/questoes?acao=' + encodeURIComponent(tipo);
}
function abrirModalPasta() {
    const el = document.getElementById('modal-pasta');
    if (!el) return;
    el.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
    document.getElementById('nome-pasta')?.focus();
}
function fecharModalPasta() {
    const el = document.getElementById('modal-pasta');
    if (el) el.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
}
async function salvarPasta() {
    const input = document.getElementById('nome-pasta');
    const nome = input ? input.value.trim() : '';
    if (!nome) { mostrarToast('Informe um nome para a pasta.', { titulo: 'Pasta' }); return; }
    const carregou = await respGarantirColecoesCarregadas();
    if (!carregou) { mostrarToast('Não foi possível sincronizar suas coleções.', { titulo: 'Pasta' }); return; }
    listasUsuario.push({ id: Date.now().toString(), tipo: 'pasta', nome, data: new Date().toLocaleDateString('pt-BR'), criadaEm: Date.now(), pasta_id: colecaoPastaAtual || null, questoes: [] });
    await syncDB('listas', listasUsuario);
    fecharModalPasta();
    if (input) input.value = '';
    renderizarColecoes();
    mostrarToast('Pasta criada.', { titulo: 'Pasta' });
}
function itemPorId(id) {
    return listasUsuario.find(i => String(i.id) === String(id)) || simuladosUsuario.find(i => String(i.id) === String(id)) || cadernosUsuario.find(i => String(i.id) === String(id));
}
function abrirPasta(id) { abrirColecao(id, 'pasta'); }
function iniciarCronometroSimulado(item) {
    pararCronometroSimulado();
    let rest = Math.max(0, Number(item.duracaoMinutos) || 0) * 60;
    const el = document.getElementById('simulado-timer');
    const draw = () => {
        if (!el) return;
        const h = Math.floor(rest / 3600), m = Math.floor((rest % 3600) / 60), s = rest % 60;
        el.textContent = (h ? String(h).padStart(2, '0') + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    };
    draw();
    temporizadorSimulado = setInterval(() => {
        rest--;
        draw();
        if (rest <= 0) { pararCronometroSimulado(); mostrarToast('O tempo configurado para o simulado terminou.', { titulo: 'Simulado' }); }
    }, 1000);
}
function pararCronometroSimulado() {
    if (temporizadorSimulado) { clearInterval(temporizadorSimulado); temporizadorSimulado = null; }
}

function alternarFavoritoQuestao(id) {
    const questaoId = String(id);
    if (!questaoId) return;
    const indice = favoritosUsuario.findIndex(item => String(item.id) === questaoId);
    const foiFavoritada = indice < 0;
    if (foiFavoritada) favoritosUsuario.unshift({ id: questaoId });
    else favoritosUsuario.splice(indice, 1);
    syncDB('favoritos', favoritosUsuario);

    document.querySelectorAll('[data-question-action="favorite"]').forEach(botao => {
        if (String(botao.dataset.questionId) !== questaoId) return;
        botao.classList.toggle('is-favorite', foiFavoritada);
        botao.innerHTML = '<img src="/static/icons/icon-' + (foiFavoritada ? 'star-filled' : 'star') + '.svg" alt="">';
        botao.setAttribute('aria-pressed', String(foiFavoritada));
        botao.setAttribute('aria-label', foiFavoritada
            ? 'Remover questão ' + questaoId + ' dos favoritos'
            : 'Favoritar questão ' + questaoId);
        botao.title = foiFavoritada ? 'Remover dos favoritos' : 'Favoritar questão';
    });

    mostrarToast(
        foiFavoritada
            ? 'Questão ID ' + questaoId + ' foi favoritada.'
            : 'Questão ID ' + questaoId + ' foi removida dos favoritos.',
        { titulo: 'Favoritos' }
    );
}

function mostrarHistoricoQuestao(id) {
    const questaoId = String(id);
    const respostas = tentativasUsuario
        .filter(tentativa => String(tentativa.id) === questaoId)
        .slice()
        .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));

    let modal = document.getElementById('resp-history-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'resp-history-modal';
        modal.className = 'modal-backdrop';
        modal.addEventListener('click', evento => { if (evento.target === modal) fecharModalHistoricoQuestao(); });
        document.body.appendChild(modal);
    }

    const linhas = respostas.length
        ? respostas.map((tentativa, indice) => {
            const data = tentativa.timestamp ? new Date(Number(tentativa.timestamp)).toLocaleString('pt-BR') : 'Data não disponível';
            const resultado = tentativa.acertou ? 'Acerto' : 'Erro';
            const classeResultado = tentativa.acertou ? 'is-good' : 'is-error';
            const escolhida = textoSeguro(tentativa.escolhida || '—');
            const correta = tentativa.correta
                ? '<span>Gabarito: <strong>' + textoSeguro(tentativa.correta) + '</strong></span>'
                : '';
            return `
                <article class="resp-history-row">
                    <div class="resp-history-row-heading"><strong>Tentativa ${indice + 1}</strong><span class="resp-history-result ${classeResultado}">${resultado}</span></div>
                    <p>${data}</p>
                    <div class="resp-history-details"><span>Marcada: <strong>${escolhida}</strong></span>${correta}</div>
                </article>`;
        }).join('')
        : '<div class="resp-history-empty"><strong>Nenhuma resposta registrada</strong><p>Esta questão ainda não tem tentativas no histórico.</p></div>';

    modal.innerHTML = `
        <section class="modal-card wide" role="dialog" aria-modal="true" aria-labelledby="resp-history-title" tabindex="-1">
            <header class="modal-header">
                <div>
                    <span class="eyebrow">Registro de respostas</span>
                    <h3 id="resp-history-title">Histórico da questão ${textoSeguro(questaoId)}</h3>
                    <p>${respostas.length} ${respostas.length === 1 ? 'tentativa registrada' : 'tentativas registradas'}</p>
                </div>
                <button type="button" class="icon-btn resp-history-close" aria-label="Fechar histórico"><img class="icon icon-sm" src="/static/icons/icon-close.svg" alt=""></button>
            </header>
            <div class="resp-history-list">${linhas}</div>
            <div class="modal-actions"><button type="button" class="btn btn-primary resp-history-close">Fechar</button></div>
        </section>`;
    modal.querySelectorAll('.resp-history-close').forEach(botao => {
        botao.addEventListener('click', fecharModalHistoricoQuestao);
    });
    document.body.classList.add('overflow-hidden');
    modal.querySelector('.modal-card')?.focus();
}

function fecharModalHistoricoQuestao() {
    const modal = document.getElementById('resp-history-modal');
    if (modal) modal.remove();
    document.body.classList.remove('overflow-hidden');
}

// ==========================================
// GRÁFICO DE TAXA DE ACERTO (DESEMPENHO)
// ==========================================
const PERIODOS_GRAFICO_DESEMPENHO = {
    '7d': { rotulo: 'Últimos 7 dias', unidade: 'dia', quantidade: 7, por: 'por dia' },
    '30d': { rotulo: 'Últimos 30 dias', unidade: 'dia', quantidade: 30, por: 'por dia' },
    '6m': { rotulo: 'Últimos 6 meses', unidade: 'mes', quantidade: 6, por: 'por mês' },
    '12m': { rotulo: 'Últimos 12 meses', unidade: 'mes', quantidade: 12, por: 'por mês' }
};
let periodoGraficoDesempenho = (() => {
    try {
        const salvo = localStorage.getItem('respPerfRange');
        return salvo && PERIODOS_GRAFICO_DESEMPENHO[salvo] ? salvo : '7d';
    } catch (e) {
        return '7d';
    }
})();
let _respPerfLarguraAnterior = 0;

function chavePeriodoDesempenho(data, unidade) {
    const ano = data.getFullYear();
    const mes = String(data.getMonth() + 1).padStart(2, '0');
    if (unidade === 'mes') return ano + '-' + mes;
    return ano + '-' + mes + '-' + String(data.getDate()).padStart(2, '0');
}

function eventosDesempenhoParaGrafico() {
    const eventos = [];
    const ultimaTentativaPorQuestao = new Map();
    (Array.isArray(tentativasUsuario) ? tentativasUsuario : []).forEach(t => {
        if (!t) return;
        const ts = Number(t.timestamp);
        if (!Number.isFinite(ts) || ts <= 0) return;
        const id = String(t.id);
        if (!ultimaTentativaPorQuestao.has(id) || ts > ultimaTentativaPorQuestao.get(id)) {
            ultimaTentativaPorQuestao.set(id, ts);
        }
        eventos.push({ timestamp: ts, acertou: Boolean(t.acertou) });
    });
    Object.keys(progressoUsuario || {}).forEach(id => {
        const p = progressoUsuario[id];
        if (!p) return;
        const ts = Number(p.timestamp);
        if (!Number.isFinite(ts) || ts <= 0) return;
        const ultima = ultimaTentativaPorQuestao.get(String(id));
        // A tentativa equivalente já foi contabilizada acima (evita dupla contagem).
        if (ultima != null && Math.abs(ultima - ts) <= 5000) return;
        eventos.push({ timestamp: ts, acertou: Boolean(p.acertou) });
    });
    return eventos;
}

function montarBucketsDesempenho(periodo) {
    const conf = PERIODOS_GRAFICO_DESEMPENHO[periodo] || PERIODOS_GRAFICO_DESEMPENHO['7d'];
    const buckets = [];
    const mapa = new Map();
    const agora = new Date();
    if (conf.unidade === 'dia') {
        const hoje = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate());
        for (let i = conf.quantidade - 1; i >= 0; i--) {
            const d = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - i);
            const bucket = { chave: chavePeriodoDesempenho(d, 'dia'), data: d, total: 0, acertos: 0 };
            buckets.push(bucket);
            mapa.set(bucket.chave, bucket);
        }
    } else {
        const base = new Date(agora.getFullYear(), agora.getMonth(), 1);
        for (let i = conf.quantidade - 1; i >= 0; i--) {
            const d = new Date(base.getFullYear(), base.getMonth() - i, 1);
            const bucket = { chave: chavePeriodoDesempenho(d, 'mes'), data: d, total: 0, acertos: 0 };
            buckets.push(bucket);
            mapa.set(bucket.chave, bucket);
        }
    }
    eventosDesempenhoParaGrafico().forEach(evento => {
        const d = new Date(evento.timestamp);
        if (Number.isNaN(d.getTime())) return;
        const bucket = mapa.get(chavePeriodoDesempenho(d, conf.unidade));
        if (!bucket) return;
        bucket.total += 1;
        if (evento.acertou) bucket.acertos += 1;
    });
    return { conf, buckets };
}

function rotuloCurtoBucketDesempenho(bucket, unidade) {
    const d = bucket.data;
    if (unidade === 'mes') return d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
    return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0');
}

function rotuloCompletoBucketDesempenho(bucket, unidade) {
    const d = bucket.data;
    if (unidade === 'mes') return d.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function indicesRotulosGraficoDesempenho(total, periodo) {
    if (periodo === '30d') {
        const idx = [];
        for (let i = 0; i < total; i += 5) idx.push(i);
        if (idx[idx.length - 1] !== total - 1) idx.push(total - 1);
        return idx;
    }
    if (periodo === '12m') {
        const idx = [];
        for (let i = 1; i < total; i += 2) idx.push(i);
        if (idx[idx.length - 1] !== total - 1) idx.push(total - 1);
        return idx;
    }
    return Array.from({ length: total }, (_, i) => i);
}

function definirPeriodoGrafico(periodo) {
    if (!PERIODOS_GRAFICO_DESEMPENHO[periodo]) return;
    periodoGraficoDesempenho = periodo;
    try { localStorage.setItem('respPerfRange', periodo); } catch (e) {}
    document.querySelectorAll('[data-perf-range]').forEach(botao => {
        const ativo = botao.getAttribute('data-perf-range') === periodo;
        botao.classList.toggle('is-active', ativo);
        botao.setAttribute('aria-pressed', String(ativo));
    });
    renderizarGraficoDesempenho();
}

function renderizarGraficoDesempenho() {
    const wrap = document.getElementById('desempenho-grafico');
    if (!wrap) return;
    const resumoEl = document.getElementById('desempenho-grafico-resumo');
    document.querySelectorAll('[data-perf-range]').forEach(botao => {
        const ativo = botao.getAttribute('data-perf-range') === periodoGraficoDesempenho;
        botao.classList.toggle('is-active', ativo);
        botao.setAttribute('aria-pressed', String(ativo));
    });

    const { conf, buckets } = montarBucketsDesempenho(periodoGraficoDesempenho);
    const total = buckets.reduce((soma, b) => soma + b.total, 0);
    const acertos = buckets.reduce((soma, b) => soma + b.acertos, 0);
    const taxa = total ? Math.round((acertos / total) * 100) : 0;
    _respPerfLarguraAnterior = wrap.clientWidth;

    if (resumoEl) {
        resumoEl.textContent = total
            ? `${conf.rotulo} · ${taxa}% de acerto · ${acertos} de ${total} ${total === 1 ? 'resposta' : 'respostas'}`
            : `${conf.rotulo} · sem respostas registradas`;
    }

    if (!total) {
        wrap.innerHTML = '<div class="perf-chart-empty"><strong>Sem respostas neste período</strong><p>Resolva questões para ver sua taxa de acerto ao longo do tempo.</p></div>';
        return;
    }

    const largura = Math.max(280, Math.min(760, Math.round(wrap.clientWidth || 640)));
    const altura = largura < 480 ? 200 : 224;
    const margem = { topo: 16, direita: 12, baixo: 28, esquerda: 36 };
    const plotW = largura - margem.esquerda - margem.direita;
    const plotH = altura - margem.topo - margem.baixo;
    const baseY = margem.topo + plotH;
    const passo = plotW / buckets.length;
    const xDe = i => margem.esquerda + (i + 0.5) * passo;
    const yDe = pct => baseY - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

    const descricoes = buckets
        .filter(b => b.total > 0)
        .map(b => `${rotuloCompletoBucketDesempenho(b, conf.unidade)}: ${Math.round((b.acertos / b.total) * 100)}% (${b.acertos} de ${b.total})`);
    const ariaLabel = `Taxa de acerto nos ${conf.rotulo.toLowerCase()}: ${taxa}% em ${total} ${total === 1 ? 'resposta' : 'respostas'}. Gráfico de linha ${conf.por}.`;
    const descricao = `Linha de 0% a 100%. ${descricoes.join('; ')}.`;

    let svg = `<svg class="perf-chart-svg" viewBox="0 0 ${largura} ${altura}" width="100%" height="${altura}" role="img" aria-label="${textoSeguro(ariaLabel)}"><title>Taxa de acerto — ${textoSeguro(conf.rotulo)}</title><desc>${textoSeguro(descricao)}</desc>`;

    [0, 50, 100].forEach(pct => {
        const y = yDe(pct).toFixed(1);
        svg += `<line class="perf-chart-grid" x1="${margem.esquerda}" y1="${y}" x2="${margem.esquerda + plotW}" y2="${y}"></line>`;
        svg += `<text class="perf-chart-axis-label" x="${margem.esquerda - 8}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end">${pct}%</text>`;
    });

    indicesRotulosGraficoDesempenho(buckets.length, periodoGraficoDesempenho).forEach(i => {
        svg += `<text class="perf-chart-axis-label" x="${xDe(i).toFixed(1)}" y="${altura - 8}" text-anchor="middle">${textoSeguro(rotuloCurtoBucketDesempenho(buckets[i], conf.unidade))}</text>`;
    });

    const pontos = buckets
        .map((b, i) => b.total ? { i, x: xDe(i), y: yDe((b.acertos / b.total) * 100) } : null)
        .filter(Boolean);
    if (pontos.length > 1) {
        const d = pontos.map((p, idx) => `${idx === 0 ? 'M' : 'L'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
        svg += `<path class="perf-chart-line" d="${d}"></path>`;
    }
    const ultimoIndice = pontos.length ? pontos[pontos.length - 1].i : -1;
    const raio = buckets.length > 20 ? 2.6 : 3.2;
    pontos.forEach(p => {
        svg += `<circle class="perf-chart-dot${p.i === ultimoIndice ? ' is-latest' : ''}" data-index="${p.i}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${raio}"></circle>`;
    });

    buckets.forEach((b, i) => {
        svg += `<rect class="perf-chart-hit" data-index="${i}" x="${(margem.esquerda + i * passo).toFixed(1)}" y="${margem.topo}" width="${passo.toFixed(1)}" height="${plotH}"></rect>`;
    });
    svg += '</svg>';

    wrap.innerHTML = `<div class="perf-chart-stage">${svg}</div><div class="perf-chart-tooltip hidden" aria-hidden="true"></div>`;

    const tooltip = wrap.querySelector('.perf-chart-tooltip');
    const svgEl = wrap.querySelector('.perf-chart-svg');
    const ocultarTooltip = () => {
        if (tooltip) tooltip.classList.add('hidden');
        wrap.querySelectorAll('.perf-chart-dot.is-hovered').forEach(d => d.classList.remove('is-hovered'));
    };
    const mostrarTooltip = (rect) => {
        if (!tooltip || !svgEl) return;
        const i = Number(rect.getAttribute('data-index'));
        const bucket = buckets[i];
        if (!bucket) return;
        const rotuloData = rotuloCompletoBucketDesempenho(bucket, conf.unidade);
        if (bucket.total) {
            const pct = Math.round((bucket.acertos / bucket.total) * 100);
            tooltip.innerHTML = `<span class="perf-chart-tooltip-date">${textoSeguro(rotuloData)}</span><strong>${pct}% de acerto</strong><span>${bucket.acertos} de ${bucket.total} ${bucket.total === 1 ? 'resposta' : 'respostas'}</span>`;
        } else {
            tooltip.innerHTML = `<span class="perf-chart-tooltip-date">${textoSeguro(rotuloData)}</span><strong>Sem respostas</strong>`;
        }
        tooltip.classList.remove('hidden');
        const wrapRect = wrap.getBoundingClientRect();
        const svgRect = svgEl.getBoundingClientRect();
        const escalaX = svgRect.width / largura;
        const escalaY = svgRect.height / altura;
        const xPonto = (svgRect.left - wrapRect.left) + xDe(i) * escalaX;
        const yPonto = (svgRect.top - wrapRect.top) + (bucket.total ? yDe((bucket.acertos / bucket.total) * 100) : margem.topo + plotH / 2) * escalaY;
        const tw = tooltip.offsetWidth;
        const th = tooltip.offsetHeight;
        const esquerda = Math.min(Math.max(xPonto, tw / 2 + 4), Math.max(tw / 2 + 4, wrapRect.width - tw / 2 - 4));
        const topo = Math.max(th + 6, yPonto - 10);
        tooltip.style.left = esquerda + 'px';
        tooltip.style.top = topo + 'px';
        wrap.querySelectorAll('.perf-chart-dot.is-hovered').forEach(d => d.classList.remove('is-hovered'));
        const ponto = wrap.querySelector(`.perf-chart-dot[data-index="${i}"]`);
        if (ponto) ponto.classList.add('is-hovered');
    };

    wrap.querySelectorAll('.perf-chart-hit').forEach(rect => {
        rect.addEventListener('pointerenter', () => mostrarTooltip(rect));
        rect.addEventListener('click', evento => {
            evento.stopPropagation();
            mostrarTooltip(rect);
        });
    });
    wrap.onpointerleave = ocultarTooltip;
    wrap.onpointercancel = ocultarTooltip;
}

let _respPerfResizeTimer = null;
window.addEventListener('resize', () => {
    const wrap = document.getElementById('desempenho-grafico');
    if (!wrap) return;
    clearTimeout(_respPerfResizeTimer);
    _respPerfResizeTimer = setTimeout(() => {
        if (Math.abs(wrap.clientWidth - _respPerfLarguraAnterior) > 8) renderizarGraficoDesempenho();
    }, 150);
});

function renderizarResumoDesempenho() {
    const ids = Object.keys(progressoUsuario || {});
    const correct = ids.filter(id => progressoUsuario[id] && progressoUsuario[id].acertou).length;
    const wrong = ids.length - correct;
    const rate = ids.length ? Math.round((correct / ids.length) * 100) : 0;
    [['module-stat-total', ids.length], ['module-stat-acertos', correct], ['module-stat-erros', wrong], ['module-stat-taxa', rate + '%']].forEach(([id, valor]) => {
        const el = document.getElementById(id);
        if (el) el.textContent = valor;
    });
    const h = document.getElementById('desempenho-historico');
    if (!h) return;
    if (!tentativasUsuario.length) {
        h.innerHTML = '<div class="empty-inline">Respostas novas serão registradas aqui; o progresso já existente segue contabilizado acima.</div>';
        return;
    }
    h.innerHTML = tentativasUsuario.slice(0, 30).map(t => {
        const data = t.timestamp ? new Date(t.timestamp).toLocaleString('pt-BR') : 'Data não disponível';
        return '<div class="activity-item"><span class="activity-dot ' + (t.acertou ? 'is-good' : 'is-error') + '"></span><div><strong>Questão ' + textoSeguro(t.id) + '</strong><p>' + (t.acertou ? 'Resposta correta' : 'Resposta incorreta') + ' · ' + textoSeguro(data) + '</p></div></div>';
    }).join('');
}

const RESP_RANK_DEMONSTRACAO = [
    { id: 'demo-lia', nome: 'Lia M.', questoes: 930, taxa: 84, iniciais: 'LM', cor: '#5c93cf', claro: '#d6e7fa', demo: true },
    { id: 'demo-rafael', nome: 'Rafael C.', questoes: 280, taxa: 89, iniciais: 'RC', cor: '#bb8068', claro: '#f5dfd5', demo: true },
    { id: 'demo-nina', nome: 'Nina A.', questoes: 76, taxa: 96, iniciais: 'NA', cor: '#9875bd', claro: '#e8def3', demo: true },
    { id: 'demo-caio', nome: 'Caio R.', questoes: 1240, taxa: 76, iniciais: 'CR', cor: '#569a89', claro: '#d5eee5', demo: true },
    { id: 'demo-bia', nome: 'Bia S.', questoes: 430, taxa: 67, iniciais: 'BS', cor: '#d18c46', claro: '#f8e7ce', demo: true },
    { id: 'demo-theo', nome: 'Theo F.', questoes: 1780, taxa: 82, iniciais: 'TF', cor: '#7383bd', claro: '#e0e5f8', demo: true }
];
const RESP_RANK_CORES = [
    ['#367bc6', '#dcecff'], ['#579b88', '#d9eee7'], ['#a17abd', '#eee4f6'],
    ['#c47e62', '#f5e2d9'], ['#6986bc', '#e0e8f7'], ['#b78a3d', '#f6ecd5'],
    ['#4f9ba8', '#dcf1f2'], ['#bd6c89', '#f7e1e9']
];
const RESP_RANK_NOS = new Map();
let respRankFrame = 0;
let respRankLastFrame = 0;
let respRankPollTimer = null;
let respRankResizeObserver = null;
let respRankLive = [];
let respRankSignature = '';
let respRankTotalReal = 0;
let respRankRequestAtivo = false;
let respRankZoom = 1;
let respRankPanX = 0;
let respRankPanY = 0;
let respRankDrag = null;

function respRankTamanhoBolha(questoes, taxa, quantidade) {
    const acerto = Math.max(0, Math.min(100, Number(taxa) || 0)) / 100;
    const volume = Math.sqrt(Math.max(0, Number(questoes) || 0));
    // Tamanho expressivo: baixo volume = bola bem pequena; alto volume e boa taxa = bola maior.
    const base = 12 + volume * (5 + acerto * 4);
    return Math.round(Math.max(12, Math.min(100, base)));
}

function respRankNomeIniciais(nome) {
    return String(nome || 'U').trim().split(/\s+/).slice(0, 2).map(parte => parte.charAt(0)).join('').toLocaleUpperCase('pt-BR') || 'U';
}

function respRankCor(id) {
    let hash = 0;
    for (const caractere of String(id || '')) hash = (hash * 31 + caractere.charCodeAt(0)) | 0;
    return RESP_RANK_CORES[Math.abs(hash) % RESP_RANK_CORES.length];
}

function respRankHashAvatar(avatar) {
    const texto = String(avatar || '');
    let hash = 2166136261;
    for (let i = 0; i < texto.length; i += 1) hash = Math.imul(hash ^ texto.charCodeAt(i), 16777619);
    return texto.length + ':' + (hash >>> 0);
}

function respRankDefinirStatus(texto, erro) {
    const status = document.getElementById('rank-live-status');
    if (!status) return;
    status.textContent = texto;
    status.classList.toggle('is-error', Boolean(erro));
}

function respRankLimitarPan() {
    const board = document.getElementById('rank-network-board');
    if (!board) return;
    const largura = board.clientWidth || 700;
    const altura = board.clientHeight || 360;
    const limiteX = Math.max(42, (respRankZoom - 1) * largura / 2 + 42);
    const limiteY = Math.max(42, (respRankZoom - 1) * altura / 2 + 42);
    respRankPanX = Math.max(-limiteX, Math.min(limiteX, respRankPanX));
    respRankPanY = Math.max(-limiteY, Math.min(limiteY, respRankPanY));
}

function respRankAplicarViewport() {
    const stage = document.getElementById('rank-network-stage');
    if (!stage) return;
    respRankLimitarPan();
    stage.style.transform = 'translate3d(' + respRankPanX.toFixed(1) + 'px,' + respRankPanY.toFixed(1) + 'px,0) scale(' + respRankZoom.toFixed(2) + ')';
}

function respRankAtualizarControleTelaCheia() {
    const botao = document.querySelector('[data-rank-map-action="fullscreen"]');
    const board = document.getElementById('rank-network-board');
    if (!botao || !board) return;
    const ativa = document.fullscreenElement === board || board.classList.contains('is-fullscreen');
    botao.setAttribute('aria-label', ativa ? 'Sair da tela cheia' : 'Abrir mapa em tela cheia');
    botao.setAttribute('aria-pressed', String(ativa));
    botao.title = ativa ? 'Sair da tela cheia' : 'Tela cheia';
    botao.classList.toggle('is-active', ativa);
}

async function respRankAlternarTelaCheia() {
    const board = document.getElementById('rank-network-board');
    if (!board) return;
    if (document.fullscreenElement === board) {
        try { await document.exitFullscreen(); } catch (e) {}
        return;
    }
    if (board.classList.contains('is-fullscreen')) {
        board.classList.remove('is-fullscreen');
        document.body.classList.remove('rank-map-fullscreen-open');
        respRankAtualizarControleTelaCheia();
        return;
    }
    if (typeof board.requestFullscreen === 'function') {
        try {
            await board.requestFullscreen();
            return;
        } catch (e) {}
    }
    board.classList.add('is-fullscreen');
    document.body.classList.add('rank-map-fullscreen-open');
    respRankAtualizarControleTelaCheia();
}

function respRankPosicaoInicial(id, indice, largura, altura, raio) {
    let hash = 0;
    for (const caractere of String(id)) hash = ((hash << 5) - hash + caractere.charCodeAt(0)) | 0;
    const angulo = indice * 2.399963 + (Math.abs(hash) % 100) / 100;
    const anel = 0.28 + 0.64 * Math.sqrt((indice + 0.5) / Math.max(1, 18));
    const alcanceX = Math.max(0, largura / 2 - raio - 12);
    const alcanceY = Math.max(0, altura / 2 - raio - 34);
    return {
        x: largura / 2 + Math.cos(angulo) * alcanceX * anel,
        y: altura / 2 + Math.sin(angulo) * alcanceY * anel,
        vx: Math.sin(angulo * 2) * 0.18,
        vy: Math.cos(angulo * 3) * 0.18,
        raio: raio,
        tamanho: raio * 2,
        fase: (Math.abs(hash) % 500) / 80
    };
}

function respRankCriarNo(participante, indice, quantidade) {
    const cor = participante.demo ? [participante.cor, participante.claro] : respRankCor(participante.id);
    const tamanho = respRankTamanhoBolha(participante.questoes, participante.taxa, quantidade);
    const nome = textoSeguro(participante.nome || 'Estudante');
    const detalhe = respFormatoNumero(participante.questoes) + (participante.questoes === 1 ? ' questão' : ' questões');
    const avatarSeguro = respNormalizarAvatar(participante.avatar);
    const conteudoAvatar = avatarSeguro
        ? '<img src="' + textoSeguro(avatarSeguro) + '" alt="" loading="lazy" decoding="async">'
        : '<span class="rank-bubble-initial" aria-hidden="true">' + textoSeguro(respRankNomeIniciais(participante.nome)) + '</span>';
    const no = document.createElement('article');
    no.className = 'rank-network-node' + (participante.atual ? ' is-current' : '') + (participante.demo ? ' is-demo' : '');
    no.dataset.rankId = String(participante.id);
    no.style.setProperty('--rank-bubble-size', tamanho + 'px');
    no.style.setProperty('--rank-bubble-color', cor[0]);
    no.style.setProperty('--rank-bubble-light', cor[1]);
    no.setAttribute('aria-label', (participante.nome || 'Estudante') + ': ' + participante.taxa + '% de acerto em ' + detalhe + (participante.demo ? ', perfil fictício de demonstração' : participante.atual ? ', sua conta' : ', participante do rank'));
    no.innerHTML = '<div class="rank-bubble" title="' + nome + ' · ' + participante.taxa + '% · ' + textoSeguro(detalhe) + '">' + conteudoAvatar + '<span class="rank-bubble-rate">' + participante.taxa + '%</span></div>' +
        '<span class="rank-node-name">' + nome + (participante.atual ? ' · você' : '') + '</span>' +
        '<span class="rank-node-count">' + textoSeguro(detalhe) + '</span>';
    const board = document.getElementById('rank-network-board');
    const posicao = respRankPosicaoInicial(participante.id, indice, board.clientWidth || 700, board.clientHeight || 300, tamanho / 2);
    return { id: String(participante.id), el: no, x: posicao.x, y: posicao.y, vx: posicao.vx, vy: posicao.vy, raio: posicao.raio, fase: posicao.fase };
}

function respRankAtualizarMapa(participantes) {
    const board = document.getElementById('rank-network-board');
    const stage = document.getElementById('rank-network-stage');
    if (!board || !stage) return;
    const largura = board.clientWidth || 700;
    const altura = board.clientHeight || 300;
    const ativos = new Set(participantes.map(participante => String(participante.id)));
    for (const [id, no] of RESP_RANK_NOS) {
        if (!ativos.has(id)) {
            no.el.remove();
            RESP_RANK_NOS.delete(id);
        }
    }
    participantes.forEach((participante, indice) => {
        const id = String(participante.id);
        const tamanho = respRankTamanhoBolha(participante.questoes, participante.taxa, participantes.length);
        let no = RESP_RANK_NOS.get(id);
        if (!no) {
            no = respRankCriarNo(participante, indice, participantes.length);
            RESP_RANK_NOS.set(id, no);
            stage.appendChild(no.el);
        } else {
            const novo = respRankCriarNo(participante, indice, participantes.length);
            no.el.replaceWith(novo.el);
            no.el = novo.el;
            no.raio = novo.raio;
        }
        no.raio = tamanho / 2;
        no.el.style.setProperty('--rank-bubble-size', tamanho + 'px');
        const limiteX = Math.max(64, largura - 64);
        no.x = Math.max(Math.min(64, largura / 2), Math.min(limiteX, no.x));
        no.y = Math.max(no.raio + 8, Math.min(altura - no.raio - 44, no.y));
    });
    if (!respRankFrame) respRankFrame = requestAnimationFrame(respRankAnimarMapa);
}

function respRankAnimarMapa(agora) {
    respRankFrame = 0;
    const board = document.getElementById('rank-network-board');
    if (!board || board.hidden || !rankingParticiparUsuario || document.hidden || !RESP_RANK_NOS.size) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        for (const no of RESP_RANK_NOS.values()) no.el.style.transform = 'translate3d(' + no.x + 'px,' + no.y + 'px,0) translate(-50%,calc(-50% - 16px))';
        return;
    }
    const largura = board.clientWidth || 700;
    const altura = board.clientHeight || 300;
    const dt = respRankLastFrame ? Math.min(2, Math.max(0.55, (agora - respRankLastFrame) / 16.67)) : 1;
    respRankLastFrame = agora;
    const nos = Array.from(RESP_RANK_NOS.values());
    for (let i = 0; i < nos.length; i += 1) {
        const a = nos[i];
        let ax = Math.sin(agora / 1250 + a.fase) * 0.0025;
        let ay = Math.cos(agora / 1510 + a.fase * 1.4) * 0.0025;
        for (let j = i + 1; j < nos.length; j += 1) {
            const b = nos[j];
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let distancia = Math.sqrt(dx * dx + dy * dy) || 0.01;
            const ux = dx / distancia;
            const uy = dy / distancia;
            const distanciaMinima = a.raio + b.raio + 24;
            if (distancia < distanciaMinima) {
                const sobreposicao = distanciaMinima - distancia;
                // Correção espacial firme: as bordas não chegam a se tocar.
                const correcao = sobreposicao * 0.62;
                a.x -= ux * correcao;
                a.y -= uy * correcao;
                b.x += ux * correcao;
                b.y += uy * correcao;
                const empurrao = sobreposicao * 0.026;
                ax -= ux * empurrao;
                ay -= uy * empurrao;
                b.vx += ux * empurrao;
                b.vy += uy * empurrao;
            } else {
                const pesoA = Math.max(0.45, a.raio / 42);
                const pesoB = Math.max(0.45, b.raio / 42);
                const atracao = Math.min(0.006, (distancia - distanciaMinima) * 0.000004 * pesoA * pesoB);
                ax += ux * atracao;
                ay += uy * atracao;
                b.vx -= ux * atracao * 0.72;
                b.vy -= uy * atracao * 0.72;
            }
        }
        a.vx = (a.vx + ax * dt) * 0.987;
        a.vy = (a.vy + ay * dt) * 0.987;
        const velocidade = Math.sqrt(a.vx * a.vx + a.vy * a.vy);
        if (velocidade > 0.85) { a.vx = a.vx / velocidade * 0.85; a.vy = a.vy / velocidade * 0.85; }
        a.x += a.vx * dt;
        a.y += a.vy * dt;
        const minX = Math.min(64, largura / 2);
        const maxX = Math.max(minX, largura - minX);
        const minY = a.raio + 8;
        const maxY = Math.max(minY, altura - a.raio - 44);
        if (a.x < minX || a.x > maxX) { a.x = Math.max(minX, Math.min(maxX, a.x)); a.vx *= -0.55; }
        if (a.y < minY || a.y > maxY) { a.y = Math.max(minY, Math.min(maxY, a.y)); a.vy *= -0.55; }
        a.el.style.transform = 'translate3d(' + a.x.toFixed(2) + 'px,' + a.y.toFixed(2) + 'px,0) translate(-50%,calc(-50% - 16px))';
    }
    respRankFrame = requestAnimationFrame(respRankAnimarMapa);
}

function respRankParticipantesLocais() {
    const participantes = respRankLive.map((p, indice) => {
        const cores = respRankCor(p.id);
        return {
            id: p.id,
            nome: p.nome,
            questoes: p.questoes,
            taxa: p.taxa,
            avatar: p.avatar,
            atual: p.id === currentUser,
            cor: cores[0],
            claro: cores[1]
        };
    });
    if (rankingParticiparUsuario && currentUser !== 'visitante' && !participantes.some(p => p.id === currentUser)) {
        const registros = Object.values(progressoUsuario || {});
        const total = registros.length;
        const acertos = registros.filter(registro => registro && registro.acertou).length;
        participantes.unshift({ id: currentUser, nome: currentUser, questoes: total, taxa: total ? Math.round(acertos / total * 100) : 0, avatar: avatarUsuario, atual: true });
    }
    return participantes.concat(RESP_RANK_DEMONSTRACAO);
}

function renderizarRankDesempenho() {
    const toggle = document.getElementById('rank-participation-toggle');
    const wrap = document.getElementById('rank-network-wrap');
    const board = document.getElementById('rank-network-board');
    if (!toggle || !wrap || !board) return;
    toggle.checked = Boolean(rankingParticiparUsuario);
    const label = document.getElementById('rank-participation-label');
    if (label) label.textContent = rankingParticiparUsuario ? 'Participando' : 'Desativado';
    wrap.hidden = !rankingParticiparUsuario;
    if (!rankingParticiparUsuario) {
        if (respRankFrame) cancelAnimationFrame(respRankFrame);
        respRankFrame = 0;
        respRankLastFrame = 0;
        respRankSignature = '';
        RESP_RANK_NOS.clear();
        const stage = document.getElementById('rank-network-stage');
        if (stage) stage.replaceChildren();
        return;
    }
    const participantes = respRankParticipantesLocais();
    const assinatura = participantes.map(p => [p.id, p.questoes, p.taxa, respRankHashAvatar(p.avatar), p.atual ? 1 : 0].join(':')).join('|');
    if (assinatura !== respRankSignature) {
        respRankSignature = assinatura;
        respRankAtualizarMapa(participantes);
    }
}

async function respRankAtualizarParticipantes() {
    if (respRankRequestAtivo || !rankingParticiparUsuario || document.hidden) return;
    respRankRequestAtivo = true;
    try {
        const response = await fetch('/api/ranking', { cache: 'no-store' });
        if (!response.ok) throw new Error('rank indisponível');
        const data = await response.json();
        const lista = Array.isArray(data.participantes) ? data.participantes : [];
        respRankTotalReal = Math.max(lista.length, Number(data.total) || 0);
        respRankLive = lista.filter(p => p && typeof p.id === 'string').map(p => ({
            id: p.id,
            nome: String(p.nome || 'Estudante').slice(0, 80),
            questoes: Math.max(0, Number(p.questoes) || 0),
            taxa: Math.max(0, Math.min(100, Number(p.taxa) || 0)),
            avatar: respNormalizarAvatar(p.avatar)
        }));
        const statusTexto = respRankTotalReal === 1 ? '1 participante real · atualiza sozinho' : respFormatoNumero(respRankTotalReal) + ' participantes reais · atualiza sozinho';
        respRankDefinirStatus(statusTexto, false);
        renderizarRankDesempenho();
    } catch (erro) {
        respRankDefinirStatus('Sem atualização · tentando novamente', true);
    } finally {
        respRankRequestAtivo = false;
    }
}

function inicializarControlesMapaRank() {
    const board = document.getElementById('rank-network-board');
    const stage = document.getElementById('rank-network-stage');
    if (!board || !stage || board.dataset.controlsBound === 'true') return;
    board.dataset.controlsBound = 'true';
    board.addEventListener('pointerdown', evento => {
        if (evento.button !== 0 || evento.target.closest('.rank-map-controls')) return;
        respRankDrag = { pointerId: evento.pointerId, x: evento.clientX, y: evento.clientY, panX: respRankPanX, panY: respRankPanY };
        board.classList.add('is-panning');
        try { board.setPointerCapture(evento.pointerId); } catch (e) {}
        evento.preventDefault();
    });
    board.addEventListener('pointermove', evento => {
        if (!respRankDrag || respRankDrag.pointerId !== evento.pointerId) return;
        respRankPanX = respRankDrag.panX + evento.clientX - respRankDrag.x;
        respRankPanY = respRankDrag.panY + evento.clientY - respRankDrag.y;
        respRankAplicarViewport();
        evento.preventDefault();
    });
    const encerrarArrasto = evento => {
        if (!respRankDrag || (evento && respRankDrag.pointerId !== evento.pointerId)) return;
        respRankDrag = null;
        board.classList.remove('is-panning');
    };
    board.addEventListener('pointerup', encerrarArrasto);
    board.addEventListener('pointercancel', encerrarArrasto);
    board.addEventListener('lostpointercapture', encerrarArrasto);

    // Toque com dois dedos: pan com um dedo, pinch-to-zoom com dois.
    let respRankTouch = null;
    const respRankDistanciaToque = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
    const respRankPontoMedioToque = (t1, t2) => ({ x: (t1.clientX + t2.clientX) / 2, y: (t1.clientY + t2.clientY) / 2 });

    board.addEventListener('touchstart', evento => {
        evento.preventDefault();
        const toques = Array.from(evento.changedTouches);
        respRankTouch = respRankTouch || {};
        toques.forEach(t => { respRankTouch[t.identifier] = { x: t.clientX, y: t.clientY }; });
        const ids = Object.keys(respRankTouch);
        if (ids.length === 2) {
            const a = respRankTouch[ids[0]];
            const b = respRankTouch[ids[1]];
            respRankPinch = {
                distanciaInicial: respRankDistanciaToque(a, b),
                pontoMedioInicial: respRankPontoMedioToque(a, b),
                zoomInicial: respRankZoom,
                panXInicial: respRankPanX,
                panYInicial: respRankPanY,
            };
        }
    }, { passive: false });

    board.addEventListener('touchmove', evento => {
        evento.preventDefault();
        if (!respRankTouch) return;
        const toques = Array.from(evento.changedTouches);
        toques.forEach(t => { if (respRankTouch[t.identifier] !== undefined) respRankTouch[t.identifier] = { x: t.clientX, y: t.clientY }; });
        const ids = Object.keys(respRankTouch);
        const pontos = ids.map(i => respRankTouch[i]);

        if (pontos.length === 2 && respRankPinch) {
            const a = pontos[0];
            const b = pontos[1];
            const distanciaAtual = respRankDistanciaToque(a, b);
            const escala = distanciaAtual / Math.max(respRankPinch.distanciaInicial, 0.01);
            const novoZoom = Math.max(0.5, Math.min(2.4, respRankPinch.zoomInicial * escala));
            const meioAtual = respRankPontoMedioToque(a, b);
            const deslocamento = { x: meioAtual.x - respRankPinch.pontoMedioInicial.x, y: meioAtual.y - respRankPinch.pontoMedioInicial.y };
            // Ajusta o pan para que o zoom ocorra em torno do ponto médio dos dedos.
            respRankPanX = respRankPinch.panXInicial + deslocamento.x - (novoZoom - respRankPinch.zoomInicial) * (meioAtual.x - respRankPinch.panXInicial) / respRankPinch.zoomInicial;
            respRankPanY = respRankPinch.panYInicial + deslocamento.y - (novoZoom - respRankPinch.zoomInicial) * (meioAtual.y - respRankPinch.panYInicial) / respRankPinch.zoomInicial;
            respRankZoom = novoZoom;
            respRankAplicarViewport();
        } else if (pontos.length === 1 && !respRankPinch) {
            const p = pontos[0];
            if (!respRankDrag || respRankDrag.touchId !== p.identifier) {
                respRankDrag = { touchId: p.identifier, x: p.x, y: p.y, panX: respRankPanX, panY: respRankPanY };
                board.classList.add('is-panning');
            } else {
                respRankPanX = respRankDrag.panX + p.x - respRankDrag.x;
                respRankPanY = respRankDrag.panY + p.y - respRankDrag.y;
                respRankAplicarViewport();
            }
        }
    }, { passive: false });

    board.addEventListener('touchend', evento => {
        if (!respRankTouch) return;
        Array.from(evento.changedTouches).forEach(t => { delete respRankTouch[t.identifier]; });
        const ids = Object.keys(respRankTouch);
        if (ids.length === 0) {
            respRankTouch = null;
            respRankPinch = null;
            respRankDrag = null;
            board.classList.remove('is-panning');
        } else if (ids.length === 1) {
            respRankPinch = null;
            const t = respRankTouch[ids[0]];
            respRankDrag = { touchId: ids[0], x: t.x, y: t.y, panX: respRankPanX, panY: respRankPanY };
            board.classList.add('is-panning');
        }
    });

    board.querySelectorAll('[data-rank-map-action]').forEach(botao => {
        botao.addEventListener('click', () => {
            const acao = botao.dataset.rankMapAction;
            if (acao === 'zoom-in') respRankZoom = Math.min(2.4, Math.round((respRankZoom + 0.2) * 100) / 100);
            if (acao === 'zoom-out') respRankZoom = Math.max(0.7, Math.round((respRankZoom - 0.2) * 100) / 100);
            if (acao === 'fullscreen') {
                respRankAlternarTelaCheia();
                return;
            }
            respRankAplicarViewport();
        });
    });
    document.addEventListener('fullscreenchange', respRankAtualizarControleTelaCheia);
    document.addEventListener('keydown', evento => {
        if (evento.key === 'Escape' && board.classList.contains('is-fullscreen')) {
            board.classList.remove('is-fullscreen');
            document.body.classList.remove('rank-map-fullscreen-open');
            respRankAtualizarControleTelaCheia();
        }
    });
    window.addEventListener('resize', respRankAplicarViewport);
    respRankAplicarViewport();
}

function inicializarRankDesempenho() {
    const toggle = document.getElementById('rank-participation-toggle');
    if (!toggle || toggle.dataset.rankBound === 'true') return;
    toggle.dataset.rankBound = 'true';
    inicializarControlesMapaRank();
    toggle.addEventListener('change', async () => {
        rankingParticiparUsuario = toggle.checked;
        renderizarRankDesempenho();
        const status = document.getElementById('rank-save-status');
        if (status) {
            status.className = 'rank-save-status';
            status.textContent = 'Salvando preferência…';
        }
        const salvo = await syncDB('rankingParticipar', rankingParticiparUsuario);
        if (status) {
            status.textContent = salvo ? 'Preferência salva. Seu mapa está compartilhado com participantes.' : 'Não foi possível sincronizar; sua opção fica neste dispositivo até tentar novamente.';
            status.classList.toggle('is-success', salvo);
            status.classList.toggle('is-error', !salvo);
        }
        if (rankingParticiparUsuario && salvo) await respRankAtualizarParticipantes();
    });
    if (respRankPollTimer) clearInterval(respRankPollTimer);
    respRankPollTimer = setInterval(respRankAtualizarParticipantes, 30000);
    window.addEventListener('focus', respRankAtualizarParticipantes);
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) respRankAtualizarParticipantes();
    });
    if (typeof ResizeObserver === 'function') {
        const board = document.getElementById('rank-network-board');
        if (board) {
            respRankResizeObserver = new ResizeObserver(() => {
                if (!board.clientWidth || !board.clientHeight) return;
                const limiteX = Math.max(64, board.clientWidth - 64);
                for (const no of RESP_RANK_NOS.values()) {
                    no.x = Math.max(Math.min(64, board.clientWidth / 2), Math.min(limiteX, no.x));
                    no.y = Math.max(no.raio + 8, Math.min(board.clientHeight - no.raio - 44, no.y));
                }
            });
            respRankResizeObserver.observe(board);
        }
    }
    renderizarRankDesempenho();
    if (rankingParticiparUsuario) {
        respRankAtualizarParticipantes();
        // Regrava o opt-in no backend para atualizar o índice e migrar contas
        // que já participavam antes do mapa público passar a existir.
        syncDB('rankingParticipar', true).then(salvo => {
            if (salvo) respRankAtualizarParticipantes();
        });
    }
}

document.addEventListener('click', evento => {
    const acao = evento.target.closest('[data-question-action]');
    if (acao) {
        const id = acao.dataset.questionId;
        if (acao.dataset.questionAction === 'favorite') alternarFavoritoQuestao(id);
        if (acao.dataset.questionAction === 'history') mostrarHistoricoQuestao(id);
    }
    if (!evento.target.closest('.resp-row-actions')) document.querySelectorAll('.resp-row-menu').forEach(menu => menu.classList.add('hidden'));
});
document.addEventListener('keydown', evento => {
    if (evento.key === 'Escape') {
        fecharModalHistoricoQuestao();
        ['modal-lista', 'modal-simulado', 'modal-pasta', 'modal-caderno'].forEach(id => document.getElementById(id)?.classList.add('hidden'));
        document.body.classList.remove('overflow-hidden');
        document.querySelectorAll('.resp-row-menu').forEach(menu => menu.classList.add('hidden'));
    }
});

let respAssuntoFracoDashboardToken = 0;
async function renderizarAssuntoFracoDashboard() {
    const texto = document.getElementById('dashboard-weak-topic-text');
    if (!texto) return;
    const token = ++respAssuntoFracoDashboardToken;
    const progresso = typeof progressoUsuario !== 'undefined' && progressoUsuario && typeof progressoUsuario === 'object'
        ? progressoUsuario : {};
    const ids = Object.entries(progresso)
        .filter(([, estado]) => estado && Number(estado.timestamp) > 0 && estado.escolhida && estado.escolhida !== '-')
        .map(([id]) => String(id));
    if (!ids.length) {
        texto.textContent = 'Ainda não há questões respondidas para analisar.';
        return;
    }

    const cache = window.respQuestionCache = window.respQuestionCache || {};
    const faltantes = ids.filter(id => !cache[id]);
    try {
        for (let inicio = 0; inicio < faltantes.length; inicio += 4000) {
            const resposta = await fetch('/api/questoes/por-ids', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: faltantes.slice(inicio, inicio + 4000) })
            });
            if (!resposta.ok) throw new Error('Falha ao carregar assuntos');
            const dados = await resposta.json();
            (Array.isArray(dados.questoes) ? dados.questoes : []).forEach(questao => {
                if (questao && questao.id != null) cache[String(questao.id)] = questao;
            });
        }
    } catch (_) {
        if (token === respAssuntoFracoDashboardToken) texto.textContent = 'Não foi possível analisar os assuntos agora.';
        return;
    }
    if (token !== respAssuntoFracoDashboardToken) return;

    const assuntos = new Map();
    ids.forEach(id => {
        const estado = progresso[id];
        const questao = cache[id];
        if (!questao) return;
        const temas = Array.isArray(questao.temas_dinamicos) ? questao.temas_dinamicos : [];
        const assunto = String(questao.assunto || temas[1] || '').trim();
        if (!assunto) return;
        const registro = assuntos.get(assunto) || { total: 0, erros: 0 };
        registro.total++;
        if (!estado.acertou) registro.erros++;
        assuntos.set(assunto, registro);
    });

    const ranking = Array.from(assuntos, ([assunto, dados]) => ({ assunto, ...dados }))
        .filter(item => item.erros > 0)
        .sort((a, b) => (b.erros / b.total) - (a.erros / a.total) || b.erros - a.erros || b.total - a.total);
    if (!ranking.length) {
        texto.textContent = assuntos.size ? 'Até agora, sem erros registrados por assunto.' : 'Não há assuntos cadastrados nas questões respondidas.';
        return;
    }
    const pior = ranking[0];
    texto.textContent = pior.assunto;
}

let respUltimoSubtemaDashboard = '';
let respUltimoTemaDashboard = '';
let respUltimoSubtemaQuestaoId = '';
let respSugestaoRevisaoToken = 0;

async function renderizarSugestaoRevisaoDashboard() {
    const subtemaEl = document.getElementById('agenda-sugestao-subtema');
    const temaEl = document.getElementById('agenda-sugestao-tema');
    const texto = document.getElementById('agenda-sugestao-texto');
    const botao = document.getElementById('agenda-sugestao-botao');
    if (!subtemaEl || !temaEl || !texto || !botao) return;
    const token = ++respSugestaoRevisaoToken;
    const tentativas = Array.isArray(tentativasUsuario) ? tentativasUsuario : [];
    const ultima = tentativas.reduce((maisRecente, item) => {
        const ts = Number(item && item.timestamp) || 0;
        return ts > (Number(maisRecente && maisRecente.timestamp) || 0) ? item : maisRecente;
    }, null);
    if (!ultima || ultima.id == null) {
        respUltimoSubtemaDashboard = '';
        respUltimoTemaDashboard = '';
        respUltimoSubtemaQuestaoId = '';
        subtemaEl.textContent = 'Nenhum subtema recente';
        temaEl.textContent = '—';
        texto.textContent = 'Responda uma questão para receber uma sugestão de revisão.';
        botao.disabled = true;
        return;
    }
    const id = String(ultima.id);
    let questao = (window.respQuestionCache || {})[id];
    if (!questao) {
        subtemaEl.textContent = 'Carregando subtema…';
        temaEl.textContent = '—';
        botao.disabled = true;
        try {
            const resposta = await fetch(`/api/questoes/${encodeURIComponent(id)}`);
            if (!resposta.ok) throw new Error('Questão indisponível');
            questao = await resposta.json();
            window.respQuestionCache = window.respQuestionCache || {};
            window.respQuestionCache[id] = questao;
        } catch (_) {
            if (token === respSugestaoRevisaoToken) {
                subtemaEl.textContent = 'Subtema indisponível';
                temaEl.textContent = '—';
                texto.textContent = 'Não foi possível carregar os dados da última questão.';
            }
            return;
        }
    }
    if (token !== respSugestaoRevisaoToken) return;
    const temas = Array.isArray(questao.temas_dinamicos) ? questao.temas_dinamicos : [];
    const subtema = String(questao.subassunto || temas[2] || '').trim();
    const tema = String(questao.assunto || temas[1] || '').trim();
    respUltimoSubtemaDashboard = subtema;
    respUltimoTemaDashboard = tema;
    respUltimoSubtemaQuestaoId = id;
    subtemaEl.textContent = subtema || 'Subtema não cadastrado';
    temaEl.textContent = tema || 'Tema não cadastrado';
    if (!subtema) {
        texto.textContent = 'A última questão não tem um subtema cadastrado para revisão.';
        botao.disabled = true;
        return;
    }
    texto.textContent = 'Quer agendar a revisão para daqui a sete dias?';
    botao.disabled = false;
}

async function agendarRevisaoDashboard() {
    const botao = document.getElementById('agenda-sugestao-botao');
    const status = document.getElementById('agenda-sugestao-status');
    if (!respUltimoSubtemaDashboard || !respUltimoSubtemaQuestaoId || !botao) return;
    if (agendaUsuario.some(t => t && t.origem === 'revisao-dashboard' && String(t.questaoId) === respUltimoSubtemaQuestaoId && !t.concluida)) {
        if (status) status.textContent = 'Essa revisão já está agendada.';
        return;
    }
    const data = new Date();
    data.setDate(data.getDate() + 7);
    const iso = `${data.getFullYear()}-${String(data.getMonth() + 1).padStart(2, '0')}-${String(data.getDate()).padStart(2, '0')}`;
    const titulo = `Revisar ${respUltimoSubtemaDashboard} — ${respUltimoTemaDashboard || 'tema não informado'}`;
    definirCarregandoBotao(botao, true, 'Agendando…');
    agendaUsuario.push({ id: Date.now().toString(), titulo, data: iso, concluida: false, criadaEm: Date.now(), origem: 'revisao-dashboard', questaoId: respUltimoSubtemaQuestaoId });
    await syncDB('agenda', agendaUsuario);
    if (status) status.textContent = 'Revisão agendada para daqui a sete dias.';
    definirCarregandoBotao(botao, false, 'Agendado');
    botao.disabled = true;
    mostrarToast('Revisão agendada para daqui a sete dias.', { titulo: 'Revisão espaçada' });
}

function renderizarAgendaDashboard() {
    const list = document.getElementById('agenda-list');
    if (!list) return;
    const today = new Date();
    const iso = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const date = document.getElementById('agenda-data');
    if (date && !date.value) date.value = iso;
    const label = document.getElementById('agenda-data-atual');
    if (label) label.textContent = today.toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'long' });
    if (!agendaUsuario.length) {
        list.innerHTML = '<div class="empty-inline">Nenhuma tarefa adicionada. Use o formulário acima para organizar sua revisão.</div>';
        return;
    }
    list.innerHTML = agendaUsuario.slice().sort((a, b) => String(a.data || '').localeCompare(String(b.data || ''))).map(task => {
        const id = textoSeguro(task.id);
        const concluida = task.concluida ? 'checked' : '';
        return '<div class="activity-item"><input type="checkbox" ' + concluida + ' onchange="alternarTarefaAgenda(\'' + id + '\', this.checked)" aria-label="Marcar tarefa como concluída"><div class="' + (task.concluida ? 'is-complete' : '') + '"><strong>' + textoSeguro(task.titulo) + '</strong><p>' + textoSeguro(task.data || 'Sem data') + '</p></div><button type="button" class="icon-btn" onclick="removerTarefaAgenda(\'' + id + '\')" aria-label="Remover tarefa"><img class="icon icon-sm" src="/static/icons/icon-close.svg" alt=""></button></div>';
    }).join('');
}
async function adicionarTarefaAgenda(event) {
    event.preventDefault();
    const tituloEl = document.getElementById('agenda-tarefa');
    const dataEl = document.getElementById('agenda-data');
    limparErroCampo(tituloEl);
    limparErroCampo(dataEl);
    const titulo = tituloEl ? tituloEl.value.trim() : '';
    const data = dataEl ? dataEl.value : '';
    let valido = true;
    if (!titulo) { marcarErroCampo(tituloEl, 'Descreva a tarefa de estudo.'); valido = false; }
    if (!data) { marcarErroCampo(dataEl, 'Escolha uma data.'); valido = false; }
    if (!valido) { focarPrimeiroErro(document.getElementById('agenda-form')); return; }
    const form = document.getElementById('agenda-form');
    const btn = form ? form.querySelector('button[type="submit"]') : null;
    definirCarregandoBotao(btn, true, 'Adicionando…');
    agendaUsuario.push({ id: Date.now().toString(), titulo: titulo, data: data, concluida: false, criadaEm: Date.now() });
    await syncDB('agenda', agendaUsuario);
    if (tituloEl) tituloEl.value = '';
    renderizarAgendaDashboard();
    definirCarregandoBotao(btn, false, 'Adicionar');
    mostrarToast('Tarefa adicionada ao planejamento.', { titulo: 'Agenda' });
}
function alternarTarefaAgenda(id, checked) {
    const task = agendaUsuario.find(t => String(t.id) === String(id));
    if (!task) return;
    task.concluida = Boolean(checked);
    syncDB('agenda', agendaUsuario);
    renderizarAgendaDashboard();
}
function removerTarefaAgenda(id) {
    agendaUsuario = agendaUsuario.filter(t => String(t.id) !== String(id));
    syncDB('agenda', agendaUsuario);
    renderizarAgendaDashboard();
    mostrarToast('Tarefa removida.', { titulo: 'Agenda' });
}

// Biblioteca de mídia do Google Drive: navegação e visualização sem operações de escrita.
const RESP_ACERVO_DRIVE_ID = "13tBBSrXMsu2NGW0jCSvrzIE9epV-Bw47";
const RESP_ACERVO_DRIVE_URL = "https://drive.google.com/drive/folders/" + RESP_ACERVO_DRIVE_ID;
const respDriveState = {
    stack: [{ id: RESP_ACERVO_DRIVE_ID, name: "Biblioteca" }],
    files: [],
    filter: "all",
    search: "",
    pageToken: "",
    loading: false,
    loaded: false
};
const RESP_ACERVO_CATALOGO = {
    "1Po3q5_I18Ll8uvrVp9er1OcKhj_8J---KL1aYGr8bxo": { nome: "Comece por aqui", detalhe: "Orientações para usar a biblioteca", tipo: "Guia", ordem: 0 },
    "1mWW-hvdDEMrnS-oVKYp-nEujRk0ai8pZ": { nome: "MedCof — Extensivo", detalhe: "Aulas e apostilas", tipo: "Extensivo", ordem: 10 },
    "1NLnUicdN4qYCn_kgJiIV3MTPwN2X4wvR": { nome: "MedCurso — Extensivo", detalhe: "Aulas e apostilas", tipo: "Extensivo", ordem: 20 },
    "153Wxc8y9tng1RXGG7LJJiRCWoazwe74x": { nome: "Medcel / Afya — Extensivo", detalhe: "Apostilas", tipo: "Extensivo", ordem: 30 },
    "1im6eAZkhAQCB4lkg_S44uEoW-edxl47f": { nome: "Medway — Extensivo (Bases)", detalhe: "Curso extensivo", tipo: "Extensivo", ordem: 40 },
    "1I-vkkwopAJ47G38ahuhAhYZjVzZNbpTf": { nome: "SanarFlix — Ciclo Básico", detalhe: "Curso e materiais", tipo: "Ciclo básico", ordem: 50 },
    "1_aWUqyXEqlikzESmyAjm1qdWui9EwFv6": { nome: "EMed — 2024", detalhe: "Apostilas e questões", tipo: "Apostilas + questões", ordem: 60 },
    "1CG63j8voYMjWvObR8xiInrP3UZfsDK_8": { nome: "EMed — 2025", detalhe: "Apostilas", tipo: "Apostilas", ordem: 70 },
    "1oYrT9v9mjoYf4C4Dc7FsQmdI7eAL8_Ul": { nome: "Estratégia — Revalida 2024", detalhe: "Curso preparatório", tipo: "Revalida", ordem: 80 },
    "1bzGcfSTr0TPTZoBZV4D6B5E-FyyB3l1w": { nome: "Estratégia — Prova Prática Online", detalhe: "Treino prático", tipo: "Prova prática", ordem: 90 },
    "1MxMo0GzWSW5qVTLdsbQ6tNxYL4uj49GR": { nome: "ACLS e PALS", detalhe: "Curso de suporte avançado", tipo: "Especialidade", ordem: 100 },
    "1j14Zfpj4Cac-7yP7Jvf8UfmHrph3yZkd": { nome: "MedCof — R+ Clínica Médica", detalhe: "Preparação para residência", tipo: "R+", ordem: 110 },
    "1YxANRq1V72aVgHD4nx_0fkNgmRXR_fGz": { nome: "MedCurso — R+ Clínica Médica", detalhe: "Preparação para residência", tipo: "R+", ordem: 120 },
    "1ICj9v3aJ3OO-peSz4HKoBj5MsqfU9Tx6": { nome: "Medway — Radiologia", detalhe: "Curso de especialidade", tipo: "Especialidade", ordem: 130 },
    "1c67p40CerPv00nrUbhsqATIrZAKQ9Ez2": { nome: "Medway — ATB 2026", detalhe: "Antibioticoterapia", tipo: "Especialidade", ordem: 140 },
    "1BiMSBL65psBFHcjIVQQRcu8kdGHsWt18": { nome: "Medway — Pszerado", detalhe: "Material do curso", tipo: "Curso", ordem: 150 },
    "1wZxNN4kPyJuW8QJyY_MRVgaP2YUpcfcA": { nome: "MedReview — Questões", detalhe: "Banco de questões", tipo: "Questões", ordem: 160 },
    "1x5VkNxby21xxwsfs6waUSJUMJf2N5MKZ": { nome: "TADE Clinicagem", detalhe: "Apostilas e materiais", tipo: "Apostilas", ordem: 170 },
    "14HOe8cqsB3nd0TLXI4NRAiJcy93KxfCC": { nome: "MedCurso — PDFs do Extensivo", detalhe: "Apostilas em PDF", tipo: "PDFs", ordem: 180 },
    "1NeVlhn8JcFkpT9WLYelKidOXKchauPJ_": { nome: "Casal MedResumos", detalhe: "Resumos de estudo", tipo: "Resumos", ordem: 190 },
    "1bISK9hw0L5WSUQe8CwagHqeoMjew-WaK": { nome: "Plantãozinho — Resumos", detalhe: "Revisão rápida", tipo: "Resumos", ordem: 200 },
    "1QZF4EBCRXlIX1cvmFAx-B7YkkNnqglKT": { nome: "Residência — Cronogramas e incidências", detalhe: "Planejamento de estudo", tipo: "Planejamento", ordem: 210 },
    "1of5LXk6356MWq-85JPxGOsMqttbwfudy": { nome: "Biblioteca de livros", detalhe: "Livros para consulta", tipo: "Livros", ordem: 220 }
};
const RESP_CURSOS_DESTAQUE = [
    {
        id: "1NLnUicdN4qYCn_kgJiIV3MTPwN2X4wvR",
        brand: "MEDCURSO",
        brandTag: "EXTENSIVO",
        nome: "MedCurso — Extensivo",
        detalhe: "Aulas e apostilas organizadas por especialidade",
        capa: "/static/covers/medcurso.svg",
        acento: "#c9b7ff",
        destaque: "#a435f0"
    },
    {
        id: "1j14Zfpj4Cac-7yP7Jvf8UfmHrph3yZkd",
        brand: "MEDCOF",
        brandTag: "R+ CLÍNICA MÉDICA",
        nome: "MedCof — R+ Clínica Médica",
        detalhe: "Preparação para residência em Clínica Médica",
        capa: "/static/covers/medcof-r-clinica.svg",
        acento: "#aef3ff",
        destaque: "#0e8fb8"
    }
];
const RESP_CURSOS_ESPECIAIS = {
    "1NLnUicdN4qYCn_kgJiIV3MTPwN2X4wvR": {
        brand: "MEDCURSO", brandTag: "CURSO ONLINE", nome: "MedCurso — Extensivo",
        detalhe: "Aulas e apostilas por especialidade",
        capa: "/static/covers/medcurso.svg", acento: "#c9b7ff", destaque: "#a435f0", apostila: true
    },
    "1YxANRq1V72aVgHD4nx_0fkNgmRXR_fGz": {
        brand: "MEDCURSO", brandTag: "R+ CLÍNICA MÉDICA", nome: "MedCurso — R+ Clínica Médica",
        detalhe: "Preparação para residência em Clínica Médica",
        capa: "/static/covers/medcurso.svg", acento: "#c9b7ff", destaque: "#a435f0", apostila: true
    },
    "1j14Zfpj4Cac-7yP7Jvf8UfmHrph3yZkd": {
        brand: "MEDCOF", brandTag: "R+ CLÍNICA MÉDICA", nome: "MedCof — R+ Clínica Médica",
        detalhe: "Preparação para residência em Clínica Médica",
        capa: "/static/covers/medcof-r-clinica.svg", acento: "#aef3ff", destaque: "#0e8fb8", apostila: false
    }
};
function driveCursoEspecial(id) {
    return RESP_CURSOS_ESPECIAIS[String(id || "")] || null;
}

function driveEscapar(valor) {
    return String(valor == null ? "" : valor).replace(/[&<>"']/g, function (caractere) {
        return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[caractere];
    });
}
function driveArquivoId(arquivo) {
    return arquivo && arquivo.shortcutDetails && arquivo.shortcutDetails.targetId
        ? arquivo.shortcutDetails.targetId
        : arquivo.id;
}
function driveMimeType(arquivo) {
    return arquivo && arquivo.shortcutDetails && arquivo.shortcutDetails.targetMimeType
        ? arquivo.shortcutDetails.targetMimeType
        : (arquivo && arquivo.mimeType) || "";
}
function driveResourceKey(arquivo) {
    return arquivo && arquivo.shortcutDetails && arquivo.shortcutDetails.targetResourceKey
        ? arquivo.shortcutDetails.targetResourceKey
        : arquivo && arquivo.resourceKey;
}
function driveTipo(arquivo) {
    const mime = String(driveMimeType(arquivo)).toLowerCase();
    if (mime === "application/vnd.google-apps.folder") return "folder";
    if (mime === "application/pdf" || /\.pdf$/i.test(arquivo.name || "")) return "pdf";
    if (mime.indexOf("image/") === 0) return "image";
    if (mime.indexOf("video/") === 0) return "video";
    if (mime === "text/html" || /\.html?$/i.test(arquivo.name || "")) return "html";
    if (mime === "text/plain" || /\.txt$/i.test(arquivo.name || "")) return "txt";
    if (/application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/vnd\.ms-word\.document|application\/vnd\.google-apps\.document/.test(mime) || /\.docx?$/i.test(arquivo.name || "")) return "doc";
    return "other";
}
function driveMeta(arquivo) {
    return RESP_ACERVO_CATALOGO[driveArquivoId(arquivo)] || RESP_ACERVO_CATALOGO[arquivo.id] || null;
}
function driveNomeExibicao(arquivo) {
    const meta = driveMeta(arquivo);
    if (meta) return meta.nome;
    const nome = String(arquivo.name || "Arquivo sem nome")
        .replace(/^\[[^\]]+\]\s*/g, "")
        .replace(/\s+/g, " ")
        .trim();
    const nomesCorrigidos = { "Oftamologia": "Oftalmologia", "Obstetricia": "Obstetrícia", "Especialidades cirurgicas": "Especialidades cirúrgicas" };
    return nomesCorrigidos[nome] || nome;
}
function driveTamanho(valor) {
    const bytes = Number(valor || 0);
    if (!bytes) return "";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " MB";
    return (bytes / (1024 * 1024 * 1024)).toLocaleString("pt-BR", { maximumFractionDigits: 1 }) + " GB";
}
function driveUrlVisualizacao(arquivo, tipo) {
    const id = encodeURIComponent(driveArquivoId(arquivo));
    const resourceKey = driveResourceKey(arquivo);
    const chave = resourceKey ? "&resourcekey=" + encodeURIComponent(resourceKey) : "";
    const mime = String(driveMimeType(arquivo)).toLowerCase();
    if (tipo === "image") return "https://drive.google.com/uc?export=view&id=" + id + chave;
    if (tipo === "doc" && mime === "application/vnd.google-apps.document") {
        return "https://docs.google.com/document/d/" + id + "/preview";
    }
    return "https://drive.google.com/file/d/" + id + "/preview" +
        (resourceKey ? "?resourcekey=" + encodeURIComponent(resourceKey) : "");
}
function driveUrlApostila(arquivo) {
    const parametros = new URLSearchParams({ id: driveArquivoId(arquivo) });
    const resourceKey = driveResourceKey(arquivo);
    if (resourceKey) parametros.set("resourceKey", resourceKey);
    return "/api/materiais/drive/html?" + parametros.toString();
}
function driveUrlTexto(arquivo) {
    const parametros = new URLSearchParams({ id: driveArquivoId(arquivo) });
    const resourceKey = driveResourceKey(arquivo);
    if (resourceKey) parametros.set("resourceKey", resourceKey);
    return "/api/materiais/drive/text?" + parametros.toString();
}

// Extrair assunto/tópico do nome do arquivo/pasta para filtro de questões
function extrairAssuntoDoNome(nome) {
    if (!nome) return "";
    let assunto = String(nome)
        // Remover extensão
        .replace(/\.(pdf|html?|txt|docx?|pptx?|xlsx?)$/i, "")
        // Remover prefixos comuns de aula/material
        .replace(/^(aula|m[oó]dulo|cap[íi]tulo|tema|assunto|unidade|li[çc][aã]o|video|vídeo)\s*[:\-\d\.]*/i, "")
        // Remover numeração inicial (ex: "01 - ", "1. ", "Aula 1 - ")
        .replace(/^[\d\.]+\s*[\-\.]\s*/, "")
        .replace(/^[A-Z]\d*\s*[\-\.]\s*/, "")
        // Remover texto entre parênteses/colchetes (ex: "(PDF)", "[Aula 1]")
        .replace(/[\(\[].*?[\)\]]/g, "")
        // Normalizar separadores
        .replace(/[\_\-]+/g, " ")
        // Remover múltiplos espaços
        .replace(/\s+/g, " ")
        .trim();
    // Limitar tamanho
    if (assunto.length > 80) assunto = assunto.slice(0, 77) + "…";
    return assunto;
}
function driveAtualizarStatus(mensagem, estado) {
    const status = document.getElementById("drive-status");
    if (!status) return;
    status.textContent = mensagem;
    status.classList.toggle("is-error", estado === "error");
    status.classList.toggle("is-loading", estado === "loading");
}
function driveRenderizarBreadcrumbs() {
    const container = document.getElementById("drive-breadcrumbs");
    if (!container) return;
    container.innerHTML = respDriveState.stack.map(function (pasta, indice) {
        const atual = indice === respDriveState.stack.length - 1;
        return (indice ? '<span class="resp-drive-crumb-separator" aria-hidden="true">/</span>' : "") +
            '<button type="button" class="resp-drive-crumb' + (atual ? ' is-current' : '') +
            '" data-drive-crumb="' + indice + '"' + (atual ? ' aria-current="page"' : '') + '>' +
            driveEscapar(pasta.name) + '</button>';
    }).join("");
}
function driveRenderizarCabecalhoCurso() {
    const cabecalho = document.getElementById("drive-course-header");
    const curriculo = document.getElementById("drive-course-curriculum");
    if (!cabecalho) return;
    const curso = respDriveState.stack.length > 1 ? respDriveState.stack[1] : null;
    const meta = curso ? RESP_ACERVO_CATALOGO[curso.id] : null;
    cabecalho.hidden = !curso;
    if (!curso) {
        cabecalho.innerHTML = "";
        if (curriculo) { curriculo.hidden = true; curriculo.innerHTML = ""; }
        return;
    }
    const especial = driveCursoEspecial(curso.id);
    if (especial) {
        const modulos = respDriveState.stack.length === 2
            ? respDriveState.files.filter(function (arquivo) { return driveTipo(arquivo) === "folder"; }).length
            : null;
        cabecalho.className = "drive-course-header drive-medcurso-hero";
        cabecalho.style.setProperty("--hero-accent", especial.acento);
        cabecalho.style.setProperty("--hero-cta", especial.destaque);
        if (curriculo) {
            const unidade = especial.apostila ? "especialidade" : "tema";
            curriculo.hidden = modulos === null;
            curriculo.innerHTML = modulos === null ? "" : '<div><h3>Conteúdo do curso</h3><p>' + modulos + (modulos === 1 ? " módulo organizado" : " módulos organizados") + ' por ' + unidade + '</p></div><span class="drive-curriculum-note">Selecione um ' + (especial.apostila ? "especialidade" : "tema") + ' para acessar as aulas e materiais</span>';
        }
        cabecalho.innerHTML = '<img class="drive-hero-cover" src="' + driveEscapar(especial.capa) + '" alt="" loading="lazy">' +
            '<div class="drive-medcurso-copy"><span class="drive-medcurso-brand">' + driveEscapar(especial.brand) + ' <span>' + driveEscapar(especial.brandTag) + '</span></span>' +
            '<h2>' + driveEscapar(especial.nome) + '</h2>' +
            '<p>' + driveEscapar(especial.detalhe) + '</p>' +
            '<a class="drive-medcurso-cta" href="#drive-grid">Explorar conteúdo <span aria-hidden="true">↓</span></a></div>' +
            '<div class="drive-medcurso-summary"><span class="drive-medcurso-summary-label">CURRÍCULO</span><strong>' +
            (modulos === null ? "Por especialidades" : modulos + (modulos === 1 ? " módulo" : " módulos")) +
            '</strong><span>Pastas organizadas para estudar por tema</span></div>';
        return;
    }
    cabecalho.style.removeProperty("--hero-accent");
    cabecalho.style.removeProperty("--hero-cta");
    if (curriculo) { curriculo.hidden = true; curriculo.innerHTML = ""; }
    cabecalho.className = "drive-course-header";
    cabecalho.innerHTML = '<span class="eyebrow">' + driveEscapar(meta ? meta.tipo : "Curso") + '</span>' +
        '<h2>' + driveEscapar(meta ? meta.nome : curso.name) + '</h2>' +
        '<p>' + driveEscapar(meta ? meta.detalhe : "Materiais organizados neste curso") + '</p>';
}
function driveRenderizarDestaques() {
    const container = document.getElementById("drive-featured");
    if (!container) return;
    const mostrar = respDriveState.stack.length === 1 && respDriveState.loaded && !respDriveState.search && respDriveState.filter === "all";
    if (!mostrar) {
        container.hidden = true;
        container.innerHTML = "";
        return;
    }
    const disponiveis = RESP_CURSOS_DESTAQUE.filter(function (curso) {
        return respDriveState.files.some(function (arquivo) { return driveArquivoId(arquivo) === curso.id; });
    });
    if (!disponiveis.length) {
        container.hidden = true;
        container.innerHTML = "";
        return;
    }
    container.hidden = false;
    container.innerHTML = '<div class="drive-featured-head"><span class="eyebrow">Destaques</span><h2>Cursos em destaque</h2></div>' +
        '<div class="drive-featured-grid">' + disponiveis.map(function (curso) {
            return '<button type="button" class="drive-featured-card" data-drive-featured-id="' + driveEscapar(curso.id) + '" data-drive-featured-name="' + driveEscapar(curso.nome) + '" style="--featured-accent:' + driveEscapar(curso.acento) + ';--featured-cta:' + driveEscapar(curso.destaque) + '">' +
                '<img class="drive-featured-cover" src="' + driveEscapar(curso.capa) + '" alt="" loading="lazy">' +
                '<span class="drive-featured-copy">' +
                '<span class="drive-featured-brand">' + driveEscapar(curso.brand) + ' <em>' + driveEscapar(curso.brandTag) + '</em></span>' +
                '<strong>' + driveEscapar(curso.nome) + '</strong>' +
                '<span class="drive-featured-detail">' + driveEscapar(curso.detalhe) + '</span>' +
                '<span class="drive-featured-cta">Explorar curso <span aria-hidden="true">→</span></span>' +
                '</span></button>';
        }).join("") + '</div>';
}
function driveRenderizarArquivos() {
    const grid = document.getElementById("drive-grid");
    const contador = document.getElementById("drive-count");
    const carregarMais = document.getElementById("drive-load-more");
    if (!grid) return;
    driveRenderizarDestaques();
    const naRaiz = respDriveState.stack.length === 1;
    const cursoAtualId = respDriveState.stack.length > 1 ? respDriveState.stack[1].id : "";
    const especialAtual = driveCursoEspecial(cursoAtualId);
    const eMedcurso = !!(especialAtual && especialAtual.apostila);
    grid.classList.toggle("is-course-list", naRaiz);
    grid.classList.toggle("is-medcurso-list", !!especialAtual);
    const termo = respDriveState.search.toLocaleLowerCase("pt-BR");
    const filtrados = respDriveState.files.filter(function (arquivo) {
        const tipo = driveTipo(arquivo);
        const correspondeTipo = respDriveState.filter === "all" || tipo === respDriveState.filter;
        const textoBusca = (String(arquivo.name || "") + " " + driveNomeExibicao(arquivo)).toLocaleLowerCase("pt-BR");
        const correspondeTexto = !termo || textoBusca.includes(termo);
        return correspondeTipo && correspondeTexto;
    }).sort(function (a, b) {
        if (!naRaiz) {
            const pastaA = driveTipo(a) === "folder";
            const pastaB = driveTipo(b) === "folder";
            if (pastaA !== pastaB) return pastaA ? -1 : 1;
            if (eMedcurso) {
                const apostilaA = driveTipo(a) === "html";
                const apostilaB = driveTipo(b) === "html";
                if (apostilaA !== apostilaB) return apostilaA ? -1 : 1;
            }
            return driveNomeExibicao(a).localeCompare(driveNomeExibicao(b), "pt-BR");
        }
        const ordemA = (driveMeta(a) && driveMeta(a).ordem) ?? 999;
        const ordemB = (driveMeta(b) && driveMeta(b).ordem) ?? 999;
        return ordemA - ordemB || driveNomeExibicao(a).localeCompare(driveNomeExibicao(b), "pt-BR");
    });
    if (contador) contador.textContent = filtrados.length.toLocaleString("pt-BR") +
        (filtrados.length === 1 ? " item" : " itens") +
        (respDriveState.search ? " nesta busca" : "");
    if (!filtrados.length) {
        grid.innerHTML = '<div class="resp-drive-empty"><span class="resp-drive-empty-icon"><img src="/static/icons/icon-search.svg" alt=""></span><strong>Nenhum material encontrado</strong><p>Tente outro termo ou escolha um filtro diferente.</p></div>';
    } else {
        grid.innerHTML = filtrados.map(function (arquivo) {
            const tipo = driveTipo(arquivo);
            const pasta = tipo === "folder";
            const meta = driveMeta(arquivo);
            const isApostila = eMedcurso && tipo === "html";
            const nome = isApostila ? "Apostila" : driveNomeExibicao(arquivo);
            const rotulos = { folder: "Pasta", pdf: "PDF", image: "Imagem", video: "Vídeo", html: "Apostila HTML", txt: "Texto", doc: "Documento", other: "Arquivo" };
            const icones = {
                folder: '<img src="/static/icons/icon-folder.svg" alt="">',
                pdf: '<img src="/static/icons/icon-pdf.svg" alt="">',
                image: '<img src="/static/icons/icon-image.svg" alt="">',
                video: '<img src="/static/icons/icon-video.svg" alt="">',
                html: '<img src="/static/icons/icon-file.svg" alt="">',
                txt: '<img src="/static/icons/icon-file.svg" alt="">',
                doc: '<img src="/static/icons/icon-file.svg" alt="">',
                other: '<img src="/static/icons/icon-file.svg" alt="">'
            };
            const tamanho = driveTamanho(arquivo.size);
            const data = arquivo.modifiedTime ? new Date(arquivo.modifiedTime).toLocaleDateString("pt-BR") : "";
            const unidadeEspecial = especialAtual ? (especialAtual.apostila ? "especialidade" : "tema") : "";
            let miniatura = '<span class="resp-drive-file-icon resp-drive-icon-' + tipo + '">' + icones[tipo] + '</span>';
            if (tipo === "image" && arquivo.thumbnailLink) {
                miniatura = '<img class="resp-drive-thumbnail" src="' + driveEscapar(arquivo.thumbnailLink) + '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.display=\'none\'">';
            }
            const subtitulo = isApostila ? "Leitura interativa · texto selecionável" : tipo === "txt" ? "Leitura de texto no navegador" : tipo === "doc" ? "Pré-visualização do documento" : naRaiz && meta ? meta.detalhe : especialAtual && pasta ? "Aulas e materiais deste " + unidadeEspecial : [tamanho, data].filter(Boolean).join(" · ");
            
            // Botão "Fazer questões" para materiais de estudo
            const temQuestoes = ["folder", "html", "pdf", "txt", "doc"].includes(tipo);
            const assuntoExtraido = temQuestoes ? extrairAssuntoDoNome(nome) : "";
            const btnQuestoes = temQuestoes ? 
                '<button type="button" class="resp-drive-questoes-btn" data-drive-questoes="' + driveEscapar(assuntoExtraido) + '" data-drive-questoes-titulo="' + driveEscapar(nome) + '" aria-label="Fazer questões de ' + driveEscapar(assuntoExtraido || nome) + '" title="Fazer questões de ' + driveEscapar(assuntoExtraido || nome) + '"><img src="/static/icons/icon-target.svg" alt="" width="16" height="16"></button>' 
                : '';
            
            return '<button type="button" class="resp-drive-file-card' + (naRaiz ? ' resp-drive-course-card' : '') + (isApostila ? ' resp-drive-apostila-card' : '') + '" data-drive-action="' + (pasta ? "folder" : "preview") +
                '" data-drive-id="' + driveEscapar(pasta ? driveArquivoId(arquivo) : arquivo.id) + '" data-drive-name="' + driveEscapar(nome) +
                '" data-drive-type="' + tipo + '" aria-label="' + (pasta ? "Abrir " : isApostila ? "Abrir apostila " : "Visualizar ") + driveEscapar(nome) + '">' +
                '<span class="resp-drive-file-preview">' + miniatura + '</span>' +
                '<span class="resp-drive-file-copy"><span class="resp-drive-file-type">' + driveEscapar(naRaiz && meta ? meta.tipo : especialAtual && pasta ? (especialAtual.apostila ? "Especialidade" : "Tema") : rotulos[tipo]) + '</span>' +
                (isApostila ? '<span class="drive-apostila-badge">LEITURA INTERATIVA</span>' : '') +
                '<strong title="' + driveEscapar(nome) + '">' + driveEscapar(nome) + '</strong>' +
                '<span class="resp-drive-file-meta">' + driveEscapar(subtitulo) + '</span></span>' +
                '<span class="resp-drive-file-actions" aria-hidden="true">' + btnQuestoes + '</span>' +
                '<span class="resp-drive-file-arrow" aria-hidden="true"><img src="/static/icons/icon-' + (pasta ? "chevron-right" : "external-link") + '.svg" alt=""></span></button>';
        }).join("");
    }
    if (carregarMais) carregarMais.hidden = !respDriveState.pageToken;
}
async function carregarAcervoDrive(opcoes) {
    const opts = opcoes || {};
    if (respDriveState.loading) return;
    const pasta = respDriveState.stack[respDriveState.stack.length - 1];
    const grid = document.getElementById("drive-grid");
    respDriveState.loading = true;
    driveRenderizarDestaques();
    const botaoAtualizar = document.getElementById("drive-refresh");
    const botaoMaisCarregar = document.getElementById("drive-load-more");
    if (botaoAtualizar) { botaoAtualizar.disabled = true; botaoAtualizar.classList.add("is-loading"); }
    if (botaoMaisCarregar && opts.append) { botaoMaisCarregar.disabled = true; botaoMaisCarregar.classList.add("is-loading"); }
    driveAtualizarStatus("Conectando ao acervo…", "loading");
    if (!opts.append && grid) grid.innerHTML = '<div class="resp-drive-empty resp-drive-empty-loading"><span class="resp-drive-loader"></span><strong>Carregando materiais</strong><p>Estamos buscando os arquivos desta pasta.</p></div>';
    try {
        const parametros = new URLSearchParams({ parentId: pasta.id });
        if (opts.append && respDriveState.pageToken) parametros.set("pageToken", respDriveState.pageToken);
        const resposta = await fetch("/api/materiais/drive?" + parametros.toString(), { headers: { "Accept": "application/json" } });
        const dados = await resposta.json();
        if (!resposta.ok) throw new Error(dados.erro || "Não foi possível carregar a biblioteca.");
        const arquivos = Array.isArray(dados.files) ? dados.files : [];
        respDriveState.files = opts.append ? respDriveState.files.concat(arquivos) : arquivos;
        respDriveState.pageToken = dados.nextPageToken || "";
        respDriveState.loaded = true;
        driveRenderizarBreadcrumbs();
        driveRenderizarCabecalhoCurso();
        driveRenderizarArquivos();
        const totalPastas = respDriveState.files.filter(function (item) { return driveTipo(item) === "folder"; }).length;
        const totalMidias = respDriveState.files.length - totalPastas;
        driveAtualizarStatus(totalPastas + " pastas · " + totalMidias + " arquivos nesta pasta", "");
    } catch (erro) {
        if (grid) grid.innerHTML = '<div class="resp-drive-empty resp-drive-empty-error"><span class="resp-drive-empty-icon"><img src="/static/icons/icon-refresh.svg" alt=""></span><strong>Não foi possível carregar o acervo</strong><p>' +
            driveEscapar(erro.message || "Verifique sua conexão e tente novamente.") + '</p><small>Se for a primeira configuração, o administrador precisa definir a chave de API do Google Drive no servidor.</small></div>';
        driveAtualizarStatus("Acervo indisponível", "error");
        const count = document.getElementById("drive-count");
        if (count) count.textContent = "Não foi possível carregar";
    } finally {
        respDriveState.loading = false;
        if (botaoAtualizar) { botaoAtualizar.disabled = false; botaoAtualizar.classList.remove("is-loading"); }
        if (botaoMaisCarregar) { botaoMaisCarregar.disabled = false; botaoMaisCarregar.classList.remove("is-loading"); }
    }
}
function abrirPastaAcervoDrive(id, nome) {
    if (!id) return;
    respDriveState.stack.push({ id: id, name: nome || "Pasta" });
    respDriveState.filter = "all";
    respDriveState.search = "";
    respDriveState.pageToken = "";
    const campo = document.getElementById("drive-search-term");
    if (campo) campo.value = "";
    document.querySelectorAll("[data-drive-filter]").forEach(function (botao) {
        botao.classList.toggle("is-active", botao.dataset.driveFilter === "all");
    });
    carregarAcervoDrive();
}
function filtrarAcervoDrive(tipo) {
    respDriveState.filter = tipo || "all";
    document.querySelectorAll("[data-drive-filter]").forEach(function (botao) {
        const ativo = botao.dataset.driveFilter === respDriveState.filter;
        botao.classList.toggle("is-active", ativo);
        botao.setAttribute("aria-pressed", ativo ? "true" : "false");
    });
    driveRenderizarArquivos();
}
function pesquisarAcervoDrive(termoRapido) {
    const campo = document.getElementById("drive-search-term");
    const termo = String(typeof termoRapido === "string" ? termoRapido : (campo ? campo.value : "")).trim();
    if (campo) campo.value = termo;
    respDriveState.search = termo;
    driveRenderizarArquivos();
    if (termo) mostrarToast("Busca aplicada aos arquivos desta pasta.");
}
function atualizarAcervoDrive() {
    respDriveState.pageToken = "";
    carregarAcervoDrive();
}
function voltarRaizAcervoDrive() {
    respDriveState.stack = [{ id: RESP_ACERVO_DRIVE_ID, name: "Biblioteca" }];
    respDriveState.search = "";
    respDriveState.filter = "all";
    respDriveState.pageToken = "";
    const campo = document.getElementById("drive-search-term");
    if (campo) campo.value = "";
    filtrarAcervoDrive("all");
    carregarAcervoDrive();
}
async function copiarLinkAcervoDrive() {
    try {
        await navigator.clipboard.writeText(RESP_ACERVO_DRIVE_URL);
        mostrarToast("Link da pasta original copiado.");
    } catch (e) {
        window.prompt("Copie o link da pasta original do Google Drive:", RESP_ACERVO_DRIVE_URL);
    }
}
function fecharVisualizadorDrive() {
    const modal = document.getElementById("drive-viewer");
    const card = document.getElementById("drive-viewer-card");
    const conteudo = document.getElementById("drive-viewer-content");
    if (document.fullscreenElement && card && document.fullscreenElement === card) {
        document.exitFullscreen().catch(function () {});
    }
    if (modal) {
        modal.hidden = true;
        modal.setAttribute("aria-hidden", "true");
        modal.classList.remove("drive-viewer-apostila");
    }
    if (conteudo) {
        conteudo.innerHTML = "";
        conteudo.dataset.viewerId = "";
    }
    document.body.classList.remove("resp-drive-viewer-open");
}
// Gerar botão "Fazer questões" estilo Notion para o visualizador
function driveGerarBotaoQuestoes(assunto, tituloMaterial) {
    const termo = encodeURIComponent(assunto || tituloMaterial || "");
    return '<div class="drive-questoes-callout">' +
        '<span class="drive-questoes-icon" aria-hidden="true"><img src="/static/icons/icon-target.svg" alt=""></span>' +
        '<div class="drive-questoes-text">' +
        '<strong>Fazer questões de ' + driveEscapar(assunto || tituloMaterial || "este tópico") + '</strong>' +
        '<span class="drive-questoes-hint">Pratique questões do banco filtradas por este assunto</span>' +
        '</div>' +
        '<a href="/questoes?busca=' + termo + '" class="btn btn-sm btn-primary drive-questoes-btn">Ir para questões</a>' +
        '</div>';
}

function abrirVisualizadorDrive(id, nome, tipo) {
    const arquivo = respDriveState.files.find(function (item) { return String(item.id) === String(id); });
    if (!arquivo) return;
    const modal = document.getElementById("drive-viewer");
    const titulo = document.getElementById("drive-viewer-title");
    const conteudo = document.getElementById("drive-viewer-content");
    const abrirOriginal = document.getElementById("drive-viewer-original");
    const botaoTelaCheia = document.getElementById("drive-viewer-fullscreen");
    if (!modal || !conteudo) return;
    if (titulo) titulo.textContent = nome || arquivo.name;
    if (abrirOriginal) {
        const idOriginal = encodeURIComponent(driveArquivoId(arquivo));
        const resourceKey = driveResourceKey(arquivo);
        abrirOriginal.href = "https://drive.google.com/open?id=" + idOriginal +
            (resourceKey ? "&resourcekey=" + encodeURIComponent(resourceKey) : "");
    }
    const visualizacaoExpandida = tipo === "html" || tipo === "txt" || tipo === "doc";
    modal.classList.toggle("drive-viewer-apostila", visualizacaoExpandida);
    if (botaoTelaCheia) {
        botaoTelaCheia.hidden = !visualizacaoExpandida;
        botaoTelaCheia.textContent = "Tela cheia";
    }
    conteudo.dataset.viewerId = String(id);
    
    // Botão "Fazer questões" para materiais de estudo (html, txt, doc, pdf)
    const temBotaoQuestoes = ["html", "txt", "doc", "pdf"].includes(tipo);
    const assuntoExtraido = extrairAssuntoDoNome(nome || arquivo.name);
    const htmlBotaoQuestoes = temBotaoQuestoes ? driveGerarBotaoQuestoes(assuntoExtraido, nome || arquivo.name) : "";
    
    if (tipo === "html") {
        conteudo.innerHTML = htmlBotaoQuestoes +
            '<iframe class="resp-drive-media-frame drive-apostila-frame" src="' + driveEscapar(driveUrlApostila(arquivo)) +
            '" title="' + driveEscapar(nome || "Apostila") + '" sandbox="allow-same-origin" referrerpolicy="no-referrer"></iframe>';
    } else if (tipo === "txt") {
        conteudo.innerHTML = htmlBotaoQuestoes +
            '<div class="resp-drive-empty resp-drive-empty-loading"><span class="resp-drive-loader"></span><strong>Carregando texto</strong><p>Buscando o arquivo no Google Drive…</p></div>';
        fetch(driveUrlTexto(arquivo))
            .then(function (resposta) {
                if (!resposta.ok) throw new Error("Não foi possível abrir este arquivo de texto.");
                return resposta.text();
            })
            .then(function (texto) {
                if (conteudo.dataset.viewerId !== String(id)) return;
                conteudo.innerHTML = htmlBotaoQuestoes + '<pre class="resp-drive-text-viewer"></pre>';
                conteudo.querySelector(".resp-drive-text-viewer").textContent = texto || "(Arquivo vazio)";
            })
            .catch(function (erro) {
                if (conteudo.dataset.viewerId !== String(id)) return;
                conteudo.innerHTML = '<div class="resp-drive-empty"><span class="resp-drive-empty-icon"><img src="/static/icons/icon-file.svg" alt=""></span><strong>Não foi possível exibir o texto</strong><p>' +
                    driveEscapar(erro.message || "Tente novamente em instantes.") + '</p></div>';
            });
    } else if (tipo === "doc") {
        conteudo.innerHTML = htmlBotaoQuestoes +
            '<iframe class="resp-drive-media-frame drive-doc-frame" src="' + driveEscapar(driveUrlVisualizacao(arquivo, tipo)) +
            '" title="' + driveEscapar(nome || arquivo.name) + '" loading="eager" referrerpolicy="strict-origin-when-cross-origin"></iframe>';
    } else if (tipo === "pdf") {
        conteudo.innerHTML = htmlBotaoQuestoes +
            '<iframe class="resp-drive-media-frame" src="' + driveEscapar(driveUrlVisualizacao(arquivo, tipo)) +
            '" title="' + driveEscapar(nome || arquivo.name) + '" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen loading="eager" referrerpolicy="strict-origin-when-cross-origin"></iframe>';
    } else if (tipo === "other") {
        conteudo.innerHTML = '<div class="resp-drive-empty"><span class="resp-drive-empty-icon"><img src="/static/icons/icon-file.svg" alt=""></span><strong>Pré-visualização não disponível</strong><p>Este formato não está entre os tipos compatíveis com o visualizador. O arquivo original permanece intacto no Google Drive.</p></div>';
    } else if (tipo === "image") {
        conteudo.innerHTML = '<div class="resp-drive-image-stage"><img src="' + driveEscapar(driveUrlVisualizacao(arquivo, tipo)) + '" alt="' + driveEscapar(nome || arquivo.name) + '" referrerpolicy="no-referrer"><p>Se a imagem não aparecer, confirme se o arquivo permite visualização pública.</p></div>';
    } else {
        conteudo.innerHTML = '<iframe class="resp-drive-media-frame" src="' + driveEscapar(driveUrlVisualizacao(arquivo, tipo)) +
            '" title="' + driveEscapar(nome || arquivo.name) + '" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen loading="eager" referrerpolicy="strict-origin-when-cross-origin"></iframe>';
    }
    modal.hidden = false;
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("resp-drive-viewer-open");
    const fechar = modal.querySelector("[data-drive-close]");
    if (fechar) fechar.focus();
}
function inicializarBibliotecaDrive() {
    const grid = document.getElementById("drive-grid");
    if (!grid) return;
    grid.addEventListener("click", function (evento) {
        // Verificar se clicou no botão "Fazer questões" dentro do card
        const botaoQuestoes = evento.target.closest("[data-drive-questoes]");
        if (botaoQuestoes) {
            evento.stopPropagation();
            const assunto = botaoQuestoes.dataset.driveQuestoes || botaoQuestoes.dataset.driveQuestoesTitulo || "";
            const termo = encodeURIComponent(assunto);
            window.location.href = "/questoes?busca=" + termo;
            return;
        }
        
        const botao = evento.target.closest("[data-drive-action]");
        if (!botao) return;
        if (botao.dataset.driveAction === "folder") {
            abrirPastaAcervoDrive(botao.dataset.driveId, botao.dataset.driveName);
        } else {
            abrirVisualizadorDrive(botao.dataset.driveId, botao.dataset.driveName, botao.dataset.driveType);
        }
    });
    const destaques = document.getElementById("drive-featured");
    if (destaques) destaques.addEventListener("click", function (evento) {
        const botao = evento.target.closest("[data-drive-featured-id]");
        if (botao) abrirPastaAcervoDrive(botao.dataset.driveFeaturedId, botao.dataset.driveFeaturedName);
    });
    const breadcrumbs = document.getElementById("drive-breadcrumbs");
    if (breadcrumbs) breadcrumbs.addEventListener("click", function (evento) {
        const botao = evento.target.closest("[data-drive-crumb]");
        if (!botao) return;
        const indice = Number(botao.dataset.driveCrumb);
        if (!Number.isInteger(indice) || indice < 0 || indice >= respDriveState.stack.length) return;
        respDriveState.stack = respDriveState.stack.slice(0, indice + 1);
        respDriveState.pageToken = "";
        carregarAcervoDrive();
    });
    const campo = document.getElementById("drive-search-term");
    if (campo) campo.addEventListener("input", function () {
        respDriveState.search = campo.value.trim();
        driveRenderizarArquivos();
    });
    const botaoMais = document.getElementById("drive-load-more");
    if (botaoMais) botaoMais.addEventListener("click", function () { carregarAcervoDrive({ append: true }); });
    const modal = document.getElementById("drive-viewer");
    const cardVisualizador = document.getElementById("drive-viewer-card");
    const botaoTelaCheia = document.getElementById("drive-viewer-fullscreen");
    if (botaoTelaCheia && cardVisualizador) botaoTelaCheia.addEventListener("click", async function () {
        try {
            if (document.fullscreenElement === cardVisualizador) await document.exitFullscreen();
            else await cardVisualizador.requestFullscreen();
        } catch (erro) {
            mostrarToast("Não foi possível abrir a tela cheia neste navegador.", { titulo: "Apostila" });
        }
    });
    document.addEventListener("fullscreenchange", function () {
        if (botaoTelaCheia) botaoTelaCheia.textContent = document.fullscreenElement === cardVisualizador ? "Sair da tela cheia" : "Tela cheia";
    });
    if (modal) {
        modal.addEventListener("click", function (evento) {
            if (evento.target === modal || evento.target.closest("[data-drive-close]")) fecharVisualizadorDrive();
        });
        document.addEventListener("keydown", function (evento) {
            if (evento.key === "Escape" && !modal.hidden) fecharVisualizadorDrive();
        });
    }
    carregarAcervoDrive();
}
if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", inicializarBibliotecaDrive, { once: true });
} else {
    inicializarBibliotecaDrive();
}


// ==========================================
// NOVA INTERFACE VISUAL DOS FILTROS DO BANCO
// ==========================================
let respMetadataCounts = {};
let respExpandedMaterias = new Set();
let respExpandedAssuntos = new Set();

function respFormatoNumero(valor) {
    const numero = Number(valor || 0);
    return numero.toLocaleString('pt-BR');
}

function respSetSelectOptions(id, items) {
    const select = document.getElementById(id);
    if (!select) return;
    const selected = new Set(Array.from(select.selectedOptions || []).map(option => option.value));
    select.innerHTML = '';
    items.forEach(item => {
        const option = document.createElement('option');
        option.value = String(item.value);
        option.textContent = String(item.label);
        if (item.count != null) option.dataset.count = String(item.count);
        if (selected.has(option.value)) option.selected = true;
        select.appendChild(option);
    });
}

async function carregarFiltros() {
    try {
        const response = await fetch('/api/categorias');
        const data = await response.json();
        categoriasDB = data && typeof data === 'object' ? data : {};
        const materias = [];
        const assuntos = new Map();
        const subassuntos = new Map();

        Object.keys(categoriasDB).sort((a,b) => a.localeCompare(b,'pt-BR')).forEach(materia => {
            const registro = categoriasDB[materia] || {};
            materias.push({value:materia,label:materia,count:Number(registro.count || 0)});
            Object.entries(registro.assuntos || {}).forEach(([assunto,info]) => {
                assuntos.set(assunto,(assuntos.get(assunto)||0)+Number((info||{}).count || 0));
                Object.entries((info||{}).subs || {}).forEach(([subassunto,count]) => {
                    subassuntos.set(subassunto,(subassuntos.get(subassunto)||0)+Number(count||0));
                });
            });
        });

        respSetSelectOptions('f-mat',materias);
        respSetSelectOptions('f-ass',Array.from(assuntos,([value,count])=>({value,label:value,count})).sort((a,b)=>a.label.localeCompare(b.label,'pt-BR')));
        respSetSelectOptions('f-sub',Array.from(subassuntos,([value,count])=>({value,label:value,count})).sort((a,b)=>a.label.localeCompare(b.label,'pt-BR')));
        renderizarArvoreTemas();
        renderizarHistoricoFiltros();
    } catch (error) {
        categoriasDB = {};
        const host = document.getElementById('filter-list-tema');
        if (host) host.innerHTML = '<div class="question-option-empty">Não foi possível carregar as especialidades agora.</div>';
    }
}

async function carregarOpcoesMetadados() {
    const ids = {instituicao:'f-inst',ano:'f-ano',regiao:'f-regiao',finalidade:'f-finalidade',professor:'f-professor'};
    try {
        const response = await fetch('/api/questao-filtros');
        if (!response.ok) throw new Error('Erro ao carregar opções.');
        const data = await response.json();
        respMetadataCounts = data.contagens || {};
        Object.keys(ids).forEach(campo => {
            const select = document.getElementById(ids[campo]);
            if (!select) return;
            const previous = new Set(Array.from(select.selectedOptions).map(option=>option.value));
            const options = (data.opcoes && data.opcoes[campo]) || [];
            select.innerHTML = '';
            options.forEach(value => {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = value;
                option.dataset.count = String(((respMetadataCounts[campo] || {})[value]) || 0);
                if (previous.has(value)) option.selected = true;
                select.appendChild(option);
            });
            select.disabled = options.length === 0;
            const help = document.querySelector('[data-metadata-help="' + campo + '"]');
            if (help) help.textContent = options.length ? 'Opções com contagem baseada nas questões disponíveis.' : 'A base atual não fornece opções para este filtro.';
        });

        const disponibilidade = data.disponibilidade || {};
        document.querySelectorAll('[data-advanced-select="f-video"]').forEach(input => {
            input.disabled = !disponibilidade.video;
        });
        if (!disponibilidade.video) {
            const help = document.getElementById('advanced-filter-help');
            if (help) help.textContent = 'A base atual ainda não fornece informação suficiente para filtrar por vídeo.';
        }
        renderizarListasMetadados();
    } catch (error) {
        Object.values(ids).forEach(id => {
            const select = document.getElementById(id);
            if (select) select.innerHTML = '';
        });
        renderizarListasMetadados();
    }
}

function renderizarArvoreTemas() {
    const host = document.getElementById('filter-list-tema');
    if (!host) return;
    const scrollTop = host.scrollTop;
    const searchInput = document.querySelector('[data-filter-search="tema"]');
    const termo = String(searchInput ? searchInput.value : '').trim().toLocaleLowerCase('pt-BR');
    const materiasSel = new Set(getSelectedValues('f-mat'));
    const assuntosSel = new Set(getSelectedValues('f-ass'));
    const subsSel = new Set(getSelectedValues('f-sub'));
    let html = '';
    let totalMaterias = 0;
    let totalVisiveis = 0;

    Object.keys(categoriasDB || {}).sort((a,b)=>a.localeCompare(b,'pt-BR')).forEach(materia => {
        const registro = categoriasDB[materia] || {};
        const assuntos = Object.entries(registro.assuntos || {}).sort((a,b)=>a[0].localeCompare(b[0],'pt-BR'));
        const assuntosCorrespondentes = assuntos.filter(([assunto,info]) => {
            const subs = Object.keys((info||{}).subs || {});
            return !termo || materia.toLocaleLowerCase('pt-BR').includes(termo) || assunto.toLocaleLowerCase('pt-BR').includes(termo) || subs.some(sub=>sub.toLocaleLowerCase('pt-BR').includes(termo));
        });
        if (termo && !materia.toLocaleLowerCase('pt-BR').includes(termo) && !assuntosCorrespondentes.length) return;
        totalMaterias++;
        const materiaExpandida = respExpandedMaterias.has(materia) || (Boolean(termo) && !materia.toLocaleLowerCase('pt-BR').includes(termo)) || assuntos.some(([assunto])=>assuntosSel.has(assunto));
        totalVisiveis++;
        html += '<div class="question-tree-item">';
        html += '<div class="question-tree-row question-tree-level-0" data-theme-row-materia="' + textoSeguro(materia) + '"><label class="question-option-label"><input type="checkbox" data-theme-kind="materia" data-filter-value="' + textoSeguro(materia) + '"' + (materiasSel.has(materia)?' checked':'') + '><span class="question-option-name">' + textoSeguro(materia) + '</span></label><span class="question-option-count">' + respFormatoNumero(registro.count) + '</span>';
        if (assuntos.length) html += '<button type="button" class="question-tree-expand" data-expand-materia="' + textoSeguro(materia) + '" aria-expanded="' + String(materiaExpandida) + '" aria-label="' + (materiaExpandida?'Recolher ':'Expandir ') + textoSeguro(materia) + '">' + (materiaExpandida?'−':'+') + '</button>';
        html += '</div>';

        if (materiaExpandida) {
            assuntos.forEach(([assunto,info]) => {
                const subsObj = (info||{}).subs || {};
                const subs = Object.keys(subsObj).sort((a,b)=>a.localeCompare(b,'pt-BR'));
                const matches = !termo || materia.toLocaleLowerCase('pt-BR').includes(termo) || assunto.toLocaleLowerCase('pt-BR').includes(termo) || subs.some(sub=>sub.toLocaleLowerCase('pt-BR').includes(termo));
                if (!matches) return;
                const key = materia + '::' + assunto;
                const assuntoExpandido = respExpandedAssuntos.has(key) || (Boolean(termo) && !assunto.toLocaleLowerCase('pt-BR').includes(termo) && subs.some(sub=>sub.toLocaleLowerCase('pt-BR').includes(termo))) || subs.some(sub=>subsSel.has(sub));
                totalVisiveis++;
                html += '<div class="question-tree-row question-tree-level-1" data-theme-row-materia="' + textoSeguro(materia) + '" data-theme-row-assunto="' + textoSeguro(assunto) + '"><label class="question-option-label"><input type="checkbox" data-theme-kind="assunto" data-filter-value="' + textoSeguro(assunto) + '"' + (assuntosSel.has(assunto)?' checked':'') + '><span class="question-option-name">' + textoSeguro(assunto) + '</span></label><span class="question-option-count">' + respFormatoNumero((info||{}).count) + '</span>';
                if (subs.length) html += '<button type="button" class="question-tree-expand" data-expand-assunto="' + textoSeguro(materia) + '" data-assunto="' + textoSeguro(assunto) + '" aria-expanded="' + String(assuntoExpandido) + '" aria-label="' + (assuntoExpandido?'Recolher ':'Expandir ') + textoSeguro(assunto) + '">' + (assuntoExpandido?'−':'+') + '</button>';
                html += '</div>';
                if (assuntoExpandido) {
                    subs.forEach(subassunto => {
                        if (termo && !materia.toLocaleLowerCase('pt-BR').includes(termo) && !assunto.toLocaleLowerCase('pt-BR').includes(termo) && !subassunto.toLocaleLowerCase('pt-BR').includes(termo)) return;
                        totalVisiveis++;
                        html += '<div class="question-tree-row question-tree-level-2" data-theme-row-materia="' + textoSeguro(materia) + '" data-theme-row-assunto="' + textoSeguro(assunto) + '"><label class="question-option-label"><input type="checkbox" data-theme-kind="subassunto" data-filter-value="' + textoSeguro(subassunto) + '"' + (subsSel.has(subassunto)?' checked':'') + '><span class="question-option-name">' + textoSeguro(subassunto) + '</span></label><span class="question-option-count">' + respFormatoNumero(subsObj[subassunto]) + '</span></div>';
                    });
                }
            });
        }
        html += '</div>';
    });

    host.innerHTML = html || '<div class="question-option-empty">Nenhuma opção corresponde à sua busca.</div>';
    host.scrollTop = scrollTop;
    const total = document.getElementById('filter-total-tema');
    if (total) total.textContent = respFormatoNumero(totalVisiveis) + ' opções encontradas';
    const panelCount = document.getElementById('filter-visible-tema');
    if (panelCount) panelCount.textContent = respFormatoNumero(totalMaterias) + ' especialidades';
}

function renderizarListaMetadados(campo) {
    const ids = {instituicao:'f-inst',ano:'f-ano',regiao:'f-regiao',finalidade:'f-finalidade',professor:'f-professor'};
    const select = document.getElementById(ids[campo]);
    const host = document.getElementById('filter-list-' + campo);
    if (!select || !host) return;
    const searchInput = document.querySelector('[data-filter-search="' + campo + '"]');
    const termo = String(searchInput ? searchInput.value : '').trim().toLocaleLowerCase('pt-BR');
    const options = Array.from(select.options).filter(option => option.textContent.toLocaleLowerCase('pt-BR').includes(termo));
    const total = document.getElementById('filter-total-' + campo);
    if (total) total.textContent = respFormatoNumero(options.length) + ' opções encontradas';

    host.innerHTML = options.length ? options.map(option => {
        const count = (respMetadataCounts[campo] || {})[option.value] || option.dataset.count || 0;
        return '<label class="question-option-row"><input type="checkbox" data-filter-source="' + ids[campo] + '" data-filter-value="' + textoSeguro(option.value) + '"' + (option.selected?' checked':'') + '><span class="question-option-name">' + textoSeguro(option.textContent) + '</span><span class="question-option-count">' + respFormatoNumero(count) + '</span></label>';
    }).join('') : '<div class="question-option-empty">' + (select.options.length ? 'Nenhum resultado para esta busca.' : 'Sem metadados disponíveis nesta base.') + '</div>';
}

function renderizarListasMetadados() {
    ['instituicao','ano','regiao','finalidade','professor'].forEach(renderizarListaMetadados);
}

function respSincronizarControlesVisuais() {
    const status = document.getElementById('f-status');
    document.querySelectorAll('[data-status-choice]').forEach(button => {
        const active = status && status.value === button.dataset.statusChoice;
        button.classList.toggle('is-active',Boolean(active));
        button.setAttribute('aria-pressed',String(Boolean(active)));
    });
    document.querySelectorAll('[data-advanced-select]').forEach(input => {
        const select = document.getElementById(input.dataset.advancedSelect);
        input.checked = Boolean(select && select.value === input.dataset.advancedValue);
        if (input.parentElement) input.parentElement.classList.toggle('is-on',input.checked);
    });
}

function respAtualizarInterfaceFiltros() {
    renderizarArvoreTemas();
    renderizarListasMetadados();
    respSincronizarControlesVisuais();
    atualizarResumoFiltros();
}

function respAgendarContagemFiltros(atraso = 250) {
    if (window.respQuestionCountTimer) clearTimeout(window.respQuestionCountTimer);
    if (!atraso) { atualizarContagemFiltros(); return; }
    window.respQuestionCountTimer = setTimeout(atualizarContagemFiltros, atraso);
}

async function atualizarContagemFiltros() {
    const sequencia = (window.respQuestionCountSequence || 0) + 1;
    window.respQuestionCountSequence = sequencia;
    try {
        const payload = montarPayloadFiltroCompleto(1);
        payload.pagina = 1;
        payload.limite = 1;
        payload.somente_total = true;
        const response = await fetch('/api/questoes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        const data = await response.json();
        if (sequencia !== window.respQuestionCountSequence) return;
        if (!response.ok || data.erro_interno) throw new Error(data.erro_interno || 'Falha ao contar questões');
        const count = document.getElementById('questoes-count');
        if (count) count.textContent = respFormatoNumero(data.total || 0);
    } catch (error) {
        const count = document.getElementById('questoes-count');
        if (count && count.textContent === '—') count.textContent = '—';
    }
}

function respSetOpcaoFiltro(id, valor, selecionada) {
    const select = document.getElementById(id);
    if (!select) return;
    const option = Array.from(select.options).find(item => item.value === valor);
    if (option) option.selected = Boolean(selecionada);
}

function respLimparDescendentesTema(materia, assunto) {
    const registro = (categoriasDB || {})[materia];
    if (!registro) return;
    Object.entries(registro.assuntos || {}).forEach(([nomeAssunto, info]) => {
        if (assunto && nomeAssunto !== assunto) return;
        respSetOpcaoFiltro('f-ass', nomeAssunto, false);
        Object.keys((info || {}).subs || {}).forEach(nomeSubassunto => {
            respSetOpcaoFiltro('f-sub', nomeSubassunto, false);
        });
    });
}

function bindQuestionFilterInterface() {
    const left = document.getElementById('question-filter-left');
    if (left && left.dataset.filterEventsBound !== 'true') {
        left.dataset.filterEventsBound = 'true';
        left.addEventListener('change', event => {
            const input = event.target;
            if (input.matches('[data-theme-kind]')) {
                const kind = input.dataset.themeKind;
                const value = input.dataset.filterValue;
                const row = input.closest('[data-theme-row-materia]');
                const materia = row ? row.dataset.themeRowMateria : '';
                const assunto = row ? row.dataset.themeRowAssunto || '' : '';

                respSetOpcaoFiltro(kind === 'materia' ? 'f-mat' : kind === 'assunto' ? 'f-ass' : 'f-sub', value, input.checked);
                if (kind === 'materia') {
                    respExpandedMaterias.add(value);
                    if (!input.checked) respLimparDescendentesTema(value, '');
                } else if (kind === 'assunto' && materia) {
                    respExpandedMaterias.add(materia);
                    respExpandedAssuntos.add(materia + '::' + value);
                    if (input.checked) respSetOpcaoFiltro('f-mat', materia, true);
                    else respLimparDescendentesTema(materia, value);
                } else if (kind === 'subassunto' && materia && assunto && input.checked) {
                    // Selecionar o nível mais específico mantém o caminho inteiro
                    // ativo, para o resumo e a consulta refletirem a hierarquia.
                    respSetOpcaoFiltro('f-mat', materia, true);
                    respSetOpcaoFiltro('f-ass', assunto, true);
                    respExpandedMaterias.add(materia);
                    respExpandedAssuntos.add(materia + '::' + assunto);
                }
                respAtualizarInterfaceFiltros();
                respAgendarContagemFiltros();
                return;
            }
            if (input.matches('[data-filter-source]')) {
                const select = document.getElementById(input.dataset.filterSource);
                if (select) {
                    const option = Array.from(select.options).find(item => item.value === input.dataset.filterValue);
                    if (option) option.selected = input.checked;
                }
                respAtualizarInterfaceFiltros();
                respAgendarContagemFiltros();
                return;
            }
            if (input.matches('[data-advanced-select]')) {
                const select = document.getElementById(input.dataset.advancedSelect);
                const group = input.dataset.advancedGroup;
                if (input.checked) {
                    document.querySelectorAll('[data-advanced-group="' + group + '"]').forEach(other => { if (other !== input) { other.checked = false; if (other.parentElement) other.parentElement.classList.remove('is-on'); } });
                    if (select) select.value = input.dataset.advancedValue;
                } else if (select && select.value === input.dataset.advancedValue) {
                    select.value = '';
                }
                respSincronizarControlesVisuais();
                atualizarResumoFiltros();
                respAgendarContagemFiltros();
                return;
            }
            if (input.matches('input[name="f-tipo"]')) {
                atualizarResumoFiltros();
                respAgendarContagemFiltros();
            }
        });
        left.addEventListener('click', event => {
            const expandeMateria = event.target.closest('[data-expand-materia]');
            if (expandeMateria) {
                const key = expandeMateria.dataset.expandMateria;
                if (respExpandedMaterias.has(key)) respExpandedMaterias.delete(key); else respExpandedMaterias.add(key);
                renderizarArvoreTemas();
                return;
            }
            const expandeAssunto = event.target.closest('[data-expand-assunto]');
            if (expandeAssunto) {
                const key = expandeAssunto.dataset.expandAssunto + '::' + expandeAssunto.dataset.assunto;
                if (respExpandedAssuntos.has(key)) respExpandedAssuntos.delete(key); else respExpandedAssuntos.add(key);
                renderizarArvoreTemas();
                return;
            }
            const status = event.target.closest('[data-status-choice]');
            if (status) {
                const select = document.getElementById('f-status');
                if (select) select.value = status.dataset.statusChoice;
                respSincronizarControlesVisuais();
                atualizarResumoFiltros();
                respAgendarContagemFiltros();
            }
        });
        left.addEventListener('input', event => {
            const search = event.target.closest('[data-filter-search]');
            if (!search) return;
            const campo = search.dataset.filterSearch;
            if (campo === 'tema') renderizarArvoreTemas();
            else renderizarListaMetadados(campo);
        });
    }

    document.querySelectorAll('[data-filter-tab]').forEach(button => {
        if (button.dataset.tabEventsBound === 'true') return;
        button.dataset.tabEventsBound = 'true';
        button.addEventListener('click', () => {
            const target = button.dataset.filterTab;
            document.querySelectorAll('[data-filter-tab]').forEach(item => {
                const active = item === button;
                item.classList.toggle('is-active', active);
                item.setAttribute('aria-selected', String(active));
            });
            document.querySelectorAll('[data-filter-group]').forEach(group => {
                const active = group.dataset.filterGroup === target;
                group.hidden = !active;
                group.classList.toggle('is-active', active);
            });
        });
    });

    document.querySelectorAll('.question-filter-source select').forEach(select => {
        if (select.dataset.sourceEventsBound === 'true') return;
        select.dataset.sourceEventsBound = 'true';
        select.addEventListener('change', () => {
            respAtualizarInterfaceFiltros();
            respAgendarContagemFiltros();
        });
    });

    const busca = document.getElementById('f-busca');
    if (busca && busca.dataset.questionSearchBound !== 'true') {
        busca.dataset.questionSearchBound = 'true';
        busca.addEventListener('input', () => {
            atualizarResumoFiltros();
            respAgendarContagemFiltros();
        });
        busca.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                // Enter apenas confirma a busca no próprio filtro; nunca inicia o quiz.
                event.preventDefault();
                respAgendarContagemFiltros();
            }
        });
    }

    const limite = document.getElementById('limite-pagina');
    if (limite && limite.dataset.limitBound !== 'true') {
        limite.dataset.limitBound = 'true';
        // A quantidade só é usada quando o usuário clica em "Aplicar filtro e fazer questões".
        limite.addEventListener('change', () => respAgendarContagemFiltros());
    }

    const chips = document.getElementById('question-filter-summary-chips');
    if (chips && chips.dataset.chipsBound !== 'true') {
        chips.dataset.chipsBound = 'true';
        chips.addEventListener('click', event => {
            const chip = event.target.closest('[data-chip-id]');
            if (chip) removerFiltroQuestao(chip.dataset.chipId, chip.dataset.chipValue);
        });
    }

    const edit = document.getElementById('question-summary-edit');
    if (edit && edit.dataset.editBound !== 'true') {
        edit.dataset.editBound = 'true';
        edit.addEventListener('click', () => {
            const summary = document.querySelector('.question-filter-summary');
            const active = edit.getAttribute('aria-pressed') !== 'true';
            edit.setAttribute('aria-pressed', String(active));
            edit.classList.toggle('is-active', active);
            if (summary) summary.classList.toggle('is-editing', active);
        });
    }

    respAtualizarInterfaceFiltros();
}

function atualizarResumoFiltros() {
    const box = document.getElementById('question-filter-summary-chips');
    if (!box) return;
    const chips = [];
    const status = document.getElementById('f-status');
    if (status && status.value && status.value !== 'todas') {
        const option = status.options[status.selectedIndex];
        chips.push({id:'f-status',value:status.value,text:option ? option.textContent : status.value});
    }

    const fields = [
        ['f-mat','Especialidade'],
        ['f-ass','Assunto'],
        ['f-sub','Subassunto'],
        ['f-inst','Instituição'],
        ['f-ano','Ano'],
        ['f-regiao','Região'],
        ['f-finalidade','Finalidade'],
        ['f-professor','Professor']
    ];
    fields.forEach(([id,label]) => {
        const select = document.getElementById(id);
        if (!select) return;
        Array.from(select.selectedOptions).forEach(option => {
            chips.push({id,value:option.value,text:label + ': ' + (option.dataset.label || option.textContent)});
        });
    });

    const word = valorSelecionado('f-busca');
    if (word) chips.push({id:'f-busca',value:word,text:'Busca: ' + word});
    document.querySelectorAll('input[name="f-tipo"]:checked').forEach(input => {
        chips.push({id:'f-tipo',value:input.value,text:input.parentElement.textContent.trim()});
    });
    const advancedLabels = {
        'f-solucao-texto':{'com':'Com solução em texto','sem':'Sem solução em texto'},
        'f-video':{'com':'Com solução por vídeo','sem':'Sem solução por vídeo'},
        'f-vigencia':{'validas':'Gabarito válido','anuladas':'Questões anuladas','desatualizadas':'Questões desatualizadas'}
    };
    Object.keys(advancedLabels).forEach(id => {
        const select = document.getElementById(id);
        if (select && select.value) chips.push({id,value:select.value,text:advancedLabels[id][select.value] || select.value});
    });

    box.innerHTML = chips.length ? chips.map(chip => (
        '<button type="button" class="question-filter-chip" data-chip-id="' + textoSeguro(chip.id) + '" data-chip-value="' + textoSeguro(chip.value) + '"><span>' + textoSeguro(chip.text) + '</span><img src="/static/icons/icon-close.svg" alt=""></button>'
    )).join('') : '<span class="question-summary-empty">Nenhum critério adicional selecionado. Você pode explorar o banco inteiro.</span>';
    const emptyNote = document.querySelector('.question-summary-footnote');
    if (emptyNote) emptyNote.style.opacity = chips.length ? '1' : '.62';
}

function removerFiltroQuestao(id,value) {
    const select = document.getElementById(id);
    if (id === 'f-tipo') {
        document.querySelectorAll('input[name="f-tipo"]').forEach(input=>{if(input.value===value)input.checked=false;});
    } else if (select && select.multiple) {
        Array.from(select.options).forEach(option=>{if(option.value===value)option.selected=false;});
    } else if (select) {
        select.value = id === 'f-status' ? 'todas' : '';
    } else if (id === 'f-busca') {
        const search = document.getElementById('f-busca');
        if (search) search.value = '';
    }
    // Ações de edição do filtro permanecem na página de filtros (não iniciam o quiz).
    respAtualizarInterfaceFiltros();
    respAgendarContagemFiltros();
}

function redefinirFiltrosQuestao() {
    ['f-mat','f-ass','f-sub','f-inst','f-ano','f-regiao','f-finalidade','f-professor'].forEach(id=>{
        const select=document.getElementById(id);
        if(select)Array.from(select.options).forEach(option=>option.selected=false);
    });
    ['f-solucao-texto','f-video','f-vigencia'].forEach(id=>{const select=document.getElementById(id);if(select)select.value='';});
    const status=document.getElementById('f-status');if(status)status.value='ineditas';
    const busca=document.getElementById('f-busca');if(busca)busca.value='';
    document.querySelectorAll('input[name="f-tipo"]').forEach(input=>input.checked=false);
    document.querySelectorAll('[data-filter-search]').forEach(input=>input.value='');
    respExpandedMaterias.clear();
    respExpandedAssuntos.clear();
    // Limpar filtros apenas atualiza a tela de filtros; não abre o modo de resolução.
    respAtualizarInterfaceFiltros();
    respAgendarContagemFiltros();
}

function respTemFiltrosAtivos(payload) {
    const dados = payload || montarPayloadFiltroCompleto(20);
    const avancados = dados.filtrosAvancados || {};
    const metadados = dados.metadados || {};
    return Boolean(
        (dados.materia||[]).length || (dados.assunto||[]).length || (dados.subassunto||[]).length ||
        dados.palavraChave || (dados.statusProgresso && dados.statusProgresso !== 'todas') ||
        Object.values(metadados).some(valores=>Array.isArray(valores)&&valores.length) ||
        (avancados.tipos||[]).length || avancados.solucaoTexto || avancados.video || avancados.vigencia
    );
}

// Ação primária do botão "Aplicar filtro e fazer questões".
// Somente esta função deve abrir o modo de resolução; edições de filtro
// (chips, limpar, Enter na busca, quantidade por sessão) ficam na tela de filtros.
async function aplicarFiltros(pagina = 1) {
    const btn = document.querySelector('#question-filter-panel .btn-bloqueio');
    if (btn && btn.disabled) return;
    paginaAtual = pagina;
    const limite = parseInt(valorSelecionado('limite-pagina') || '20',10);
    const payload = montarPayloadFiltroCompleto(limite);
    payload.pagina = paginaAtual;
    // A resolução vem junto com as questões da sessão, sem pedido extra.
    payload.incluir_comentario = true;
    const aviso = document.getElementById('aviso-aleatorio');
    if (aviso) aviso.classList.toggle('hidden',respTemFiltrosAtivos(payload));

    if (pagina === 1 && respTemFiltrosAtivos(payload)) registrarHistoricoFiltro(payload);
    definirCarregandoBotao(btn, true, 'Buscando questões…');
    try {
        const response = await fetch('/api/questoes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        const data = await response.json();
        if (!response.ok || data.erro_interno) throw new Error(data.erro_interno || 'Não foi possível carregar as questões.');
        window.ultimasQuestoesFiltradas = data.questoes || [];
        if (!window.ultimasQuestoesFiltradas.length) {
            mostrarToast('Nenhuma questão encontrada com estes filtros.', { titulo: 'Banco de questões' });
            return;
        }
        atualizarResumoFiltros();
        iniciarFazerQuestoes();
        // Mantém a posição atual da página após carregar o resultado da busca.
    } catch (error) {
        mostrarToast(error.message || 'Erro ao aplicar os filtros.',{titulo:'Banco de questões'});
    } finally {
        definirCarregandoBotao(btn, false, 'Aplicar filtro e fazer questões');
    }
}

function resumoVisualFiltroRecente(config = {}) {
    const lista = value => Array.isArray(value) ? value.filter(Boolean).map(String) : (value ? [String(value)] : []);
    const materias=lista(config.materia), assuntos=lista(config.assunto), subassuntos=lista(config.subassunto);
    const meta=config.metadados||{}, av=config.filtrosAvancados||{};
    const statusLabels={ineditas:'Não resolvidas',feitas:'Já resolvidas',erradas:'Questões que errei'};
    const details=[];
    if (assuntos.length) details.push('Assunto: '+assuntos.slice(0,2).join(', '));
    if (subassuntos.length) details.push('Subassunto: '+subassuntos.slice(0,2).join(', '));
    if (lista(meta.instituicao).length) details.push('Instituição: '+lista(meta.instituicao).slice(0,2).join(', '));
    if (lista(meta.ano).length) details.push('Ano: '+lista(meta.ano).slice(0,2).join(', '));
    if (lista(meta.regiao).length) details.push('Região: '+lista(meta.regiao).slice(0,2).join(', '));
    if (lista(meta.finalidade).length) details.push('Finalidade: '+lista(meta.finalidade).slice(0,2).join(', '));
    if (lista(meta.professor).length) details.push('Professor: '+lista(meta.professor).slice(0,2).join(', '));
    if (av.tipos && av.tipos.length) details.push('Tipo: '+av.tipos.join(', '));
    if (av.solucaoTexto) details.push(av.solucaoTexto==='com'?'Com solução em texto':'Sem solução em texto');
    if (av.video) details.push(av.video==='com'?'Com vídeo':'Sem vídeo');
    if (av.vigencia) details.push('Vigência: '+av.vigencia);
    const word=String(config.palavraChave||'').trim();
    const status=statusLabels[config.statusProgresso]||'';
    const titulo=assuntos[0] || materias[0] || (lista(meta.instituicao)[0]) || (lista(meta.ano)[0]) || word || status || 'Questões filtradas';
    if (word && titulo!==word) details.push('Busca: '+word);
    if (status && titulo!==status) details.push(status);
    if (materias.length && titulo!==materias[0]) details.push('Especialidade: '+materias.slice(0,2).join(', '));
    return {titulo,detalhe:details.filter(x=>x!==titulo).slice(0,2).join(' · ')};
}

function registrarHistoricoFiltro(config) {
    const resumo=resumoVisualFiltroRecente(config);
    const signature=JSON.stringify({
        materia:config.materia||[],assunto:config.assunto||[],subassunto:config.subassunto||[],
        palavraChave:config.palavraChave||'',statusProgresso:config.statusProgresso||'todas',
        metadados:config.metadados||{},filtrosAvancados:config.filtrosAvancados||{}
    });
    const older=historicoUsuario.map(item=>({item,signature:JSON.stringify({
        materia:item.config?.materia||[],assunto:item.config?.assunto||[],subassunto:item.config?.subassunto||[],
        palavraChave:item.config?.palavraChave||'',statusProgresso:item.config?.statusProgresso||'todas',
        metadados:item.config?.metadados||{},filtrosAvancados:item.config?.filtrosAvancados||{}
    })}));
    if (older[0] && older[0].signature===signature) return;
    const configLimpa = respLimparFiltroSnapshot(config);
    historicoUsuario=[{rotulo:resumo.titulo,config:configLimpa},...historicoUsuario.filter(item=>{
        const oldSignature=JSON.stringify({
            materia:item.config?.materia||[],assunto:item.config?.assunto||[],subassunto:item.config?.subassunto||[],
            palavraChave:item.config?.palavraChave||'',statusProgresso:item.config?.statusProgresso||'todas',
            metadados:item.config?.metadados||{},filtrosAvancados:item.config?.filtrosAvancados||{}
        });
        return oldSignature!==signature;
    })].slice(0,8);
    syncDB('historico',historicoUsuario);
    renderizarHistoricoFiltros();
}

function aplicarHistorico(index) {
    const item=historicoUsuario[index];
    if (!item || !item.config) return;
    const config=item.config;
    const multi={
        materia:'f-mat',assunto:'f-ass',subassunto:'f-sub',
        instituicao:'f-inst',ano:'f-ano',regiao:'f-regiao',finalidade:'f-finalidade',professor:'f-professor'
    };
    Object.keys(multi).forEach(campo=>{
        const select=document.getElementById(multi[campo]);
        const values=Array.isArray(config[campo])?config[campo]:[];
        if(select)Array.from(select.options).forEach(option=>option.selected=values.includes(option.value));
    });
    const search=document.getElementById('f-busca');if(search)search.value=config.palavraChave||'';
    const status=document.getElementById('f-status');if(status)status.value=config.statusProgresso||'todas';
    const adv=config.filtrosAvancados||{};
    ['f-solucao-texto','f-video','f-vigencia'].forEach((id,index)=>{
        const key=['solucaoTexto','video','vigencia'][index],select=document.getElementById(id);
        if(select)select.value=adv[key]||'';
    });
    document.querySelectorAll('input[name="f-tipo"]').forEach(input=>input.checked=(adv.tipos||[]).includes(input.value));
    // Reaplica o filtro apenas nos controles da página; o quiz só abre no botão principal.
    respAtualizarInterfaceFiltros();
    respAgendarContagemFiltros();
}

// ==========================================
// COLEÇÕES (tudo como cadernos)
// ==========================================
let colecoesAtivas = [];
let colecaoAbertaId = null;
let respColecaoAberturaSeq = 0;
const respColecaoQuestoesCache = new Map();

function colecoesTodas() {
    const cadernos = cadernosUsuario.map(x => Object.assign({}, x, { tipo: 'caderno', data: x.data || '' }));
    const listas = listasUsuario.filter(x => x && x.tipo !== 'pasta').map(x => Object.assign({}, x, { tipo: 'caderno', data: x.data || '' }));
    const simulados = simuladosUsuario.map(x => Object.assign({}, x, { tipo: 'caderno', data: x.data || '' }));
    return cadernos.concat(listas, simulados);
}

function carregarColecoes() {
    if (!document.getElementById('colecoes-browse')) return;
    colecoesAtivas = colecoesTodas();
    renderizarColecoes();
}

function renderizarColecoes() {
    const body = document.getElementById('colecoes-table-body');
    if (!body) return;
    const mob = document.getElementById('colecoes-mobile-cards');
    const termo = (document.getElementById('busca-colecoes')?.value || '').trim().toLocaleLowerCase('pt-BR');
    const ordem = document.getElementById('ordenar-colecoes')?.value || 'recentes';
    colecoesAtivas = colecoesTodas();
    let itens = colecoesAtivas.slice();
    if (termo) itens = itens.filter(x => String(x.nome || '').toLocaleLowerCase('pt-BR').includes(termo));

    if (ordem === 'nome') itens.sort((a, b) => String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR'));
    else if (ordem === 'antigas') itens.sort((a, b) => Number(a.criadaEm || 0) - Number(b.criadaEm || 0));
    else itens.sort((a, b) => Number(b.criadaEm || 0) - Number(a.criadaEm || 0));

    const totalQ = itens.reduce((n, x) => n + respIdsColecao(x).length, 0);
    const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setText('colecoes-total', itens.length);
    setText('colecoes-questoes-total', totalQ);
    document.getElementById('colecoes-vazio')?.classList.toggle('hidden', itens.length > 0);
    document.getElementById('colecoes-lista')?.classList.toggle('hidden', itens.length === 0);

    body.innerHTML = itens.map(x => {
        const id = textoSeguro(x.id);
        const qs = respIdsColecao(x);
        const done = qs.filter(qid => progressoUsuario[qid] && progressoUsuario[qid].escolhida && progressoUsuario[qid].escolhida !== '-').length;
        const correct = qs.filter(qid => progressoUsuario[qid] && progressoUsuario[qid].acertou).length;
        return `<tr>
            <td><button type="button" class="collection-name" data-colecao-open="${id}"><strong>${textoSeguro(x.nome)}</strong></button></td>
            <td><span class="collection-type">Caderno</span></td>
            <td>${textoSeguro(x.data || '—')}</td>
            <td>${qs.length}</td>
            <td>${done}</td>
            <td>${correct}</td>
            <td>${Math.max(0, done - correct)}</td>
            <td><div class="row"><button type="button" class="btn btn-sm" data-colecao-open="${id}">Abrir</button><button type="button" class="btn btn-sm btn-danger" data-colecao-delete="${id}">Excluir</button></div></td>
        </tr>`;
    }).join('');

    if (mob) {
        mob.innerHTML = itens.map(x => {
            const id = textoSeguro(x.id);
            const qs = respIdsColecao(x);
            const done = qs.filter(qid => progressoUsuario[qid]).length;
            return `<article class="mobile-card">
                <h3>${textoSeguro(x.nome)}</h3>
                <p>Caderno${x.data ? ' · ' + textoSeguro(x.data) : ''} · ${qs.length} questões · ${done} respondidas</p>
                <div class="row"><button type="button" class="btn btn-sm" data-colecao-open="${id}">Abrir</button><button type="button" class="btn btn-sm btn-danger" data-colecao-delete="${id}">Excluir</button></div>
            </article>`;
        }).join('');
    }
}

async function abrirColecao(id) {
    const item = colecoesTodas().find(x => String(x.id) === String(id));
    if (!item) return;
    const browse = document.getElementById('colecoes-browse');
    const ativa = document.getElementById('colecao-ativa');
    if (!browse || !ativa) return;
    colecaoAbertaId = String(id);
    const seq = ++respColecaoAberturaSeq;
    browse.classList.add('hidden');
    ativa.classList.remove('hidden');
    const titulo = document.getElementById('colecao-titulo');
    if (titulo) titulo.textContent = item.nome || 'Caderno';
    const detalhes = document.getElementById('colecao-detalhes');
    const ids = respIdsColecao(item).slice(0, 60);
    if (detalhes) {
        detalhes.textContent = ids.length + ' questões' + (item.data ? ' · criada em ' + item.data : '');
    }
    const container = document.getElementById('questoes-container');
    const chaveCache = String(item.id);
    const emCache = respColecaoQuestoesCache.get(chaveCache);
    if (emCache) {
        const questoes = emCache.slice(0, 60);
        renderizarQuestoesUI(questoes);
        iniciarFazerQuestoes(questoes, 'colecao');
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
    }
    if (!ids.length) {
        renderizarQuestoesUI([]);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
    }
    if (container) {
        container.innerHTML = '<div class="empty-state"><strong>Carregando questões…</strong><p>Buscando enunciados e resoluções deste caderno.</p></div>';
    }
    try {
        const response = await fetch('/api/questoes/por-ids', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ ids: ids })
        });
        const data = await response.json();
        if (!response.ok || data.erro_interno) throw new Error(data.erro_interno || 'Não foi possível carregar as questões do caderno.');
        if (seq !== respColecaoAberturaSeq || String(colecaoAbertaId) !== String(id)) return;
        const questoes = Array.isArray(data.questoes) ? data.questoes.slice(0, 60) : [];
        respColecaoQuestoesCache.set(chaveCache, questoes);
        renderizarQuestoesUI(questoes);
        if (detalhes) detalhes.textContent = questoes.length + ' questões' + (item.data ? ' · criada em ' + item.data : '');
        if (questoes.length) iniciarFazerQuestoes(questoes, 'colecao');
        window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (error) {
        if (seq !== respColecaoAberturaSeq || String(colecaoAbertaId) !== String(id)) return;
        if (container) {
            container.innerHTML = '<div class="empty-state"><strong>Não foi possível carregar o caderno</strong><p>' + textoSeguro(error.message || 'Tente novamente em instantes.') + '</p></div>';
        }
    }
}

function fecharColecaoSalva() {
    respColecaoAberturaSeq += 1;
    colecaoAbertaId = null;
    document.getElementById('colecao-ativa')?.classList.add('hidden');
    document.getElementById('colecoes-browse')?.classList.remove('hidden');
    const c = document.getElementById('questoes-container');
    if (c) c.innerHTML = '';
    renderizarColecoes();
}

async function excluirColecao(id) {
    const item = colecoesTodas().find(x => String(x.id) === String(id));
    if (!item) return;
    if (!confirm('Excluir "' + (item.nome || '') + '"? O histórico de respostas será preservado.')) return;
    const carregou = await respGarantirColecoesCarregadas();
    if (!carregou) { mostrarToast('Não foi possível sincronizar os cadernos antes de excluir.', { titulo: 'Cadernos' }); return; }
    const tamCadernos = cadernosUsuario.length;
    const tamListas = listasUsuario.length;
    const tamSimulados = simuladosUsuario.length;
    cadernosUsuario = cadernosUsuario.filter(x => String(x.id) !== String(id));
    listasUsuario = listasUsuario.filter(x => String(x.id) !== String(id));
    simuladosUsuario = simuladosUsuario.filter(x => String(x.id) !== String(id));
    respColecaoQuestoesCache.delete(String(id));
    if (cadernosUsuario.length !== tamCadernos) syncDB('cadernos', cadernosUsuario);
    if (listasUsuario.length !== tamListas) syncDB('listas', listasUsuario);
    if (simuladosUsuario.length !== tamSimulados) syncDB('simulados', simuladosUsuario);
    if (String(colecaoAbertaId) === String(id)) fecharColecaoSalva();
    else renderizarColecoes();
    mostrarToast('Caderno excluído.', { titulo: 'Cadernos' });
}

function inicializarColecoes() {
    const busca = document.getElementById('busca-colecoes');
    if (busca) busca.addEventListener('input', renderizarColecoes);
    const ordem = document.getElementById('ordenar-colecoes');
    if (ordem) ordem.addEventListener('change', renderizarColecoes);
    const browse = document.getElementById('colecoes-browse');
    if (browse) {
        browse.addEventListener('click', ev => {
            const abrir = ev.target.closest('[data-colecao-open]');
            if (abrir) { abrirColecao(abrir.dataset.colecaoOpen); return; }
            const excluir = ev.target.closest('[data-colecao-delete]');
            if (excluir) { excluirColecao(excluir.dataset.colecaoDelete); return; }
        });
    }
    renderizarColecoes();
}
