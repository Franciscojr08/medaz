/*
 * Períodos do dia e a sugestão pelo horário — a mesma regra do PC
 * (App\Services\MedicaoService::sugerirPeriodo): o período ativo com o horário de
 * lembrete mais perto, em até 90 minutos; fora disso, avulsa (null).
 * Até o PC publicar o resumo (com os períodos dele), vale o padrão.
 */

export const JANELA_DA_SUGESTAO = 90;

export const PERIODOS_PADRAO = [
    { chave: 'jejum', rotulo: 'Jejum (antes do café)', horario: '06:30', ativo: true },
    { chave: 'depois_cafe', rotulo: '2 h depois do café', horario: '09:00', ativo: true },
    { chave: 'antes_almoco', rotulo: 'Antes do almoço', horario: '11:45', ativo: true },
    { chave: 'depois_almoco', rotulo: '2 h depois do almoço', horario: '14:30', ativo: true },
    { chave: 'antes_jantar', rotulo: 'Antes do jantar', horario: '19:00', ativo: true },
    { chave: 'depois_jantar', rotulo: '2 h depois do jantar', horario: '21:30', ativo: true },
    { chave: 'ao_deitar', rotulo: 'Ao deitar', horario: '22:30', ativo: true },
    { chave: 'madrugada', rotulo: 'Madrugada', horario: '03:00', ativo: false },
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
