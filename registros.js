/*
 * Monta e valida o conteúdo dos envelopes com as mesmas regras do PC
 * (MedicaoService, RegistroClinicoService e RefeicaoService). O PC valida de novo
 * ao importar. Datas no horário do aparelho, como "Y-m-d H:i".
 */

export const TIPOS_DE_ATIVIDADE = {
    caminhada: 'Caminhada', corrida: 'Corrida', bicicleta: 'Bicicleta', musculacao: 'Musculação',
    natacao: 'Natação', esporte: 'Esporte', outra: 'Outra',
};
export const INTENSIDADES = { leve: 'Leve', moderada: 'Moderada', intensa: 'Intensa' };
export const TIPOS_DE_INSULINA = { rapida: 'Rápida', basal: 'Basal (lenta)' };
export const TIPOS_DE_REFEICAO = { cafe: 'Café', almoco: 'Almoço', jantar: 'Jantar', lanche: 'Lanche' };
export const MOMENTOS_DA_INSULINA = { antes: 'Antes de comer', depois: 'Depois de comer' };
/** Finalidade da rápida (1.3.1), igual ao FinalidadeDose do PC. A basal não tem. */
export const FINALIDADES_DA_INSULINA = { refeicao: 'Refeição', refeicao_correcao: 'Refeição + correção', correcao: 'Correção' };
/** A rápida da refeição levou a correção junto? */
export const CORRECAO_DA_REFEICAO = { nao: 'Só a refeição', sim: 'Com correção junto' };
/**
 * Minutos, no máximo, entre a rápida aplicada antes de comer e a primeira garfada (etapa 16,
 * igual ao TratamentoService::ESPERA_MAXIMA do PC). A refeição pode ficar esse tanto à frente.
 */
export const ESPERA_MAXIMA = 60;
/**
 * A última glicemia vale como "antes" da refeição se for de até 30 min antes de começar a
 * comer; até 15 min, a opção já vem marcada (etapa 19, igual ao RefeicaoService do PC).
 */
export const ULTIMA_GLICEMIA_MINUTOS = 30;
export const ULTIMA_GLICEMIA_MARCADA = 15;
/** Local da aplicação (etapa 17), igual ao LocalAplicacao do PC: região e lado. */
export const LOCAIS_DE_APLICACAO = {
    abdome_esquerdo: 'Abdome esquerdo', abdome_direito: 'Abdome direito',
    coxa_esquerda: 'Coxa esquerda', coxa_direita: 'Coxa direita',
    braco_esquerdo: 'Braço esquerdo', braco_direito: 'Braço direito',
    gluteo_esquerdo: 'Glúteo esquerdo', gluteo_direito: 'Glúteo direito',
};
/** O que tomou para tratar a hipo (etapa 17): os atalhos do TratamentoHipo do PC. */
export const ATALHOS_DO_TRATAMENTO = ['Suco', 'Glicose em gel ou sachê', 'Balas', 'Açúcar', 'Refrigerante comum', 'Comi algo'];
export const TRATAMENTO_MAXIMO = 200;
/** O resgate que outra pessoa aplica: atalho a mais na hipo com ajuda sem medição (etapa 22). */
export const GLUCAGON = 'Glucagon';
/** Marcadores do dia (etapa 17), iguais ao TipoMarcador do PC. */
export const TIPOS_DE_MARCADOR = {
    doente: 'Doente ou com febre', estresse: 'Estresse', alcool: 'Bebida alcoólica',
    sono_ruim: 'Dormiu mal', rotina_diferente: 'Rotina diferente (viagem, festa)', outro: 'Outro',
};
/** Validade da caneta depois de aberta (etapa 20), igual ao CanetaService do PC: 28 dias, de 1 a 90. */
export const VALIDADE_DA_CANETA = 28;
const PERIODOS = ['jejum', 'depois_cafe', 'antes_almoco', 'depois_almoco', 'antes_jantar', 'depois_jantar'];

const dois = (n) => String(n).padStart(2, '0');

/** Date → "Y-m-d H:i" no horário do aparelho. */
export function momentoLocal(data) {
    return `${data.getFullYear()}-${dois(data.getMonth() + 1)}-${dois(data.getDate())} ${dois(data.getHours())}:${dois(data.getMinutes())}`;
}

