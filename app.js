/*
 * Página do Medaz no iPhone: pareamento, registros (glicemia digitada, refeição,
 * insulina e atividade), fila sem internet e consulta do dia. Toda medição sai daqui cifrada (cripto.js); o
 * Apps Script só guarda o envelope e o computador é quem abre.
 *
 * O pareamento tem três provas: o QR do computador (com o código de conferência),
 * o código de acesso que chega ao e-mail da conta Google e o Face ID, que cria o
 * cofre (cofre.js). Depois, a página abre sempre bloqueada e volta a bloquear com
 * 1 minuto fora da tela; as chaves só ficam na memória enquanto está aberta.
 *
 * Visual no modelo B do protótipo (etapa 13): ícones de traço do sprite do
 * index.html, nada inline (CSP) e nenhum dado técnico na tela. Desde a etapa 14 a
 * glicemia é só digitada (a foto do visor saiu) e a refeição junta o que comeu, a
 * glicemia antes e a insulina num envelope só. Na etapa 17 vieram o tratamento da
 * hipo, o local da aplicação, a pergunta da basal repetida e os marcadores do dia. Na
 * etapa 20, o nome das insulinas vem preenchido e as canetas abertas se lançam daqui.
 *
 * Etapa 22: a hipo pergunta se sentiu os sintomas e se precisou de ajuda (nível 3), há a hipo
 * com ajuda sem medição e o Monitor: o iPhone de quem acompanha lê o QR do Monitor e só
 * recebe os alertas (regras em monitor.js, script clássico que o service worker também usa).
 * Aqui, cada medição cifra o alerta com a chave de cada Monitor e manda na hora.
 *
 * Etapa 24: o Diário (os últimos 3 dias na grade do relatório, ou tudo por hora) e o Editar (as
 * 3 últimas de cada tipo). Regras em historico.js. O que ainda está na fila se corrige ali mesmo;
 * o que já saiu vai num envelope de correção ou de exclusão, e o computador aplica quando buscar.
 */
import { base64url, chaveDeCifra, chaveHmac, cifrar, codigoDeConferencia, deBase64url, decifrar, lerPacoteDePareamento } from './cripto.js';
import { abrir, chaveDoCofre, criarChaveDeAcesso, mensagemDoCofre, pedirFaceId, salNovo, selar, suportaChaveDeAcesso } from './cofre.js';
import * as banco from './armazenamento.js';
import * as camera from './camera.js';
import { chamarScript, mensagemDoErro } from './envio.js';
import { processarFila } from './fila.js';
import { PERIODO_ANTES_DA_REFEICAO, PERIODOS_PADRAO, planejarSinais, rotuloDoPeriodo, sugerirComAcompanhamentos, sugerirRefeicao, tipoDeInsulinaProvavel } from './periodos.js';
import * as registros from './registros.js';
import * as historico from './historico.js';
import { FAIXAS, METAS_PADRAO, classificar } from './faixas.js';

const BLOQUEIO_MS = 60 * 1000; // fora da tela por mais que isso: bloqueia
const TELAS_COM_BARRA = ['inicio', 'hoje', 'diario', 'editar'];
const TELAS_DO_MONITOR = ['monitor', 'monitor-historico'];
const TELAS_ESCURAS = ['bloqueio', 'camera'];
const TELAS_COM_TOPO_ESCURO = ['bloqueio', 'inicio', 'camera', 'monitor'];
const ATUALIZAR_O_MONITOR_MS = 60 * 1000;
const ALERTA_VALE_MS = 2 * 3600 * 1000; // alerta que não saiu em 2 h perde o sentido
const VOLTA_DO_ANEL = 351.9; // 2π × 56
const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const estado = {
    modo: 'paciente', // ou 'monitor': o iPhone de quem acompanha (etapa 22)
    canal: null,
    endereco: null,
    chaveDeCifra: null,
    chaveDeAssinatura: null,
    cofre: null, // chave do cofre (só na memória, com a página desbloqueada)
    acesso: null, // { credencial, sal } da chave de acesso (Face ID), sem segredo
    chavePendente: null, // chave de acesso criada sem o PRF: falta confirmar com o Face ID
    escondidoEm: null,
    periodos: PERIODOS_PADRAO,
    metas: METAS_PADRAO,
    resumo: null,
    pacote: null,
    acompanhamentos: [], // os "2 h depois" agendados (para a sugestão de período)
    medicao: { periodo: null, escolhido: false, sugerido: null, tipo: 'rapida', local: null, sintomas: null, ajuda: 'nao' },
    // insulinaEm: o lançamento, quando a espera do costume andou o começo da refeição (etapa 16).
    refeicao: { tipo: 'almoco', escolhido: false, momento: 'antes', correcao: 'nao', insulinaEm: null, horaTocada: false, local: null, candidatas: [], ultima: null, ultimaTocada: false, sintomas: null, ajuda: 'nao' },
    hipo: { sintomas: null },
    insulina: { periodo: null, sugerido: null, tipo: 'rapida', finalidade: 'refeicao', local: null },
    marcadosHoje: new Set(), // os marcadores do dia já marcados (resumo do computador + o que saiu daqui)
    caneta: { tipo: 'basal', dividida: false },
    // Etapa 24: a aba do Diário e a do Editar, e o registro em edição (null fora dela).
    diario: { aba: 'glicemias' },
    editar: { aba: 'medicao' },
    edicao: null,
    atividade: { tipo: 'caminhada', intensidade: 'moderada' },
    pararQr: null,
    enviando: false,
    revogado: false,
    // Monitor: as chaves (CryptoKey não exportáveis), o que chegou e a aba do histórico.
    monitor: { chaveDeCifra: null, chaveDeAssinatura: null, nome: '', telefone: '', resumo: null, alertas: [], atualizadoEm: null, semRede: false, aba: 'hipos', relogio: null },
};
const Monitor = () => globalThis.MedazMonitor;

// ------------------------------------------------------------- utilidades --

const dois = (n) => String(n).padStart(2, '0');
const dataDe = (d) => `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;
const horaDe = (d) => `${dois(d.getHours())}:${dois(d.getMinutes())}`;
const novoId = () => base64url(crypto.getRandomValues(new Uint8Array(12)));

/** Um ícone do sprite: <svg class="i"><use href="#i-nome"/></svg>. */
function icone(nome) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'i');
    svg.setAttribute('aria-hidden', 'true');
    const uso = document.createElementNS(SVG, 'use');
    uso.setAttribute('href', `#i-${nome}`);
    svg.append(uso);

    return svg;
}

const ICONE_DA_FAIXA = { hipo_grave: 'alerta', hipo: 'seta-baixo', abaixo: 'seta-baixo', alvo: 'check', acima: 'seta-cima', muito_acima: 'alerta' };

/** Chip da faixa: sempre com ícone e nome, nunca só a cor. */
function chip(elemento, faixa) {
    elemento.className = `chip faixa-${faixa}`;
    elemento.replaceChildren(icone(ICONE_DA_FAIXA[faixa] ?? 'check'), document.createTextNode(FAIXAS[faixa] ?? ''));
    elemento.hidden = false;
}

function elemento(tag, classe, texto) {
    const el = document.createElement(tag);
    if (classe) el.className = classe;
    if (texto !== undefined && texto !== null) el.textContent = String(texto);

    return el;
}

let temporizadorDoAviso = null;
function aviso(texto) {
    const caixa = $('aviso-flutuante');
    caixa.textContent = texto;
    caixa.hidden = false;
    clearTimeout(temporizadorDoAviso);
    temporizadorDoAviso = setTimeout(() => { caixa.hidden = true; }, 6000);
}

/** Data e hora desenhadas: o texto acompanha o seletor nativo que fica por cima. */
function mostrarQuando(prefixo) {
    const data = $(`${prefixo}-data`).value;
    const hoje = new Date();
    const ontem = new Date(hoje.getTime() - 86400000);
    let texto = 'Escolha a data';
    if (data === dataDe(hoje)) texto = 'Hoje';
    else if (data === dataDe(ontem)) texto = 'Ontem';
    else if (/^\d{4}-\d{2}-\d{2}$/.test(data)) texto = data.split('-').reverse().join('/');
    $(`${prefixo}-data-texto`).textContent = texto;
    $(`${prefixo}-hora-texto`).textContent = $(`${prefixo}-hora`).value || '--:--';
}

function preencherAgora(prefixo) {
    const agora = new Date();
    $(`${prefixo}-data`).value = dataDe(agora);
    $(`${prefixo}-hora`).value = horaDe(agora);
    mostrarQuando(prefixo);
}

function momentoDoFormulario(prefixo) {
    return `${$(`${prefixo}-data`).value} ${$(`${prefixo}-hora`).value}`;
}

function dataDoFormulario(prefixo) {
    const [a, m, d] = $(`${prefixo}-data`).value.split('-').map(Number);
    const [h, min] = ($(`${prefixo}-hora`).value || '00:00').split(':').map(Number);

    return new Date(a, m - 1, d, h, min);
}

/** Botões de escolha única (role="radio"). */
function desenharEscolhas(caixa, opcoes, atual, aoEscolher, { sugerido = null } = {}) {
    caixa.replaceChildren();
    for (const [valor, rotulo] of opcoes) {
        const botao = elemento('button');
        botao.type = 'button';
        botao.setAttribute('role', 'radio');
        botao.setAttribute('aria-checked', String(valor === atual));
        botao.append(document.createTextNode(rotulo));
        if (sugerido !== null && valor === sugerido) botao.append(elemento('span', 'sugerido', 'sugestão'));
        botao.addEventListener('click', () => aoEscolher(valor));
        caixa.append(botao);
    }
}

/** Períodos ativos com a sugestão primeiro e a avulsa no fim. */
function opcoesDePeriodo(sugerido) {
    const ativos = estado.periodos.filter((p) => p.ativo).map((p) => [p.chave, p.rotulo]);
    const primeiro = ativos.filter(([chave]) => chave === sugerido);

    return [...primeiro, ...ativos.filter(([chave]) => chave !== sugerido), [null, 'Avulsa']];
}

/** O nome da insulina do tipo (etapa 20): o de Tratamento e metas ou o da última dose, pelo resumo. */
function nomeDaInsulina(tipo) {
    const nome = estado.resumo?.insulinas?.[tipo];

    return typeof nome === 'string' ? nome : '';
}

/** Ao trocar o tipo, troca o nome se o campo ainda tinha o do outro tipo (ou nada). */
function trocarNome(campo, de, para) {
    campo.value = registros.nomeAoTrocarTipo(campo.value, estado.resumo?.insulinas, de, para);
}

function sugestao(momento) {
    return sugerirComAcompanhamentos(momento, estado.periodos, estado.acompanhamentos);
}

function tempoDesde(ms) {
    if (!ms) return null;
    const minutos = Math.round((Date.now() - ms) / 60000);
    if (minutos < 2) return 'agora há pouco';
    if (minutos < 60) return `há ${minutos} min`;
    if (minutos < 24 * 60) return `há ${Math.round(minutos / 60)} h`;

    return `em ${new Date(ms).toLocaleDateString('pt-BR')}`;
}

// ----------------------------------------------------------------- telas --

function mostrar(nome) {
    if (estado.edicao && nome !== estado.edicao.tela) sairDaEdicao();
    fecharFolha();
    document.querySelectorAll('.tela').forEach((tela) => { tela.hidden = tela.id !== `tela-${nome}`; });
    const aberto = estado.cofre !== null;
    const comBarra = aberto && TELAS_COM_BARRA.includes(nome);
    const comBarraDoMonitor = aberto && TELAS_DO_MONITOR.includes(nome);
    $('barra').hidden = !comBarra;
    $('barra-monitor').hidden = !comBarraDoMonitor;
    document.body.classList.toggle('com-barra', comBarra || comBarraDoMonitor);
    document.body.classList.toggle('escuro', TELAS_ESCURAS.includes(nome));
    document.body.classList.toggle('no-diario', nome === 'diario');
    $('cor-do-tema').setAttribute('content', TELAS_COM_TOPO_ESCURO.includes(nome) ? '#0d3b45' : '#eef5f3');
    document.querySelectorAll('#barra button[data-ir], #barra-monitor button[data-ir]').forEach((b) => b.classList.toggle('ativa', b.dataset.ir === nome));

    if (nome === 'inicio') atualizarInicio();
    if (nome === 'hoje') mostrarHoje();
    if (nome === 'ajustes') mostrarAjustes();
    if (nome === 'diario') mostrarDiario();
    if (nome === 'editar') mostrarEditar();
    // No modo de edição, o formulário já veio preenchido (abrirEdicao).
    const editando = estado.edicao?.tela === nome;
    if (nome === 'insulina' && !editando) abrirInsulina();
    if (nome === 'canetas') abrirCanetas();
    if (nome === 'atividade' && !editando) abrirAtividade();
    if (nome === 'refeicao' && !editando) abrirRefeicao();
    if (nome === 'medicao' && !editando && !$('medicao-valor').dataset.aberta) abrirMedicao();
    if (nome === 'hipo') abrirHipo();
    if (nome === 'monitor') desenharMonitor();
    if (nome === 'monitor-historico') desenharHistorico();
    if (nome === 'monitor-ajustes') mostrarAjustesDoMonitor();
    window.scrollTo(0, 0);
}

function saudacao() {
    const hora = new Date().getHours();

    return hora < 5 ? 'Boa noite' : hora < 12 ? 'Bom dia' : hora < 18 ? 'Boa tarde' : 'Boa noite';
}

async function atualizarInicio() {
    // A mais recente deste iPhone (enviada ou ainda na fila), ou a do resumo do computador.
    const locais = (await itensLocais())
        .filter((e) => (e.tipo === 'medicao' || e.tipo === 'refeicao') && e.momento && Number.isFinite(Number(e.valor)))
        .sort((a, b) => b.momento.localeCompare(a.momento));
    const doResumo = estado.resumo?.ultima;
    const local = locais[0] ? { valor: locais[0].valor, rotulo: `${locais[0].momento.slice(11, 16)} · ${locais[0].resumo}`, faixa: locais[0].faixa, momento: locais[0].momento } : null;
    const ultima = doResumo && (!local || (doResumo.medido_em ?? '') >= local.momento) ? doResumo : local;

    $('saudacao').textContent = `${saudacao()}. Última medição`;
    $('ultima-valor').textContent = ultima ? ultima.valor : '—';
    $('ultima-rotulo').textContent = ultima ? `às ${ultima.rotulo ?? ''}` : 'Nenhuma medição enviada ainda';
    // "Vinha caindo cerca de 66 mg/dL por hora": vem do computador, que tem as medições anteriores.
    $('ultima-ritmo').textContent = ultima === doResumo && doResumo?.ritmo ? doResumo.ritmo : '';
    $('ultima-ritmo').hidden = !$('ultima-ritmo').textContent;
    const arco = $('anel-arco');
    if (ultima?.faixa) {
        chip($('ultima-faixa'), ultima.faixa);
        const fracao = Math.max(0.04, Math.min(1, Number(ultima.valor) / 300));
        arco.setAttribute('stroke-dasharray', `${(VOLTA_DO_ANEL * fracao).toFixed(1)} ${VOLTA_DO_ANEL}`);
        arco.setAttribute('class', `arco faixa-${ultima.faixa}`);
    } else {
        $('ultima-faixa').hidden = true;
        arco.setAttribute('stroke-dasharray', `0 ${VOLTA_DO_ANEL}`);
        arco.setAttribute('class', 'arco');
    }

    $('sugestao-refeicao').textContent = refeicaoDisponivel()
        ? `${registros.TIPOS_DE_REFEICAO[sugerirRefeicao(new Date(), estado.periodos)]}: o que comeu, a glicemia e a insulina`
        : 'Disponível quando o computador confirmar o Apps Script na versão 7';
    desenharSituacao();
    // Etapa 23: a hipo sem medição também sai do Início (com o Apps Script na versão 10).
    $('inicio-hipo').hidden = !hipoSemMedicaoDisponivel();
    await desenharMarcadores();
    await atualizarEstadoDaFila();
}

/**
 * Basal, exame e canetas no Início (etapa 17), pelo resumo do computador. Informação,
 * não alarme: a basal diz quando foi o último registro, nunca o que aplicar.
 */
function desenharSituacao() {
    const r = estado.resumo;
    const linha = (id, texto, atencao = false) => {
        $(id).textContent = texto ?? '';
        $(id).hidden = !texto;
        $(id).classList.toggle('atencao', atencao);
    };
    linha('inicio-basal', r?.basal?.ultima?.texto ? `Basal: ${r.basal.ultima.texto}` : null);
    const exame = r?.exame;
    linha('inicio-exame', exame ? `Último exame de HbA1c: ${exame.valor} em ${exame.coletado_em.slice(8, 10)}/${exame.coletado_em.slice(5, 7)}/${exame.coletado_em.slice(0, 4)}${exame.atrasado ? ' (passou do intervalo: leve à consulta)' : ''}` : null, Boolean(exame?.atrasado));
    const canetas = (r?.canetas ?? []).filter((c) => Number(c.dias) <= 3);
    linha('inicio-canetas', canetas.length ? canetas.map((c) => `Caneta ${c.rotulo}: ${Number(c.dias) < 0 ? 'passou da validade' : Number(c.dias) === 0 ? 'vence hoje' : `vence em ${c.dias} ${Number(c.dias) === 1 ? 'dia' : 'dias'}`}`).join(' · ') + '. Confira na bula.' : null, canetas.length > 0);
    $('inicio-situacao').hidden = ['inicio-basal', 'inicio-exame', 'inicio-canetas'].every((id) => $(id).hidden);
}

/** Os marcadores de hoje: o resumo do computador e, por cima, o que saiu deste iPhone hoje, em ordem. */
async function marcadosHoje() {
    const hoje = dataDe(new Date());
    const doResumo = typeof estado.resumo?.gerado_em === 'string' && estado.resumo.gerado_em.startsWith(hoje) ? (estado.resumo?.marcadores?.hoje ?? []) : [];
    const marcados = new Set(doResumo);
    const locais = (await itensLocais()).filter((e) => e.tipo === 'marcador' && e.data === hoje && (e.criado ?? 0) > 0)
        .sort((a, b) => a.criado - b.criado);
    for (const item of locais) {
        if (item.marcado) marcados.add(item.marcador); else marcados.delete(item.marcador);
    }

    return marcados;
}

async function desenharMarcadores() {
    const aceita = estado.resumo?.marcadores?.aceita === true;
    $('inicio-marcadores-bloco').hidden = !aceita;
    if (!aceita) return;
    estado.marcadosHoje = await marcadosHoje();
    const caixa = $('inicio-marcadores');
    caixa.replaceChildren();
    for (const [tipo, rotulo] of Object.entries(registros.TIPOS_DE_MARCADOR)) {
        const botao = elemento('button', null, rotulo);
        botao.type = 'button';
        botao.setAttribute('aria-pressed', String(estado.marcadosHoje.has(tipo)));
        botao.addEventListener('click', () => alternarMarcador(tipo));
        caixa.append(botao);
    }
}

async function alternarMarcador(tipo, observacao) {
    const marcado = !estado.marcadosHoje.has(tipo);
    if (marcado && tipo === 'outro' && observacao === undefined) {
        $('bloco-marcador-outro').hidden = false;
        $('marcador-outro').value = '';
        $('marcador-outro').focus();

        return;
    }
    const data = dataDe(new Date());
    const r = registros.marcador({ data, tipo, marcado, observacao });
    if (!r.ok) {
        aviso(Object.values(r.erros).join(' '));

        return;
    }
    $('bloco-marcador-outro').hidden = true;
    const rotulo = registros.TIPOS_DE_MARCADOR[tipo];
    await enfileirar('marcador', r.conteudo, { resumo: `${marcado ? 'Marcou' : 'Desmarcou'}: ${tipo === 'outro' && observacao ? observacao : rotulo}`, momento: registros.momentoLocal(new Date()), data, marcador: tipo, marcado, criado: Date.now() });
    if (marcado && tipo === 'doente') aviso('Nos dias de doença, siga o plano de dias de doença do seu médico. Com náusea, vômito ou mal-estar, procure atendimento.');
    await desenharMarcadores();
    enviarFila();
}

