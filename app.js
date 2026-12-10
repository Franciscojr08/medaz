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
 */
import { base64url, chaveDeCifra, chaveHmac, cifrar, codigoDeConferencia, deBase64url, decifrar, lerPacoteDePareamento } from './cripto.js';
import { abrir, chaveDoCofre, criarChaveDeAcesso, mensagemDoCofre, pedirFaceId, salNovo, selar, suportaChaveDeAcesso } from './cofre.js';
import * as banco from './armazenamento.js';
import * as camera from './camera.js';
import { chamarScript, mensagemDoErro } from './envio.js';
import { processarFila } from './fila.js';
import { PERIODO_ANTES_DA_REFEICAO, PERIODOS_PADRAO, planejarSinais, rotuloDoPeriodo, sugerirComAcompanhamentos, sugerirRefeicao, tipoDeInsulinaProvavel } from './periodos.js';
import * as registros from './registros.js';
import { FAIXAS, METAS_PADRAO, classificar } from './faixas.js';

const BLOQUEIO_MS = 60 * 1000; // fora da tela por mais que isso: bloqueia
const TELAS_COM_BARRA = ['inicio', 'hoje'];
const TELAS_ESCURAS = ['bloqueio', 'camera'];
const TELAS_COM_TOPO_ESCURO = ['bloqueio', 'inicio', 'camera'];
const VOLTA_DO_ANEL = 351.9; // 2π × 56
const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';

const estado = {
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
    medicao: { periodo: null, escolhido: false, sugerido: null, tipo: 'rapida', local: null },
    // insulinaEm: o lançamento, quando a espera do costume andou o começo da refeição (etapa 16).
    refeicao: { tipo: 'almoco', escolhido: false, momento: 'antes', correcao: 'nao', insulinaEm: null, horaTocada: false, local: null, candidatas: [], ultima: null, ultimaTocada: false },
    insulina: { periodo: null, sugerido: null, tipo: 'rapida', finalidade: 'refeicao', local: null },
    marcadosHoje: new Set(), // os marcadores do dia já marcados (resumo do computador + o que saiu daqui)
    caneta: { tipo: 'basal' },
    atividade: { tipo: 'caminhada', intensidade: 'moderada' },
    pararQr: null,
    enviando: false,
    revogado: false,
};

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
    document.querySelectorAll('.tela').forEach((tela) => { tela.hidden = tela.id !== `tela-${nome}`; });
    const aberto = estado.cofre !== null;
    const comBarra = aberto && TELAS_COM_BARRA.includes(nome);
    $('barra').hidden = !comBarra;
    document.body.classList.toggle('com-barra', comBarra);
    document.body.classList.toggle('escuro', TELAS_ESCURAS.includes(nome));
    $('cor-do-tema').setAttribute('content', TELAS_COM_TOPO_ESCURO.includes(nome) ? '#0d3b45' : '#eef5f3');
    document.querySelectorAll('#barra button[data-ir]').forEach((b) => b.classList.toggle('ativa', b.dataset.ir === nome));

    if (nome === 'inicio') atualizarInicio();
    if (nome === 'hoje') mostrarHoje();
    if (nome === 'ajustes') mostrarAjustes();
    if (nome === 'insulina') abrirInsulina();
    if (nome === 'canetas') abrirCanetas();
    if (nome === 'atividade') abrirAtividade();
    if (nome === 'refeicao') abrirRefeicao();
    if (nome === 'medicao' && !$('medicao-valor').dataset.aberta) abrirMedicao();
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
    const itens = [...await banco.fila.listarEnviados(), ...await banco.fila.listar()];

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
    for (const id of ['hoje-lista', 'hoje-medias', 'hoje-grafico']) $(id).replaceChildren();
    $('ultima-valor').textContent = '—';
    $('ultima-faixa').hidden = true;
    $('anel-arco').setAttribute('stroke-dasharray', `0 ${VOLTA_DO_ANEL}`);
    $('medicao-valor').value = '';
    delete $('medicao-valor').dataset.aberta;
    for (const id of ['refeicao-descricao', 'refeicao-glicemia', 'refeicao-unidades', 'refeicao-observacao', 'refeicao-tratamento']) $(id).value = '';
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
    } else {
        enviarFila();
    }
    estado.escondidoEm = null;
}

