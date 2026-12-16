/*
 * Armazenamento do aparelho (IndexedDB). As chaves do pareamento, o resumo do
 * computador e os detalhes de cada item (valor, faixa, horário) ficam SELADOS no
 * cofre (cofre.js), que só o Face ID abre. Em texto ficam só o que não é dado de
 * saúde e o service worker precisa com a página bloqueada: canal, endereço do
 * Apps Script, horários e nomes dos lembretes, controles e o id da chave de acesso.
 *
 * A fila guarda o envelope já cifrado para o computador e, em `local`, o selado
 * com o que a tela mostra; "enviados" guarda só o selado dos últimos envios. Desde a etapa 24 o
 * selado leva o conteúdo inteiro, e os enviados guardados passaram de 100 para 300: cabem os 3 dias
 * do Diário e as correções, mesmo com o computador desligado por uma semana.
 */
const BANCO = 'medaz';
export const MAXIMO_DE_ENVIADOS = 300;
let conexao = null;

function abrir() {
    if (conexao) return conexao;
    conexao = new Promise((resolver, rejeitar) => {
        const pedido = indexedDB.open(BANCO, 1);
        pedido.onupgradeneeded = () => {
            const banco = pedido.result;
            banco.createObjectStore('config');
            banco.createObjectStore('fila', { keyPath: 'id' });
            banco.createObjectStore('enviados', { keyPath: 'id' });
            banco.createObjectStore('falhas', { keyPath: 'id' });
        };
        pedido.onsuccess = () => resolver(pedido.result);
        pedido.onerror = () => rejeitar(pedido.error);
    });

    return conexao;
}

async function operar(loja, modo, acao) {
    const banco = await abrir();

    return new Promise((resolver, rejeitar) => {
        const transacao = banco.transaction(loja, modo);
        const resultado = acao(transacao.objectStore(loja));
        transacao.oncomplete = () => resolver(resultado?.result);
        transacao.onerror = () => rejeitar(transacao.error);
    });
}

export const ler = (chave) => operar('config', 'readonly', (l) => l.get(chave));
export const gravar = (chave, valor) => operar('config', 'readwrite', (l) => l.put(valor, chave));
export const apagar = (chave) => operar('config', 'readwrite', (l) => l.delete(chave));

export async function apagarTudo() {
    for (const loja of ['config', 'fila', 'enviados', 'falhas']) {
        await operar(loja, 'readwrite', (l) => l.clear());
    }
}

export const fila = {
    adicionar: (item) => operar('fila', 'readwrite', (l) => l.put(item)),
    listar: () => operar('fila', 'readonly', (l) => l.getAll()),
    remover: (id) => operar('fila', 'readwrite', (l) => l.delete(id)),
    async guardarEnviado(item) {
        await operar('enviados', 'readwrite', (l) => l.put({ id: item.id, tipo: item.tipo, local: item.local, enviado: item.enviado }));
        const todos = (await operar('enviados', 'readonly', (l) => l.getAll())).sort((a, b) => b.enviado - a.enviado);
        for (const velho of todos.slice(MAXIMO_DE_ENVIADOS)) {
            await operar('enviados', 'readwrite', (l) => l.delete(velho.id));
        }
    },
    listarEnviados: () => operar('enviados', 'readonly', (l) => l.getAll()),
    async marcarFalha(id, erro) {
        const item = await operar('fila', 'readonly', (l) => l.get(id));
        if (item) await operar('falhas', 'readwrite', (l) => l.put({ ...item, erro }));
        await operar('fila', 'readwrite', (l) => l.delete(id));
    },
};
