/*
 * Página do Medaz no iPhone: pareamento, foto do visor, registros, fila sem
 * internet e consulta do dia. Toda medição sai daqui cifrada (cripto.js); o
 * Apps Script só guarda o envelope e o computador é quem abre.
 */
import { base64url, chaveDeCifra, chaveHmac, cifrar, codigoDeConferencia, deBase64url, decifrar, lerPacoteDePareamento } from './cripto.js';
import * as banco from './armazenamento.js';
import * as camera from './camera.js';
import { chamarScript, mensagemDoErro } from './envio.js';
import { processarFila } from './fila.js';
import { PERIODOS_PADRAO, rotuloDoPeriodo, sugerirPeriodo } from './periodos.js';
import * as registros from './registros.js';
import { FAIXAS, METAS_PADRAO, classificar } from './faixas.js';

const QUADRO_DO_VISOR = { x: 0.1, y: 0.32, largura: 0.8, altura: 0.36 };
const $ = (id) => document.getElementById(id);

const estado = {
    canal: null,
    endereco: null,
    chaveDeCifra: null,
    chaveDeAssinatura: null,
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
    const pareado = estado.canal !== null;
    $('barra').hidden = !pareado || nome === 'camera' || nome === 'parear';
    $('selo-pareado').hidden = !pareado;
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
    const locais = [...await banco.fila.listarEnviados(), ...await banco.fila.listar()]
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
    $('conferencia').hidden = true;
}

async function confirmarPareamento() {
    const pacote = estado.pacote;
    if (!pacote) return;

    const cifra = await chaveDeCifra(pacote.chaveDeCifra);
    const assinatura = await chaveHmac(pacote.chaveDeAssinatura);
    const codigo = $('codigo-conferencia').textContent;
    await banco.gravar('chaveDeCifra', cifra);
    await banco.gravar('chaveDeAssinatura', assinatura);
    await banco.gravar('canal', pacote.canal);
    await banco.gravar('endereco', pacote.endereco);
    await banco.gravar('codigo', codigo);
    await banco.gravar('pareadoEm', Date.now());
    esquecerPacote();

    Object.assign(estado, { canal: pacote.canal, endereco: pacote.endereco, chaveDeCifra: cifra, chaveDeAssinatura: assinatura, revogado: false });
    await enfileirar('pareamento', { confirmado_em: registros.momentoLocal(new Date()), aparelho: 'iPhone' }, { resumo: 'Pareamento' });
    mostrar('inicio');
    aviso('iPhone pareado. Agora é só fotografar o glicosímetro.');
    enviarFila();
}

// ------------------------------------------------------------- envio --

async function enfileirar(tipo, conteudo, extra = {}) {
    const envelope = await cifrar(estado.chaveDeCifra, estado.canal, tipo, conteudo);
    await banco.fila.adicionar({ id: JSON.parse(envelope).id, tipo, envelope, criado: Date.now(), ...extra });
}

async function enviarFila() {
    if (estado.enviando || !estado.canal) return;
    estado.enviando = true;
    try {
        const resultado = await processarFila(banco.fila, (envelope) => chamarScript({
            endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: 'enviar', dados: envelope,
        }));
        estado.revogado = resultado.erro === 'canal';
        if (resultado.erro && resultado.erro !== 'rede') aviso(mensagemDoErro(resultado.erro));
        if (!resultado.erro) await enviarControles();
        await atualizarEstadoDaFila(resultado.erro);
    } finally {
        estado.enviando = false;
    }
}

// Sinais para o Apps Script (inscrição, pular lembrete, acompanhar): vão depois dos envelopes.
async function controlar(acao, dados) {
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
        const acompanhamento = { id: base64url(crypto.getRandomValues(new Uint8Array(12))), tipo: espera < 3600000 ? 'hipo' : 'alto', valor: conteudo.valor, em: Date.now() + espera };
        await banco.gravar('acompanhamentos', [acompanhamento]);
        await controlar('acompanhar', { id: acompanhamento.id, em: acompanhamento.em });
    }
}

async function buscarResumo() {
    if (!estado.canal) return;
    const resposta = await chamarScript({ endereco: estado.endereco, chaveDeAssinatura: estado.chaveDeAssinatura, canal: estado.canal, acao: 'resumo', dados: '' });
    if (resposta.ok && resposta.envelope) {
        try {
            const aberto = await decifrar(estado.chaveDeCifra, estado.canal, resposta.envelope);
            if (aberto.tipo === 'resumo') {
                aplicarResumo(aberto.conteudo);
                await banco.gravar('resumo', aberto.conteudo);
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
        const enviados = (await banco.fila.listarEnviados()).filter((e) => (e.momento ?? '').startsWith(hoje));
        const pendentes = (await banco.fila.listar()).filter((e) => (e.momento ?? '').startsWith(hoje));
        for (const item of [...enviados, ...pendentes].sort((a, b) => (a.momento ?? '').localeCompare(b.momento ?? ''))) {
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
    Object.assign(estado, { canal: null, endereco: null, chaveDeCifra: null, chaveDeAssinatura: null, resumo: null, periodos: PERIODOS_PADRAO, metas: METAS_PADRAO });
    mostrar('parear');
    aviso('Chaves apagadas. Revogue também no computador.');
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
    $('botao-confirmar-pareamento').addEventListener('click', confirmarPareamento);
    $('botao-recusar-pareamento').addEventListener('click', () => { esquecerPacote(); aviso('Pareamento cancelado. Gere um QR novo no computador.'); });
    $('botao-cancelar-camera').addEventListener('click', () => { estado.pararQr?.(); camera.desligar($('video')); mostrar(estado.canal ? 'inicio' : 'parear'); });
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
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') enviarFila(); });

    const canal = await banco.ler('canal');
    if (canal) {
        Object.assign(estado, {
            canal,
            endereco: await banco.ler('endereco'),
            chaveDeCifra: await banco.ler('chaveDeCifra'),
            chaveDeAssinatura: await banco.ler('chaveDeAssinatura'),
        });
        const resumo = await banco.ler('resumo');
        if (resumo) aplicarResumo(resumo);
        mostrar('inicio');
        enviarFila();
        buscarResumo().then(() => { if (!$('tela-inicio').hidden) atualizarInicio(); });
    } else {
        mostrar('parear');
    }
}

iniciar();
