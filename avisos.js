/*
 * Decide o texto das notificações. O push chega VAZIO: o iPhone escolhe o que
 * mostrar com os dados dele (lembretes do resumo, acompanhamentos pendentes e o
 * que já foi avisado). Script clássico: o service worker usa por importScripts
 * e os testes carregam em Node.
 */
(function (global) {
    const JANELA_DO_LEMBRETE = 10; // minutos depois do horário em que o lembrete ainda vale

    const dois = (n) => String(n).padStart(2, '0');
    const diaDe = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}`; };

    /**
     * O texto nunca leva o valor da glicemia: o aviso aparece na tela de bloqueio do iPhone.
     *
     * @param {number} agora ms
     * @param {{lembretes?: Array<{id: string, periodo: string, rotulo: string, hora: string}>, pulados?: string[], avisados?: string[], acompanhamentos?: Array<{id: string, tipo: 'hipo'|'alto'|'depois', em: number, rotulo?: string}>}} dados
     * @returns {{avisos: Array<{tag: string, titulo: string, corpo: string}>, avisados: string[], vencidos: string[]}}
     */
    function decidirAvisos(agora, dados) {
        const data = new Date(agora);
        const minutoAgora = data.getHours() * 60 + data.getMinutes();
        const dia = diaDe(agora);
        const avisados = [...(dados.avisados ?? [])];
        const avisos = [];
        const vencidos = [];

        for (const acompanhamento of dados.acompanhamentos ?? []) {
            if (acompanhamento.em > agora) continue;
            vencidos.push(acompanhamento.id);
            const tag = `acompanhamento-${acompanhamento.id}`;
            if (acompanhamento.tipo === 'depois') {
                // o "2 h depois" contado da medição "antes": só o nome do período
                avisos.push({ tag, titulo: 'Medaz', corpo: `Hora de medir: ${String(acompanhamento.rotulo ?? '2 h depois da refeição').toLowerCase()}.` });
                continue;
            }
            avisos.push(acompanhamento.tipo === 'hipo'
                ? { tag, titulo: 'Medaz', corpo: 'Hipoglicemia há 15 min. Já tratou? Meça de novo para confirmar que subiu.' }
                : { tag, titulo: 'Medaz', corpo: 'Glicemia muito alta há 2 horas. Meça de novo; se continuar acima de 250 ou houver náusea, vômito ou mal-estar, siga o plano do seu médico.' });
        }

        for (const lembrete of dados.lembretes ?? []) {
            const [h, m] = lembrete.hora.split(':').map(Number);
            const minuto = h * 60 + m;
            const chave = `${dia}:${lembrete.id}`;
            if (minuto <= minutoAgora && minuto > minutoAgora - JANELA_DO_LEMBRETE
                && !(dados.pulados ?? []).includes(lembrete.id) && !avisados.includes(chave)) {
                avisados.push(chave);
                avisos.push({ tag: `lembrete-${lembrete.id}`, titulo: 'Medaz', corpo: `Hora de medir: ${lembrete.rotulo.toLowerCase()}.` });
            }
        }

        if (avisos.length === 0) {
            // O iPhone exige mostrar algo a cada push.
            avisos.push({ tag: 'medaz', titulo: 'Medaz', corpo: 'Hora de conferir a sua glicemia.' });
        }

        return { avisos, avisados: avisados.filter((chave) => chave.startsWith(dia)), vencidos };
    }

    global.MedazAvisos = { decidirAvisos, diaDe };
})(typeof self !== 'undefined' ? self : globalThis);
