/*
 * Página do Medaz no iPhone: pareamento, foto do visor, registros, fila sem
 * internet e consulta do dia. Toda medição sai daqui cifrada (cripto.js); o
 * Apps Script só guarda o envelope e o computador é quem abre.
 *
 * O pareamento tem três provas: o QR do computador (com o código de conferência),
 * o código de acesso que chega ao e-mail da conta Google e o Face ID, que cria o
 * cofre (cofre.js). Depois, a página abre sempre bloqueada e volta a bloquear com
 * 1 minuto fora da tela; as chaves só ficam na memória enquanto está aberta.
 */
import { base64url, chaveDeCifra, chaveHmac, cifrar, codigoDeConferencia, deBase64url, decifrar, lerPacoteDePareamento } from './cripto.js';
import { abrir, chaveDoCofre, criarChaveDeAcesso, mensagemDoCofre, pedirFaceId, salNovo, selar, suportaChaveDeAcesso } from './cofre.js';
import * as banco from './armazenamento.js';
import * as camera from './camera.js';
import { chamarScript, mensagemDoErro } from './envio.js';
import { processarFila } from './fila.js';
import { PERIODOS_PADRAO, rotuloDoPeriodo, sugerirPeriodo } from './periodos.js';
import * as registros from './registros.js';
import { FAIXAS, METAS_PADRAO, classificar } from './faixas.js';

const QUADRO_DO_VISOR = { x: 0.1, y: 0.32, largura: 0.8, altura: 0.36 };
const BLOQUEIO_MS = 60 * 1000; // fora da tela por mais que isso: bloqueia
const TELAS_SEM_BARRA = ['camera', 'parear', 'codigo', 'faceid', 'bloqueio'];
const $ = (id) => document.getElementById(id);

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
    periodo: null,
    periodoEscolhido: false,
    leitura: 'digitado',
    pararQr: null,
    enviando: false,
    revogado: false,
};

// ------------------------------------------------------------- utilidades --

