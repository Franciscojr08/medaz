/*
 * Diário e Editar do iPhone (etapa 24). Funções puras: a página chama com o resumo do computador
 * e os itens deste iPhone já abertos do cofre. Os testes rodam em Node.
 *
 * - gradeDoDiario: a grade do relatório, com as regras de App\Services\DiarioService. A avulsa vai
 *   para o Extra da última refeição já começada. A refeição começa na medição "antes"; sem ela, no
 *   lembrete do "antes" ou no "2 h depois", o que vier primeiro. O "depois" medido até as 4 h é da
 *   véspera e conta como depois das 24:00. Os casos ficam em tests/Fixtures/diario-casos.json,
 *   conferidos pelos dois lados.
 * - juntar: os registros do resumo (com id, envelope de origem e versão) mais o que saiu daqui
 *   depois, com as correções e exclusões feitas aqui por cima até o computador confirmar.
 * - ultimos e editavel: as 3 últimas de cada tipo, as únicas que se editam aqui.
 * - pedidoDeCorrecao: o conteúdo do envelope `correcao` ou `exclusao` (formato em docs/INTEGRACAO.md).
 */
import { classificar, METAS_PADRAO } from './faixas.js';
import { PERIODO_ANTES_DA_REFEICAO } from './periodos.js';

export const TIPOS_EDITAVEIS = ['medicao', 'insulina', 'atividade', 'refeicao'];
export const QUANTOS_EDITAM = 3;
/** Até 4 h depois da meia-noite, o "2 h depois" ainda é da véspera (EpisodioJanela::DEPOIS_LIMITE). */
export const DEPOIS_LIMITE = 240;
/** O horário padrão do lembrete de cada "antes" (PeriodoMedicao::horarioPadrao). */
export const LEMBRETES_PADRAO = { jejum: '06:30', antes_almoco: '11:45', antes_jantar: '19:00' };
/** Enviado até 2 min antes de o resumo ser gerado: o computador já buscou. */
const FOLGA_DO_RESUMO_MS = 2 * 60 * 1000;

const REFEICOES = [
    { refeicao: 'cafe', antes: 'jejum', depois: 'depois_cafe' },
    { refeicao: 'almoco', antes: 'antes_almoco', depois: 'depois_almoco' },
    { refeicao: 'jantar', antes: 'antes_jantar', depois: 'depois_jantar' },
];
const DEPOIS = REFEICOES.map((r) => r.depois);
const ROTULOS_DO_DIARIO = { jejum: 'Pré-café', depois_cafe: 'Pós-café', antes_almoco: 'Pré-almoço', depois_almoco: 'Pós-almoço', antes_jantar: 'Pré-jantar', depois_jantar: 'Pós-jantar' };
const PERIODO_DEPOIS_DA_REFEICAO = { cafe: 'depois_cafe', almoco: 'depois_almoco', jantar: 'depois_jantar' };

/** As colunas, na ordem do dia (DiarioService::colunas). */
export const COLUNAS = [
    { chave: 'extra_antes', rotulo: 'Extra', extra: true },
    ...REFEICOES.flatMap((r) => [
        { chave: r.antes, rotulo: ROTULOS_DO_DIARIO[r.antes], extra: false },
        { chave: r.depois, rotulo: ROTULOS_DO_DIARIO[r.depois], extra: false },
        { chave: `extra_${r.refeicao}`, rotulo: 'Extra', extra: true },
    ]),
];

const dois = (n) => String(n).padStart(2, '0');

/** "Y-m-d H:i" → ms no horário do aparelho (0 se não for data). */
export function ms(texto) {
    const [data, hora] = String(texto ?? '').split(' ');
    const [a, m, d] = (data ?? '').split('-').map(Number);
    const [h, min] = (hora ?? '').split(':').map(Number);
    const valor = new Date(a, (m || 1) - 1, d || 1, h || 0, min || 0).getTime();

    return Number.isFinite(valor) ? valor : 0;
}

const dataDe = (d) => `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`;

