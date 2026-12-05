/*
 * Conversa com o Apps Script: pedido assinado (cripto.js), corpo text/plain
 * (sem preflight de CORS), sem cookies nem referrer, redirecionamento do Google seguido.
 */
import { pedido } from './cripto.js';

export const MENSAGENS = {
    rede: 'Sem internet agora. Fica guardado e vai sozinho quando a conexão voltar.',
    canal: 'Este iPhone não está mais pareado (o pareamento foi revogado no computador). Pareie de novo.',
    tempo: 'O relógio do iPhone está errado. Acerte a data e a hora (Ajustes → Geral → Data e Hora).',
    limite: 'Muitos envios nesta hora. O resto vai mais tarde.',
    assinatura: 'O pareamento não confere. Pareie de novo.',
    cheio: 'A caixa postal está cheia: abra o Medaz no computador para buscar o que chegou.',
    liberacao: 'O pareamento deste iPhone não foi concluído (falta o código de acesso). Pareie de novo.',
    vencido: 'O código venceu. Toque em Enviar outro código.',
    bloqueado: 'Código errado muitas vezes: o pareamento foi cancelado. No computador, revogue e pareie de novo.',
    email: 'O Apps Script não conseguiu mandar o e-mail agora. Tente de novo em alguns minutos.',
};

export function mensagemDoErro(erro) {
    return MENSAGENS[erro] ?? `O Apps Script recusou o envio (${erro || 'sem motivo'}).`;
}

export async function chamarScript({ buscar = globalThis.fetch, endereco, chaveDeAssinatura, canal, acao, dados }) {
    const corpo = await pedido(chaveDeAssinatura, acao, canal, dados);
    let resposta;
    try {
        resposta = await buscar(endereco, {
            method: 'POST',
            body: JSON.stringify(corpo),
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            redirect: 'follow',
            credentials: 'omit',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
        });
    } catch {
        return { ok: false, erro: 'rede' };
    }

    try {
        const json = await resposta.json();

        return json && typeof json === 'object' && 'ok' in json ? json : { ok: false, erro: 'resposta' };
    } catch {
        return { ok: false, erro: 'resposta' };
    }
}