const dois = (n) => String(n).padStart(2, '0');
const dataDe = (d) => `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;
const horaDe = (d) => `${dois(d.getHours())}:${dois(d.getMinutes())}`;

let temporizadorDoAviso = null;
function aviso(texto) {
    const caixa = $('aviso-flutuante');
    caixa.textContent = texto;
    caixa.hidden = false;
    clearTimeout(temporizadorDoAviso);
    temporizadorDoAviso = setTimeout(() => { caixa.hidden = true; }, 6000);
}

function preencherAgora(prefixo) {
    const agora = new Date();
    $(`${prefixo}-data`).value = dataDe(agora);
    $(`${prefixo}-hora`).value = horaDe(agora);
}

function etiqueta(elemento, faixa) {
    elemento.className = `etiqueta faixa-${faixa}`;
    elemento.textContent = FAIXAS[faixa];
    elemento.hidden = false;
}

// ----------------------------------------------------------------- telas --

function mostrar(nome) {
    document.querySelectorAll('.tela').forEach((tela) => { tela.hidden = tela.id !== `tela-${nome}`; });
    const aberto = estado.cofre !== null;
    $('barra').hidden = !aberto || TELAS_SEM_BARRA.includes(nome);
    $('selo-pareado').hidden = !aberto;
    document.querySelectorAll('#barra button').forEach((b) => b.classList.toggle('ativa', b.dataset.ir === nome));

    if (nome === 'inicio') atualizarInicio();
    if (nome === 'hoje') mostrarHoje();
    if (nome === 'ajustes') mostrarAjustes();
    if (nome === 'insulina' || nome === 'atividade') preencherAgora(nome);
    if (nome === 'medicao' && !$('medicao-valor').dataset.aberta) abrirMedicao({});
    window.scrollTo(0, 0);
}

async function atualizarInicio() {
    // A mais recente deste iPhone (enviada ou ainda na fila), ou a do resumo do computador.
    const locais = (await itensLocais())
        .filter((e) => e.tipo === 'medicao' && e.momento)
        .sort((a, b) => b.momento.localeCompare(a.momento));
    const doResumo = estado.resumo?.ultima;
    const local = locais[0] ? { valor: locais[0].valor, rotulo: `${locais[0].momento.slice(11, 16)} · ${locais[0].resumo}`, faixa: locais[0].faixa, momento: locais[0].momento } : null;
    const ultima = doResumo && (!local || (doResumo.medido_em ?? '') >= local.momento) ? doResumo : local;
    $('ultima-valor').textContent = ultima ? ultima.valor : '—';
    $('ultima-rotulo').textContent = ultima ? `Última medição · ${ultima.rotulo ?? ''}` : 'Nenhuma medição enviada ainda';
    if (ultima?.faixa) etiqueta($('ultima-faixa'), ultima.faixa); else $('ultima-faixa').hidden = true;

    const sugestao = sugerirPeriodo(new Date(), estado.periodos);
    $('sugestao-periodo').textContent = `sugestão de período: ${rotuloDoPeriodo(sugestao, estado.periodos).toLowerCase()}`;
    await atualizarEstadoDaFila();
}

async function atualizarEstadoDaFila(erro = null) {
    const pendentes = (await banco.fila.listar()).length;
    const texto = estado.revogado
        ? mensagemDoErro('canal')
        : pendentes === 0 ? '☁️ Tudo enviado.' : `⏳ ${pendentes} aguardando envio${erro === 'rede' ? ' (sem internet)' : ''}.`;
    $('estado-fila').textContent = texto;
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
    for (const id of ['hoje-lista', 'hoje-medias']) $(id).replaceChildren();
    $('ultima-valor').textContent = '—';
    $('ultima-faixa').hidden = true;
    $('medicao-valor').value = '';
    delete $('medicao-valor').dataset.aberta;
    $('foto-visor').hidden = true;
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
    $('quadro-visor').hidden = true;
    $('botao-tirar').hidden = true;
    $('dica-camera').textContent = 'Aponte para o QR na tela do computador.';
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
    const codigo = $('codigo-conferencia').textContent;

    await banco.apagarTudo(); // nada de um pareamento anterior fica para trás
    await banco.gravar('acesso', acesso);
    await banco.gravar('chaves', chaves);
    await banco.gravar('canal', pacote.canal);
    await banco.gravar('endereco', pacote.endereco);
    await banco.gravar('codigo', codigo);
    await banco.gravar('pareadoEm', Date.now());
    esquecerPacote();

    Object.assign(estado, { canal: pacote.canal, endereco: pacote.endereco, chaveDeCifra: cifra, chaveDeAssinatura: assinatura, cofre, acesso, revogado: false });
    await enfileirar('pareamento', { confirmado_em: registros.momentoLocal(new Date()), aparelho: 'iPhone' }, { resumo: 'Pareamento' });
    mostrar('inicio');
    aviso('iPhone pareado e protegido com Face ID. Agora é só fotografar o glicosímetro.');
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

// Sinais para o Apps Script (inscrição, pular lembrete, acompanhar): vão depois dos envelopes.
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
        if (!resposta.ok && ['rede', 'resposta', 'interno', 'limite', 'tempo'].includes(resposta.erro)) {
            restantes.push(...controles.slice(indice));
            break;
        }
    }
    await banco.gravar('controles', restantes);
}

// ------------------------------------------------- lembretes e alertas --

const DIA_DE_HOJE = () => dataDe(new Date());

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

/** Depois de cada medição: pula o lembrete do período e marca o acompanhamento de hipo ou glicemia alta. */
async function sinaisDaMedicao(conteudo, faixa) {
    await banco.gravar('acompanhamentos', []); // medição nova: acompanhamentos antigos perdem o sentido
    const hoje = DIA_DE_HOJE();
    const lembrete = (estado.resumo?.avisos?.lembretes ?? []).find((l) => l.periodo === conteudo.periodo);
    if (lembrete && conteudo.medido_em.startsWith(hoje)) {
        const pulados = (await banco.ler(`pulados:${hoje}`)) ?? [];
        if (!pulados.includes(lembrete.id)) await banco.gravar(`pulados:${hoje}`, [...pulados, lembrete.id]);
        await controlar('pular', { dia: hoje, ids: [lembrete.id] });
    }

    const espera = faixa === 'hipo' || faixa === 'hipo_grave' ? 15 * 60000 : faixa === 'muito_acima' ? 2 * 3600000 : null;
    if (espera !== null && (await banco.ler('vapidInscrito'))) {
        // Sem o valor: o service worker lê isto com a página bloqueada e o aviso aparece na tela de bloqueio.
        const acompanhamento = { id: base64url(crypto.getRandomValues(new Uint8Array(12))), tipo: espera < 3600000 ? 'hipo' : 'alto', em: Date.now() + espera };
        await banco.gravar('acompanhamentos', [acompanhamento]);
        await controlar('acompanhar', { id: acompanhamento.id, em: acompanhamento.em });
    }
}

async function buscarResumo() {
    if (!estado.canal || !estado.chaveDeCifra) return;
    const resposta = await chamarScript({ endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: 'resumo', dados: '' });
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

function abrirMedicao({ valor = '', leitura = 'digitado', foto = null, dica = '' }) {
    $('medicao-valor').value = valor;
    $('medicao-valor').dataset.aberta = '1';
    $('medicao-observacao').value = '';
    $('medicao-insulina-unidades').value = '';
    $('medicao-erro').textContent = '';
    $('medicao-dica').textContent = dica;
    estado.leitura = leitura;
    estado.periodoEscolhido = false;
    preencherAgora('medicao');
    estado.periodo = sugerirPeriodo(new Date(), estado.periodos);
    desenharPeriodos();
    previaDaFaixa();
    const imagem = $('foto-visor');
    if (imagem.src.startsWith('blob:')) URL.revokeObjectURL(imagem.src);
    imagem.hidden = !foto;
    if (foto) imagem.src = foto; else imagem.removeAttribute('src');
}

function desenharPeriodos() {
    const caixa = $('medicao-periodos');
    caixa.replaceChildren();
    for (const opcao of [...estado.periodos.filter((p) => p.ativo), { chave: null, rotulo: 'Avulsa' }]) {
        const botao = document.createElement('button');
        botao.type = 'button';
        botao.setAttribute('role', 'radio');
        botao.setAttribute('aria-checked', String(opcao.chave === estado.periodo));
        botao.textContent = opcao.rotulo;
        botao.addEventListener('click', () => {
            estado.periodo = opcao.chave;
            estado.periodoEscolhido = true;
            desenharPeriodos();
            previaDaFaixa();
        });
        caixa.append(botao);
    }
}

function previaDaFaixa() {
    const valor = Number($('medicao-valor').value);
    if (/^\d{2,3}$/.test($('medicao-valor').value) && valor >= 20 && valor <= 600) {
        etiqueta($('medicao-faixa'), classificar(valor, estado.periodo, estado.metas));
    } else {
        $('medicao-faixa').hidden = true;
    }
}

async function enviarMedicao() {
    const momento = `${$('medicao-data').value} ${$('medicao-hora').value}`;
    const r = registros.medicao({ momento, valor: $('medicao-valor').value, periodo: estado.periodo, observacao: $('medicao-observacao').value, leitura: estado.leitura });
    let dose = null;
    if ($('medicao-insulina-unidades').value.trim() !== '') {
        dose = registros.insulina({ momento, tipo: $('medicao-insulina-tipo').value, unidades: $('medicao-insulina-unidades').value, periodo: estado.periodo ?? undefined });
    }
    const erros = { ...(r.ok ? {} : r.erros), ...(dose && !dose.ok ? dose.erros : {}) };
    if (Object.keys(erros).length) {
        $('medicao-erro').textContent = Object.values(erros).join(' ');

        return;
    }

    const faixa = classificar(r.conteudo.valor, r.conteudo.periodo, estado.metas);
    const rotulo = rotuloDoPeriodo(r.conteudo.periodo, estado.periodos);
    await enfileirar('medicao', r.conteudo, { resumo: rotulo, valor: r.conteudo.valor, faixa, momento });
    if (dose) await enfileirar('insulina', dose.conteudo, { resumo: `Insulina ${dose.conteudo.tipo === 'basal' ? 'basal' : 'rápida'} ${dose.conteudo.unidades} U`, momento });
    await sinaisDaMedicao(r.conteudo, faixa);
    delete $('medicao-valor').dataset.aberta;

    if (faixa === 'hipo' || faixa === 'hipo_grave') {
        aviso('Hipoglicemia: trate (ex.: 15 g de carboidrato de ação rápida) e meça de novo em 15 minutos.');
    } else if (faixa === 'muito_acima') {
        aviso('Glicemia muito alta: siga o plano do seu médico. Com náusea, vômito ou mal-estar, procure atendimento.');
    } else {
        aviso('Guardado e cifrado. Enviando…');
    }
    mostrar('inicio');
    enviarFila();
}

async function fotografar() {
    mostrar('camera');
    $('quadro-visor').hidden = false;
    $('botao-tirar').hidden = false;
    $('dica-camera').textContent = 'Enquadre os números do visor no retângulo e toque em Tirar foto.';
    try {
        await camera.ligar($('video'));
    } catch {
        aviso('Permita o uso da câmera (Ajustes → Medaz → Câmera) ou digite o valor.');
        mostrar('inicio');
    }
}

async function tirarFoto() {
    const leitura = await camera.fotografarVisor($('video'), QUADRO_DO_VISOR);
    camera.desligar($('video'));
    mostrar('medicao');
    abrirMedicao({
        valor: leitura.valor ?? '',
        leitura: 'foto',
        foto: leitura.foto ? URL.createObjectURL(leitura.foto) : null,
        dica: leitura.valor ? '👀 Lido da foto: confira com o visor e corrija se precisar.' : 'Não consegui ler o número. Digite o valor que aparece no visor.',
    });
}

// ------------------------------------------------- insulina e atividade --

async function enviarRegistro(tipo, montar, descrever) {
    const momento = `${$(`${tipo}-data`).value} ${$(`${tipo}-hora`).value}`;
    const r = montar(momento);
    if (!r.ok) {
        $(`${tipo}-erro`).textContent = Object.values(r.erros).join(' ');

        return;
    }
    $(`${tipo}-erro`).textContent = '';
    await enfileirar(tipo, r.conteudo, { resumo: descrever(r.conteudo), momento });
    aviso('Guardado e cifrado. Enviando…');
    mostrar('inicio');
    enviarFila();
}

// ------------------------------------------------------------- consulta --

async function mostrarHoje() {
    const lista = $('hoje-lista');
    const medias = $('hoje-medias');
    lista.replaceChildren();
    medias.replaceChildren();
    const hoje = dataDe(new Date());
    const resumo = estado.resumo;

    const linha = (hora, descricao, valor, faixa) => {
        const item = document.createElement('li');
        const h = Object.assign(document.createElement('span'), { className: 'hora', textContent: hora });
        const d = Object.assign(document.createElement('span'), { className: 'descricao', textContent: descricao });
        const v = Object.assign(document.createElement('span'), { className: 'valor' });
        if (faixa) v.append(Object.assign(document.createElement('span'), { className: `ponto faixa-${faixa}` }));
        v.append(document.createTextNode(valor ?? ''));
        item.append(h, d, v);
        lista.append(item);
    };

    if (resumo && typeof resumo.gerado_em === 'string' && resumo.gerado_em.startsWith(hoje)) {
        for (const [rotulo, valor] of [['Média hoje', resumo.media_hoje], ['14 dias', resumo.media14], ['HbA1c est.', resumo.hba1c ? `${resumo.hba1c}%` : null]]) {
            const caixa = document.createElement('div');
            caixa.append(document.createTextNode(rotulo), Object.assign(document.createElement('b'), { textContent: valor ?? '—' }));
            medias.append(caixa);
        }
        for (const item of resumo.hoje ?? []) linha(item.hora, item.rotulo, item.valor, item.faixa);
        $('hoje-origem').textContent = `Do computador, atualizado às ${resumo.gerado_em.slice(11, 16)}.`;
    } else {
        const deHoje = (await itensLocais()).filter((e) => (e.momento ?? '').startsWith(hoje));
        for (const item of deHoje.sort((a, b) => (a.momento ?? '').localeCompare(b.momento ?? ''))) {
            linha((item.momento ?? '').slice(11, 16), item.resumo ?? item.tipo, item.valor ?? '', item.faixa);
        }
        $('hoje-origem').textContent = 'Só o que saiu deste iPhone hoje. O resumo completo aparece quando o computador publicar.';
    }
    if (!lista.children.length) linha('', 'Nada hoje ainda.', '', null);
    buscarResumo().then(() => { if (!$('tela-hoje').hidden && estado.resumo !== resumo) mostrarHoje(); });
}

async function mostrarAjustes() {
    const pareadoEm = await banco.ler('pareadoEm');
    $('ajustes-pareado-em').textContent = pareadoEm ? new Date(pareadoEm).toLocaleString('pt-BR') : '—';
    $('ajustes-codigo').textContent = (await banco.ler('codigo')) ?? '—';
    $('ajustes-pendentes').textContent = String((await banco.fila.listar()).length);
    const ligados = Boolean(await banco.ler('vapidInscrito')) && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    $('avisos-estado').textContent = ligados ? 'Ligados neste iPhone.' : 'Desligados.';
    $('botao-ativar-avisos').textContent = ligados ? '🔔 Inscrever de novo' : '🔔 Ativar lembretes e alertas';
}

async function desparear() {
    if (!window.confirm('Apagar as chaves deste iPhone? O que ainda não foi enviado se perde.')) return;
    await banco.apagarTudo();
    Object.assign(estado, { canal: null, endereco: null, chaveDeCifra: null, chaveDeAssinatura: null, cofre: null, acesso: null, resumo: null, periodos: PERIODOS_PADRAO, metas: METAS_PADRAO });
    mostrar('parear');
    aviso('Chaves apagadas. Revogue também no computador. A chave de acesso antiga do Medaz pode ser apagada no app Senhas.');
}

// --------------------------------------------------------------- início --

async function iniciar() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    const instalado = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    $('aviso-instalar').hidden = instalado;

    const tipos = $('atividade-tipo');
    Object.entries(registros.TIPOS_DE_ATIVIDADE).forEach(([valor, rotulo]) => tipos.append(new Option(rotulo, valor)));
    const intensidades = $('atividade-intensidade');
    Object.entries(registros.INTENSIDADES).forEach(([valor, rotulo]) => intensidades.append(new Option(rotulo, valor, valor === 'moderada', valor === 'moderada')));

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
    $('botao-foto').addEventListener('click', fotografar);
    $('botao-tirar').addEventListener('click', tirarFoto);
    $('medicao-valor').addEventListener('input', previaDaFaixa);
    $('medicao-hora').addEventListener('change', () => {
        if (estado.periodoEscolhido || !/^\d{2}:\d{2}$/.test($('medicao-hora').value)) return;
        const [h, m] = $('medicao-hora').value.split(':').map(Number);
        estado.periodo = sugerirPeriodo(new Date(2000, 0, 1, h, m), estado.periodos);
        desenharPeriodos();
        previaDaFaixa();
    });
    $('botao-enviar-medicao').addEventListener('click', enviarMedicao);
    $('botao-enviar-insulina').addEventListener('click', () => enviarRegistro('insulina',
        (momento) => registros.insulina({ momento, tipo: $('insulina-tipo').value, unidades: $('insulina-unidades').value, nome: $('insulina-nome').value }),
        (c) => `Insulina ${c.tipo === 'basal' ? 'basal' : 'rápida'} ${c.unidades} U`));
    $('botao-enviar-atividade').addEventListener('click', () => enviarRegistro('atividade',
        (momento) => registros.atividade({ momento, duracao: $('atividade-duracao').value, tipo: $('atividade-tipo').value, intensidade: $('atividade-intensidade').value }),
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