async function atualizarEstadoDaFila(erro = null) {
    const pendentes = (await banco.fila.listar()).length;
    const caixa = $('estado-fila');
    caixa.classList.toggle('pendente', pendentes > 0 || estado.revogado);
    if (estado.revogado) {
        caixa.replaceChildren(icone('alerta'), document.createTextNode(mensagemDoErro('canal')));
    } else if (pendentes === 0) {
        caixa.replaceChildren(icone('nuvem'), document.createTextNode('Tudo enviado ao computador.'));
    } else {
        caixa.replaceChildren(icone('relogio-nuvem'), document.createTextNode(`${pendentes === 1 ? '1 registro aguarda' : `${pendentes} registros aguardam`} envio${erro === 'rede' ? ' (sem internet)' : ''}.`));
    }
}

// ---------------------------------------------------------------- cofre --

/** Itens da fila e enviados, com o que a tela mostra (aberto do cofre). */
async function itensLocais() {
    const naFila = (await banco.fila.listar()).map((item) => ({ ...item, naFila: true }));
    const itens = [...await banco.fila.listarEnviados(), ...naFila];

    return Promise.all(itens.map(async (item) => {
        try {
            return { ...item, ...(await abrir(estado.cofre, `item:${item.id}`, item.local)) };
        } catch {
            return { ...item, resumo: item.tipo };
        }
    }));
}

async function abrirChaves(cofre) {
    const chaves = await abrir(cofre, 'chaves', await banco.ler('chaves'));
    const cifra = deBase64url(chaves.k);
    const assinatura = deBase64url(chaves.m);
    try {
        return { chaveDeCifra: await chaveDeCifra(cifra), chaveDeAssinatura: await chaveHmac(assinatura) };
    } finally {
        cifra.fill(0);
        assinatura.fill(0);
    }
}

async function desbloquear() {
    $('bloqueio-erro').textContent = '';
    try {
        const prf = await pedirFaceId({ rpId: location.hostname, credencial: estado.acesso.credencial, sal: deBase64url(estado.acesso.sal) });
        const cofre = await chaveDoCofre(prf);
        if (estado.modo === 'monitor') {
            await abrirMonitor(cofre);
            estado.cofre = cofre;
            mostrar('monitor');
            vigiarMonitor();

            return;
        }
        Object.assign(estado, await abrirChaves(cofre), { cofre });
    } catch (erro) {
        $('bloqueio-erro').textContent = mensagemDoCofre(erro);
        $('botao-desparear-bloqueado').hidden = erro?.codigo !== 'nao_abre';

        return;
    }

    try {
        const resumo = await abrir(estado.cofre, 'resumo', await banco.ler('resumo'));
        if (resumo) aplicarResumo(resumo);
    } catch {
        // sem resumo guardado (ou de antes do cofre): vem na próxima busca
    }
    estado.acompanhamentos = (await banco.ler('acompanhamentos')) ?? [];
    mostrar('inicio');
    enviarFila();
    buscarResumo().then(() => { if (!$('tela-inicio').hidden) atualizarInicio(); });
}

/** Tira as chaves e os dados da memória e da tela. */
function bloquear() {
    if (estado.cofre === null) return;
    estado.pararQr?.();
    camera.desligar($('video'));
    Object.assign(estado, { cofre: null, chaveDeCifra: null, chaveDeAssinatura: null, resumo: null, periodos: PERIODOS_PADRAO, metas: METAS_PADRAO });
    clearInterval(estado.monitor.relogio);
    Object.assign(estado.monitor, { chaveDeCifra: null, chaveDeAssinatura: null, resumo: null, alertas: [], relogio: null });
    for (const id of ['hoje-lista', 'hoje-medias', 'hoje-grafico', 'monitor-recentes', 'monitor-lista', 'monitor-contagens']) $(id).replaceChildren();
    for (const id of ['monitor-titulo', 'monitor-texto', 'monitor-valor-numero']) $(id).textContent = '';
    $('ultima-valor').textContent = '—';
    $('ultima-faixa').hidden = true;
    $('anel-arco').setAttribute('stroke-dasharray', `0 ${VOLTA_DO_ANEL}`);
    $('medicao-valor').value = '';
    delete $('medicao-valor').dataset.aberta;
    for (const id of ['refeicao-descricao', 'refeicao-glicemia', 'refeicao-unidades', 'refeicao-observacao', 'refeicao-tratamento', 'hipo-tratamento', 'hipo-observacao']) $(id).value = '';
    $('bloqueio-erro').textContent = '';
    $('botao-desparear-bloqueado').hidden = true;
    mostrar('bloqueio');
}

function aoMudarVisibilidade() {
    if (document.visibilityState === 'hidden') {
        estado.escondidoEm = Date.now();
        document.body.classList.add('coberto'); // a miniatura do seletor de apps não mostra dados

        return;
    }
    document.body.classList.remove('coberto');
    if (estado.cofre !== null && estado.escondidoEm !== null && Date.now() - estado.escondidoEm > BLOQUEIO_MS) {
        bloquear();
    } else if (estado.modo === 'monitor') {
        atualizarMonitor();
    } else {
        enviarFila();
    }
    estado.escondidoEm = null;
}

// ------------------------------------------------------------ pareamento --

async function lerQr(esperado = 'paciente') {
    mostrar('camera');
    try {
        await camera.ligar($('video'));
    } catch {
        aviso('Permita o uso da câmera para ler o QR (Ajustes → Medaz → Câmera).');
        mostrar('parear');

        return;
    }

    estado.pararQr = camera.procurarQr($('video'), async (texto) => {
        camera.desligar($('video'));
        try {
            estado.pacote = lerPacoteDePareamento(texto);
        } catch (erro) {
            aviso(erro.message);
            mostrar('parear');

            return;
        }
        if (estado.pacote.modo !== esperado) {
            const doMonitor = estado.pacote.modo === 'monitor';
            esquecerPacote();
            aviso(doMonitor
                ? 'Este QR é do Monitor. Para acompanhar alguém, toque em "Acompanhar alguém (Monitor)".'
                : 'Este QR é do pareamento do iPhone de quem mede. Para acompanhar, peça o QR de Celular → Monitor no computador.');
            mostrar('parear');

            return;
        }
        const codigo = await codigoDeConferencia(estado.pacote.chaveDeCifra, estado.pacote.canal);
        $('codigo-conferencia').textContent = `${codigo.slice(0, 3)} ${codigo.slice(3)}`;
        const doMonitor = estado.pacote.modo === 'monitor';
        $('conferencia-modo').hidden = !doMonitor;
        $('conferencia-modo').textContent = doMonitor ? `Este QR é do Monitor: este iPhone vai acompanhar ${estado.pacote.nome || 'a pessoa'} e receber os alertas, sem lançar nada.` : '';
        $('conferencia').hidden = false;
        mostrar('parear');
    });
}

function esquecerPacote() {
    if (estado.pacote) {
        estado.pacote.chaveDeCifra.fill(0);
        estado.pacote.chaveDeAssinatura.fill(0);
    }
    estado.pacote = null;
    estado.chavePendente = null;
    $('conferencia').hidden = true;
    $('codigo-conferencia').textContent = '';
    for (const id of ['codigo-acesso', 'codigo-erro', 'faceid-erro']) {
        if ('value' in $(id)) $(id).value = ''; else $(id).textContent = '';
    }
    $('botao-ativar-faceid').hidden = false;
    $('botao-confirmar-faceid').hidden = true;
}

function cancelarPareamento() {
    esquecerPacote();
    mostrar('parear');
    aviso('Pareamento cancelado. Para recomeçar, leia de novo o QR do computador.');
}

/** Pedido ao Apps Script com a chave de assinatura do QR (antes de existir o cofre). */
async function chamarComOPacote(acao, dados) {
    const pacote = estado.pacote;
    const assinatura = await chaveHmac(pacote.chaveDeAssinatura);

    return chamarScript({ endereco: pacote.endereco, chaveDeAssinatura: assinatura, canal: pacote.canal, acao, dados });
}

/** Depois da conferência: o Apps Script manda o código de acesso ao e-mail da conta. */
async function pedirCodigo() {
    if (!estado.pacote) return;
    if (!suportaChaveDeAcesso()) {
        aviso(mensagemDoCofre({ codigo: 'indisponivel' }));

        return;
    }
    $('codigo-erro').textContent = '';
    const resposta = await chamarComOPacote('pedir_codigo', '');
    if (resposta.ok && resposta.liberado) {
        mostrar('faceid'); // o código já foi confirmado antes (pareamento retomado)

        return;
    }
    if (!resposta.ok) {
        if (resposta.erro === 'canal') {
            esquecerPacote();
            mostrar('parear');
        }
        aviso(resposta.erro === 'limite'
            ? 'Já foram pedidos 3 códigos para este QR. No computador, revogue e pareie de novo.'
            : mensagemDoErro(resposta.erro));

        return;
    }
    $('codigo-email').textContent = resposta.email ?? 'o e-mail da conta Google';
    const doMonitor = estado.pacote.modo === 'monitor';
    $('codigo-monitor').hidden = !doMonitor;
    $('codigo-monitor').textContent = doMonitor ? `O código vai para o e-mail de ${estado.pacote.nome || 'quem você vai acompanhar'}: peça os 6 números a essa pessoa.` : '';
    $('faceid-monitor').hidden = !doMonitor;
    $('codigo-acesso').value = '';
    mostrar('codigo');
    $('codigo-acesso').focus();
}

async function confirmarCodigo() {
    const codigo = $('codigo-acesso').value.replace(/\D/g, '');
    if (!/^\d{6}$/.test(codigo)) {
        $('codigo-erro').textContent = 'Digite os 6 números do código.';

        return;
    }
    const resposta = await chamarComOPacote('confirmar_codigo', JSON.stringify({ codigo }));
    if (resposta.ok) {
        $('codigo-erro').textContent = '';
        mostrar('faceid');

        return;
    }
    if (resposta.erro === 'bloqueado' || resposta.erro === 'canal') {
        esquecerPacote();
        mostrar('parear');
        aviso(mensagemDoErro(resposta.erro));

        return;
    }
    $('codigo-erro').textContent = resposta.erro === 'codigo'
        ? `Código errado. ${resposta.restantes === 1 ? 'Resta 1 tentativa' : `Restam ${resposta.restantes} tentativas`}.`
        : mensagemDoErro(resposta.erro);
}

/** Cria a chave de acesso (Face ID). Se o iPhone já devolver o PRF, conclui; senão, pede o Face ID de novo. */
async function ativarFaceId() {
    $('faceid-erro').textContent = '';
    const sal = salNovo();
    try {
        const criada = await criarChaveDeAcesso({ rpId: location.hostname, sal });
        if (criada.prf) {
            await concluirPareamento(criada.prf, criada.credencial, sal);

            return;
        }
        estado.chavePendente = { credencial: criada.credencial, sal };
        $('botao-ativar-faceid').hidden = true;
        $('botao-confirmar-faceid').hidden = false;
    } catch (erro) {
        $('faceid-erro').textContent = mensagemDoCofre(erro);
    }
}

async function confirmarFaceId() {
    const pendente = estado.chavePendente;
    if (!pendente) return;
    $('faceid-erro').textContent = '';
    try {
        const prf = await pedirFaceId({ rpId: location.hostname, credencial: pendente.credencial, sal: pendente.sal });
        await concluirPareamento(prf, pendente.credencial, pendente.sal);
    } catch (erro) {
        $('faceid-erro').textContent = mensagemDoCofre(erro);
    }
}

/** Guarda as chaves do QR seladas no cofre e manda o envelope de pareamento ao computador. */
async function concluirPareamento(prf, credencial, sal) {
    const pacote = estado.pacote;
    if (!pacote) return;
    if (pacote.modo === 'monitor') {
        await concluirMonitor(prf, credencial, sal);

        return;
    }

    const cofre = await chaveDoCofre(prf);
    const chaves = await selar(cofre, 'chaves', { k: base64url(pacote.chaveDeCifra), m: base64url(pacote.chaveDeAssinatura) });
    const cifra = await chaveDeCifra(pacote.chaveDeCifra);
    const assinatura = await chaveHmac(pacote.chaveDeAssinatura);
    const acesso = { credencial, sal: base64url(sal) };

    await banco.apagarTudo(); // nada de um pareamento anterior fica para trás
    await banco.gravar('acesso', acesso);
    await banco.gravar('chaves', chaves);
    await banco.gravar('canal', pacote.canal);
    await banco.gravar('endereco', pacote.endereco);
    await banco.gravar('pareadoEm', Date.now());
    esquecerPacote();

    Object.assign(estado, { modo: 'paciente', canal: pacote.canal, endereco: pacote.endereco, chaveDeCifra: cifra, chaveDeAssinatura: assinatura, cofre, acesso, revogado: false, acompanhamentos: [] });
    await enfileirar('pareamento', { confirmado_em: registros.momentoLocal(new Date()), aparelho: 'iPhone' }, { resumo: 'Pareamento' });
    mostrar('inicio');
    aviso('iPhone pareado e protegido com Face ID. Agora é só lançar as glicemias e as refeições.');
    enviarFila();
}

// ------------------------------------------------------------- envio --

async function enfileirar(tipo, conteudo, extra = {}) {
    const envelope = await cifrar(estado.chaveDeCifra, estado.canal, tipo, conteudo);
    const id = JSON.parse(envelope).id;
    // O que a tela mostra (valor, faixa, horário) vai selado no cofre, nunca em texto. Desde a
    // etapa 24 vai também o conteúdo inteiro, para o Diário e o Editar sem o computador.
    await banco.fila.adicionar({ id, tipo, envelope, criado: Date.now(), local: await selar(estado.cofre, `item:${id}`, { ...extra, conteudo }) });

    return id;
}

/** Troca, ainda na fila, o conteúdo de um envio (o mesmo id): a correção nem chega a sair errada. */
async function reenfileirar(original, conteudo, extra) {
    const envelope = await cifrar(estado.chaveDeCifra, estado.canal, original.tipo, conteudo, original.id);
    await banco.fila.adicionar({ ...original, envelope, local: await selar(estado.cofre, `item:${original.id}`, { ...extra, conteudo }) });
}

async function enviarFila() {
    if (estado.enviando || !estado.canal || !estado.chaveDeAssinatura) return;
    estado.enviando = true;
    try {
        // Os alertas do Monitor vão antes de tudo: quem acompanha precisa deles na hora.
        await enviarAlertas();
        // Bloqueou no meio: a fila para como se estivesse sem internet e segue no desbloqueio.
        const resultado = await processarFila(banco.fila, (envelope) => (estado.chaveDeAssinatura === null ? { ok: false, erro: 'rede' } : chamarScript({
            endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: 'enviar', dados: envelope,
        })));
        estado.revogado = resultado.erro === 'canal';
        if (resultado.erro && resultado.erro !== 'rede') aviso(mensagemDoErro(resultado.erro));
        if (!resultado.erro && estado.chaveDeAssinatura !== null) await enviarControles();
        await atualizarEstadoDaFila(resultado.erro);
    } finally {
        estado.enviando = false;
    }
}

// Sinais para o Apps Script (inscrição, pular, acompanhar, desacompanhar): vão depois dos envelopes.
async function controlar(acao, dados) {
    // Controles não levam dado de saúde: endpoint do push, ids de lembrete e horários.
    const controles = (await banco.ler('controles')) ?? [];
    controles.push({ acao, dados, criado: Date.now() });
    await banco.gravar('controles', controles.slice(-50));
}

async function enviarControles() {
    const controles = (await banco.ler('controles')) ?? [];
    const restantes = [];
    for (const [indice, controle] of controles.entries()) {
        const resposta = await chamarScript({
            endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: controle.acao, dados: JSON.stringify(controle.dados),
        });
        if (resposta.ok) await banco.gravar('contato', Date.now());
        if (!resposta.ok && ['rede', 'resposta', 'interno', 'limite', 'tempo'].includes(resposta.erro)) {
            restantes.push(...controles.slice(indice));
            break;
        }
    }
    await banco.gravar('controles', restantes);
}

// ------------------------------------------------- lembretes e alertas --

async function ativarAvisos() {
    if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) {
        aviso('Este iPhone não oferece notificações para a página. Abra o Medaz pela tela de início (iOS 16.4 ou mais novo).');

        return;
    }
    const vapid = estado.resumo?.avisos?.vapid;
    if (!vapid) {
        aviso('Abra o Medaz no computador (ele publica a configuração dos lembretes) e tente de novo.');

        return;
    }
    if (await Notification.requestPermission() !== 'granted') {
        aviso('Sem permissão para notificar. Libere em Ajustes → Notificações → Medaz.');

        return;
    }
    await inscrever(vapid);
    aviso('Lembretes e alertas ligados.');
    mostrarAjustes();
}

async function inscrever(vapid) {
    const registro = await navigator.serviceWorker.ready;
    const atual = await registro.pushManager.getSubscription();
    if (atual) await atual.unsubscribe();
    const inscricao = await registro.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deBase64url(vapid) });
    await controlar('inscrever', { endpoint: inscricao.endpoint });
    await banco.gravar('vapidInscrito', vapid);
    enviarFila();
}

/** Depois de cada medição: lembretes pulados, "2 h depois" agendado e alertas (regra em periodos.js). */
async function sinaisDaMedicao(conteudo, faixa, alertas = 'apagados') {
    const plano = planejarSinais({
        conteudo,
        faixa,
        alertas,
        agora: Date.now(),
        lembretes: estado.resumo?.avisos?.lembretes ?? [],
        acompanhamentos: (await banco.ler('acompanhamentos')) ?? [],
        inscrito: Boolean(await banco.ler('vapidInscrito')),
        novoId,
    });

    // Sem o valor: o service worker lê isto com a página bloqueada e o aviso aparece na tela de bloqueio.
    await banco.gravar('acompanhamentos', plano.acompanhamentos);
    estado.acompanhamentos = plano.acompanhamentos;
    if (plano.desacompanhar.length) await controlar('desacompanhar', { ids: plano.desacompanhar });
    if (plano.pular) {
        const chave = `pulados:${plano.pular.dia}`;
        const pulados = (await banco.ler(chave)) ?? [];
        await banco.gravar(chave, [...new Set([...pulados, ...plano.pular.ids])]);
        await controlar('pular', plano.pular);
    }
    for (const acompanhamento of plano.acompanhar) await controlar('acompanhar', acompanhamento);

    return plano;
}

async function buscarResumo() {
    if (!estado.canal || !estado.chaveDeCifra) return;
    const resposta = await chamarScript({ endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: 'resumo', dados: '' });
    if (resposta.ok) {
        await banco.gravar('contato', Date.now());
        estado.revogado = false;
    }
    if (resposta.ok && resposta.envelope) {
        try {
            const aberto = await decifrar(estado.chaveDeCifra, estado.canal, resposta.envelope);
            if (aberto.tipo === 'resumo' && estado.cofre) {
                aplicarResumo(aberto.conteudo);
                await banco.gravar('resumo', await selar(estado.cofre, 'resumo', aberto.conteudo));
            }
        } catch {
            // resumo de outro pareamento ou estragado: fica o que já havia
        }
    } else if (resposta.erro === 'canal') {
        estado.revogado = true;
    }
}