/** O dia da linha: o "depois" medido até as 4 h é da véspera (EpisodioJanela::diaDaRefeicao). */
export function diaDaRefeicao(medidoEm, periodo) {
    if (!DEPOIS.includes(periodo)) return String(medidoEm).slice(0, 10);

    return dataDe(new Date(ms(medidoEm) - DEPOIS_LIMITE * 60000));
}

/** O Extra de uma avulsa medida às `hora`, dado o começo de cada refeição no dia. */
export function extraDaAvulsa(hora, comecos) {
    let extra = 'extra_antes';
    for (const { refeicao } of REFEICOES) {
        if ((comecos[refeicao] ?? '24:00') <= hora) extra = `extra_${refeicao}`;
    }

    return extra;
}

function comecos(doDia, dia, lembretes) {
    const resultado = {};
    const hora = (periodo) => {
        const m = doDia.find((x) => x.periodo === periodo);
        if (!m) return null;
        const [h, min] = m.medido_em.slice(11, 16).split(':').map(Number);

        return m.medido_em.startsWith(dia) ? m.medido_em.slice(11, 16) : `${dois(h + 24)}:${dois(min)}`;
    };
    for (const r of REFEICOES) {
        const antes = hora(r.antes);
        const candidatos = [lembretes[r.antes] ?? LEMBRETES_PADRAO[r.antes], hora(r.depois)].filter(Boolean).sort();
        resultado[r.refeicao] = antes ?? candidatos[0];
    }

    return resultado;
}

/**
 * A grade dos `dias` (do mais antigo para o mais recente).
 *
 * @param {{medicoes: Array<{chave?: string, medido_em: string, valor: number, periodo: string|null, tratamento?: string|null}>, dias: string[], lembretes?: object, metas?: object}} dados
 * @returns {Array<{data: string, celulas: Object<string, Array<{chave: string|undefined, valor: number, faixa: string, hora: string, avulsa: boolean, diaSeguinte: boolean, tratamento: string|null}>>}>}
 */
export function gradeDoDiario({ medicoes, dias, lembretes = {}, metas = METAS_PADRAO }) {
    const porDia = new Map();
    const ordenadas = [...medicoes].sort((a, b) => a.medido_em.localeCompare(b.medido_em));
    for (const m of ordenadas) {
        const dia = diaDaRefeicao(m.medido_em, m.periodo ?? null);
        if (!porDia.has(dia)) porDia.set(dia, []);
        porDia.get(dia).push(m);
    }

    return dias.map((dia) => {
        const doDia = porDia.get(dia) ?? [];
        const inicio = comecos(doDia, dia, lembretes);
        const celulas = {};
        for (const m of doDia) {
            const periodo = m.periodo ?? null;
            const chave = periodo ?? extraDaAvulsa(m.medido_em.slice(11, 16), inicio);
            (celulas[chave] ??= []).push({
                chave: m.chave,
                valor: m.valor,
                faixa: classificar(m.valor, periodo, metas),
                hora: m.medido_em.slice(11, 16),
                avulsa: periodo === null,
                diaSeguinte: !m.medido_em.startsWith(dia),
                tratamento: m.tratamento ?? null,
            });
        }

        return { data: dia, celulas };
    });
}

/** O momento do registro, pelo tipo. */
export function emDe(r, d) {
    return { medicao: d?.medido_em, insulina: d?.aplicado_em, atividade: d?.inicio_em, refeicao: d?.comido_em }[r] ?? '';
}

/**
 * A glicemia e a rápida de uma refeição, como o computador as lança (RefeicaoService):
 * a glicemia fica na hora mais cedo entre comer e a insulina, e a rápida, no período da dose.
 */
