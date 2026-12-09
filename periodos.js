/*
 * Períodos do dia e a sugestão pelo horário — a mesma regra do PC
 * (App\Services\MedicaoService::sugerirPeriodo): o período ativo com o horário de
 * lembrete mais perto, em até 90 minutos; fora disso, avulsa (null).
 * Até o PC publicar o resumo (com os períodos dele), vale o padrão. Desde a 1.5.0 não há
 * "ao deitar" nem "madrugada": à noite, a sugestão é avulsa.
 */

export const JANELA_DA_SUGESTAO = 90;

export const PERIODOS_PADRAO = [
    { chave: 'jejum', rotulo: 'Jejum (antes do café)', horario: '06:30', ativo: true },
    { chave: 'depois_cafe', rotulo: '2 h depois do café', horario: '09:00', ativo: true },
    { chave: 'antes_almoco', rotulo: 'Antes do almoço', horario: '11:45', ativo: true },
    { chave: 'depois_almoco', rotulo: '2 h depois do almoço', horario: '14:30', ativo: true },
    { chave: 'antes_jantar', rotulo: 'Antes do jantar', horario: '19:00', ativo: true },
    { chave: 'depois_jantar', rotulo: '2 h depois do jantar', horario: '21:30', ativo: true },
];

export function rotuloDoPeriodo(chave, periodos = PERIODOS_PADRAO) {
    if (chave === null || chave === undefined || chave === '') {
        return 'Avulsa';
    }

    return periodos.find((p) => p.chave === chave)?.rotulo ?? chave;
}

/** @param {Date} momento */
export function sugerirPeriodo(momento, periodos = PERIODOS_PADRAO) {
    const minutoDoDia = momento.getHours() * 60 + momento.getMinutes();
    let melhor = null;
    let menor = JANELA_DA_SUGESTAO + 1;

    for (const periodo of periodos) {
        if (!periodo.ativo || !/^\d{2}:\d{2}$/.test(periodo.horario ?? '')) {
            continue;
        }
        const [hora, minuto] = periodo.horario.split(':').map(Number);
        const diferenca = Math.abs(minutoDoDia - (hora * 60 + minuto));
        const distancia = Math.min(diferenca, 1440 - diferenca);
        if (distancia < menor) {
            menor = distancia;
            melhor = periodo.chave;
        }
    }

    return melhor;
}

/** O período "antes" de cada refeição (igual a TipoRefeicao::periodoAntes() no PC; o lanche não tem). */
export const PERIODO_ANTES_DA_REFEICAO = { cafe: 'jejum', almoco: 'antes_almoco', jantar: 'antes_jantar' };

const REFEICAO_DO_PERIODO = {
    jejum: 'cafe', depois_cafe: 'cafe', antes_almoco: 'almoco', depois_almoco: 'almoco', antes_jantar: 'jantar', depois_jantar: 'jantar',
};

/** A refeição mais provável para um horário: a do período sugerido; fora deles, lanche (igual a RefeicaoService::sugerirTipo()). */
export function sugerirRefeicao(momento, periodos = PERIODOS_PADRAO) {
    return REFEICAO_DO_PERIODO[sugerirPeriodo(momento, periodos)] ?? 'lanche';
}

/** O "2 h depois" de cada período "antes" (igual a PeriodoMedicao::depois() no PC). */
export const DEPOIS_DE = { jejum: 'depois_cafe', antes_almoco: 'depois_almoco', antes_jantar: 'depois_jantar' };

/** Distância em minutos entre dois horários do dia, dando a volta na meia-noite. */
function distancia(minutoA, minutoB) {
    const diferenca = Math.abs(minutoA - minutoB) % 1440;

    return Math.min(diferenca, 1440 - diferenca);
}

/**
 * O tipo que já vem marcado ao registrar insulina: basal a até 1 hora de um horário
 * em que a pessoa costuma aplicar basal (o PC manda só esses horários, nunca a
 * quantidade); rápida nos outros. Igual a HorarioAprendidoService::tipoProvavel().
 *
 * @param {Date} momento
 * @param {string[]} horariosDaBasal "HH:MM"
 */
export function tipoDeInsulinaProvavel(momento, horariosDaBasal = []) {
    const minuto = momento.getHours() * 60 + momento.getMinutes();
    const perto = (horariosDaBasal ?? []).some((horario) => {
        if (!/^\d{2}:\d{2}$/.test(horario ?? '')) return false;
        const [h, m] = horario.split(':').map(Number);

        return distancia(minuto, h * 60 + m) <= 60;
    });

    return perto ? 'basal' : 'rapida';
}

const DUAS_HORAS = 2 * 3600000;
const SEIS_HORAS = 6 * 3600000;

/** "Y-m-d H:i" no horário do aparelho → milissegundos. */
function instante(texto) {
    const [data, hora] = String(texto ?? '').split(' ');
    const [a, m, d] = (data ?? '').split('-').map(Number);
    const [h, min] = (hora ?? '').split(':').map(Number);

    return new Date(a, m - 1, d, h, min).getTime();
}

const doisDigitos = (n) => String(n).padStart(2, '0');
const diaDe = (ms) => {
    const d = new Date(ms);

    return `${d.getFullYear()}-${doisDigitos(d.getMonth() + 1)}-${doisDigitos(d.getDate())}`;
};

