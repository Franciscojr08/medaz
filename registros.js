/*
 * Monta e valida o conteúdo dos envelopes com as mesmas regras do PC
 * (MedicaoService e RegistroClinicoService). O PC valida de novo ao importar.
 * Datas no horário do aparelho, como "Y-m-d H:i".
 */

export const TIPOS_DE_ATIVIDADE = {
    caminhada: 'Caminhada', corrida: 'Corrida', bicicleta: 'Bicicleta', musculacao: 'Musculação',
    natacao: 'Natação', esporte: 'Esporte', outra: 'Outra',
};
export const INTENSIDADES = { leve: 'Leve', moderada: 'Moderada', intensa: 'Intensa' };
export const TIPOS_DE_INSULINA = { rapida: 'Rápida', basal: 'Basal (lenta)' };
const PERIODOS = ['jejum', 'depois_cafe', 'antes_almoco', 'depois_almoco', 'antes_jantar', 'depois_jantar', 'ao_deitar', 'madrugada'];

const dois = (n) => String(n).padStart(2, '0');

/** Date → "Y-m-d H:i" no horário do aparelho. */
export function momentoLocal(data) {
    return `${data.getFullYear()}-${dois(data.getMonth() + 1)}-${dois(data.getDate())} ${dois(data.getHours())}:${dois(data.getMinutes())}`;
}

function conferirMomento(texto, agora) {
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
    if (momento.getTime() > agora.getTime() + 5 * 60 * 1000) {
        return 'Não pode ficar no futuro.';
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

export function medicao({ momento, valor, periodo, observacao: obs, leitura = 'digitado' }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora);
    if (erroMomento) erros.momento = erroMomento;
    const numero = /^\d{1,3}$/.test(String(valor ?? '').trim()) ? Number(valor) : NaN;
    if (!(numero >= 20 && numero <= 600)) erros.valor = 'O glicosímetro lê de 20 a 600 mg/dL.';
    if (periodo && !PERIODOS.includes(periodo)) erros.periodo = 'Período desconhecido.';
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;

    return resultado(erros, { medido_em: momento, valor: numero, periodo: periodo || null, observacao: o.valor, leitura: leitura === 'foto' ? 'foto' : 'digitado' });
}

export function insulina({ momento, tipo, unidades, nome, periodo, observacao: obs }, agora = new Date()) {
    const erros = {};
    const erroMomento = conferirMomento(momento, agora);
    if (erroMomento) erros.momento = erroMomento;
    if (!(tipo in TIPOS_DE_INSULINA)) erros.tipo = 'Escolha o tipo de insulina.';
    const u = decimal(unidades, 2, 5, 10000);
    if (u === null) erros.unidades = 'Informe de 0,05 a 100 unidades, com até 2 casas.';
    if (periodo && !PERIODOS.includes(periodo)) erros.periodo = 'Período desconhecido.';
    const n = String(nome ?? '').trim();
    if (n.length > 60) erros.nome = 'O nome da insulina pode ter até 60 caracteres.';
    const o = observacao(obs);
    if (o.erro) erros.observacao = o.erro;

    return resultado(erros, { aplicado_em: momento, tipo, unidades: u, insulina: n || undefined, periodo: periodo || undefined, observacao: o.valor });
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