function aplicarResumo(resumo) {
    estado.resumo = resumo;
    // Para o service worker montar o lembrete com a página bloqueada: só id, período, nome e hora.
    const lembretes = (resumo?.avisos?.lembretes ?? []).map(({ id, periodo, rotulo, hora }) => ({ id, periodo, rotulo, hora }));
    banco.gravar('lembretes', lembretes).catch(() => {});
    const vapid = resumo?.avisos?.vapid;
    if (vapid && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        banco.ler('vapidInscrito').then((inscrito) => { if (inscrito && inscrito !== vapid) inscrever(vapid).catch(() => {}); });
    }
    if (Array.isArray(resumo?.periodos) && resumo.periodos.length) estado.periodos = resumo.periodos;
    if (resumo?.metas) estado.metas = { ...METAS_PADRAO, ...resumo.metas };
}

// --------------------------------------------------------------- medição --

function abrirOpcional(botao, bloco, aberto) {
    bloco.hidden = !aberto;
    botao.setAttribute('aria-expanded', String(aberto));
    botao.replaceChildren(icone(aberto ? 'menos' : 'mais'), document.createTextNode(botao.dataset.rotulo));
}

function abrirMedicao() {
    $('medicao-valor').value = '';
    $('medicao-valor').dataset.aberta = '1';
    $('medicao-observacao').value = '';
    $('medicao-insulina-unidades').value = '';
    $('medicao-tratamento').value = '';
    $('medicao-erro').textContent = '';
    abrirOpcional($('abrir-dose'), $('bloco-dose'), false);
    abrirOpcional($('abrir-nota'), $('bloco-nota'), false);
    preencherAgora('medicao');
    const sugerido = sugestao(new Date());
    estado.medicao = { periodo: sugerido, escolhido: false, sugerido, tipo: tipoDeInsulinaProvavel(new Date(), estado.resumo?.basal_habitual), finalidade: 'refeicao', local: null, sintomas: null, ajuda: 'nao' };
    $('medicao-insulina-nome').value = nomeDaInsulina(estado.medicao.tipo);
    desenharPerguntasDaHipo('medicao', estado.medicao);
    avisarQuemAcompanha('medicao-aviso-monitor');
    $('ir-hipo').hidden = !hipoSemMedicaoDisponivel();
    desenharPeriodosDaMedicao();
    desenharTipoDaMedicao();
    previaDaFaixa();
}

function desenharPeriodosDaMedicao() {
    desenharEscolhas($('medicao-periodos'), opcoesDePeriodo(estado.medicao.sugerido), estado.medicao.periodo, (valor) => {
        estado.medicao.periodo = valor;
        estado.medicao.escolhido = true;
        desenharPeriodosDaMedicao();
        previaDaFaixa();
    }, { sugerido: estado.medicao.sugerido });
}

function desenharTipoDaMedicao() {
    desenharEscolhas($('medicao-insulina-tipo'), Object.entries(registros.TIPOS_DE_INSULINA), estado.medicao.tipo, (valor) => {
        trocarNome($('medicao-insulina-nome'), estado.medicao.tipo, valor);
        estado.medicao.tipo = valor;
        desenharTipoDaMedicao();
    });
    $('medicao-insulina-finalidade').hidden = estado.medicao.tipo !== 'rapida';
    desenharEscolhas($('medicao-insulina-finalidade'), Object.entries(registros.FINALIDADES_DA_INSULINA), estado.medicao.finalidade, (valor) => {
        estado.medicao.finalidade = valor;
        desenharTipoDaMedicao();
    });
    desenharLocais($('medicao-insulina-local'), estado.medicao);
}

/** Os 8 locais (região e lado) e "Sem local" (etapa 17). */
function desenharLocais(caixa, alvo) {
    desenharEscolhas(caixa, [[null, 'Sem local'], ...Object.entries(registros.LOCAIS_DE_APLICACAO)], alvo.local, (valor) => {
        alvo.local = valor;
        desenharLocais(caixa, alvo);
    });
}

/** Os atalhos do tratamento da hipo: um toque junta ao texto. */
function desenharAtalhos(caixa, campo, extras = []) {
    caixa.replaceChildren();
    for (const atalho of [...registros.ATALHOS_DO_TRATAMENTO, ...extras]) {
        const botao = elemento('button', null, atalho);
        botao.type = 'button';
        botao.addEventListener('click', () => { campo.value = registros.juntarAtalho(campo.value, atalho); });
        caixa.append(botao);
    }
}

/** O bloco do tratamento só aparece com o valor abaixo da hipo das metas. */
function mostrarTratamento(bloco, texto) {
    const valor = Number(texto);
    bloco.hidden = !(/^\d{2,3}$/.test(texto) && valor >= 20 && valor < Number(estado.metas.hipo));
}

/** "Insulina rápida (correção) 2 U": o resumo da fila diz a finalidade quando houve correção. */
function resumoDaDose(c) {
    if (c.tipo === 'basal') return `Insulina basal ${c.unidades} U`;
    const finalidade = c.finalidade && c.finalidade !== 'refeicao' ? ` (${registros.FINALIDADES_DA_INSULINA[c.finalidade].toLowerCase()})` : '';

    return `Insulina rápida${finalidade} ${c.unidades} U`;
}

function previaDaFaixa() {
    const texto = $('medicao-valor').value;
    const valor = Number(texto);
    mostrarEra('medicao-era', texto, estado.edicao?.item.d.valor);
    if (/^\d{2,3}$/.test(texto) && valor >= 20 && valor <= 600) {
        chip($('medicao-faixa'), classificar(valor, estado.medicao.periodo, estado.metas));
    } else {
        $('medicao-faixa').hidden = true;
    }
    mostrarTratamento($('bloco-tratamento'), texto);
}

function passoDoValor(delta) {
    const atual = Number($('medicao-valor').value);
    const base = Number.isFinite(atual) && atual > 0 ? atual : 100;
    $('medicao-valor').value = String(Math.min(600, Math.max(20, $('medicao-valor').value === '' ? base : base + delta)));
    previaDaFaixa();
}

async function enviarMedicao() {
    const botao = $('botao-enviar-medicao');
    if (botao.disabled) return;
    if (estado.edicao) {
        const r = registros.medicao({ momento: momentoDoFormulario('medicao'), valor: $('medicao-valor').value, periodo: estado.medicao.periodo, observacao: $('medicao-observacao').value, tratamento: $('medicao-tratamento').value, hipo: estado.metas.hipo, sintomas: estado.medicao.sintomas ?? '', ajuda: estado.medicao.ajuda });
        await salvarCorrecao(botao, 'medicao', r);

        return;
    }
    const momento = momentoDoFormulario('medicao');
    const periodo = estado.medicao.periodo;
    const r = registros.medicao({ momento, valor: $('medicao-valor').value, periodo, observacao: $('medicao-observacao').value, tratamento: $('medicao-tratamento').value, hipo: estado.metas.hipo, sintomas: estado.medicao.sintomas ?? '', ajuda: estado.medicao.ajuda });
    let dose = null;
    if (!$('bloco-dose').hidden && $('medicao-insulina-unidades').value.trim() !== '') {
        dose = registros.insulina({ momento, tipo: estado.medicao.tipo, unidades: $('medicao-insulina-unidades').value, nome: $('medicao-insulina-nome').value, periodo: periodo ?? undefined, finalidade: estado.medicao.finalidade, local: estado.medicao.local });
    }
    const erros = { ...(r.ok ? {} : r.erros), ...(dose && !dose.ok ? dose.erros : {}) };
    if (Object.keys(erros).length) {
        $('medicao-erro').textContent = Object.values(erros).join(' ');

        return;
    }
    if (dose?.conteudo.tipo === 'basal' && !(await confirmarBasal(dose.conteudo.aplicado_em))) return;

    botao.disabled = true;
    try {
        const faixa = classificar(r.conteudo.valor, r.conteudo.periodo, estado.metas);
        const rotulo = rotuloDoPeriodo(r.conteudo.periodo, estado.periodos);
        const anterior = await glicemiaAnterior(momento);
        await enfileirar('medicao', r.conteudo, { resumo: rotulo, valor: r.conteudo.valor, faixa, momento });
        await prepararAlertas({ em: momento, valor: r.conteudo.valor, periodo: r.conteudo.periodo, rotulo, tratamento: r.conteudo.tratamento ?? null, sintomas: r.conteudo.sintomas ?? null, ajuda: r.conteudo.ajuda === true }, anterior, faixa);
        if (dose) await enfileirar('insulina', dose.conteudo, { resumo: resumoDaDose(dose.conteudo), momento, ...(dose.conteudo.tipo === 'basal' ? { basalEm: dose.conteudo.aplicado_em } : {}) });
        const plano = await sinaisDaMedicao(r.conteudo, faixa);
        delete $('medicao-valor').dataset.aberta;

        const depois = plano.acompanhar.find((a) => a.tipo === 'depois');
        if (faixa === 'hipo' || faixa === 'hipo_grave') {
            aviso(`Hipoglicemia: trate (ex.: 15 g de carboidrato de ação rápida) e meça de novo em 15 minutos.${r.conteudo.ajuda ? ' Com ajuda de outra pessoa, conta como hipo nível 3: leve ao seu médico.' : ''}`);
        } else if (faixa === 'muito_acima') {
            aviso('Glicemia muito alta: siga o plano do seu médico. Com náusea, vômito ou mal-estar, procure atendimento.');
        } else if (depois) {
            aviso(`Guardado e cifrado. O lembrete do 2 h depois fica para as ${horaDe(new Date(depois.em))}.`);
        } else {
            aviso('Guardado e cifrado. Enviando…');
        }
        mostrar('inicio');
        enviarAlertas();
        enviarFila();
    } finally {
        botao.disabled = false;
    }
}

// -------------------------------------------------------------- refeição --

/** O Apps Script aceita o envelope de refeição a partir da versão 7 (o computador avisa no resumo). */
function refeicaoDisponivel() {
    return estado.resumo?.refeicoes?.aceita === true;
}

function abrirRefeicao() {
    if (!refeicaoDisponivel()) {
        aviso('Para lançar refeições pelo iPhone, atualize o Apps Script para a versão 7 no computador (Celular → iPhone) e sincronize.');
        mostrar('inicio');

        return;
    }
    preencherAgora('refeicao');
    for (const id of ['refeicao-descricao', 'refeicao-glicemia', 'refeicao-unidades', 'refeicao-observacao']) $(id).value = '';
    $('refeicao-nome').value = nomeDaInsulina('rapida');
    $('refeicao-erro').textContent = '';
    abrirOpcional($('abrir-nota-refeicao'), $('bloco-nota-refeicao'), false);
    estado.refeicao = { tipo: sugerirRefeicao(new Date(), estado.periodos), escolhido: false, momento: 'antes', correcao: 'nao', insulinaEm: null, horaTocada: false, local: null, candidatas: [], ultima: null, ultimaTocada: false, sintomas: null, ajuda: 'nao' };
    $('refeicao-tratamento').value = '';
    desenharPerguntasDaHipo('refeicao', estado.refeicao);
    avisarQuemAcompanha('refeicao-aviso-monitor');
    $('refeicao-espera').hidden = true;
    desenharRefeicao();
    desenharCostume();
    previaDaRefeicao();
    candidatasDaUltima().then((lista) => {
        if (estado.edicao) return; // corrigindo: a última glicemia considerada não muda daqui
        estado.refeicao.candidatas = lista;
        desenharUltima();
    });
}

/**
 * As glicemias que podem valer como "antes" (etapa 19): as deste iPhone (enviadas ou na
 * fila, com a hora da glicemia) e a última do resumo do computador.
 */
async function candidatasDaUltima() {
    const locais = (await itensLocais())
        .filter((e) => (e.tipo === 'medicao' || e.tipo === 'refeicao') && e.momento && Number.isFinite(Number(e.valor)))
        .map((e) => ({ medido_em: e.momento, valor: Number(e.valor), rotulo: e.resumo }));
    const doResumo = estado.resumo?.ultima;

    return doResumo?.medido_em ? [...locais, { medido_em: doResumo.medido_em, valor: Number(doResumo.valor), rotulo: doResumo.rotulo }] : locais;
}

/**
 * "Considerar a última glicemia": aparece sem glicemia digitada e com uma medição de até
 * 30 min antes do começo; até 15 min, vem marcada (até a pessoa mexer).
 */
function desenharUltima() {
    const r = estado.refeicao;
    const caixa = $('refeicao-ultima');
    r.ultima = $('refeicao-glicemia').value.trim() === '' ? registros.ultimaGlicemia(r.candidatas, momentoDoFormulario('refeicao')) : null;
    caixa.hidden = !r.ultima;
    if (!r.ultima) return;
    const quando = r.ultima.minutos === 0 ? 'na hora de comer' : `${r.ultima.minutos} min antes de comer`;
    $('refeicao-ultima-texto').textContent = `${r.ultima.valor} mg/dL às ${r.ultima.medido_em.slice(11, 16)} (${quando})`;
    if (!r.ultimaTocada) $('refeicao-usar-ultima').checked = r.ultima.marcada;
}

function desenharRefeicao() {
    desenharEscolhas($('refeicao-tipo'), Object.entries(registros.TIPOS_DE_REFEICAO), estado.refeicao.tipo, (valor) => {
        Object.assign(estado.refeicao, { tipo: valor, escolhido: true });
        desenharRefeicao();
        previaDaRefeicao();
    });
    desenharEscolhas($('refeicao-momento'), Object.entries(registros.MOMENTOS_DA_INSULINA), estado.refeicao.momento, (valor) => {
        estado.refeicao.momento = valor;
        desenharRefeicao();
        aplicarEspera();
    });
    desenharEscolhas($('refeicao-correcao'), Object.entries(registros.CORRECAO_DA_REFEICAO), estado.refeicao.correcao, (valor) => {
        estado.refeicao.correcao = valor;
        desenharRefeicao();
    });
    desenharLocais($('refeicao-local'), estado.refeicao);
}

/** As refeições de costume (do computador) viram atalhos: um toque preenche o que comeu. */
function desenharCostume() {
    const caixa = $('refeicao-costume');
    caixa.replaceChildren();
    for (const texto of (estado.resumo?.refeicoes?.costume ?? []).slice(0, 8)) {
        const botao = elemento('button', null, texto);
        botao.type = 'button';
        botao.addEventListener('click', () => { $('refeicao-descricao').value = texto; });
        caixa.append(botao);
    }
    caixa.hidden = caixa.children.length === 0;
}

/**
 * A espera do costume (etapa 16), como no PC: com a rápida antes de comer e o horário
 * intocado, a insulina fica na hora do lançamento e o "Começou a comer" anda a espera,
 * à vista, com a nota. Se a rápida deixa de ser antes (ou some), volta.
 */
function aplicarEspera() {
    const r = estado.refeicao;
    const espera = Number(estado.resumo?.refeicoes?.espera ?? 0);
    if (r.horaTocada || !espera) return;
    const antesDeComer = $('refeicao-unidades').value.trim() !== '' && r.momento === 'antes';
    if (antesDeComer && !r.insulinaEm) {
        const lancamento = dataDoFormulario('refeicao');
        const comeco = registros.comecoDaRefeicao(lancamento, espera);
        if (!comeco) return;
        r.insulinaEm = lancamento;
        $('refeicao-data').value = dataDe(comeco);
        $('refeicao-hora').value = horaDe(comeco);
        $('refeicao-espera').textContent = `Começa às ${horaDe(comeco)}: ${espera} min depois da insulina (${horaDe(lancamento)}), o seu costume. Mude a hora se hoje foi diferente.`;
        $('refeicao-espera').hidden = false;
    } else if (!antesDeComer && r.insulinaEm) {
        $('refeicao-data').value = dataDe(r.insulinaEm);
        $('refeicao-hora').value = horaDe(r.insulinaEm);
        r.insulinaEm = null;
        $('refeicao-espera').hidden = true;
    }
    mostrarQuando('refeicao');
    desenharUltima();
}

/** A pessoa mexeu no horário: a espera não mexe mais nele. */
function pararEspera() {
    estado.refeicao.horaTocada = true;
    estado.refeicao.insulinaEm = null;
    $('refeicao-espera').hidden = true;
}

function previaDaRefeicao() {
    const texto = $('refeicao-glicemia').value;
    const valor = Number(texto);
    mostrarEra('refeicao-era', texto, estado.edicao?.item.d.glicemia);
    if (/^\d{2,3}$/.test(texto) && valor >= 20 && valor <= 600) {
        chip($('refeicao-faixa'), classificar(valor, PERIODO_ANTES_DA_REFEICAO[estado.refeicao.tipo] ?? null, estado.metas));
    } else {
        $('refeicao-faixa').hidden = true;
    }
    mostrarTratamento($('bloco-tratamento-refeicao'), texto);
    desenharUltima();
}

async function enviarRefeicao() {
    const botao = $('botao-enviar-refeicao');
    if (botao.disabled) return;
    const momento = momentoDoFormulario('refeicao');
    if (estado.edicao) {
        await salvarCorrecao(botao, 'refeicao', registros.refeicao({
            momento,
            tipo: estado.refeicao.tipo,
            descricao: $('refeicao-descricao').value,
            glicemia: $('refeicao-glicemia').value,
            unidades: $('refeicao-unidades').value,
            insulinaMomento: estado.refeicao.momento,
            nome: $('refeicao-nome').value,
            correcao: estado.refeicao.correcao === 'sim',
            aplicadoEm: aplicadoNaCorrecao(momento),
            local: estado.refeicao.local,
            tratamento: $('refeicao-tratamento').value,
            hipo: estado.metas.hipo,
            sintomas: estado.refeicao.sintomas ?? '',
            ajuda: estado.refeicao.ajuda,
            observacao: $('refeicao-observacao').value,
        }));

        return;
    }
    const r = registros.refeicao({
        momento,
        tipo: estado.refeicao.tipo,
        descricao: $('refeicao-descricao').value,
        glicemia: $('refeicao-glicemia').value,
        unidades: $('refeicao-unidades').value,
        insulinaMomento: estado.refeicao.momento,
        nome: $('refeicao-nome').value,
        correcao: estado.refeicao.correcao === 'sim',
        aplicadoEm: estado.refeicao.insulinaEm ? registros.momentoLocal(estado.refeicao.insulinaEm) : undefined,
        local: estado.refeicao.local,
        tratamento: $('refeicao-tratamento').value,
        hipo: estado.metas.hipo,
        sintomas: estado.refeicao.sintomas ?? '',
        ajuda: estado.refeicao.ajuda,
        observacao: $('refeicao-observacao').value,
        glicemiaAnterior: estado.refeicao.ultima && $('refeicao-usar-ultima').checked ? estado.refeicao.ultima : undefined,
    });
    if (!r.ok) {
        $('refeicao-erro').textContent = Object.values(r.erros).join(' ');

        return;
    }
    $('refeicao-erro').textContent = '';

    botao.disabled = true;
    try {
        const c = r.conteudo;
        const periodo = PERIODO_ANTES_DA_REFEICAO[c.tipo] ?? null;
        const faixa = c.glicemia !== undefined ? classificar(c.glicemia, periodo, estado.metas) : null;
        const partes = [registros.TIPOS_DE_REFEICAO[c.tipo], c.descricao, c.unidades ? `rápida ${c.unidades} U${c.correcao ? ' com correção' : ''}` : null].filter(Boolean);
        // A glicemia antes foi medida antes da insulina e nunca fica no futuro (como no PC).
        const agoraLocal = registros.momentoLocal(new Date());
        const daGlicemia = [c.comido_em, c.aplicado_em ?? c.comido_em, agoraLocal].sort()[0];
        const anterior = c.glicemia !== undefined ? await glicemiaAnterior(daGlicemia) : null;
        await enfileirar('refeicao', c, { resumo: partes.join(' · '), valor: c.glicemia, faixa, momento: daGlicemia });
        if (c.glicemia !== undefined) {
            await prepararAlertas({ em: daGlicemia, valor: c.glicemia, periodo, rotulo: rotuloDoPeriodo(periodo, estado.periodos), tratamento: c.tratamento ?? null, sintomas: c.sintomas ?? null, ajuda: c.ajuda === true }, anterior, faixa);
        }
        // O "2 h depois" conta do início da refeição; os alertas pendentes só somem se houve glicemia.
        const plano = await sinaisDaMedicao({ medido_em: c.comido_em, periodo }, faixa, c.glicemia !== undefined ? 'apagar' : 'manter');

        const depois = plano.acompanhar.find((a) => a.tipo === 'depois');
        if (faixa === 'hipo' || faixa === 'hipo_grave') {
            aviso('Hipoglicemia: trate (ex.: 15 g de carboidrato de ação rápida) e meça de novo em 15 minutos.');
        } else if (faixa === 'muito_acima') {
            aviso('Glicemia muito alta: siga o plano do seu médico. Com náusea, vômito ou mal-estar, procure atendimento.');
        } else if (depois) {
            aviso(`Refeição guardada e cifrada. O lembrete do 2 h depois fica para as ${horaDe(new Date(depois.em))}.`);
        } else {
            aviso('Refeição guardada e cifrada. Enviando…');
        }
        mostrar('inicio');
        enviarAlertas();
        enviarFila();
    } finally {
        botao.disabled = false;
    }
}

