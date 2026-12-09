/*
 * Fila de envio sem internet. Cada item já está cifrado (envelope) e é assinado
 * na hora de enviar (horário e nonce novos). Envia do mais antigo para o mais
 * novo; para no primeiro erro que vale para todos (rede, canal, relógio, limite).
 *
 * `armazem` é assíncrono: listar(), remover(id), guardarEnviado(item), marcarFalha(id, erro).
 */

const PARA_TUDO = ['rede', 'resposta', 'interno', 'canal', 'tempo', 'limite', 'assinatura', 'cheio', 'config', 'repetido'];

export async function processarFila(armazem, enviar) {
    const itens = (await armazem.listar()).sort((a, b) => a.criado - b.criado);
    let enviados = 0;

    for (const item of itens) {
        const resposta = await enviar(item.envelope);
        if (resposta.ok) {
            await armazem.remover(item.id);
            await armazem.guardarEnviado({ ...item, enviado: Date.now() });
            enviados++;
            continue;
        }
        if (PARA_TUDO.includes(resposta.erro)) {
            return { enviados, pendentes: itens.length - enviados, erro: resposta.erro };
        }
        // formato ou tamanho: este item não vai passar como está; segue com os outros
        await armazem.marcarFalha(item.id, resposta.erro ?? 'desconhecido');
    }

    return { enviados, pendentes: (await armazem.listar()).length, erro: null };
}