export function partesDaRefeicao(chave, d) {
    const partes = [];
    const comMomento = d.unidades && d.insulina_momento;
    if (d.glicemia !== undefined && d.glicemia !== null && d.glicemia !== '') {
        const aplicado = comMomento ? d.aplicado_em ?? null : null;
        partes.push({
            chave: `${chave}#g`, r: 'medicao', ref: chave, parte: true,
            d: {
                medido_em: aplicado && aplicado < d.comido_em ? aplicado : d.comido_em,
                valor: Number(d.glicemia), periodo: PERIODO_ANTES_DA_REFEICAO[d.tipo] ?? null,
                tratamento: d.tratamento ?? null, sintomas: d.sintomas ?? null, ajuda: d.ajuda === true, observacao: null,
            },
        });
    }
    if (comMomento) {
        partes.push({
            chave: `${chave}#i`, r: 'insulina', ref: chave, parte: true,
            d: {
                aplicado_em: d.aplicado_em ?? d.comido_em, tipo: 'rapida', unidades: String(d.unidades), insulina: d.insulina ?? null,
                periodo: (d.insulina_momento === 'antes' ? PERIODO_ANTES_DA_REFEICAO[d.tipo] : PERIODO_DEPOIS_DA_REFEICAO[d.tipo]) ?? null,
                finalidade: d.correcao ? 'refeicao_correcao' : 'refeicao', local: d.local ?? null, observacao: null,
            },
        });
    }

    return partes;
}

/**
 * Junta o que veio do computador e o que saiu deste iPhone.
 *
 * @param {{resumo: object|null, locais: Array<{id: string, tipo: string, criado: number, enviado?: number, naFila: boolean, conteudo?: object}>}} dados
 *   Cada item local é um envelope deste iPhone aberto do cofre. Os de correção e exclusão trazem
 *   `alvo` (a chave do item) e o conteúdo do envelope.
 * @returns {{itens: object[], gerado: string|null, depois: number}}
 */
export function juntar({ resumo, locais }) {
    const diario = resumo?.diario ?? null;
    const gerado = typeof resumo?.gerado_em === 'string' ? resumo.gerado_em : null;
    const geradoMs = gerado ? ms(gerado) : null;
    const situacoes = new Map((diario?.correcoes ?? []).map((c) => [c.id, c]));
    const viuOEnvio = (local) => local.enviado !== undefined && geradoMs !== null && local.enviado < geradoMs - FOLGA_DO_RESUMO_MS;

    // 1. Do computador. A glicemia e a rápida de uma refeição apontam para ela (ref).
    const itens = [];
    const doPc = new Map();
    for (const p of Array.isArray(diario?.registros) ? diario.registros : []) {
        if (!TIPOS_EDITAVEIS.includes(p?.r) || typeof p.d !== 'object' || p.d === null) continue;
        const item = { chave: p.env ? `env:${p.env}` : `pc:${p.r}:${p.id}`, r: p.r, d: p.d, id: p.id ?? null, env: p.env ?? null, v: p.v ?? null, onde: 'pc', refId: p.ref ?? null };
        itens.push(item);
        doPc.set(item.chave, item);
    }
    for (const item of itens) {
        if (item.refId === null) continue;
        const refeicao = itens.find((x) => x.r === 'refeicao' && x.id === item.refId);
        item.ref = refeicao?.chave ?? null;
    }

    // 2. Os lançamentos deste iPhone que o computador ainda não mostrou.
    const ordenados = [...locais].sort((a, b) => a.criado - b.criado);
    let depois = 0;
    for (const local of ordenados) {
        if (!TIPOS_EDITAVEIS.includes(local.tipo) || !local.conteudo) continue;
        const chave = `env:${local.id}`;
        if (doPc.has(chave) || (!local.naFila && viuOEnvio(local))) continue;
        itens.push({ chave, r: local.tipo, d: local.conteudo, id: null, env: local.id, v: null, onde: local.naFila ? 'iphone' : 'caixa' });
        depois++;
    }

    // 3. As correções e exclusões feitas aqui, por cima, até o computador confirmar.
    const porChave = new Map(itens.map((i) => [i.chave, i]));
    for (const item of itens) {
        item.ultimoProprio = item.env;
        item.conhecido = item.onde === 'pc';
    }
    for (const local of ordenados) {
        if (local.tipo !== 'correcao' && local.tipo !== 'exclusao') continue;
        const item = porChave.get(local.alvo);
        if (!item) continue;
        const situacao = situacoes.get(local.id);
        item.ultimoProprio = local.id;
        item.conhecido = situacao !== undefined;
        const pendente = local.naFila ? 'fila' : situacao === undefined ? 'caminho' : null;
        if (situacao?.s === 'conflito') item.correcao = { estado: 'conflito' };
        else if (situacao?.s === 'recusada') item.correcao = { estado: 'recusada', motivo: situacao.motivo ?? '' };
        else if (situacao) item.correcao = null;
        if (!pendente) continue;
        if (local.tipo === 'exclusao') {
            item.excluido = pendente;
        } else {
            item.era ??= item.d;
            item.d = local.conteudo?.dados ?? item.d;
            item.excluido = false;
            item.correcao = { estado: pendente };
        }
    }

    // 4. A refeição mudada (ou só daqui) refaz a glicemia e a rápida dela.
    const finais = [];
    for (const item of itens) {
        const daRefeicao = item.ref ? porChave.get(item.ref) : null;
        if (daRefeicao && (daRefeicao.correcao?.estado === 'fila' || daRefeicao.correcao?.estado === 'caminho' || daRefeicao.excluido)) continue;
        finais.push(item);
        if (item.r === 'refeicao' && (item.onde !== 'pc' || item.correcao?.estado === 'fila' || item.correcao?.estado === 'caminho' || item.excluido)) {
            for (const parte of partesDaRefeicao(item.chave, item.d)) {
                finais.push({ ...parte, onde: item.onde, excluido: item.excluido ?? false, correcao: item.correcao ?? null });
            }
        }
    }
    for (const item of finais) item.em = emDe(item.r, item.d);
    finais.sort((a, b) => b.em.localeCompare(a.em));

    return { itens: finais, gerado, depois };
}