// ------------------------------------------------ a hipo (etapa 22) --

/** "Sentiu os sintomas?" (sim, não senti ou sem resposta) e "Precisou de ajuda?" (nível 3). */
function desenharPerguntasDaHipo(prefixo, alvo) {
    desenharEscolhas($(`${prefixo}-sintomas`), [['sim', 'Sim'], ['nao', 'Não senti']], alvo.sintomas, (valor) => {
        alvo.sintomas = alvo.sintomas === valor ? null : valor; // tocar de novo desfaz
        desenharPerguntasDaHipo(prefixo, alvo);
    });
    const ajuda = $(`${prefixo}-ajuda`);
    if (!ajuda) return;
    desenharEscolhas(ajuda, [['nao', 'Não'], ['sim', 'Sim']], alvo.ajuda, (valor) => {
        alvo.ajuda = valor;
        desenharPerguntasDaHipo(prefixo, alvo);
    });
}

/** O Apps Script aceita a hipo sem medição e os alertas a partir da versão 10. */
function hipoSemMedicaoDisponivel() {
    return estado.resumo?.monitor?.aceita === true;
}

function abrirHipo() {
    if (!hipoSemMedicaoDisponivel()) {
        aviso('Para lançar a hipo sem medição pelo iPhone, atualize o Apps Script para a versão 10 no computador (Celular → iPhone) e sincronize.');

        return;
    }
    preencherAgora('hipo');
    for (const id of ['hipo-tratamento', 'hipo-observacao']) $(id).value = '';
    $('hipo-erro').textContent = '';
    estado.hipo = { sintomas: null };
    desenharPerguntasDaHipo('hipo', estado.hipo);
}

async function enviarHipo() {
    const botao = $('botao-enviar-hipo');
    if (botao.disabled) return;
    const r = registros.hipoSemMedicao({ momento: momentoDoFormulario('hipo'), tratamento: $('hipo-tratamento').value, sintomas: estado.hipo.sintomas ?? '', observacao: $('hipo-observacao').value });
    if (!r.ok) {
        $('hipo-erro').textContent = Object.values(r.erros).join(' ');

        return;
    }
    $('hipo-erro').textContent = '';
    botao.disabled = true;
    try {
        await enfileirar('hipo', r.conteudo, { resumo: 'Hipo sem medição (nível 3)', momento: r.conteudo.ocorrido_em });
        aviso('Hipo guardada e cifrada. Conta como nível 3: leve ao seu médico, para rever o plano da hipo e o glucagon.');
        mostrar('inicio');
        enviarFila();
    } finally {
        botao.disabled = false;
    }
}

// ------------------------------------- alertas a quem acompanha (etapa 22) --

const juntarNomes = (nomes) => (nomes.length <= 1 ? nomes.join('') : `${nomes.slice(0, -1).join(', ')} e ${nomes.at(-1)}`);

/** Os Monitores ativos, do resumo do computador (com o Apps Script na versão 10). */
function monitoresAtivos() {
    const m = estado.resumo?.monitor;
    if (m?.aceita !== true || !Array.isArray(m.monitores)) return [];

    return m.monitores.filter((x) => /^[A-Za-z0-9_-]{22}$/.test(x?.canal ?? '') && typeof x.k === 'string');
}

/** "Ana recebe um alerta desta hipo ao enviar." no bloco da hipo. */
function avisarQuemAcompanha(id) {
    const nomes = monitoresAtivos().map((m) => m.nome || 'Monitor');
    $(id).hidden = nomes.length === 0;
    $(id).replaceChildren(icone('pessoas'), document.createTextNode(`${juntarNomes(nomes)} ${nomes.length === 1 ? 'recebe' : 'recebem'} um alerta desta hipo ao enviar.`));
}

/** A glicemia anterior (deste iPhone ou a última do computador), para "saiu da hipo". */
async function glicemiaAnterior(momento) {
    const candidatas = await candidatasDaUltima();

    return candidatas
        .filter((c) => c.medido_em < momento)
        .sort((a, b) => b.medido_em.localeCompare(a.medido_em))
        .map((c) => ({ em: c.medido_em, valor: c.valor }))[0] ?? null;
}

/**
 * Monta o alerta da medição (regra em monitor.js, igual à do PC) e cifra com a chave de cada
 * Monitor: o mesmo id para todos. Vai selado no cofre até sair, antes da fila.
 */
async function prepararAlertas(medicao, anterior, faixa) {
    const monitores = monitoresAtivos();
    const regras = Monitor();
    if (!monitores.length || !regras || !estado.cofre) return;
    const { conteudo, avisar, seguir_em: seguirEm } = regras.alertaDaMedicao({
        medicao, anterior, faixa, metas: estado.metas, opcoes: estado.resumo.monitor.opcoes, nome: estado.resumo.monitor.nome, agora: Date.now(),
    });
    await cifrarParaOsMonitores(conteudo, avisar, seguirEm);
}

/** Cifra o alerta com a chave de cada Monitor (o mesmo id para todos) e guarda selado até sair. */
async function cifrarParaOsMonitores(conteudo, avisar, seguirEm = null) {
    const monitores = monitoresAtivos();
    if (!monitores.length || !estado.cofre) return;
    const id = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const alertas = [];
    for (const monitor of monitores) {
        let bytes;
        try {
            bytes = deBase64url(monitor.k);
            const chave = await chaveDeCifra(bytes);
            alertas.push({ canal: monitor.canal, envelope: await cifrar(chave, monitor.canal, 'alerta', conteudo, id), avisar, ...(seguirEm ? { seguir_em: seguirEm } : {}) });
        } catch {
            // chave estragada: esse Monitor fica sem o alerta
        } finally {
            bytes?.fill(0);
        }
    }
    if (!alertas.length) return;
    const lista = (await banco.ler('alertas')) ?? [];
    lista.push({ id, criado: Date.now(), selado: await selar(estado.cofre, `alerta:${id}`, alertas) });
    await banco.gravar('alertas', lista.slice(-20));
}

async function enviarAlertasUmaVez() {
    const lista = (await banco.ler('alertas')) ?? [];
    if (!lista.length || !estado.cofre) return;
    const tratados = new Set();
    for (const item of lista) {
        if (estado.chaveDeAssinatura === null) break; // bloqueou: segue no desbloqueio
        if (Date.now() - item.criado > ALERTA_VALE_MS) {
            tratados.add(item.id);
            continue;
        }
        let alertas;
        try {
            alertas = await abrir(estado.cofre, `alerta:${item.id}`, item.selado);
        } catch {
            tratados.add(item.id);
            continue;
        }
        const resposta = await chamarScript({ endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: 'alertar', dados: JSON.stringify({ alertas }) });
        if (!resposta.ok && ['rede', 'resposta', 'interno', 'limite', 'tempo'].includes(resposta.erro)) break;
        tratados.add(item.id);
    }
    // Relê: um alerta novo pode ter entrado enquanto estes saíam.
    const atual = (await banco.ler('alertas')) ?? [];
    await banco.gravar('alertas', atual.filter((item) => !tratados.has(item.id)));
}

async function enviarAlertas() {
    if (estado.alertando) {
        estado.alertarDeNovo = true;

        return;
    }
    estado.alertando = true;
    try {
        do {
            estado.alertarDeNovo = false;
            await enviarAlertasUmaVez();
        } while (estado.alertarDeNovo);
    } catch {
        // sem internet ou bloqueado: tenta de novo no próximo envio
    } finally {
        estado.alertando = false;
    }
}

// -------------------------------------------- Monitor: quem acompanha (etapa 22) --

const nomeDoAcompanhado = () => estado.monitor.nome || estado.monitor.resumo?.nome || '';

/** Guarda as chaves do QR do Monitor. Não manda envelope: o computador vê pelo Apps Script. */
async function concluirMonitor(prf, credencial, sal) {
    const pacote = estado.pacote;
    const cofre = await chaveDoCofre(prf);
    // Não exportáveis e fora do cofre (combinado): o service worker abre os alertas com elas.
    const cifra = await chaveDeCifra(pacote.chaveDeCifra);
    const assinatura = await chaveHmac(pacote.chaveDeAssinatura);
    const acesso = { credencial, sal: base64url(sal) };
    const dados = { nome: pacote.nome, telefone: '' };

    await banco.apagarTudo();
    await banco.gravar('modo', 'monitor');
    await banco.gravar('acesso', acesso);
    await banco.gravar('monitorChaves', { cifra, assinatura });
    await banco.gravar('monitorDados', await selar(cofre, 'monitor', dados));
    await banco.gravar('canal', pacote.canal);
    await banco.gravar('endereco', pacote.endereco);
    await banco.gravar('pareadoEm', Date.now());
    esquecerPacote();

    Object.assign(estado, { modo: 'monitor', canal: pacote.canal, endereco: pacote.endereco, cofre, acesso, revogado: false });
    Object.assign(estado.monitor, { chaveDeCifra: cifra, chaveDeAssinatura: assinatura, nome: dados.nome, telefone: '', resumo: null, alertas: [], atualizadoEm: null });
    mostrar('monitor');
    aviso(`Pronto: este iPhone acompanha ${dados.nome || 'a pessoa'}. Agora ative os alertas.`);
    await atualizarMonitor({ primeira: true });
    vigiarMonitor();
}

async function abrirMonitor(cofre) {
    const chaves = await banco.ler('monitorChaves');
    if (!chaves?.cifra || !chaves?.assinatura) throw Object.assign(new Error('sem chaves'), { codigo: 'nao_abre' });
    const dados = await abrir(cofre, 'monitor', await banco.ler('monitorDados'));
    let guardado = null;
    try {
        guardado = await abrir(cofre, 'monitor-resumo', await banco.ler('monitorResumo'));
    } catch {
        // ainda sem nada guardado: vem na primeira atualização
    }
    Object.assign(estado.monitor, {
        chaveDeCifra: chaves.cifra, chaveDeAssinatura: chaves.assinatura, nome: dados.nome ?? '', telefone: dados.telefone ?? '',
        resumo: guardado?.resumo ?? null, alertas: guardado?.alertas ?? [], atualizadoEm: guardado?.atualizadoEm ?? null,
    });
}

async function guardarDadosDoMonitor() {
    if (!estado.cofre) return;
    await banco.gravar('monitorDados', await selar(estado.cofre, 'monitor', { nome: estado.monitor.nome, telefone: estado.monitor.telefone }));
}

/** Com a tela aberta, busca a cada minuto (o push cuida de quando está fechada). */
function vigiarMonitor() {
    clearInterval(estado.monitor.relogio);
    estado.monitor.relogio = setInterval(() => {
        if (document.visibilityState === 'visible') atualizarMonitor();
    }, ATUALIZAR_O_MONITOR_MS);
    atualizarMonitor();
}

async function atualizarMonitor({ primeira = false } = {}) {
    const m = estado.monitor;
    if (estado.modo !== 'monitor' || !estado.cofre || !m.chaveDeAssinatura || m.buscando || !Monitor()) return;
    m.buscando = true;
    try {
        const r = await Monitor().buscar({ endereco: estado.endereco, chaveDeCifra: m.chaveDeCifra, chaveDeAssinatura: m.chaveDeAssinatura, canal: estado.canal });
        m.semRede = !r.ok && r.erro === 'rede';
        estado.revogado = !r.ok && r.erro === 'canal';
        if (r.ok && estado.cofre) {
            Object.assign(m, { resumo: r.resumo ?? m.resumo, alertas: r.alertas, atualizadoEm: Date.now() });
            if (r.resumo?.nome && r.resumo.nome !== m.nome) {
                m.nome = r.resumo.nome;
                await guardarDadosDoMonitor();
            }
            await banco.gravar('monitorResumo', await selar(estado.cofre, 'monitor-resumo', { resumo: m.resumo, alertas: m.alertas, atualizadoEm: m.atualizadoEm }));
            await banco.gravar('monitorContato', Date.now());
            // No pareamento, o que já havia não vira notificação.
            if (primeira) await banco.gravar('monitorAvisados', r.alertas.map((a) => a.id));
            const vapid = r.resumo?.vapid;
            if (vapid && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                const inscrito = await banco.ler('vapidInscrito');
                if (inscrito && inscrito !== vapid) await inscreverMonitor(vapid).catch(() => {});
            }
        }
    } finally {
        m.buscando = false;
    }
    if (!$('tela-monitor').hidden) desenharMonitor();
    if (!$('tela-monitor-historico').hidden) desenharHistorico();
}

async function avisosDoMonitorLigados() {
    return Boolean(await banco.ler('vapidInscrito')) && typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

async function inscreverMonitor(vapid) {
    const registro = await navigator.serviceWorker.ready;
    const atual = await registro.pushManager.getSubscription();
    if (atual) await atual.unsubscribe();
    const inscricao = await registro.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deBase64url(vapid) });
    const resposta = await chamarScript({ endereco: estado.endereco, chaveDeAssinatura: estado.monitor.chaveDeAssinatura, canal: estado.canal, acao: 'inscrever', dados: JSON.stringify({ endpoint: inscricao.endpoint }) });
    if (!resposta.ok) throw new Error(mensagemDoErro(resposta.erro));
    await banco.gravar('vapidInscrito', vapid);
}

async function ativarAvisosDoMonitor() {
    if (!('Notification' in window) || !('PushManager' in window) || !('serviceWorker' in navigator)) {
        aviso('Este iPhone não oferece notificações para a página. Abra o Medaz pela tela de início (iOS 16.4 ou mais novo).');

        return;
    }
    const vapid = estado.monitor.resumo?.vapid;
    if (!vapid) {
        aviso(`O computador de ${nomeDoAcompanhado() || 'quem você acompanha'} ainda não publicou a configuração dos alertas. Peça para abrir o Medaz lá e tente de novo.`);

        return;
    }
    if (await Notification.requestPermission() !== 'granted') {
        aviso('Sem permissão para notificar. Libere em Ajustes → Notificações → Medaz.');

        return;
    }
    try {
        await inscreverMonitor(vapid);
        aviso('Alertas ligados: chegam na hora, mesmo com o Medaz fechado.');
    } catch (erro) {
        aviso(erro?.message || 'Não foi possível ligar os alertas agora.');
    }
    if (!$('tela-monitor').hidden) desenharMonitor();
    if (!$('tela-monitor-ajustes').hidden) mostrarAjustesDoMonitor();
}

const COR_DO_ESTADO = { hipo: 'hipo', ainda_hipo: 'hipo', sem_medicao_hipo: 'hipo', alta: 'alta', saiu: 'ok', ok: 'ok' };
const ICONE_DO_ESTADO = { hipo: 'alerta', alta: 'alerta', ok: 'check', neutro: 'relogio' };

