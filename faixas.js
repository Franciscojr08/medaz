/*
 * Faixa da glicemia, igual a App\Support\ClassificadorGlicemia. As metas vêm do
 * resumo que o PC publica; até lá, o padrão ADA/SBD.
 */
export const METAS_PADRAO = { hipo_grave: 54, hipo: 70, antes_min: 80, antes_max: 130, depois_max: 180, noite_min: 90, noite_max: 150, muito_alto: 250 };

export const FAIXAS = {
    hipo_grave: 'Hipo grave', hipo: 'Hipo', abaixo: 'Abaixo do alvo', alvo: 'No alvo', acima: 'Acima', muito_acima: 'Muito acima',
};

const ANTES = ['jejum', 'antes_almoco', 'antes_jantar'];
const NOITE = ['ao_deitar', 'madrugada'];

export function alvoDoPeriodo(periodo, metas = METAS_PADRAO) {
    if (ANTES.includes(periodo)) return { min: metas.antes_min, max: metas.antes_max };
    if (NOITE.includes(periodo)) return { min: metas.noite_min, max: metas.noite_max };

    return { min: metas.hipo, max: metas.depois_max };
}

export function classificar(valor, periodo, metas = METAS_PADRAO) {
    if (valor < metas.hipo_grave) return 'hipo_grave';
    if (valor < metas.hipo) return 'hipo';
    if (valor > metas.muito_alto) return 'muito_acima';
    const alvo = alvoDoPeriodo(periodo, metas);
    if (valor < alvo.min) return 'abaixo';
    if (valor > alvo.max) return 'acima';

    return 'alvo';
}