/** As `QUANTOS_EDITAM` últimas de cada aba do Editar (a excluída fica, riscada, até confirmar). */
export function ultimos(itens, r) {
    return itens.filter((i) => i.r === r).sort((a, b) => b.em.localeCompare(a.em)).slice(0, QUANTOS_EDITAM);
}

/** O item se edita aqui se está entre as últimas da aba dele. */
export function editavel(itens, item) {
    return ultimos(itens, item.r).some((i) => i.chave === item.chave);
}

/**
 * O conteúdo do envelope de correção (com `dados`) ou de exclusão (sem). A versão do resumo
 * só vai quando ele já mostra o último envio deste iPhone sobre o registro; senão vai `base`,
 * esse envio, e o computador compara com a versão que guardou dele.
 */
export function pedidoDeCorrecao(item, dados = null) {
    const pedido = {
        alvo: item.id !== null && item.id !== undefined ? { id: item.id } : { env: item.env },
        tipo: item.r,
        v: item.conhecido ? item.v ?? null : null,
        base: item.ultimoProprio ?? null,
    };
    if (dados) pedido.dados = dados;

    return pedido;
}

/** Os dias do diário: anteontem, ontem e hoje. */
export function tresDias(agora = new Date()) {
    return [2, 1, 0].map((n) => dataDe(new Date(agora.getFullYear(), agora.getMonth(), agora.getDate() - n)));
}

/**
 * Tudo do dia, de hoje para trás: cada registro na hora dele (a glicemia e a rápida de uma refeição
 * vão na linha da refeição) e o total de insulina de cada tipo.
 */
export function tudoDoDia(itens, dias) {
    return [...dias].reverse().map((dia) => {
        const doDia = itens.filter((i) => !i.excluido && i.em.startsWith(dia));
        const totais = { rapida: 0, basal: 0 };
        for (const i of doDia.filter((x) => x.r === 'insulina')) {
            const [inteiro, fracao = ''] = String(i.d.unidades ?? '0').replace('.', ',').split(',');
            totais[i.d.tipo === 'basal' ? 'basal' : 'rapida'] += Number(inteiro) * 100 + Number(fracao.padEnd(2, '0').slice(0, 2));
        }

        return { data: dia, eventos: doDia.filter((i) => !i.parte && !i.ref).sort((a, b) => b.em.localeCompare(a.em)), totais };
    });
}

/** 1250 centésimos → "12,5". */
export function unidades(centesimos) {
    const inteiro = Math.floor(centesimos / 100);
    const fracao = String(centesimos % 100).padStart(2, '0').replace(/0+$/, '');

    return fracao ? `${inteiro},${fracao}` : String(inteiro);
}