function desenharMonitor() {
    const m = estado.monitor;
    const regras = Monitor();
    if (!regras || estado.modo !== 'monitor') return;
    const nome = nomeDoAcompanhado();
    const agora = Date.now();
    $('monitor-nome').textContent = nome || 'quem você acompanha';
    const e = regras.estadoDoMonitor({ resumo: m.resumo, alertas: m.alertas, agora, nome });
    const cor = COR_DO_ESTADO[e.tipo] ?? 'neutro';
    $('monitor-heroi').className = `heroi heroi-monitor ${cor}`;
    $('monitor-selo').replaceChildren(icone(ICONE_DO_ESTADO[cor]));
    $('monitor-titulo').textContent = e.titulo;
    const comValor = e.valor !== null && e.valor !== undefined;
    $('monitor-valor').hidden = !comValor;
    $('monitor-valor-numero').textContent = comValor ? String(e.valor) : '';
    $('monitor-texto').textContent = e.texto;
    $('monitor-guia-hipo').hidden = e.guia !== 'hipo';
    $('monitor-guia-alta').hidden = e.guia !== 'alta';
    $('monitor-guia-rodape').textContent = `Combinem o plano com o médico de ${nome || 'quem você acompanha'} e saibam onde fica o glucagon.`;

    const telefone = m.telefone.replace(/[^\d+]/g, '');
    $('monitor-ligar').hidden = telefone === '';
    if (telefone) {
        $('monitor-ligar').href = `tel:${telefone}`;
        $('monitor-ligar').className = cor === 'hipo' || cor === 'alta' ? 'botao principal' : 'botao';
        $('monitor-ligar-texto').textContent = `Ligar para ${nome || 'a pessoa'}`;
    }

    const rede = $('monitor-rede');
    rede.hidden = !m.semRede && !estado.revogado;
    rede.textContent = estado.revogado
        ? 'Este Monitor foi revogado no computador. Para voltar a acompanhar, toque em Parar de acompanhar (Ajustes) e leia um QR novo.'
        : `Sem internet neste iPhone. O que aparece aqui é de ${tempoDesde(m.atualizadoEm) ?? 'antes'}.`;
    avisosDoMonitorLigados().then((ligados) => { $('monitor-sem-avisos').hidden = ligados; });

    // As últimas: os alertas (cada medição manda um) e a última do resumo, sem repetir e sem o
    // que foi corrigido no iPhone (etapa 24).
    const lista = $('monitor-recentes');
    lista.replaceChildren();
    const vistos = new Set();
    const { eventos: doAlerta, foiCorrigido } = regras.eventosDoMonitor(m.alertas);
    const ultima = m.resumo?.ultima && !foiCorrigido({ em: m.resumo.ultima.em, valor: m.resumo.ultima.valor }) ? [m.resumo.ultima] : [];
    const eventos = [...doAlerta, ...ultima]
        .filter((c) => c && typeof c.em === 'string')
        .sort((a, b) => b.em.localeCompare(a.em));
    for (const c of eventos) {
        if (vistos.has(c.em) || vistos.size >= 5) continue;
        vistos.add(c.em);
        linhaDoDia(lista, { hora: regras.quando(c.em, agora), rotulo: c.rotulo || 'Medição', valor: c.valor ?? null, faixa: c.faixa ?? null });
    }
    if (!lista.children.length) lista.append(elemento('li', 'vazio', 'Nenhuma medição ainda.'));
    // O alerta de teste (1.9.1) não muda o estado: só confirma que chegou.
    const teste = m.alertas.map((a) => a.conteudo).filter((c) => c?.motivo === 'teste' && typeof c.em === 'string')
        .sort((a, b) => b.em.localeCompare(a.em))[0];
    const doTeste = teste && agora - regras.ms(teste.em) < 24 * 3600 * 1000 ? ` Alerta de teste recebido ${regras.quando(teste.em, agora)}.` : '';
    $('monitor-origem').textContent = m.atualizadoEm
        ? `Atualizado ${tempoDesde(m.atualizadoEm)}.${doTeste} Chega cifrado e só abre neste iPhone.`
        : 'Buscando o que há de novo…';
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

function etiqueta(classe, nomeDoIcone, texto) {
    const e = elemento('span', `etq ${classe}`);
    e.append(icone(nomeDoIcone), document.createTextNode(texto));

    return e;
}

/** Um cartão do histórico: o dia, o valor (ou "sem medição"), o horário e as etiquetas. */
function cartaoDoHistorico(item, { alta = false, metas = {} } = {}) {
    const cartao = elemento('div', 'hist');
    const dia = elemento('div', 'dia');
    dia.append(elemento('b', null, Number(item.em.slice(8, 10))), elemento('small', null, MESES_CURTOS[Number(item.em.slice(5, 7)) - 1] ?? ''));
    const meio = elemento('div', 'meio');
    const l1 = elemento('div', 'l1');
    if (item.sem_medicao) {
        l1.append(elemento('span', 'v sem', 'Sem medição'), document.createTextNode(` · ${item.em.slice(11, 16)}`));
    } else {
        l1.append(elemento('span', alta ? 'v alta' : 'v', item.valor), document.createTextNode(` mg/dL · ${item.em.slice(11, 16)}`));
    }
    const partes = [item.rotulo, item.tratamento ? `tratou com ${item.tratamento.toLowerCase()}` : null, item.minutos !== undefined && item.saiu_em ? `saiu em ${item.minutos} min` : null].filter(Boolean);
    meio.append(l1);
    if (partes.length) meio.append(elemento('div', 'l2', partes.join(' · ')));
    const etiquetas = elemento('div', 'etiquetas');
    if (alta) etiquetas.append(etiqueta('alta', 'alerta', `Acima de ${metas.muito_alto ?? 250}`));
    if (!alta && item.nivel === 2) etiquetas.append(etiqueta('n2', 'alerta', `Nível 2 (abaixo de ${metas.hipo_grave ?? 54})`));
    if (!alta && item.nivel === 3) etiquetas.append(etiqueta('n3', 'pessoas', 'Com ajuda (nível 3)'));
    if (!alta && item.sintomas === false) etiquetas.append(etiqueta('sem', 'olho-off', 'Não sentiu'));
    if (!alta && item.sem_medicao) etiquetas.append(etiqueta('semmed', 'relogio', 'Sem medição'));
    if (etiquetas.children.length) meio.append(etiquetas);
    cartao.append(dia, meio);

    return cartao;
}

function desenharHistorico() {
    const m = estado.monitor;
    if (estado.modo !== 'monitor') return;
    const r = m.resumo;
    const metas = r?.metas ?? {};
    $('monitor-historico-nome').textContent = nomeDoAcompanhado();
    desenharEscolhas($('monitor-abas'), [['hipos', 'Hipos'], ['altas', 'Muito altas']], m.aba, (valor) => {
        m.aba = valor;
        desenharHistorico();
    });

    const c = r?.contagens ?? {};
    const numeros = m.aba === 'hipos'
        ? [['Hipos (30 dias)', c.hipos_30], [`Abaixo de ${metas.hipo_grave ?? 54} (30 dias)`], ...(c.nivel3_90 !== null && c.nivel3_90 !== undefined ? [['Com ajuda (90 dias)', c.nivel3_90]] : [])]
        : [[`Acima de ${metas.muito_alto ?? 250} (30 dias)`, (r?.altas ?? []).length]];
    if (m.aba === 'hipos') numeros[1].push(c.nivel2_30);
    $('monitor-contagens').replaceChildren(...numeros.map(([rotulo, valor]) => {
        const caixa = elemento('div', null, rotulo);
        caixa.append(elemento('b', null, r ? (valor ?? 0) : '—'));

        return caixa;
    }));

    const lista = $('monitor-lista');
    lista.replaceChildren();
    const itens = m.aba === 'hipos' ? (r?.hipos ?? []) : (r?.altas ?? []);
    let mes = null;
    for (const item of itens) {
        if (typeof item?.em !== 'string') continue;
        const chave = item.em.slice(0, 7);
        if (chave !== mes) {
            mes = chave;
            lista.append(elemento('p', 'hist-mes', `${MESES[Number(chave.slice(5, 7)) - 1] ?? ''} de ${chave.slice(0, 4)}`));
        }
        lista.append(cartaoDoHistorico(item, { alta: m.aba === 'altas', metas }));
    }
    if (!lista.children.length) {
        lista.append(elemento('p', 'dica centro', m.aba === 'hipos' ? 'Nenhuma hipo nos últimos 90 dias.' : 'Nenhuma glicemia muito alta nos últimos 30 dias.'));
    }
    $('monitor-historico-dica').textContent = r
        ? `Hipos dos últimos 90 dias e muito altas dos últimos 30, do computador de ${nomeDoAcompanhado() || 'quem você acompanha'}.`
        : 'O histórico chega com a primeira atualização do computador.';
}

async function mostrarAjustesDoMonitor() {
    const m = estado.monitor;
    const regras = Monitor();
    if (!regras || estado.modo !== 'monitor') return;
    const nome = nomeDoAcompanhado() || 'quem você acompanha';
    const metas = m.resumo?.metas ?? {};
    if (estado.revogado) {
        $('monitor-conexao-titulo').textContent = 'Monitor revogado';
        $('monitor-conexao-texto').textContent = `O computador de ${nome} encerrou este acompanhamento.`;
    } else {
        const contato = tempoDesde(await banco.ler('monitorContato'));
        $('monitor-conexao-titulo').textContent = `Acompanhando ${nome}`;
        $('monitor-conexao-texto').textContent = contato ? `Última atualização ${contato}.` : 'Ainda sem notícia do computador.';
    }
    const ligados = await avisosDoMonitorLigados();
    $('monitor-avisos-estado').textContent = ligados ? 'Ligados' : 'Desligados';
    $('monitor-avisos-estado').classList.toggle('ligado', ligados);
    $('botao-ativar-avisos-monitor').replaceChildren(icone('sino'), document.createTextNode(ligados ? 'Inscrever de novo' : 'Ativar os alertas'));

    // Quem decide é quem mede, no computador: aqui só se mostra (o iPhone exige notificar cada push).
    const o = { ...regras.OPCOES_PADRAO, ...(m.resumo?.opcoes ?? {}) };
    const linhas = [
        [true, `Hipo (abaixo de ${metas.hipo ?? 70}): sempre`],
        [o.alta, `Glicemia muito alta (acima de ${metas.muito_alto ?? 250})`],
        [o.saiu, 'Saiu da hipo'],
        [o.sem_medicao, 'Sem medição 30 min depois da hipo'],
        [o.historico_extra, '"Não sentiu" e "precisou de ajuda" no histórico'],
        [o.ultima_valor, 'Valor da última medição no "Tudo ok"'],
    ];
    $('monitor-opcoes').replaceChildren(...linhas.map(([ligada, texto]) => {
        const item = elemento('li', ligada ? 'ligada' : 'desligada');
        item.append(icone(ligada ? 'check' : 'x'), document.createTextNode(ligada ? texto : `${texto} (desligado)`));

        return item;
    }));
    $('monitor-opcoes-dica').textContent = `Quem escolhe é ${nome}, no computador (Celular → Monitor). O alerta de hipo não se desliga.`;

    const mostrarValor = (await banco.ler('monitorMostrarValor')) !== false;
    $('botao-mostrar-valor').setAttribute('aria-pressed', String(mostrarValor));
    $('botao-mostrar-valor').textContent = mostrarValor ? 'Mostrando o valor (toque para esconder)' : 'Só "Alerta do Medaz" (toque para mostrar)';
    $('monitor-telefone-rotulo').textContent = `Telefone de ${nome} para ligar (opcional)`;
    $('monitor-telefone').value = m.telefone;
}

async function alternarValorDoMonitor() {
    const atual = (await banco.ler('monitorMostrarValor')) !== false;
    await banco.gravar('monitorMostrarValor', !atual);
    aviso(atual ? 'A notificação passa a dizer só "Alerta do Medaz".' : 'A notificação volta a mostrar o valor.');
    mostrarAjustesDoMonitor();
}

async function salvarTelefoneDoMonitor() {
    const telefone = $('monitor-telefone').value.trim();
    if (!/^[\d\s()+.-]{0,20}$/.test(telefone) || (telefone !== '' && telefone.replace(/\D/g, '').length < 8)) {
        aviso('Digite um telefone com DDD (só números, espaço, parênteses e traço).');

        return;
    }
    estado.monitor.telefone = telefone;
    await guardarDadosDoMonitor();
    aviso(telefone ? 'Telefone guardado neste iPhone, cifrado.' : 'Telefone apagado.');
}

async function pararDeAcompanhar() {
    if (!window.confirm('Parar de acompanhar? As chaves saem deste iPhone e os alertas param.')) return;
    try {
        const registro = await navigator.serviceWorker?.ready;
        await (await registro?.pushManager?.getSubscription())?.unsubscribe();
    } catch {
        // sem inscrição
    }
    clearInterval(estado.monitor.relogio);
    await banco.apagarTudo();
    Object.assign(estado, { modo: 'paciente', canal: null, endereco: null, cofre: null, acesso: null, revogado: false });
    Object.assign(estado.monitor, { chaveDeCifra: null, chaveDeAssinatura: null, nome: '', telefone: '', resumo: null, alertas: [], atualizadoEm: null, relogio: null });
    mostrar('parear');
    aviso('Pronto. Peça para revogar também no computador (Celular → Monitor). A chave de acesso antiga pode ser apagada no app Senhas.');
}

// ------------------------------------------------- insulina e atividade --

function abrirInsulina() {
    preencherAgora('insulina');
    $('insulina-unidades').value = ''; // nunca vem preenchida: o Medaz não sugere dose
    $('insulina-erro').textContent = '';
    $('insulina-repetida').hidden = true;
    const agora = new Date();
    const sugerido = sugestao(agora);
    estado.insulina = { periodo: sugerido, sugerido, tipo: tipoDeInsulinaProvavel(agora, estado.resumo?.basal_habitual), finalidade: 'refeicao', local: null };
    $('insulina-nome').value = nomeDaInsulina(estado.insulina.tipo);
    $('ir-canetas').hidden = !canetasDisponiveis();
    desenharInsulina();
}

function desenharInsulina() {
    desenharEscolhas($('insulina-tipo'), Object.entries(registros.TIPOS_DE_INSULINA), estado.insulina.tipo, (valor) => {
        trocarNome($('insulina-nome'), estado.insulina.tipo, valor);
        estado.insulina.tipo = valor;
        desenharInsulina();
    });
    $('insulina-finalidade').hidden = estado.insulina.tipo !== 'rapida';
    desenharEscolhas($('insulina-finalidade'), Object.entries(registros.FINALIDADES_DA_INSULINA), estado.insulina.finalidade, (valor) => {
        estado.insulina.finalidade = valor;
        desenharInsulina();
    });
    desenharEscolhas($('insulina-periodos'), opcoesDePeriodo(estado.insulina.sugerido), estado.insulina.periodo, (valor) => {
        estado.insulina.periodo = valor;
        desenharInsulina();
    }, { sugerido: estado.insulina.sugerido });
    desenharLocais($('insulina-local'), estado.insulina);
}

/**
 * Basal repetida (etapa 17): antes de enviar uma basal, confere a última do resumo e as
 * que saíram deste iPhone. Com outra a menos de 20 h (ou 8 h), pergunta na tela; a
 * resposta é sobre o registro, nunca sobre o que aplicar.
 *
 * @returns {Promise<boolean>} true para enviar
 */
async function confirmarBasal(momento) {
    const locais = (await itensLocais()).filter((e) => e.basalEm).map((e) => e.basalEm);
    const doResumo = estado.resumo?.basal?.ultima?.aplicado_em;
    const outra = registros.basalPerto(momento, [...locais, ...(doResumo ? [doResumo] : [])], estado.resumo?.basal?.janela_horas ?? 20);
    if (!outra) return true;

    $('insulina-repetida-texto').textContent = `Já há uma basal registrada ${registros.quando(outra)}. Registrar outra mesmo assim?`;
    if ($('tela-insulina').hidden) mostrar('insulina');
    $('insulina-repetida').hidden = false;
    $('insulina-repetida').scrollIntoView({ block: 'center' });

    return new Promise((resolver) => {
        const responder = (sim) => {
            $('insulina-repetida').hidden = true;
            $('botao-repetida-sim').onclick = null;
            $('botao-repetida-nao').onclick = null;
            if (!sim) aviso('Nada registrado.');
            resolver(sim);
        };
        $('botao-repetida-sim').onclick = () => responder(true);
        $('botao-repetida-nao').onclick = () => responder(false);
    });
}

// ---------------------------------------------------------------- canetas --

/** As canetas só se lançam daqui com o Apps Script que aceita o envelope delas (v9). */
function canetasDisponiveis() {
    return estado.resumo?.canetas_aceita === true;
}

const diaMes = (data) => `${data.slice(8, 10)}/${data.slice(5, 7)}`;

/** A tela das canetas abertas (etapa 20): a lista do computador e o formulário de abrir. */
async function abrirCanetas() {
    if (!canetasDisponiveis()) {
        aviso('Para lançar canetas pelo iPhone, atualize o Apps Script para a versão 9 no computador (Celular → iPhone) e sincronize.');
        mostrar('insulina');

        return;
    }
    $('caneta-erro').textContent = '';
    $('caneta-apelido').value = '';
    $('caneta-data').value = dataDe(new Date());
    $('caneta-data').max = dataDe(new Date());
    $('caneta-validade').value = String(registros.VALIDADE_DA_CANETA);
    estado.caneta = { tipo: 'basal', dividida: false };
    $('caneta-nome').value = nomeDaInsulina('basal');
    $('caneta-anterior').value = '';
    $('caneta-desta').value = '';
    desenharTipoDaCaneta();
    desenharDivisaoDaCaneta();
    await desenharCanetas();
}

function desenharTipoDaCaneta() {
    desenharEscolhas($('caneta-tipo'), Object.entries(registros.TIPOS_DE_INSULINA), estado.caneta.tipo, (valor) => {
        trocarNome($('caneta-nome'), estado.caneta.tipo, valor);
        estado.caneta.tipo = valor;
        desenharTipoDaCaneta();
    });
}

/**
 * As abertas do resumo, sem as que já saíram daqui como "acabou", e por cima as abertas
 * daqui que o computador ainda não publicou ("aguardando o computador").
 */
/** A primeira dose dividida com a caneta anterior (etapa 23): Não/Sim e, no Sim, as duas partes e o total. */
function desenharDivisaoDaCaneta() {
    desenharEscolhas($('caneta-divisao'), [[false, 'Não'], [true, 'Sim']], estado.caneta.dividida, (valor) => {
        estado.caneta.dividida = valor;
        desenharDivisaoDaCaneta();
    });
    $('caneta-divisao-campos').hidden = !estado.caneta.dividida;
    atualizarTotalDaCaneta();
}

function atualizarTotalDaCaneta() {
    const total = registros.totalDaPrimeiraDose($('caneta-anterior').value, $('caneta-desta').value);
    $('caneta-total').textContent = total === null ? '—' : `${total} U`;
}

async function desenharCanetas() {
    const locais = (await itensLocais()).filter((e) => e.tipo === 'caneta');
    const acabaram = new Set(locais.filter((e) => e.caneta === 'acabou').map((e) => e.canetaId));
    const gerado = Date.parse(String(estado.resumo?.gerado_em ?? '').replace(' ', 'T')) || 0;
    const novas = locais.filter((e) => e.caneta === 'abrir' && (e.criado ?? 0) >= gerado);
    const lista = $('canetas-lista');
    lista.replaceChildren();
    for (const nova of novas) {
        const item = elemento('li');
        const marca = elemento('span', 'marca');
        marca.append(icone('seringa'));
        const texto = elemento('span', 'txt', nova.rotulo);
        texto.append(elemento('small', null, `Aberta em ${diaMes(nova.abertaEm)} · aguardando o computador`));
        if (typeof nova.primeira === 'string' && nova.primeira) texto.append(elemento('small', null, nova.primeira));
        item.append(marca, texto);
        lista.append(item);
    }
    for (const c of (estado.resumo?.canetas ?? []).filter((c) => Number.isInteger(c.id) && !acabaram.has(c.id))) {
        const dias = Number(c.dias);
        const item = elemento('li');
        const marca = elemento('span', 'marca');
        marca.append(icone(dias <= 3 ? 'alerta' : 'seringa'));
        const texto = elemento('span', 'txt', c.rotulo);
        const vence = dias < 0 ? `passou da validade em ${diaMes(c.vence_em)}` : dias === 0 ? 'vence hoje' : `vence em ${diaMes(c.vence_em)}`;
        texto.append(elemento('small', dias <= 3 ? 'atencao' : null, `Aberta em ${diaMes(c.aberta_em ?? '')} · ${vence}`));
        if (typeof c.primeira === 'string' && c.primeira) texto.append(elemento('small', null, c.primeira));
        const botao = elemento('button', 'acabou', 'Acabou');
        botao.type = 'button';
        botao.setAttribute('aria-label', `A caneta ${c.rotulo} acabou ou foi descartada`);
        botao.addEventListener('click', () => marcarQueAcabou(c, botao));
        item.append(marca, texto, botao);
        lista.append(item);
    }
    if (!lista.children.length) lista.append(elemento('li', 'vazio', 'Nenhuma caneta aberta registrada.'));
}

async function abrirUmaCaneta() {
    const botao = $('botao-enviar-caneta');
    if (botao.disabled) return;
    const r = registros.caneta({
        acao: 'abrir', tipo: estado.caneta.tipo, nome: $('caneta-nome').value, apelido: $('caneta-apelido').value,
        abertaEm: $('caneta-data').value, validade: $('caneta-validade').value,
        dividida: estado.caneta.dividida, anterior: $('caneta-anterior').value, desta: $('caneta-desta').value,
    });
    if (!r.ok) {
        $('caneta-erro').textContent = Object.values(r.erros).join(' ');

        return;
    }
    $('caneta-erro').textContent = '';
    botao.disabled = true;
    try {
        const c = r.conteudo;
        const rotulo = `${c.insulina ?? registros.TIPOS_DE_INSULINA[c.tipo]}${c.apelido ? ` (${c.apelido})` : ''}`;
        const primeira = c.primeira_anterior ? `1ª dose: ${c.primeira_anterior} U da anterior + ${c.primeira_desta} U desta (${registros.totalDaPrimeiraDose(c.primeira_anterior, c.primeira_desta)} U)` : undefined;
        await enfileirar('caneta', c, { resumo: `Abriu a caneta: ${rotulo}`, momento: registros.momentoLocal(new Date()), caneta: 'abrir', rotulo, abertaEm: c.aberta_em, criado: Date.now(), primeira });
        aviso('Caneta guardada e cifrada. Enviando…');
        mostrar('inicio');
        enviarFila();
    } finally {
        botao.disabled = false;
    }
}

async function marcarQueAcabou(c, botao) {
    if (botao.disabled) return;
    const r = registros.caneta({ acao: 'acabou', id: c.id, abertaEm: c.aberta_em, em: dataDe(new Date()) });
    if (!r.ok) {
        aviso(Object.values(r.erros).join(' '));

        return;
    }
    botao.disabled = true;
    await enfileirar('caneta', r.conteudo, { resumo: `Acabou a caneta: ${c.rotulo}`, momento: registros.momentoLocal(new Date()), caneta: 'acabou', canetaId: c.id, criado: Date.now() });
    aviso('Guardado e cifrado. Enviando…');
    await desenharCanetas();
    enviarFila();
}

function abrirAtividade() {
    preencherAgora('atividade');
    $('atividade-duracao').value = '30';
    $('atividade-erro').textContent = '';
    estado.atividade = { tipo: 'caminhada', intensidade: 'moderada' };
    desenharAtividade();
}

function desenharAtividade() {
    desenharEscolhas($('atividade-tipo'), Object.entries(registros.TIPOS_DE_ATIVIDADE), estado.atividade.tipo, (valor) => {
        estado.atividade.tipo = valor;
        desenharAtividade();
    });
    desenharEscolhas($('atividade-intensidade'), Object.entries(registros.INTENSIDADES), estado.atividade.intensidade, (valor) => {
        estado.atividade.intensidade = valor;
        desenharAtividade();
    });
}

function passoDaDuracao(delta) {
    const atual = Number($('atividade-duracao').value) || 0;
    $('atividade-duracao').value = String(Math.min(600, Math.max(5, atual + delta)));
}

async function enviarRegistro(tipo, montar, descrever) {
    const botao = $(`botao-enviar-${tipo}`);
    if (botao.disabled) return;
    const momento = momentoDoFormulario(tipo);
    const r = montar(momento);
    if (estado.edicao) {
        // A observação não tem campo nestas telas: a que havia continua.
        const observacao = estado.edicao.item.d.observacao;
        await salvarCorrecao(botao, tipo, r.ok && observacao && !r.conteudo.observacao ? { ...r, conteudo: { ...r.conteudo, observacao } } : r);

        return;
    }
    if (!r.ok) {
        $(`${tipo}-erro`).textContent = Object.values(r.erros).join(' ');

        return;
    }
    $(`${tipo}-erro`).textContent = '';
    const basal = tipo === 'insulina' && r.conteudo.tipo === 'basal';
    botao.disabled = true;
    try {
        if (basal && !(await confirmarBasal(r.conteudo.aplicado_em))) return;
        await enfileirar(tipo, r.conteudo, { resumo: descrever(r.conteudo), momento, ...(basal ? { basalEm: r.conteudo.aplicado_em } : {}) });
        aviso('Guardado e cifrado. Enviando…');
        mostrar('inicio');
        enviarFila();
    } finally {
        botao.disabled = false;
    }
}

// ------------------------------------------------------------- consulta --

/** Gráfico do dia: faixa alvo, pontos por faixa (com o nome no título de cada um) e a linha. */
function desenharGrafico(caixa, pontos) {
    caixa.replaceChildren();
    if (pontos.length === 0) {
        caixa.hidden = true;

        return;
    }
    caixa.hidden = false;
    const L = 320;
    const A = 140;
    const esquerda = 30;
    const direita = 8;
    const topo = 8;
    const base = 120;
    const minimo = 40;
    const maximo = Math.max(300, ...pontos.map((p) => p.valor));
    const xDe = (hora) => {
        const [h, m] = hora.split(':').map(Number);

        return esquerda + ((h * 60 + m) / 1440) * (L - esquerda - direita);
    };
    const yDe = (valor) => base - ((Math.min(maximo, Math.max(minimo, valor)) - minimo) / (maximo - minimo)) * (base - topo);
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', `0 0 ${L} ${A}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Glicemias de hoje com a faixa alvo');
    const novo = (tag, atributos, texto) => {
        const el = document.createElementNS(SVG, tag);
        for (const [nome, valor] of Object.entries(atributos)) el.setAttribute(nome, String(valor));
        if (texto !== undefined) el.textContent = texto;
        svg.append(el);

        return el;
    };

    const alvoMin = estado.metas.hipo;
    const alvoMax = estado.metas.depois_max;
    novo('rect', { class: 'alvo', x: esquerda, y: yDe(alvoMax), width: L - esquerda - direita, height: yDe(alvoMin) - yDe(alvoMax), rx: 4 });
    for (const valor of [alvoMin, alvoMax]) novo('text', { x: esquerda - 4, y: yDe(valor) + 3, 'text-anchor': 'end' }, String(valor));
    for (const hora of [0, 6, 12, 18, 24]) {
        const x = esquerda + (hora / 24) * (L - esquerda - direita);
        novo('line', { class: 'grade-linha', x1: x, x2: x, y1: topo, y2: base });
        novo('text', { x, y: A - 6, 'text-anchor': hora === 0 ? 'start' : hora === 24 ? 'end' : 'middle' }, `${dois(hora)}h`);
    }
    const ordenados = [...pontos].sort((a, b) => a.hora.localeCompare(b.hora));
    if (ordenados.length > 1) novo('polyline', { class: 'linha', points: ordenados.map((p) => `${xDe(p.hora).toFixed(1)},${yDe(p.valor).toFixed(1)}`).join(' ') });
    for (const p of ordenados) {
        const ponto = novo('circle', { cx: xDe(p.hora).toFixed(1), cy: yDe(p.valor).toFixed(1), r: 5, class: `faixa-${p.faixa ?? 'alvo'}` });
        const titulo = document.createElementNS(SVG, 'title');
        titulo.textContent = `${p.hora}: ${p.valor} mg/dL, ${FAIXAS[p.faixa] ?? ''}`;
        ponto.append(titulo);
    }
    caixa.append(svg);
    const legenda = elemento('div', 'legenda');
    const item = elemento('span');
    item.append(elemento('i'), document.createTextNode(`Faixa alvo (${alvoMin} a ${alvoMax} mg/dL)`));
    legenda.append(item);
    caixa.append(legenda);
}

