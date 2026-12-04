/*
 * Armazenamento do aparelho (IndexedDB). As chaves do pareamento ficam como
 * CryptoKey NÃO exportável: nem esta página consegue ler os bytes delas de volta.
 * A fila guarda envelopes já cifrados; "enviados" guarda um resumo legível dos
 * últimos envios para a tela Hoje (só neste aparelho).
 */
const BANCO = 'medaz';
const MAXIMO_DE_ENVIADOS = 100;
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
        await operar('enviados', 'readwrite', (l) => l.put({ id: item.id, tipo: item.tipo, resumo: item.resumo, momento: item.momento, valor: item.valor, faixa: item.faixa, enviado: item.enviado }));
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