// ------------------------------------------------------------ pareamento --

async function lerQr() {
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
        const codigo = await codigoDeConferencia(estado.pacote.chaveDeCifra, estado.pacote.canal);
        $('codigo-conferencia').textContent = `${codigo.slice(0, 3)} ${codigo.slice(3)}`;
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

    Object.assign(estado, { canal: pacote.canal, endereco: pacote.endereco, chaveDeCifra: cifra, chaveDeAssinatura: assinatura, cofre, acesso, revogado: false, acompanhamentos: [] });
    await enfileirar('pareamento', { confirmado_em: registros.momentoLocal(new Date()), aparelho: 'iPhone' }, { resumo: 'Pareamento' });
    mostrar('inicio');
    aviso('iPhone pareado e protegido com Face ID. Agora é só lançar as glicemias e as refeições.');
    enviarFila();
}

// ------------------------------------------------------------- envio --

async function enfileirar(tipo, conteudo, extra = {}) {
    const envelope = await cifrar(estado.chaveDeCifra, estado.canal, tipo, conteudo);
    const id = JSON.parse(envelope).id;
    // O que a tela mostra (valor, faixa, horário) vai selado no cofre, nunca em texto.
    await banco.fila.adicionar({ id, tipo, envelope, criado: Date.now(), local: await selar(estado.cofre, `item:${id}`, extra) });
}