function linhaDoDia(lista, { hora, rotulo, valor, faixa, tipo = 'medicao' }) {
    const item = elemento('li');
    const marca = elemento('span', `marca${faixa ? ` faixa-${faixa}` : ''}`);
    marca.append(icone(tipo === 'insulina' || tipo === 'caneta' ? 'seringa' : tipo === 'atividade' ? 'atividade' : tipo === 'refeicao' && !faixa ? 'talher' : tipo === 'hipo' ? 'pessoas' : ICONE_DA_FAIXA[faixa] ?? 'check'));
    const texto = elemento('span', 'txt', rotulo);
    texto.append(elemento('small', null, hora));
    item.append(marca, texto);
    if (valor !== undefined && valor !== null && valor !== '') {
        const numero = elemento('span', `num${faixa ? ` faixa-${faixa}` : ''}`, valor);
        if (faixa) numero.append(elemento('small', null, FAIXAS[faixa]));
        item.append(numero);
    }
    lista.append(item);
}

async function mostrarHoje() {
    const lista = $('hoje-lista');
    const medias = $('hoje-medias');
    lista.replaceChildren();
    medias.replaceChildren();
    const agora = new Date();
    const hoje = dataDe(agora);
    $('hoje-data').textContent = agora.toLocaleDateString('pt-BR', { weekday: 'short', day: 'numeric', month: 'short' });
    const resumo = estado.resumo;
    let pontos = [];

    if (resumo && typeof resumo.gerado_em === 'string' && resumo.gerado_em.startsWith(hoje)) {
        for (const [rotulo, valor] of [['Média hoje', resumo.media_hoje], ['14 dias', resumo.media14], ['HbA1c est.', resumo.hba1c ? `${resumo.hba1c}%` : null]]) {
            const caixa = elemento('div', null, rotulo);
            caixa.append(elemento('b', null, valor ?? '—'));
            medias.append(caixa);
        }
        pontos = (resumo.hoje ?? []).filter((item) => Number.isFinite(Number(item.valor))).map((item) => ({ hora: item.hora, valor: Number(item.valor), faixa: item.faixa }));
        for (const item of [...(resumo.hoje ?? [])].reverse()) linhaDoDia(lista, item);
        $('hoje-origem').textContent = `Do computador, atualizado às ${resumo.gerado_em.slice(11, 16)}.`;
    } else {
        const deHoje = (await itensLocais()).filter((e) => (e.momento ?? '').startsWith(hoje) && e.tipo !== 'pareamento');
        const ordenados = deHoje.sort((a, b) => (b.momento ?? '').localeCompare(a.momento ?? ''));
        const comGlicemia = (e) => (e.tipo === 'medicao' || e.tipo === 'refeicao') && Number.isFinite(Number(e.valor));
        pontos = ordenados.filter(comGlicemia).map((e) => ({ hora: e.momento.slice(11, 16), valor: Number(e.valor), faixa: e.faixa }));
        for (const item of ordenados) {
            linhaDoDia(lista, { hora: (item.momento ?? '').slice(11, 16), rotulo: item.resumo ?? item.tipo, valor: comGlicemia(item) ? item.valor : null, faixa: comGlicemia(item) ? item.faixa : null, tipo: item.tipo });
        }
        $('hoje-origem').textContent = 'Só o que saiu deste iPhone hoje. O resumo completo aparece quando o computador publicar.';
    }
    desenharGrafico($('hoje-grafico'), pontos);
    if (!lista.children.length) lista.append(elemento('li', 'vazio', 'Nada hoje ainda.'));
    buscarResumo().then(() => { if (!$('tela-hoje').hidden && estado.resumo !== resumo) mostrarHoje(); });
}

async function mostrarAjustes() {
    const pendentes = (await banco.fila.listar()).length;
    if (estado.revogado) {
        $('conexao-titulo').textContent = 'Desconectado do computador';
        $('conexao-texto').textContent = mensagemDoErro('canal');
    } else {
        const contato = tempoDesde(await banco.ler('contato'));
        $('conexao-titulo').textContent = 'Conectado ao computador';
        $('conexao-texto').textContent = `${contato ? `Conversaram ${contato}` : 'Ainda não conversaram'}${pendentes ? ' · há registros esperando a internet' : ''}.`;
    }
    $('botao-enviar-agora').hidden = pendentes === 0 || estado.revogado;

    const ligados = Boolean(await banco.ler('vapidInscrito')) && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    $('avisos-estado').textContent = ligados ? 'Ligados' : 'Desligados';
    $('avisos-estado').classList.toggle('ligado', ligados);
    $('botao-ativar-avisos').replaceChildren(icone('sino'), document.createTextNode(ligados ? 'Inscrever de novo' : 'Ativar lembretes e alertas'));

    const monitores = monitoresAtivos();
    $('ajustes-monitores').hidden = monitores.length === 0;
    if (monitores.length) {
        const alta = estado.resumo?.monitor?.opcoes?.alta !== false;
        $('ajustes-monitores-texto').textContent = `${juntarNomes(monitores.map((m) => m.nome || 'Monitor'))} ${monitores.length === 1 ? 'recebe' : 'recebem'} os alertas de hipo${alta ? ' e de glicemia muito alta' : ''} na hora. Para mudar, use Celular → Monitor no computador.`;
    }
}

async function desparear() {
    if (!window.confirm('Desconectar este iPhone? As chaves saem daqui e o que ainda não foi enviado se perde.')) return;
    await banco.apagarTudo();
    Object.assign(estado, { modo: 'paciente', canal: null, endereco: null, chaveDeCifra: null, chaveDeAssinatura: null, cofre: null, acesso: null, resumo: null, periodos: PERIODOS_PADRAO, metas: METAS_PADRAO, acompanhamentos: [] });
    mostrar('parear');
    aviso('Chaves apagadas. Revogue também no computador. A chave de acesso antiga do Medaz pode ser apagada no app Senhas.');
}

// ------------------------------------------- Diário e Editar (etapa 24) --

const DIAS_DA_SEMANA = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const NOME_DO_REGISTRO = { medicao: 'glicemia', refeicao: 'refeição', insulina: 'dose', atividade: 'atividade' };
const TITULO_DA_EDICAO = { medicao: 'Editar glicemia', refeicao: 'Editar refeição', insulina: 'Editar insulina', atividade: 'Editar atividade' };
const TITULO_NOVO = { medicao: 'Nova glicemia', refeicao: 'Refeição', insulina: 'Insulina', atividade: 'Atividade física' };
const ABAS_DA_REFEICAO = [['comeu', 'O que comeu'], ['glicemia', 'Glicemia'], ['insulina', 'Insulina']];
const ehAlerta = (faixa) => faixa === 'hipo' || faixa === 'hipo_grave' || faixa === 'muito_acima';

/** "qua 16/12, 07:25" (ou "hoje, 07:25"). */
function quandoCurto(em) {
    const data = new Date(historico.ms(em));
    const hoje = dataDe(new Date());

    return `${em.startsWith(hoje) ? 'hoje' : `${DIAS_DA_SEMANA[data.getDay()]} ${diaMes(em.slice(0, 10))}`}, ${em.slice(11, 16)}`;
}

/** O que o resumo e este iPhone sabem, juntos (regras em historico.js). */
async function carregarHistorico() {
    return historico.juntar({ resumo: estado.resumo, locais: await itensLocais() });
}

/** A correção do que já saiu deste iPhone precisa do Apps Script na versão 11. */
function correcaoDisponivel() {
    return estado.resumo?.diario?.aceita === true;
}

/** Onde o registro está, com o ícone e a cor: a etiqueta da lista e do detalhe. */
function estadoDoItem(item) {
    if (item.excluido) return ['e-exclusao', 'lixo', item.excluido === 'fila' ? 'Excluída · esperando a internet' : 'Excluída · sai do computador quando ele buscar'];
    if (item.correcao?.estado === 'fila') return ['e-correcao', 'lapis', 'Corrigida · esperando a internet'];
    if (item.correcao?.estado === 'caminho') return ['e-correcao', 'lapis', 'Correção a caminho do computador'];
    if (item.correcao?.estado === 'conflito') return ['e-recusada', 'alerta', 'Mudou no computador também: escolha lá qual vale'];
    if (item.correcao?.estado === 'recusada') return ['e-recusada', 'alerta', `Correção recusada: ${item.correcao.motivo || 'confira no computador'}`];
    if (item.onde === 'iphone') return ['e-iphone', 'sem-rede', 'Só neste iPhone'];
    if (item.onde === 'caixa') return ['e-caixa', 'nuvem', 'Na caixa postal'];

    return ['e-pc', 'computador', 'No computador'];
}

function etiquetaDoEstado(item) {
    const [classe, nomeDoIcone, texto] = estadoDoItem(item);

    return etiqueta(`estado ${classe}`, nomeDoIcone, texto);
}

/** O cabeçalho da linha do dia: "seg 14/12" e os marcadores do computador. */
function celulaDoDia(dia, hoje) {
    const th = elemento('th', `dia${dia === hoje ? ' hoje' : ''}`);
    th.scope = 'row';
    const data = new Date(historico.ms(`${dia} 12:00`));
    th.append(document.createTextNode(DIAS_DA_SEMANA[data.getDay()]), elemento('small', null, diaMes(dia)));
    const marcas = (estado.resumo?.diario?.marcadores?.[dia] ?? []).map((m) => registros.TIPOS_DE_MARCADOR[m]).filter(Boolean);
    if (marcas.length) th.append(elemento('span', 'marcas', marcas.join(', ')));

    return th;
}

function desenharTabelaDoDiario(itens, dias) {
    const porChave = new Map(itens.map((i) => [i.chave, i]));
    const medicoes = itens.filter((i) => i.r === 'medicao' && !i.excluido)
        .map((i) => ({ chave: i.chave, medido_em: i.d.medido_em, valor: Number(i.d.valor), periodo: i.d.periodo ?? null, tratamento: i.d.tratamento ?? null }));
    const grade = historico.gradeDoDiario({ medicoes, dias, lembretes: estado.resumo?.diario?.lembretes ?? {}, metas: estado.metas });
    const hoje = dataDe(new Date());
    const tabela = $('diario-tabela');
    const cabeca = elemento('thead');
    const titulos = elemento('tr');
    const canto = elemento('th', 'dia', 'Dia');
    canto.scope = 'col';
    titulos.append(canto);
    for (const coluna of historico.COLUNAS) {
        const th = elemento('th', coluna.extra ? 'extra' : null, coluna.rotulo);
        th.scope = 'col';
        titulos.append(th);
    }
    cabeca.append(titulos);
    const corpo = elemento('tbody');
    for (const dia of grade) {
        const linha = elemento('tr');
        linha.append(celulaDoDia(dia.data, hoje));
        for (const coluna of historico.COLUNAS) {
            const td = elemento('td', coluna.extra ? 'extra' : null);
            const lista = dia.celulas[coluna.chave] ?? [];
            for (const m of lista) {
                const item = porChave.get(m.chave);
                const botao = elemento('button', `cel faixa-${m.faixa}${item && item.onde !== 'pc' ? ' local' : ''}`);
                botao.type = 'button';
                botao.setAttribute('aria-label', `${m.valor} mg/dL às ${m.hora}, ${FAIXAS[m.faixa]}`);
                const valor = elemento('span', 'linha-valor');
                valor.append(icone(ICONE_DA_FAIXA[m.faixa] ?? 'check'), document.createTextNode(String(m.valor)));
                botao.append(valor);
                if (m.avulsa || m.diaSeguinte || lista.length > 1) botao.append(elemento('small', null, m.hora));
                botao.addEventListener('click', () => abrirDetalhe(m.chave, 'diario'));
                td.append(botao);
            }
            linha.append(td);
        }
        corpo.append(linha);
    }
    tabela.replaceChildren(cabeca, corpo);

    // A legenda: cor, ícone e nome de cada faixa (nunca só a cor).
    $('diario-legenda').replaceChildren(...['hipo_grave', 'hipo', 'abaixo', 'alvo', 'acima', 'muito_acima'].map((faixa) => {
        const span = elemento('span', `cel faixa-${faixa}`);
        span.append(icone(ICONE_DA_FAIXA[faixa]), document.createTextNode(FAIXAS[faixa]));

        return span;
    }));
}

/** A linha de um registro em "Tudo do dia". */
function linhaDoEvento(item) {
    const botao = elemento('button', 'ev');
    botao.type = 'button';
    const marca = elemento('span', 'marca');
    const texto = elemento('span', 't');
    let numero = null;
    const d = item.d;
    if (item.r === 'medicao') {
        const faixa = classificar(Number(d.valor), d.periodo ?? null, estado.metas);
        marca.classList.add(`faixa-${faixa}`);
        marca.append(icone(ICONE_DA_FAIXA[faixa] ?? 'gota'));
        texto.append(document.createTextNode(rotuloDoPeriodo(d.periodo ?? null, estado.periodos)));
        if (d.tratamento) texto.append(elemento('small', null, `tratou com ${String(d.tratamento).toLowerCase()}`));
        numero = elemento('span', `n faixa-${faixa}`, String(d.valor));
        numero.append(elemento('small', null, FAIXAS[faixa]));
    } else if (item.r === 'refeicao') {
        marca.classList.add('tipo-refeicao');
        marca.append(icone('talher'));
        texto.append(document.createTextNode(registros.TIPOS_DE_REFEICAO[d.tipo] ?? 'Refeição'));
        const partes = [d.descricao, d.unidades ? `rápida ${d.unidades} U` : null].filter(Boolean);
        if (partes.length) texto.append(elemento('small', null, partes.join(' · ')));
        if (d.glicemia !== undefined && d.glicemia !== null && d.glicemia !== '') {
            const faixa = classificar(Number(d.glicemia), PERIODO_ANTES_DA_REFEICAO[d.tipo] ?? null, estado.metas);
            numero = elemento('span', `n faixa-${faixa}`, String(d.glicemia));
            numero.append(elemento('small', null, FAIXAS[faixa]));
        }
    } else if (item.r === 'insulina') {
        marca.classList.add(d.tipo === 'basal' ? 'tipo-basal' : 'tipo-insulina');
        marca.append(icone('seringa'));
        texto.append(document.createTextNode(d.tipo === 'basal' ? 'Basal' : 'Rápida'));
        const partes = [d.finalidade && d.finalidade !== 'refeicao' ? registros.FINALIDADES_DA_INSULINA[d.finalidade] : null, d.insulina, d.local ? registros.LOCAIS_DE_APLICACAO[d.local] : null].filter(Boolean);
        if (partes.length) texto.append(elemento('small', null, partes.join(' · ')));
        numero = elemento('span', 'n', `${d.unidades} U`);
    } else {
        marca.classList.add('tipo-atividade');
        marca.append(icone('atividade'));
        texto.append(document.createTextNode(registros.TIPOS_DE_ATIVIDADE[d.tipo] ?? 'Atividade'));
        texto.append(elemento('small', null, `${d.duracao_minutos} min · ${(registros.INTENSIDADES[d.intensidade] ?? '').toLowerCase()}`));
    }
    botao.append(elemento('span', 'h', item.em.slice(11, 16)), marca, texto);
    if (numero) botao.append(numero);
    botao.addEventListener('click', () => abrirDetalhe(item.chave, 'diario'));

    return botao;
}