function conferirMomento(texto, agora, folgaEmMinutos = 5) {
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(texto ?? '')) {
        return 'Informe a data e a hora.';
    }
    const [data, hora] = texto.split(' ');
    const [a, m, d] = data.split('-').map(Number);
    const [h, min] = hora.split(':').map(Number);
    const momento = new Date(a, m - 1, d, h, min);
    if (momento.getFullYear() !== a || momento.getMonth() !== m - 1 || momento.getDate() !== d || h > 23 || min > 59) {
        return 'Informe a data e a hora.';
    }
    if (momento.getTime() > agora.getTime() + folgaEmMinutos * 60 * 1000) {
        return folgaEmMinutos > 5 ? `Pode ficar no máximo ${ESPERA_MAXIMA} minutos à frente.` : 'Não pode ficar no futuro.';
    }
    if (a < 2000) {
        return 'Informe a data e a hora.';
    }

    return null;
}

/** "4,5" ou "4.5" com até `casas` casas, entre mínimo e máximo (na escala inteira). */
function decimal(texto, casas, minimo, maximo) {
    const normal = String(texto ?? '').trim().replace(',', '.');
    const partes = new RegExp(`^(\\d{1,6})(?:\\.(\\d{1,${casas}}))?$`).exec(normal);
    if (!partes) {
        return null;
    }
    const inteiro = Number(partes[1]) * 10 ** casas + Number((partes[2] ?? '').padEnd(casas, '0') || 0);

    return inteiro >= minimo && inteiro <= maximo ? normal.replace('.', ',') : null;
}

function observacao(texto) {
    const limpo = String(texto ?? '').trim();
    if (limpo.length > 500) {
        return { erro: 'A observação pode ter até 500 caracteres.' };
    }

    return { valor: limpo === '' ? undefined : limpo };
}

function resultado(erros, conteudo) {
    return Object.keys(erros).length ? { ok: false, erros } : { ok: true, conteudo: Object.fromEntries(Object.entries(conteudo).filter(([, v]) => v !== undefined)) };
}

function texto(valor, maximo) {
    const limpo = String(valor ?? '').trim();

    return limpo.length > maximo ? null : limpo;
}

/**
 * O tratamento da hipo só vai com o valor abaixo da hipo das metas (como no
 * MedicaoService do PC, que descarta o resto). Sem a meta, vai e o PC decide.
 */
function tratamentoDaHipo(valor, numero, hipo, erros) {
    const t = texto(valor, TRATAMENTO_MAXIMO);
    if (t === null) {
        erros.tratamento = `O que tomou para tratar pode ter até ${TRATAMENTO_MAXIMO} caracteres.`;

        return undefined;
    }
    const ehHipo = numero !== null && (hipo === undefined || hipo === null || numero < Number(hipo));

    return ehHipo && t ? t : undefined;
}

/**
 * As perguntas da hipo (etapa 22): sentiu os sintomas? ("sim"/"nao"; sem resposta não vai) e
 * precisou de ajuda de outra pessoa (nível 3). Só vão com o valor abaixo da hipo das metas,
 * como no MedicaoService do PC.
 */
function perguntasDaHipo(sintomas, ajuda, numero, hipo) {
    const ehHipo = numero !== null && (hipo === undefined || hipo === null || numero < Number(hipo));
    if (!ehHipo) return {};

    return {
        sintomas: sintomas === 'sim' ? true : sintomas === 'nao' ? false : undefined,
        ajuda: ajuda === 'sim' ? true : undefined,
    };
}

function localDaDose(local, erros) {
    if (local === undefined || local === null || local === '') return undefined;
    if (!(local in LOCAIS_DE_APLICACAO)) {
        erros.local = 'Local da aplicação desconhecido.';

        return undefined;
    }

    return local;
}

/** Junta um atalho ao texto do tratamento ("Suco, Balas"), sem repetir nem passar do máximo. */
export function juntarAtalho(atual, atalho) {
    const partes = String(atual ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    if (partes.includes(atalho)) return partes.join(', ');
    const novo = [...partes, atalho].join(', ');

    return novo.length <= TRATAMENTO_MAXIMO ? novo : partes.join(', ');
}

/**
 * A basal registrada perto do momento (etapa 17), como no InsulinaService do PC: a
 * menos de `janelaHoras` (20 h com 1 basal por dia, 8 h com 2), antes ou depois.
 * Devolve o "Y-m-d H:i" da mais perto, ou null.
 *
 * @param {string} momento "Y-m-d H:i"
 * @param {string[]} basais "Y-m-d H:i" das basais conhecidas (fila e resumo)
 * @param {number} janelaHoras
 */
export function basalPerto(momento, basais, janelaHoras = 20) {
    const emMs = (t) => {
        const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t ?? '');

        return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() : NaN;
    };
    const alvo = emMs(momento);
    const janela = (Number(janelaHoras) || 20) * 3600000;
    let perto = null;
    for (const basal of basais ?? []) {
        const distancia = Math.abs(emMs(basal) - alvo);
        if (distancia < janela && (perto === null || distancia < perto.distancia)) perto = { basal, distancia };
    }

    return perto ? perto.basal : null;
}