/**
 * O que o iPhone faz depois de uma medição (etapa 13). Função pura: devolve o plano
 * e o app.js grava e manda os sinais.
 *  - pula o lembrete fixo do período medido hoje;
 *  - mediu o "2 h depois" com um acompanhamento pendente: esquece o acompanhamento;
 *  - mediu um "antes" hoje, com o lembrete do "2 h depois" ligado e as notificações
 *    inscritas: agenda o "2 h depois" a partir da hora da medição e pula o fixo dele;
 *  - hipo (15 min) ou glicemia muito alta (2 h): alerta para medir de novo.
 * Os alertas antigos somem a cada medição (o Apps Script também os apaga); os
 * "2 h depois" ficam até a hora ou até a medição do período deles.
 *
 * `alertas` diz o que fazer com os alertas pendentes (etapa 14): 'apagados' numa
 * medição (o Apps Script já apaga), 'apagar' numa refeição com glicemia (o iPhone
 * manda desacompanhar, porque o Apps Script não vê o que vai na refeição) e
 * 'manter' numa refeição sem glicemia (ninguém mediu de novo).
 *
 * @param {{conteudo: {medido_em: string, periodo: string|null}, faixa: string, agora: number,
 *          lembretes: Array<{id: string, periodo: string, rotulo: string}>,
 *          acompanhamentos: Array<{id: string, tipo: string, em: number, periodo?: string, rotulo?: string}>,
 *          inscrito: boolean, novoId: () => string, alertas?: 'apagados'|'apagar'|'manter'}} dados
 * @returns {{acompanhamentos: Array<object>, pular: {dia: string, ids: string[]}|null,
 *            acompanhar: Array<{id: string, em: number, tipo: 'alerta'|'depois'}>, desacompanhar: string[]}}
 */
export function planejarSinais({ conteudo, faixa, agora, lembretes = [], acompanhamentos = [], inscrito = false, novoId, alertas = 'apagados' }) {
    const medidoEm = instante(conteudo.medido_em);
    const deHoje = diaDe(medidoEm) === diaDe(agora);
    const periodo = conteudo.periodo ?? null;
    const plano = { acompanhamentos: [], pular: null, acompanhar: [], desacompanhar: [] };
    const pular = [];

    let vigentes = acompanhamentos.filter((a) => a.tipo === 'depois' && a.em > agora);
    const alertasPendentes = acompanhamentos.filter((a) => a.tipo !== 'depois' && a.em > agora);
    if (alertas === 'apagar') plano.desacompanhar.push(...alertasPendentes.map((a) => a.id));
    if (alertas === 'manter') vigentes.push(...alertasPendentes);
    const esquecer = (filtro) => {
        plano.desacompanhar.push(...vigentes.filter(filtro).map((a) => a.id));
        vigentes = vigentes.filter((a) => !filtro(a));
    };
    if (periodo) esquecer((a) => a.periodo === periodo);

    const lembrete = lembretes.find((l) => l.periodo === periodo);
    if (lembrete && deHoje) pular.push(lembrete.id);

    const depois = DEPOIS_DE[periodo];
    const lembreteDoDepois = depois ? lembretes.find((l) => l.periodo === depois) : null;
    const em = medidoEm + DUAS_HORAS;
    if (lembreteDoDepois && inscrito && deHoje && em > agora + 60000 && em <= agora + SEIS_HORAS) {
        esquecer((a) => a.periodo === depois); // um "antes" repetido troca o horário
        const id = novoId();
        vigentes.push({ id, tipo: 'depois', periodo: depois, rotulo: lembreteDoDepois.rotulo, em });
        plano.acompanhar.push({ id, em, tipo: 'depois' });
        pular.push(lembreteDoDepois.id);
    }

    const espera = faixa === 'hipo' || faixa === 'hipo_grave' ? 15 * 60000 : faixa === 'muito_acima' ? DUAS_HORAS : null;
    if (espera !== null && inscrito) {
        // Sem o valor: o service worker lê isto com a página bloqueada.
        const id = novoId();
        vigentes.push({ id, tipo: espera < 3600000 ? 'hipo' : 'alto', em: agora + espera });
        plano.acompanhar.push({ id, em: agora + espera, tipo: 'alerta' });
    }

    plano.acompanhamentos = vigentes;
    if (pular.length) plano.pular = { dia: diaDe(medidoEm), ids: pular };

    return plano;
}

/**
 * A sugestão de período: um "2 h depois" agendado a até 1 hora do momento vem
 * primeiro (ele conta da medição "antes"); senão, a regra do horário.
 */
export function sugerirComAcompanhamentos(momento, periodos = PERIODOS_PADRAO, acompanhamentos = []) {
    const instanteDoMomento = momento.getTime();
    const perto = acompanhamentos
        .filter((a) => a.tipo === 'depois' && Math.abs(a.em - instanteDoMomento) <= 3600000 && periodos.some((p) => p.chave === a.periodo && p.ativo))
        .sort((x, y) => Math.abs(x.em - instanteDoMomento) - Math.abs(y.em - instanteDoMomento))[0];

    return perto ? perto.periodo : sugerirPeriodo(momento, periodos);
}