function desenharTudoDoDia(itens, dias) {
    const caixa = $('diario-tudo');
    caixa.replaceChildren();
    const hoje = dataDe(new Date());
    for (const dia of historico.tudoDoDia(itens, dias)) {
        const bloco = elemento('div', 'cartao dia-bloco');
        const data = new Date(historico.ms(`${dia.data} 12:00`));
        const titulo = elemento('h2', null, dia.data === hoje ? 'Hoje' : `${DIAS_DA_SEMANA[data.getDay()]} ${diaMes(dia.data)}`);
        titulo.append(elemento('small', null, `${dia.eventos.length} ${dia.eventos.length === 1 ? 'registro' : 'registros'}`));
        bloco.append(titulo);
        for (const item of dia.eventos) bloco.append(linhaDoEvento(item));
        if (!dia.eventos.length) bloco.append(elemento('p', 'dica', 'Nada lançado neste dia.'));
        const totais = elemento('div', 'totais');
        if (dia.totais.rapida) totais.append(elemento('span', null, `Rápida ${historico.unidades(dia.totais.rapida)} U`));
        if (dia.totais.basal) totais.append(elemento('span', null, `Basal ${historico.unidades(dia.totais.basal)} U`));
        if (totais.children.length) bloco.append(totais);
        caixa.append(bloco);
    }
}

async function mostrarDiario({ buscar = true } = {}) {
    const dias = historico.tresDias();
    $('diario-datas').textContent = `${diaMes(dias[0])} a ${diaMes(dias[2])}`;
    desenharEscolhas($('diario-abas'), [['glicemias', 'Glicemias'], ['tudo', 'Tudo do dia']], estado.diario.aba, (valor) => {
        estado.diario.aba = valor;
        mostrarDiario({ buscar: false });
    });
    $('diario-glicemias').hidden = estado.diario.aba !== 'glicemias';
    $('diario-tudo').hidden = estado.diario.aba !== 'tudo';

    const { itens, gerado, depois } = await carregarHistorico();
    const origem = $('diario-origem');
    const deste = depois === 1 ? '1 lançamento' : `${depois} lançamentos`;
    const texto = gerado
        ? `Do computador até ${diaMes(gerado.slice(0, 10))}, ${gerado.slice(11, 16)}${depois ? `, mais ${deste} deste iPhone depois disso` : ''}.`
        : 'Só o que saiu deste iPhone. O resto aparece quando o computador publicar.';
    origem.replaceChildren(icone('info'), elemento('span', null, texto));
    desenharTabelaDoDiario(itens, dias);
    desenharTudoDoDia(itens, dias);

    if (buscar) {
        const antes = estado.resumo;
        buscarResumo().then(() => { if (!$('tela-diario').hidden && estado.resumo !== antes) mostrarDiario({ buscar: false }); }).catch(() => {});
    }
}

// --------------------------------------------------------- a folha de baixo --

let respostaDaFolha = null;

function abrirFolha(conteudo) {
    $('folha').replaceChildren(elemento('div', 'pega'), ...conteudo);
    $('veu').hidden = false;
    $('folha').hidden = false;
}

function fecharFolha(resposta = false) {
    if ($('folha')) $('folha').hidden = true;
    if ($('veu')) $('veu').hidden = true;
    const responder = respostaDaFolha;
    respostaDaFolha = null;
    responder?.(resposta);
}

function linhaInfo(rotulo, valor) {
    const linha = elemento('div', 'linha-info');
    linha.append(elemento('span', null, rotulo), elemento('span', null, valor));

    return linha;
}

function botaoDaFolha(classe, nomeDoIcone, texto, acao) {
    const botao = elemento('button', classe);
    botao.type = 'button';
    if (nomeDoIcone) botao.append(icone(nomeDoIcone));
    botao.append(document.createTextNode(texto));
    botao.addEventListener('click', acao);

    return botao;
}

/** O detalhe de um registro (toque na grade ou em Tudo do dia), com Editar nas 3 últimas. */
async function abrirDetalhe(chave, volta) {
    const { itens } = await carregarHistorico();
    const item = itens.find((i) => i.chave === chave);
    if (!item) return;
    const daRefeicao = item.ref ? itens.find((i) => i.chave === item.ref) : null;
    const alvo = daRefeicao ?? item;
    const d = item.d;
    const titulo = elemento('h2');
    titulo.id = 'folha-titulo';
    const corpo = [titulo];
    const [, , ondeTexto] = estadoDoItem(item);

    if (item.r === 'medicao') {
        const faixa = classificar(Number(d.valor), d.periodo ?? null, estado.metas);
        titulo.textContent = `${d.periodo ? rotuloDoPeriodo(d.periodo, estado.periodos) : 'Avulsa'} · ${quandoCurto(d.medido_em)}`;
        const grande = elemento('div', 'grande-valor');
        const chipDaFaixa = elemento('span', 'chip');
        chip(chipDaFaixa, faixa);
        grande.append(elemento('b', null, String(d.valor)), elemento('small', null, 'mg/dL'), chipDaFaixa);
        corpo.push(grande);
        if (daRefeicao) corpo.push(linhaInfo('Da refeição', `${registros.TIPOS_DE_REFEICAO[daRefeicao.d.tipo] ?? 'Refeição'}, ${daRefeicao.em.slice(11, 16)}`));
        if (d.tratamento) corpo.push(linhaInfo('Tratou com', d.tratamento));
        if (d.sintomas === false) corpo.push(linhaInfo('Sintomas', 'Não sentiu'));
        if (d.ajuda === true) corpo.push(linhaInfo('Ajuda', 'Precisou de ajuda (nível 3)'));
        corpo.push(linhaInfo('Observação', d.observacao || '—'));
    } else if (item.r === 'refeicao') {
        titulo.textContent = `${registros.TIPOS_DE_REFEICAO[d.tipo] ?? 'Refeição'} · ${quandoCurto(d.comido_em)}`;
        corpo.push(linhaInfo('O que comeu', d.descricao || '—'));
        if (d.glicemia !== undefined && d.glicemia !== null && d.glicemia !== '') {
            const faixa = classificar(Number(d.glicemia), PERIODO_ANTES_DA_REFEICAO[d.tipo] ?? null, estado.metas);
            corpo.push(linhaInfo('Glicemia antes', `${d.glicemia} mg/dL · ${FAIXAS[faixa]}`));
        }
        if (d.unidades) corpo.push(linhaInfo('Rápida', `${d.unidades} U, ${(registros.MOMENTOS_DA_INSULINA[d.insulina_momento] ?? '').toLowerCase()}${d.correcao ? ', com correção' : ''}`));
        corpo.push(linhaInfo('Observação', d.observacao || '—'));
    } else if (item.r === 'insulina') {
        titulo.textContent = `${d.tipo === 'basal' ? 'Basal' : 'Rápida'} · ${quandoCurto(d.aplicado_em)}`;
        const grande = elemento('div', 'grande-valor');
        grande.append(elemento('b', null, String(d.unidades)), elemento('small', null, 'unidades'));
        corpo.push(grande);
        if (daRefeicao) corpo.push(linhaInfo('Da refeição', `${registros.TIPOS_DE_REFEICAO[daRefeicao.d.tipo] ?? 'Refeição'}, ${daRefeicao.em.slice(11, 16)}`));
        if (d.finalidade) corpo.push(linhaInfo('Finalidade', registros.FINALIDADES_DA_INSULINA[d.finalidade] ?? d.finalidade));
        if (d.insulina) corpo.push(linhaInfo('Insulina', d.insulina));
        if (d.local) corpo.push(linhaInfo('Local', registros.LOCAIS_DE_APLICACAO[d.local] ?? d.local));
    } else {
        titulo.textContent = `${registros.TIPOS_DE_ATIVIDADE[d.tipo] ?? 'Atividade'} · ${quandoCurto(d.inicio_em)}`;
        const grande = elemento('div', 'grande-valor');
        grande.append(elemento('b', null, String(d.duracao_minutos)), elemento('small', null, 'minutos'));
        corpo.push(grande, linhaInfo('Intensidade', registros.INTENSIDADES[d.intensidade] ?? '—'));
    }
    corpo.push(linhaInfo('Onde está', ondeTexto));

    if (historico.editavel(itens, alvo) && !alvo.excluido) {
        corpo.push(botaoDaFolha('botao principal', 'lapis', 'Editar', () => {
            fecharFolha();
            abrirEdicao(item.chave, { volta });
        }));
    } else {
        corpo.push(elemento('p', 'dica centro', alvo.excluido ? 'Excluída aqui: sai do computador quando ele buscar.' : 'Só as 3 últimas de cada tipo dão para editar aqui. As outras, no computador.'));
    }
    corpo.push(botaoDaFolha('botao', null, 'Fechar', () => fecharFolha()));
    abrirFolha(corpo);
}

/** Antes de excluir: o que sai junto (a refeição leva a glicemia e a rápida dela). */
function confirmarExclusao(item) {
    const d = item.d;
    const titulo = elemento('h2', null, `Excluir ${item.r === 'refeicao' ? `${(registros.TIPOS_DE_REFEICAO[d.tipo] ?? 'a refeição').toLowerCase()} de ${quandoCurto(item.em)}` : `esta ${NOME_DO_REGISTRO[item.r]}`}?`);
    titulo.id = 'folha-titulo';
    const some = elemento('div', 'some');
    const linha = (nomeDoIcone, texto, hora) => {
        const div = elemento('div');
        div.append(icone(nomeDoIcone), document.createTextNode(texto), elemento('small', null, hora));
        some.append(div);
    };
    if (item.r === 'refeicao') {
        linha('talher', d.descricao || registros.TIPOS_DE_REFEICAO[d.tipo] || 'Refeição', item.em.slice(11, 16));
        for (const parte of historico.partesDaRefeicao(item.chave, d)) {
            if (parte.r === 'medicao') linha('gota', `Glicemia antes: ${parte.d.valor} mg/dL`, parte.d.medido_em.slice(11, 16));
            else linha('seringa', `Rápida: ${parte.d.unidades} U`, parte.d.aplicado_em.slice(11, 16));
        }
    } else if (item.r === 'medicao') {
        linha('gota', `${d.valor} mg/dL`, item.em.slice(11, 16));
    } else if (item.r === 'insulina') {
        linha('seringa', `${d.tipo === 'basal' ? 'Basal' : 'Rápida'}: ${d.unidades} U`, item.em.slice(11, 16));
    } else {
        linha('atividade', `${registros.TIPOS_DE_ATIVIDADE[d.tipo] ?? 'Atividade'}, ${d.duracao_minutos} min`, item.em.slice(11, 16));
    }
    const sub = item.onde === 'iphone' ? 'Ainda não saiu deste iPhone: some daqui e nem chega ao computador.' : 'Some daqui na hora, e do computador quando ele buscar.';

    return new Promise((resolver) => {
        respostaDaFolha = resolver;
        abrirFolha([
            titulo,
            elemento('p', 'sub', item.r === 'refeicao' ? `${sub} Sai junto:` : sub),
            some,
            botaoDaFolha('botao perigo-cheio', 'lixo', item.r === 'refeicao' ? 'Excluir tudo' : 'Excluir', () => fecharFolha(true)),
            botaoDaFolha('botao', null, 'Cancelar', () => fecharFolha(false)),
        ]);
    });
}

// ------------------------------------------------------------ a lista do Editar --

function cartaoDoEditar(item) {
    const d = item.d;
    const botao = elemento('button', `item${item.excluido ? ' excluido' : ''}`);
    botao.type = 'button';
    const marca = elemento('span', 'marca');
    const meio = elemento('span', 'meio');
    const l1 = elemento('span', 'l1');
    const quando = quandoCurto(item.em);
    if (item.r === 'medicao') {
        const faixa = classificar(Number(d.valor), d.periodo ?? null, estado.metas);
        marca.classList.add(`faixa-${faixa}`);
        marca.append(icone('gota'));
        l1.append(elemento('span', 'v', String(d.valor)), document.createTextNode('mg/dL'));
        meio.append(l1, elemento('span', 'l2', `${quando} · ${rotuloDoPeriodo(d.periodo ?? null, estado.periodos).toLowerCase()}${item.ref ? ' (na refeição)' : ''} · ${FAIXAS[faixa]}`));
    } else if (item.r === 'refeicao') {
        marca.classList.add('tipo-refeicao');
        marca.append(icone('talher'));
        l1.textContent = registros.TIPOS_DE_REFEICAO[d.tipo] ?? 'Refeição';
        meio.append(l1, elemento('span', 'l2', [quando, d.descricao].filter(Boolean).join(' · ')));
        const partes = [d.glicemia !== undefined && d.glicemia !== null && d.glicemia !== '' ? `antes ${d.glicemia}` : null, d.unidades ? `rápida ${d.unidades} U` : null].filter(Boolean);
        if (partes.length) meio.append(elemento('span', 'l2', partes.join(' · ')));
    } else if (item.r === 'insulina') {
        marca.classList.add(d.tipo === 'basal' ? 'tipo-basal' : 'tipo-insulina');
        marca.append(icone('seringa'));
        l1.append(elemento('span', 'v', String(d.unidades)), document.createTextNode(`U ${d.tipo === 'basal' ? 'basal' : 'rápida'}`));
        meio.append(l1, elemento('span', 'l2', [quando, item.ref ? 'na refeição' : null, d.insulina, d.local ? registros.LOCAIS_DE_APLICACAO[d.local] : null].filter(Boolean).join(' · ')));
    } else {
        marca.classList.add('tipo-atividade');
        marca.append(icone('atividade'));
        l1.textContent = `${registros.TIPOS_DE_ATIVIDADE[d.tipo] ?? 'Atividade'} · ${d.duracao_minutos} min`;
        meio.append(l1, elemento('span', 'l2', `${quando} · ${(registros.INTENSIDADES[d.intensidade] ?? '').toLowerCase()}`));
    }
    meio.append(etiquetaDoEstado(item));
    botao.append(marca, meio);
    if (!item.excluido) botao.append(icone('chev'));
    botao.addEventListener('click', () => (item.excluido ? aviso('Excluída aqui: sai do computador quando ele buscar.') : abrirEdicao(item.chave, { volta: 'editar' })));

    return botao;
}

async function mostrarEditar() {
    desenharEscolhas($('editar-abas'), [['refeicao', 'Refeições'], ['medicao', 'Glicemias'], ['insulina', 'Insulina'], ['atividade', 'Atividade']], estado.editar.aba, (valor) => {
        estado.editar.aba = valor;
        mostrarEditar();
    });
    const { itens } = await carregarHistorico();
    const avisoDaVersao = $('editar-aviso');
    avisoDaVersao.hidden = correcaoDisponivel();
    avisoDaVersao.textContent = estado.resumo
        ? 'Para corrigir o que já saiu deste iPhone, atualize o Apps Script para a versão 11 no computador (Celular → iPhone) e sincronize. O que ainda está na fila se corrige normalmente.'
        : 'O computador ainda não publicou o resumo: por enquanto, só se corrige o que ainda está na fila.';
    const lista = $('editar-lista');
    const ultimos = historico.ultimos(itens, estado.editar.aba);
    lista.replaceChildren(...ultimos.map(cartaoDoEditar));
    if (!ultimos.length) lista.append(elemento('p', 'vazio-editar', 'Nada lançado ainda.'));
}

// -------------------------------------------- o formulário no modo de edição --

/** "era 152" enquanto o valor digitado é outro. */
function mostrarEra(id, texto, antes) {
    const caixa = $(id);
    const mudou = estado.edicao && antes !== undefined && antes !== null && antes !== '' && String(texto) !== String(antes);
    caixa.hidden = !mudou;
    if (mudou) caixa.textContent = `era ${antes}`;
}

function preencherQuando(prefixo, em) {
    $(`${prefixo}-data`).value = em.slice(0, 10);
    $(`${prefixo}-hora`).value = em.slice(11, 16);
    mostrarQuando(prefixo);
}

const simNao = (valor) => (valor === true ? 'sim' : valor === false ? 'nao' : null);

/**
 * A hora da rápida na correção da refeição: a que havia, andando junto se a hora de comer
 * mudou (a glicemia "antes" fica na mais cedo das duas, como no computador).
 */
function aplicadoNaCorrecao(momento) {
    const d = estado.edicao?.item.d;
    if (!d?.aplicado_em) return undefined;
    const desvio = historico.ms(momento) - historico.ms(d.comido_em);

    return registros.momentoLocal(new Date(historico.ms(d.aplicado_em) + desvio));
}

function desenharAbasDaRefeicao() {
    desenharEscolhas($('refeicao-abas'), ABAS_DA_REFEICAO, $('tela-refeicao').dataset.abaAtual, (valor) => {
        $('tela-refeicao').dataset.abaAtual = valor;
        desenharAbasDaRefeicao();
    });
}

function textoDaEdicao(item) {
    const quando = quandoCurto(item.em);
    if (item.onde === 'iphone') return `${quando} · ainda neste iPhone. A correção troca o envio na fila.`;
    if (item.onde === 'caixa') return `${quando} · na caixa postal. O computador aplica a correção quando buscar.`;

    return `${quando} · no computador. A correção vai pela caixa postal e vale quando ele buscar.`;
}