async function enviarFila() {
    if (estado.enviando || !estado.canal || !estado.chaveDeAssinatura) return;
    estado.enviando = true;
    try {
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
    estado.medicao = { periodo: sugerido, escolhido: false, sugerido, tipo: tipoDeInsulinaProvavel(new Date(), estado.resumo?.basal_habitual), finalidade: 'refeicao', local: null };
    $('medicao-insulina-nome').value = nomeDaInsulina(estado.medicao.tipo);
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
function desenharAtalhos(caixa, campo) {
    caixa.replaceChildren();
    for (const atalho of registros.ATALHOS_DO_TRATAMENTO) {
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
    const momento = momentoDoFormulario('medicao');
    const periodo = estado.medicao.periodo;
    const r = registros.medicao({ momento, valor: $('medicao-valor').value, periodo, observacao: $('medicao-observacao').value, tratamento: $('medicao-tratamento').value, hipo: estado.metas.hipo });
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
        await enfileirar('medicao', r.conteudo, { resumo: rotulo, valor: r.conteudo.valor, faixa, momento });
        if (dose) await enfileirar('insulina', dose.conteudo, { resumo: resumoDaDose(dose.conteudo), momento, ...(dose.conteudo.tipo === 'basal' ? { basalEm: dose.conteudo.aplicado_em } : {}) });
        const plano = await sinaisDaMedicao(r.conteudo, faixa);
        delete $('medicao-valor').dataset.aberta;

        const depois = plano.acompanhar.find((a) => a.tipo === 'depois');
        if (faixa === 'hipo' || faixa === 'hipo_grave') {
            aviso('Hipoglicemia: trate (ex.: 15 g de carboidrato de ação rápida) e meça de novo em 15 minutos.');
        } else if (faixa === 'muito_acima') {
            aviso('Glicemia muito alta: siga o plano do seu médico. Com náusea, vômito ou mal-estar, procure atendimento.');
        } else if (depois) {
            aviso(`Guardado e cifrado. O lembrete do 2 h depois fica para as ${horaDe(new Date(depois.em))}.`);
        } else {
            aviso('Guardado e cifrado. Enviando…');
        }
        mostrar('inicio');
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
    estado.refeicao = { tipo: sugerirRefeicao(new Date(), estado.periodos), escolhido: false, momento: 'antes', correcao: 'nao', insulinaEm: null, horaTocada: false, local: null, candidatas: [], ultima: null, ultimaTocada: false };
    $('refeicao-espera').hidden = true;
    desenharRefeicao();
    desenharCostume();
    previaDaRefeicao();
    candidatasDaUltima().then((lista) => {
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
        await enfileirar('refeicao', c, { resumo: partes.join(' · '), valor: c.glicemia, faixa, momento: daGlicemia });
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
        enviarFila();
    } finally {
        botao.disabled = false;
    }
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
    estado.caneta = { tipo: 'basal' };
    $('caneta-nome').value = nomeDaInsulina('basal');
    desenharTipoDaCaneta();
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
        await enfileirar('caneta', c, { resumo: `Abriu a caneta: ${rotulo}`, momento: registros.momentoLocal(new Date()), caneta: 'abrir', rotulo, abertaEm: c.aberta_em, criado: Date.now() });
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
    marca.append(icone(tipo === 'insulina' || tipo === 'caneta' ? 'seringa' : tipo === 'atividade' ? 'atividade' : tipo === 'refeicao' && !faixa ? 'talher' : ICONE_DA_FAIXA[faixa] ?? 'check'));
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
}

async function desparear() {
    if (!window.confirm('Desconectar este iPhone? As chaves saem daqui e o que ainda não foi enviado se perde.')) return;
    await banco.apagarTudo();
    Object.assign(estado, { canal: null, endereco: null, chaveDeCifra: null, chaveDeAssinatura: null, cofre: null, acesso: null, resumo: null, periodos: PERIODOS_PADRAO, metas: METAS_PADRAO, acompanhamentos: [] });
    mostrar('parear');
    aviso('Chaves apagadas. Revogue também no computador. A chave de acesso antiga do Medaz pode ser apagada no app Senhas.');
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
        mostrar(botao.dataset.ir);
    }));
    $('botao-ler-qr').addEventListener('click', lerQr);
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
    $('duracao-menos').addEventListener('click', () => passoDaDuracao(-5));
    $('duracao-mais').addEventListener('click', () => passoDaDuracao(5));
    $('botao-enviar-atividade').addEventListener('click', () => enviarRegistro('atividade',
        (momento) => registros.atividade({ momento, duracao: $('atividade-duracao').value, tipo: estado.atividade.tipo, intensidade: estado.atividade.intensidade }),
        (c) => `${registros.TIPOS_DE_ATIVIDADE[c.tipo]} ${c.duracao_minutos} min`));

    $('botao-enviar-agora').addEventListener('click', async () => { await enviarFila(); mostrarAjustes(); });
    $('botao-desparear').addEventListener('click', desparear);
    $('botao-ativar-avisos').addEventListener('click', () => ativarAvisos().catch(() => aviso('Não foi possível ligar as notificações agora.')));
    window.addEventListener('online', enviarFila);
    document.addEventListener('visibilitychange', aoMudarVisibilidade);

    // Pareamento de antes do Face ID (chaves fora do cofre): apaga e pede um novo.
    if (await banco.ler('chaveDeCifra') && !(await banco.ler('acesso'))) {
        await banco.apagarTudo();
        aviso('O Medaz agora protege este iPhone com Face ID. Pareie de novo com o computador.');
    }
    await banco.apagar('codigo'); // o código de conferência não fica guardado (nem aparece em Ajustes)

    const canal = await banco.ler('canal');
    const acesso = await banco.ler('acesso');
    if (canal && acesso) {
        // O id da chave de acesso já fica na memória: o Face ID sai direto do toque em Desbloquear.
        Object.assign(estado, { canal, endereco: await banco.ler('endereco'), acesso });
        mostrar('bloqueio');
    } else {
        mostrar('parear');
    }
}

iniciar();