/** "ontem às 22:00" para a pergunta da basal repetida. */
export function quando(momento, agora = new Date()) {
    const [data, hora] = String(momento).split(' ');
    const dia = (d) => `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;
    const ontem = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - 1);
    const rotulo = data === dia(agora) ? 'hoje' : data === dia(ontem) ? 'ontem' : `em ${data.slice(8, 10)}/${data.slice(5, 7)}`;

    return `${rotulo} às ${hora}`;
}

/**
 * O marcador do dia (etapa 17): marcar ou desmarcar. O "Outro" pede o texto ao marcar.
 * Igual ao MarcadorService do PC.
 */
export function marcador({ data, tipo, observacao: obs, marcado = true }, agora = new Date()) {
    const erros = {};
    const hoje = `${agora.getFullYear()}-${dois(agora.getMonth() + 1)}-${dois(agora.getDate())}`;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(data ?? '');
    const valida = m && new Date(+m[1], +m[2] - 1, +m[3]).getDate() === +m[3] && +m[1] >= 2000;
    if (!valida) erros.data = 'Informe o dia.';
    else if (data > hoje) erros.data = 'O dia não pode ficar no futuro.';
    if (!(tipo in TIPOS_DE_MARCADOR)) erros.tipo = 'Marcador desconhecido.';
    const o = texto(obs, 200);
    if (o === null) erros.observacao = 'O texto do marcador pode ter até 200 caracteres.';
    else if (marcado && tipo === 'outro' && !o) erros.observacao = 'Escreva o que houve de diferente no dia.';

    return resultado(erros, { data, tipo, marcado: marcado === true, observacao: marcado && o ? o : undefined });
}

/** "Y-m-d" válido, de 2000 em diante e não depois de `hoje`. */
function diaValido(data, hoje) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(data ?? '');
    if (!m || new Date(+m[1], +m[2] - 1, +m[3]).getDate() !== +m[3] || +m[1] < 2000) return 'invalido';

    return data > hoje ? 'futuro' : null;
}

/**
 * A caneta (ou refil) de insulina (etapa 20), igual ao CanetaService do PC: `abrir`
 * (tipo, nome e apelido opcionais, o dia em que abriu e a validade de 1 a 90 dias) ou
 * `acabou` (o id e o dia em que abriu, os do resumo, e o dia em que acabou).
 *
 * Etapa 23: a primeira dose dividida com a caneta anterior (`dividida`, com `anterior` e
 * `desta` em unidades), como no PC: as duas partes juntas, cada uma de 0,05 a 100 U e a soma
 * até 100 U. A dose lançada na Insulina não muda: o detalhe fica só na caneta.
 */
export function caneta({ acao, tipo, nome, apelido, abertaEm, validade, id, em, dividida = false, anterior, desta }, agora = new Date()) {
    const erros = {};
    const hoje = `${agora.getFullYear()}-${dois(agora.getMonth() + 1)}-${dois(agora.getDate())}`;
    if (acao === 'acabou') {
        if (!Number.isInteger(id) || id < 1) erros.id = 'Escolha a caneta que acabou.';
        if (diaValido(abertaEm, hoje) === 'invalido') erros.id = 'Escolha a caneta que acabou.';
        const dia = diaValido(em, hoje);
        if (dia) erros.em = dia === 'futuro' ? 'O dia em que acabou não pode ficar no futuro.' : 'Informe o dia em que acabou.';

        return resultado(erros, { acao, id, aberta_em: abertaEm, em });
    }
    if (acao !== 'abrir') return { ok: false, erros: { acao: 'Diga se abriu ou se acabou.' } };
    if (!(tipo in TIPOS_DE_INSULINA)) erros.tipo = 'Escolha o tipo de insulina.';
    const n = texto(nome, 60);
    if (n === null) erros.nome = 'O nome da insulina pode ter até 60 caracteres.';
    const a = texto(apelido, 40);
    if (a === null) erros.apelido = 'O apelido pode ter até 40 caracteres.';
    const dia = diaValido(abertaEm, hoje);
    if (dia) erros.abertaEm = dia === 'futuro' ? 'O dia em que abriu não pode ficar no futuro.' : 'Informe o dia em que abriu.';
    const dias = /^\d{1,2}$/.test(String(validade ?? '').trim()) ? Number(validade) : NaN;
    if (!(dias >= 1 && dias <= 90)) erros.validade = 'Informe de 1 a 90 dias.';
    const primeira = dividida === true ? primeiraDividida(anterior, desta, erros) : {};

    return resultado(erros, { acao, tipo, insulina: n || undefined, apelido: a || undefined, aberta_em: abertaEm, validade_dias: dias, ...primeira });
}

/** As duas partes da primeira dose (etapa 23), em centésimos para somar, como o CanetaService do PC. */
function primeiraDividida(anterior, desta, erros) {
    const regra = 'Informe de 0,05 a 100 unidades, com até 2 casas.';
    const a = decimal(anterior, 2, 5, 10000);
    const d = decimal(desta, 2, 5, 10000);
    if (a === null) erros.anterior = String(anterior ?? '').trim() === '' ? 'Informe quanto saiu da caneta anterior.' : regra;
    if (d === null) erros.desta = String(desta ?? '').trim() === '' ? 'Informe quanto saiu desta caneta.' : regra;
    if (a !== null && d !== null && centesimos(a) + centesimos(d) > 10000) erros.desta = 'A dose inteira (as duas partes) pode ter até 100 unidades.';

    return { primeira_anterior: a ?? undefined, primeira_desta: d ?? undefined };
}

/** "4,5" → 450 (o texto já passou por `decimal`). */
function centesimos(texto) {
    const [inteiro, casas = ''] = texto.split(',');

    return Number(inteiro) * 100 + Number(casas.padEnd(2, '0'));
}

/** O total da primeira dose dividida, "32" ou "4,5", para mostrar no formulário; null sem as duas partes válidas. */
export function totalDaPrimeiraDose(anterior, desta) {
    const a = decimal(anterior, 2, 5, 10000);
    const d = decimal(desta, 2, 5, 10000);
    if (a === null || d === null) return null;
    const total = centesimos(a) + centesimos(d);
    const casas = total % 100;

    return casas === 0 ? String(total / 100) : `${Math.floor(total / 100)},${String(casas).padStart(2, '0').replace(/0$/, '')}`;
}

/**
 * O nome da insulina ao trocar o tipo (etapa 20): o nome do novo tipo, se o campo estava
 * vazio ou com o nome do outro; o que a pessoa escreveu fica.
 *
 * @param {string} atual o que está no campo
 * @param {{rapida?: string, basal?: string}|null|undefined} nomes os do resumo do computador
 */
export function nomeAoTrocarTipo(atual, nomes, de, para) {
    const nome = (tipo) => (typeof nomes?.[tipo] === 'string' ? nomes[tipo] : '');
    const limpo = String(atual ?? '').trim();

    return de !== para && (limpo === '' || limpo === nome(de)) ? nome(para) : String(atual ?? '');
}

function glicemia(valor) {
    const numero = /^\d{1,3}$/.test(String(valor ?? '').trim()) ? Number(valor) : NaN;

    return numero >= 20 && numero <= 600 ? numero : null;
}

export function medicao({ momento, valor, periodo, observacao: obs, tratamento, hipo, sintomas, ajuda }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora);
    if (erroMomento) erros.momento = erroMomento;
    const numero = glicemia(valor);
    if (numero === null) erros.valor = 'O glicosímetro lê de 20 a 600 mg/dL.';
    if (periodo && !PERIODOS.includes(periodo)) erros.periodo = 'Período desconhecido.';
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;

    const t = tratamentoDaHipo(tratamento, numero, hipo, erros);

    return resultado(erros, { medido_em: momento, valor: numero, periodo: periodo || null, observacao: o.valor, tratamento: t, ...perguntasDaHipo(sintomas, ajuda, numero, hipo) });
}

export function insulina({ momento, tipo, unidades, nome, periodo, finalidade, local, observacao: obs }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora);
    if (erroMomento) erros.momento = erroMomento;
    if (!(tipo in TIPOS_DE_INSULINA)) erros.tipo = 'Escolha o tipo de insulina.';
    const u = decimal(unidades, 2, 5, 10000);
    if (u === null) erros.unidades = 'Informe de 0,05 a 100 unidades, com até 2 casas.';
    if (periodo && !PERIODOS.includes(periodo)) erros.periodo = 'Período desconhecido.';
    // Só a rápida tem finalidade; sem ela, é da refeição (como no InsulinaService do PC).
    const f = tipo === 'rapida' ? (finalidade || 'refeicao') : undefined;
    if (f !== undefined && !(f in FINALIDADES_DA_INSULINA)) erros.finalidade = 'Escolha a finalidade da rápida.';
    const n = String(nome ?? '').trim();
    if (n.length > 60) erros.nome = 'O nome da insulina pode ter até 60 caracteres.';
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;

    const l = localDaDose(local, erros);

    return resultado(erros, { aplicado_em: momento, tipo, unidades: u, insulina: n || undefined, periodo: periodo || undefined, finalidade: f, local: l, observacao: o.valor });
}

export function atividade({ momento, duracao, tipo, intensidade, observacao: obs }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora);
    if (erroMomento) erros.momento = erroMomento;
    const minutos = /^\d{1,3}$/.test(String(duracao ?? '').trim()) ? Number(duracao) : NaN;
    if (!(minutos >= 1 && minutos <= 720)) erros.duracao = 'Informe de 1 a 720 minutos.';
    if (!(tipo in TIPOS_DE_ATIVIDADE)) erros.tipo = 'Escolha o tipo de atividade.';
    if (!(intensidade in INTENSIDADES)) erros.intensidade = 'Escolha a intensidade.';
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;

    return resultado(erros, { inicio_em: momento, duracao_minutos: minutos, tipo, intensidade, observacao: o.valor });
}


/**
 * O começo da refeição com a espera do costume (etapa 16): o lançamento mais a espera,
 * ou null se a espera estiver desligada, fora de 1 a 60 minutos ou virar o dia (aí o
 * horário fica como está). Igual ao formulário de refeição do PC.
 *
 * @param {Date} lancamento
 * @param {number} espera minutos
 * @returns {Date|null}
 */
export function comecoDaRefeicao(lancamento, espera) {
    const minutos = Number(espera);
    if (!Number.isInteger(minutos) || minutos < 1 || minutos > ESPERA_MAXIMA || Number.isNaN(lancamento?.getTime?.())) return null;
    const comeco = new Date(lancamento.getTime() + minutos * 60000);

    return comeco.getDate() === lancamento.getDate() ? comeco : null;
}

/**
 * A refeição num lugar só (etapa 14): o que comeu (sem quantidade), a glicemia antes
 * e a insulina rápida, nada obrigatório além de uma das três. Igual ao
 * RefeicaoService do PC. A insulina fica em `aplicadoEm` (ou, sem ele, no horário da
 * refeição); a refeição pode ficar até 60 minutos à frente, lançada antes de comer
 * (etapa 16). `correcao` (1.3.1): a rápida levou a correção junto, numa injeção só.
 */
/** "Y-m-d H:i" → minutos desde 1970 no horário do aparelho (null se não for uma data). */
function emMinutos(texto) {
    const p = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(texto ?? '');

    return p ? new Date(+p[1], +p[2] - 1, +p[3], +p[4], +p[5]).getTime() / 60000 : null;
}

/**
 * A última glicemia que pode valer como "antes" de uma refeição começada em `comidoEm`
 * (etapa 19): a mais recente de até 30 min antes, nunca depois. `candidatas` são
 * `{ medido_em: "Y-m-d H:i", valor, rotulo }`. Devolve a escolhida com os `minutos` antes
 * de comer e se a opção vem `marcada`, ou null.
 */
export function ultimaGlicemia(candidatas, comidoEm) {
    const fim = emMinutos(comidoEm);
    if (fim === null) return null;
    let melhor = null;
    for (const c of candidatas ?? []) {
        const em = emMinutos(c?.medido_em);
        const valor = Number(c?.valor);
        if (em === null || !Number.isInteger(valor) || em > fim || fim - em > ULTIMA_GLICEMIA_MINUTOS) continue;
        if (!melhor || c.medido_em > melhor.medido_em) melhor = { ...c, valor, minutos: Math.round(fim - em) };
    }
    if (melhor) melhor.marcada = melhor.minutos <= ULTIMA_GLICEMIA_MARCADA;

    return melhor;
}

export function refeicao({ momento, tipo, descricao, glicemia: valor, unidades, insulinaMomento, nome, correcao, aplicadoEm, local, tratamento, hipo, sintomas, ajuda, observacao: obs, glicemiaAnterior }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora, ESPERA_MAXIMA + 5);
    if (erroMomento) erros.momento = erroMomento;
    if (!(tipo in TIPOS_DE_REFEICAO)) erros.tipo = 'Escolha a refeição.';
    const d = texto(descricao, 500);
    if (d === null) erros.descricao = 'O que comeu pode ter até 500 caracteres.';
    const temGlicemia = String(valor ?? '').trim() !== '';
    const g = temGlicemia ? glicemia(valor) : null;
    if (temGlicemia && g === null) erros.glicemia = 'O glicosímetro lê de 20 a 600 mg/dL.';
    const temDose = String(unidades ?? '').trim() !== '';
    const u = temDose ? decimal(unidades, 2, 5, 10000) : null;
    if (temDose && u === null) erros.unidades = 'Informe de 0,05 a 100 unidades, com até 2 casas.';
    if (temDose && !(insulinaMomento in MOMENTOS_DA_INSULINA)) erros.insulinaMomento = 'Diga se a rápida foi aplicada antes ou depois de comer.';
    const temHoraDaDose = temDose && String(aplicadoEm ?? '').trim() !== '';
    const erroDaDose = temHoraDaDose ? conferirMomento(aplicadoEm, agora) : null;
    if (erroDaDose) erros.aplicadoEm = erroDaDose === 'Não pode ficar no futuro.' ? 'A insulina não pode ficar no futuro.' : erroDaDose;
    const n = texto(nome, 60);
    if (n === null) erros.nome = 'O nome da insulina pode ter até 60 caracteres.';
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;
    const l = temDose ? localDaDose(local, erros) : undefined;
    const t = tratamentoDaHipo(tratamento, g, hipo, erros);
    // A última glicemia considerada (etapa 19): só sem glicemia digitada e dentro da janela.
    const anterior = glicemiaAnterior ? ultimaGlicemia([glicemiaAnterior], momento) : null;
    if (glicemiaAnterior && temGlicemia) erros.glicemia = 'Use a glicemia digitada ou a última medida, não as duas.';
    else if (glicemiaAnterior && !anterior && !erroMomento) erros.glicemia = `Só vale a glicemia de até ${ULTIMA_GLICEMIA_MINUTOS} minutos antes de começar a comer.`;
    if (!erros.descricao && !d && !temGlicemia && !temDose && !anterior) {
        erros.descricao = 'Informe pelo menos uma coisa: o que comeu, a glicemia antes ou a insulina rápida.';
    }

    return resultado(erros, {
        comido_em: momento,
        tipo,
        descricao: d || undefined,
        glicemia: g ?? undefined,
        unidades: u ?? undefined,
        insulina_momento: temDose ? insulinaMomento : undefined,
        aplicado_em: temHoraDaDose ? aplicadoEm : undefined,
        insulina: temDose && n ? n : undefined,
        correcao: temDose && correcao === true ? true : undefined,
        local: l,
        tratamento: t,
        ...perguntasDaHipo(sintomas, ajuda, g, hipo),
        observacao: o.valor,
        glicemia_anterior: anterior && !temGlicemia ? { medido_em: anterior.medido_em, valor: anterior.valor } : undefined,
    });
}

/**
 * A hipo em que precisou de ajuda e não deu para medir (etapa 22), igual ao
 * HipoSemMedicaoService do PC: a hora aproximada, o que tomou, se sentiu e uma nota.
 */
export function hipoSemMedicao({ momento, tratamento, sintomas, observacao: obs }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora);
    if (erroMomento) erros.momento = erroMomento === 'Não pode ficar no futuro.' ? 'A hipo não pode ficar no futuro.' : erroMomento;
    const t = texto(tratamento, TRATAMENTO_MAXIMO);
    if (t === null) erros.tratamento = `O que tomou para tratar pode ter até ${TRATAMENTO_MAXIMO} caracteres.`;
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;

    return resultado(erros, {
        ocorrido_em: momento,
        tratamento: t || undefined,
        sintomas: sintomas === 'sim' ? true : sintomas === 'nao' ? false : undefined,
        observacao: o.valor,
    });
}