/** Abre o formulário do registro preenchido, com "Salvar correção" e "Excluir". */
async function abrirEdicao(chave, { volta = 'editar' } = {}) {
    const { itens } = await carregarHistorico();
    let item = itens.find((i) => i.chave === chave);
    let aba = 'comeu';
    if (item?.ref) {
        aba = item.r === 'medicao' ? 'glicemia' : 'insulina';
        item = itens.find((i) => i.chave === item.ref) ?? item;
    }
    if (!item) {
        aviso('Esse registro não está mais aqui. Abra o Diário de novo.');

        return;
    }
    if (item.excluido) {
        aviso('Excluída aqui: sai do computador quando ele buscar.');

        return;
    }
    if (!historico.editavel(itens, item)) {
        aviso('Só as 3 últimas de cada tipo dão para editar aqui. As outras, no computador.');

        return;
    }
    if (item.onde !== 'iphone' && !correcaoDisponivel()) {
        aviso('Para corrigir o que já saiu deste iPhone, atualize o Apps Script para a versão 11 no computador (Celular → iPhone) e sincronize.');

        return;
    }

    const tela = item.r;
    const d = item.d;
    if (tela === 'medicao') {
        abrirMedicao();
        $('medicao-valor').value = String(d.valor);
        preencherQuando('medicao', d.medido_em);
        Object.assign(estado.medicao, { periodo: d.periodo ?? null, escolhido: true, sugerido: null, sintomas: simNao(d.sintomas), ajuda: d.ajuda === true ? 'sim' : 'nao' });
        $('medicao-tratamento').value = d.tratamento ?? '';
        $('medicao-observacao').value = d.observacao ?? '';
        abrirOpcional($('abrir-nota'), $('bloco-nota'), Boolean(d.observacao));
        $('abrir-dose').hidden = true;
        $('ir-hipo').hidden = true;
        desenharPerguntasDaHipo('medicao', estado.medicao);
        desenharPeriodosDaMedicao();
    } else if (tela === 'refeicao') {
        abrirRefeicao();
        preencherQuando('refeicao', d.comido_em);
        $('refeicao-descricao').value = d.descricao ?? '';
        $('refeicao-glicemia').value = d.glicemia !== undefined && d.glicemia !== null ? String(d.glicemia) : '';
        $('refeicao-unidades').value = d.unidades ?? '';
        $('refeicao-nome').value = d.insulina ?? '';
        $('refeicao-tratamento').value = d.tratamento ?? '';
        $('refeicao-observacao').value = d.observacao ?? '';
        abrirOpcional($('abrir-nota-refeicao'), $('bloco-nota-refeicao'), Boolean(d.observacao));
        Object.assign(estado.refeicao, {
            tipo: d.tipo, escolhido: true, momento: d.insulina_momento ?? 'antes', correcao: d.correcao ? 'sim' : 'nao', insulinaEm: null, horaTocada: true,
            local: d.local ?? null, candidatas: [], ultima: null, ultimaTocada: true, sintomas: simNao(d.sintomas), ajuda: d.ajuda === true ? 'sim' : 'nao',
        });
        $('refeicao-ultima').hidden = true;
        $('refeicao-sem-glicemia').hidden = false;
        $('tela-refeicao').dataset.abaAtual = aba;
        $('refeicao-abas').hidden = false;
        desenharAbasDaRefeicao();
        desenharPerguntasDaHipo('refeicao', estado.refeicao);
        desenharRefeicao();
    } else if (tela === 'insulina') {
        abrirInsulina();
        preencherQuando('insulina', d.aplicado_em);
        $('insulina-unidades').value = d.unidades ?? '';
        $('insulina-nome').value = d.insulina ?? '';
        Object.assign(estado.insulina, { periodo: d.periodo ?? null, sugerido: null, tipo: d.tipo, finalidade: d.finalidade ?? 'refeicao', local: d.local ?? null });
        $('ir-canetas').hidden = true;
        desenharInsulina();
    } else {
        abrirAtividade();
        preencherQuando('atividade', d.inicio_em);
        $('atividade-duracao').value = String(d.duracao_minutos);
        Object.assign(estado.atividade, { tipo: d.tipo, intensidade: d.intensidade });
        desenharAtividade();
    }

    estado.edicao = { item, tela, volta };
    $(`${tela}-titulo`).textContent = TITULO_DA_EDICAO[tela];
    $(`${tela}-fechar`).dataset.ir = volta;
    $(`${tela}-edicao`).replaceChildren(icone(item.onde === 'iphone' ? 'sem-rede' : item.onde === 'caixa' ? 'nuvem' : 'computador'), elemento('span', null, textoDaEdicao(item)));
    $(`${tela}-edicao`).hidden = false;
    $(`botao-enviar-${tela}-texto`).textContent = 'Salvar correção';
    $(`botao-excluir-${tela}`).hidden = false;
    $(`${tela}-erro`).textContent = '';
    if (tela === 'medicao') previaDaFaixa();
    if (tela === 'refeicao') previaDaRefeicao();
    mostrar(tela);
}

/** Volta o formulário ao lançamento comum. */
function sairDaEdicao() {
    const tela = estado.edicao?.tela;
    estado.edicao = null;
    if (!tela) return;
    $(`${tela}-titulo`).textContent = TITULO_NOVO[tela];
    $(`${tela}-fechar`).dataset.ir = 'inicio';
    $(`${tela}-edicao`).hidden = true;
    $(`botao-enviar-${tela}-texto`).textContent = 'Enviar';
    $(`botao-excluir-${tela}`).hidden = true;
    if (tela === 'medicao') {
        $('abrir-dose').hidden = false;
        $('medicao-era').hidden = true;
        delete $('medicao-valor').dataset.aberta;
    }
    if (tela === 'refeicao') {
        $('refeicao-abas').hidden = true;
        $('refeicao-sem-glicemia').hidden = true;
        $('refeicao-era').hidden = true;
        delete $('tela-refeicao').dataset.abaAtual;
    }
}

/** O que a tela Hoje mostra do registro (sem o computador), selado com ele. */
function extraDoRegistro(tipo, c) {
    if (tipo === 'medicao') {
        return { resumo: rotuloDoPeriodo(c.periodo, estado.periodos), valor: c.valor, faixa: classificar(c.valor, c.periodo, estado.metas), momento: c.medido_em };
    }
    if (tipo === 'refeicao') {
        const periodo = PERIODO_ANTES_DA_REFEICAO[c.tipo] ?? null;
        const glicemia = historico.partesDaRefeicao('x', c).find((p) => p.r === 'medicao');
        const partes = [registros.TIPOS_DE_REFEICAO[c.tipo], c.descricao, c.unidades ? `rápida ${c.unidades} U${c.correcao ? ' com correção' : ''}` : null].filter(Boolean);

        return { resumo: partes.join(' · '), valor: c.glicemia, faixa: c.glicemia !== undefined ? classificar(c.glicemia, periodo, estado.metas) : null, momento: glicemia?.d.medido_em ?? c.comido_em };
    }
    if (tipo === 'insulina') return { resumo: resumoDaDose(c), momento: c.aplicado_em, ...(c.tipo === 'basal' ? { basalEm: c.aplicado_em } : {}) };

    return { resumo: `${registros.TIPOS_DE_ATIVIDADE[c.tipo]} ${c.duracao_minutos} min`, momento: c.inicio_em };
}

/** A glicemia do registro (a da medição ou a "antes" da refeição), para os alertas do Monitor. */
function glicemiaDoRegistro(tipo, d, chave) {
    const m = tipo === 'medicao' ? d : historico.partesDaRefeicao(chave, d).find((p) => p.r === 'medicao')?.d;
    if (!m || m.valor === undefined || m.valor === null) return null;
    const valor = Number(m.valor);

    return { em: m.medido_em, valor, periodo: m.periodo ?? null, faixa: classificar(valor, m.periodo ?? null, estado.metas), rotulo: rotuloDoPeriodo(m.periodo ?? null, estado.periodos), tratamento: m.tratamento ?? null, sintomas: m.sintomas ?? null, ajuda: m.ajuda === true };
}

/**
 * Os alertas da correção (etapa 24): a que vira hipo ou muito alta avisa como uma medição nova;
 * a hipo ou a muito alta que deixou de ser (ou foi excluída) avisa que era engano.
 */
async function alertasDaCorrecao(item, dados) {
    const regras = Monitor();
    if (!regras || !monitoresAtivos().length) return;
    const antes = glicemiaDoRegistro(item.r, item.d, item.chave);
    const depois = dados ? glicemiaDoRegistro(item.r, dados, item.chave) : null;
    if (antes) {
        const corrigido = regras.alertaDeCorrecao({ antes, depois, opcoes: estado.resumo.monitor.opcoes, nome: estado.resumo.monitor.nome, agora: Date.now() });
        if (corrigido) await cifrarParaOsMonitores(corrigido.conteudo, corrigido.avisar);
    }
    const mudou = !antes || antes.valor !== depois?.valor || antes.em !== depois?.em;
    if (depois && ehAlerta(depois.faixa) && mudou) {
        await prepararAlertas(depois, await glicemiaAnterior(depois.em), depois.faixa);
    }
}

/**
 * Grava a correção (dados) ou a exclusão (null). O que ainda está na fila é trocado ou tirado
 * ali mesmo; o que já saiu vai num envelope de correção ou de exclusão.
 */
async function aplicarCorrecao(item, dados) {
    const original = item.onde === 'iphone' ? (await banco.fila.listar()).find((f) => f.id === item.env) : null;
    if (original) {
        if (dados) await reenfileirar(original, dados, extraDoRegistro(item.r, dados));
        else await banco.fila.remover(original.id);
    } else {
        if (!correcaoDisponivel()) throw new Error('versao');
        await enfileirar(dados ? 'correcao' : 'exclusao', historico.pedidoDeCorrecao(item, dados), { alvo: item.chave });
    }
    await alertasDaCorrecao(item, dados);
}

async function salvarCorrecao(botao, tipo, r) {
    if (!r.ok) {
        $(`${tipo}-erro`).textContent = Object.values(r.erros).join(' ');

        return;
    }
    $(`${tipo}-erro`).textContent = '';
    const { item, volta } = estado.edicao;
    botao.disabled = true;
    try {
        await aplicarCorrecao(item, r.conteudo);
        const avisados = monitoresAtivos().length > 0 && (ehAlerta(glicemiaDoRegistro(item.r, item.d, item.chave)?.faixa) || ehAlerta(glicemiaDoRegistro(item.r, r.conteudo, item.chave)?.faixa));
        aviso(`Correção salva.${avisados ? ' Quem acompanha você foi avisado.' : ''}${item.onde === 'iphone' ? '' : ' Vale no computador quando ele buscar.'}`);
        mostrar(volta);
        enviarAlertas();
        enviarFila();
    } catch {
        $(`${tipo}-erro`).textContent = 'Não deu para salvar a correção. Para corrigir o que já saiu, o Apps Script precisa estar na versão 11.';
    } finally {
        botao.disabled = false;
    }
}

async function excluirEmEdicao() {
    if (!estado.edicao) return;
    const { item, volta, tela } = estado.edicao;
    if (!(await confirmarExclusao(item))) return;
    try {
        await aplicarCorrecao(item, null);
    } catch {
        $(`${tela}-erro`).textContent = 'Não deu para excluir. Para excluir o que já saiu, o Apps Script precisa estar na versão 11.';

        return;
    }
    aviso(item.onde === 'iphone' ? 'Excluída. Nem chegou a sair deste iPhone.' : 'Excluída. Sai do computador quando ele buscar.');
    mostrar(volta);
    enviarAlertas();
    enviarFila();
}

// --------------------------------------------------------------- início --

async function iniciar() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    const instalado = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    $('aviso-instalar').hidden = instalado;

    $('abrir-dose').dataset.rotulo = 'Insulina';
    $('abrir-nota').dataset.rotulo = 'Nota';
    $('abrir-nota-refeicao').dataset.rotulo = 'Nota';
    document.querySelectorAll('[data-ir]').forEach((botao) => botao.addEventListener('click', () => {
        if (botao.dataset.ir === 'medicao') delete $('medicao-valor').dataset.aberta;
        // A hipo sem medição volta para onde foi aberta: o Início (etapa 23) ou a glicemia.
        if (botao.dataset.ir === 'hipo') $('hipo-voltar').dataset.ir = botao.id === 'inicio-hipo' ? 'inicio' : 'medicao';
        mostrar(botao.dataset.ir);
    }));
    $('botao-ler-qr').addEventListener('click', () => lerQr('paciente'));
    $('botao-ler-qr-monitor').addEventListener('click', () => lerQr('monitor'));
    $('botao-confirmar-pareamento').addEventListener('click', pedirCodigo);
    $('botao-recusar-pareamento').addEventListener('click', () => { esquecerPacote(); aviso('Pareamento cancelado. Gere um QR novo no computador.'); });
    $('botao-confirmar-codigo').addEventListener('click', confirmarCodigo);
    $('codigo-acesso').addEventListener('keydown', (evento) => { if (evento.key === 'Enter') confirmarCodigo(); });
    $('botao-reenviar-codigo').addEventListener('click', pedirCodigo);
    $('botao-cancelar-codigo').addEventListener('click', cancelarPareamento);
    $('botao-ativar-faceid').addEventListener('click', ativarFaceId);
    $('botao-confirmar-faceid').addEventListener('click', confirmarFaceId);
    $('botao-cancelar-faceid').addEventListener('click', cancelarPareamento);
    $('botao-desbloquear').addEventListener('click', desbloquear);
    $('botao-desparear-bloqueado').addEventListener('click', desparear);
    $('botao-bloquear').addEventListener('click', bloquear);
    $('botao-cancelar-camera').addEventListener('click', () => { estado.pararQr?.(); camera.desligar($('video')); mostrar(estado.cofre ? 'inicio' : 'parear'); });

    $('medicao-valor').addEventListener('input', () => {
        $('medicao-valor').value = $('medicao-valor').value.replace(/\D/g, '').slice(0, 3);
        previaDaFaixa();
    });
    $('botao-menos').addEventListener('click', () => passoDoValor(-1));
    $('botao-mais').addEventListener('click', () => passoDoValor(1));
    $('abrir-dose').addEventListener('click', () => abrirOpcional($('abrir-dose'), $('bloco-dose'), $('bloco-dose').hidden));
    $('abrir-nota').addEventListener('click', () => abrirOpcional($('abrir-nota'), $('bloco-nota'), $('bloco-nota').hidden));
    for (const prefixo of ['medicao', 'insulina', 'atividade', 'refeicao']) {
        for (const campo of ['data', 'hora']) $(`${prefixo}-${campo}`).addEventListener('change', () => mostrarQuando(prefixo));
    }
    $('medicao-hora').addEventListener('change', () => {
        if (estado.medicao.escolhido || !/^\d{2}:\d{2}$/.test($('medicao-hora').value)) return;
        const sugerido = sugestao(dataDoFormulario('medicao'));
        Object.assign(estado.medicao, { periodo: sugerido, sugerido });
        desenharPeriodosDaMedicao();
        previaDaFaixa();
    });
    $('botao-enviar-medicao').addEventListener('click', enviarMedicao);
    desenharAtalhos($('medicao-atalhos'), $('medicao-tratamento'));
    desenharAtalhos($('refeicao-atalhos'), $('refeicao-tratamento'));
    desenharAtalhos($('hipo-atalhos'), $('hipo-tratamento'), [registros.GLUCAGON]);
    $('botao-enviar-hipo').addEventListener('click', enviarHipo);
    for (const campo of ['data', 'hora']) $(`hipo-${campo}`).addEventListener('change', () => mostrarQuando('hipo'));
    $('botao-marcar-outro').addEventListener('click', () => alternarMarcador('outro', $('marcador-outro').value));

    $('refeicao-glicemia').addEventListener('input', () => {
        $('refeicao-glicemia').value = $('refeicao-glicemia').value.replace(/\D/g, '').slice(0, 3);
        previaDaRefeicao();
    });
    $('abrir-nota-refeicao').addEventListener('click', () => abrirOpcional($('abrir-nota-refeicao'), $('bloco-nota-refeicao'), $('bloco-nota-refeicao').hidden));
    for (const campo of ['refeicao-data', 'refeicao-hora']) $(campo).addEventListener('change', () => { pararEspera(); desenharUltima(); });
    $('refeicao-usar-ultima').addEventListener('change', () => { estado.refeicao.ultimaTocada = true; });
    $('refeicao-unidades').addEventListener('input', aplicarEspera);
    $('refeicao-hora').addEventListener('change', () => {
        if (estado.refeicao.escolhido || !/^\d{2}:\d{2}$/.test($('refeicao-hora').value)) return;
        estado.refeicao.tipo = sugerirRefeicao(dataDoFormulario('refeicao'), estado.periodos);
        desenharRefeicao();
        previaDaRefeicao();
    });
    $('botao-enviar-refeicao').addEventListener('click', enviarRefeicao);

    $('botao-enviar-insulina').addEventListener('click', () => enviarRegistro('insulina',
        (momento) => registros.insulina({ momento, tipo: estado.insulina.tipo, unidades: $('insulina-unidades').value, nome: $('insulina-nome').value, periodo: estado.insulina.periodo ?? undefined, finalidade: estado.insulina.finalidade, local: estado.insulina.local }),
        resumoDaDose));
    $('botao-enviar-caneta').addEventListener('click', abrirUmaCaneta);
    $('caneta-validade').addEventListener('input', () => { $('caneta-validade').value = $('caneta-validade').value.replace(/\D/g, '').slice(0, 2); });
    for (const id of ['caneta-anterior', 'caneta-desta']) {
        $(id).addEventListener('input', () => {
            $(id).value = $(id).value.replace(/[^\d,.]/g, '').slice(0, 6);
            atualizarTotalDaCaneta();
        });
    }
    $('duracao-menos').addEventListener('click', () => passoDaDuracao(-5));
    $('duracao-mais').addEventListener('click', () => passoDaDuracao(5));
    $('botao-enviar-atividade').addEventListener('click', () => enviarRegistro('atividade',
        (momento) => registros.atividade({ momento, duracao: $('atividade-duracao').value, tipo: estado.atividade.tipo, intensidade: estado.atividade.intensidade }),
        (c) => `${registros.TIPOS_DE_ATIVIDADE[c.tipo]} ${c.duracao_minutos} min`));

    for (const tipo of ['medicao', 'refeicao', 'insulina', 'atividade']) $(`botao-excluir-${tipo}`).addEventListener('click', excluirEmEdicao);
    $('veu').addEventListener('click', () => fecharFolha(false));
    $('botao-enviar-agora').addEventListener('click', async () => { await enviarFila(); mostrarAjustes(); });
    $('botao-desparear').addEventListener('click', desparear);
    $('botao-ativar-avisos').addEventListener('click', () => ativarAvisos().catch(() => aviso('Não foi possível ligar as notificações agora.')));
    $('botao-ativar-avisos-monitor').addEventListener('click', () => ativarAvisosDoMonitor().catch(() => aviso('Não foi possível ligar os alertas agora.')));
    $('botao-ativar-avisos-monitor-inicio').addEventListener('click', () => ativarAvisosDoMonitor().catch(() => aviso('Não foi possível ligar os alertas agora.')));
    $('botao-atualizar-monitor').addEventListener('click', async () => { await atualizarMonitor(); mostrarAjustesDoMonitor(); });
    $('botao-mostrar-valor').addEventListener('click', alternarValorDoMonitor);
    $('botao-salvar-telefone').addEventListener('click', salvarTelefoneDoMonitor);
    $('botao-bloquear-monitor').addEventListener('click', bloquear);
    $('botao-parar-monitor').addEventListener('click', pararDeAcompanhar);
    window.addEventListener('online', () => (estado.modo === 'monitor' ? atualizarMonitor() : enviarFila()));
    document.addEventListener('visibilitychange', aoMudarVisibilidade);

    // Pareamento de antes do Face ID (chaves fora do cofre): apaga e pede um novo.
    if (await banco.ler('chaveDeCifra') && !(await banco.ler('acesso'))) {
        await banco.apagarTudo();
        aviso('O Medaz agora protege este iPhone com Face ID. Pareie de novo com o computador.');
    }
    await banco.apagar('codigo'); // o código de conferência não fica guardado (nem aparece em Ajustes)

    const canal = await banco.ler('canal');
    const acesso = await banco.ler('acesso');
    estado.modo = (await banco.ler('modo')) === 'monitor' ? 'monitor' : 'paciente';
    if (canal && acesso) {
        // O id da chave de acesso já fica na memória: o Face ID sai direto do toque em Desbloquear.
        Object.assign(estado, { canal, endereco: await banco.ler('endereco'), acesso });
        mostrar('bloqueio');
    } else {
        mostrar('parear');
    }
}

iniciar();
