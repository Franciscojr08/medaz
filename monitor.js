/*
 * Monitor (etapa 22): o iPhone de quem acompanha recebe os alertas de hipo e de glicemia
 * muito alta. Script clássico: a página carrega com <script src> (as regras ficam em
 * self.MedazMonitor) e o service worker por importScripts, para montar a notificação com a
 * página fechada. Os testes carregam em Node.
 *
 * - alertaDaMedicao: o que uma medição nova manda a cada Monitor. É a mesma regra de
 *   App\Support\AlertaDoMonitor no PHP (casos em tests/Fixtures/monitor-alertas.json).
 * - estadoDoMonitor: o que a tela "Agora" mostra (hipo, muito alta, saiu, tudo ok, sem medição).
 * - avisoDoMonitor: o texto da notificação, a partir dos alertas que chegaram.
 * - O alerta de teste (motivo "teste", botão Enviar teste no PC, 1.9.1) notifica e não entra
 *   na tela Agora nem nas últimas medições.
 * - alertaDeCorrecao (etapa 24): a hipo ou a muito alta corrigida (ou excluída) no iPhone vira o
 *   alerta "corrigido", que diz que era engano e tira o alerta antigo da tela Agora. A correção
 *   que vira hipo ou muito alta manda, além dele, o alerta comum (alertaDaMedicao). Só o iPhone
 *   corrige, por isso esta regra não tem par no PHP.
 * - assinar, decifrar e buscar: a mesma conta de cripto.js (pedido HMAC e envelope AES-GCM),
 *   em script clássico, para o service worker falar com o Apps Script.
 */
(function (global) {
    const MINUTOS_PARA_SEGUIR = 30; // sem medição depois da hipo: o acompanhamento
    const MINUTOS_PARA_SAIR = 120; // a medição na faixa até 2 h depois da hipo é "saiu"
    const MINUTOS_DO_EPISODIO = 60; // outra baixa até 1 h depois é a mesma hipo ("ainda em hipo")
    const MINUTOS_PARA_AVISAR = 120; // medição lançada depois disso não avisa
    const MINUTOS_DA_HIPO_AGORA = 30;
    const MINUTOS_DO_SAIU = 60;
    const HORAS_DO_OK = 6;
    const OPCOES_PADRAO = { alta: true, saiu: true, sem_medicao: true, ultima_valor: false, historico_extra: true };
    const HORAS_DA_CORRECAO = 24; // corrigir o que passou disso não avisa a quem acompanha
    const FAIXAS = { hipo_grave: 'Hipo nível 2', hipo: 'Hipo', abaixo: 'abaixo do alvo', alvo: 'no alvo', acima: 'acima do alvo', muito_acima: 'muito acima' };

    const dois = (n) => String(n).padStart(2, '0');

    /** "Y-m-d H:i" no horário do aparelho → ms. */
    function ms(texto) {
        const [data, hora] = String(texto ?? '').split(' ');
        const [a, m, d] = (data ?? '').split('-').map(Number);
        const [h, min] = (hora ?? '').split(':').map(Number);
        const valor = new Date(a, (m || 1) - 1, d || 1, h || 0, min || 0).getTime();

        return Number.isFinite(valor) ? valor : 0;
    }

    const minutos = (de, ate) => Math.floor((ate - de) / 60000);
    const horaDe = (texto) => String(texto ?? '').slice(11, 16);
    const minusculo = (texto) => (texto ? texto.charAt(0).toLowerCase() + texto.slice(1) : '');
    const ehHipo = (faixa) => faixa === 'hipo' || faixa === 'hipo_grave';

    /** "hoje, 11:40", "ontem, 22:10" ou "08/12, 22:10". */
    function quando(texto, agora) {
        const data = new Date(ms(texto));
        const hoje = new Date(agora);
        const ontem = new Date(agora - 86400000);
        const mesmoDia = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
        const dia = mesmoDia(data, hoje) ? 'hoje' : mesmoDia(data, ontem) ? 'ontem' : `${dois(data.getDate())}/${dois(data.getMonth() + 1)}`;

        return `${dia}, ${horaDe(texto)}`;
    }

    /**
     * @param {{medicao: {em: string, valor: number, periodo: string|null, rotulo: string, tratamento?: string|null, sintomas?: boolean|null, ajuda?: boolean},
     *          anterior: {em: string, valor: number}|null, faixa: string, metas: object, opcoes?: object, nome: string, agora: number}} dados
     * @returns {{conteudo: object, avisar: boolean, seguir_em: number|null}}
     */
    function alertaDaMedicao({ medicao, anterior, faixa, metas, opcoes: dadas, nome, agora }) {
        const opcoes = { ...OPCOES_PADRAO, ...(dadas ?? {}) };
        const em = ms(medicao.em);
        const desdeAnterior = anterior ? minutos(ms(anterior.em), em) : null;
        const anteriorHipo = anterior !== null && anterior !== undefined && anterior.valor < metas.hipo && desdeAnterior !== null && desdeAnterior >= 0;
        const recente = minutos(em, agora) <= MINUTOS_PARA_AVISAR;

        let motivo = 'medicao';
        if (ehHipo(faixa)) motivo = 'hipo';
        else if (faixa === 'muito_acima') motivo = 'alta';
        else if (anteriorHipo && desdeAnterior <= MINUTOS_PARA_SAIR) motivo = 'saiu';

        const avisar = recente && (motivo === 'hipo' || (motivo === 'alta' && opcoes.alta === true) || (motivo === 'saiu' && opcoes.saiu === true));
        let limite = null;
        if (motivo === 'hipo') limite = faixa === 'hipo_grave' ? metas.hipo_grave : metas.hipo;
        if (motivo === 'alta') limite = metas.muito_alto;
        const conteudo = {
            motivo,
            em: medicao.em,
            valor: motivo !== 'medicao' || opcoes.ultima_valor === true ? medicao.valor : null,
            faixa,
            rotulo: medicao.rotulo,
            nome,
            avisar,
            limite,
        };
        if (motivo === 'hipo') {
            conteudo.tratamento = medicao.tratamento ?? null;
            if (opcoes.historico_extra === true) {
                conteudo.sintomas = medicao.sintomas ?? null;
                conteudo.ajuda = medicao.ajuda === true;
            }
        }
        const continua = motivo === 'hipo' && anteriorHipo && desdeAnterior <= MINUTOS_DO_EPISODIO;
        if (motivo === 'saiu' || continua) {
            conteudo.antes = { em: anterior.em, valor: anterior.valor, minutos: desdeAnterior };
        }
        const seguir = em + MINUTOS_PARA_SEGUIR * 60000;

        return {
            conteudo,
            avisar,
            seguir_em: motivo === 'hipo' && recente && opcoes.sem_medicao === true && seguir > agora ? seguir : null,
        };
    }

    const alertaDe = (faixa) => (ehHipo(faixa) ? 'hipo' : faixa === 'muito_acima' ? 'alta' : null);

    /**
     * A hipo ou a muito alta corrigida (`depois`) ou excluída (`depois` null) no iPhone. Null quando
     * a medição antiga não tinha alerta, quando continua do mesmo jeito ou quando é de mais de 24 h.
     *
     * @param {{antes: {em: string, valor: number, faixa: string, rotulo: string}, depois: {em: string, valor: number, faixa: string, rotulo: string}|null,
     *          opcoes?: object, nome: string, agora: number}} dados
     * @returns {{conteudo: object, avisar: boolean}|null}
     */
    function alertaDeCorrecao({ antes, depois, opcoes: dadas, nome, agora }) {
        const opcoes = { ...OPCOES_PADRAO, ...(dadas ?? {}) };
        const era = alertaDe(antes.faixa);
        if (!era || agora - ms(antes.em) > HORAS_DA_CORRECAO * 3600000) return null;
        if (depois && alertaDe(depois.faixa) === era && depois.em === antes.em && depois.valor === antes.valor) return null;
        const avisar = era === 'hipo' || opcoes.alta === true;
        const hoje = new Date(agora);
        const conteudo = {
            motivo: 'corrigido',
            em: antes.em,
            valor: antes.valor,
            faixa: antes.faixa,
            rotulo: antes.rotulo,
            era,
            nome,
            avisar,
            corrigido_em: `${hoje.getFullYear()}-${dois(hoje.getMonth() + 1)}-${dois(hoje.getDate())} ${dois(hoje.getHours())}:${dois(hoje.getMinutes())}`,
            // A medição certa, se não for de alerta (a de alerta vai no alerta comum, ao lado deste).
            // O valor dela só vai com a opção de mostrar o valor da última, como na medição comum.
            novo: depois && !alertaDe(depois.faixa)
                ? { em: depois.em, valor: opcoes.ultima_valor === true ? depois.valor : null, faixa: depois.faixa, rotulo: depois.rotulo }
                : null,
            excluida: depois === null,
        };

        return { conteudo, avisar };
    }

    /**
     * Os acontecimentos do Monitor, já sem o que foi corrigido: o alerta "corrigido" some com o
     * alerta antigo do mesmo horário e valor e põe no lugar a medição certa (se houver).
     */
    function eventosDoMonitor(alertas) {
        const conteudos = (alertas ?? []).map((a) => a.conteudo).filter((c) => c && typeof c.em === 'string');
        const corrigidos = conteudos.filter((c) => c.motivo === 'corrigido');
        const foiCorrigido = (c) => corrigidos.some((x) => x.em === c.em && x.valor === c.valor);
        const eventos = conteudos.filter((c) => c.motivo !== 'teste' && c.motivo !== 'corrigido' && !foiCorrigido(c));
        for (const x of corrigidos) {
            if (x.novo && typeof x.novo.em === 'string') eventos.push({ motivo: 'medicao', em: x.novo.em, valor: x.novo.valor ?? null, faixa: x.novo.faixa, rotulo: x.novo.rotulo, nome: x.nome });
        }

        return { eventos, foiCorrigido };
    }

    /**
     * O último acontecimento conhecido: o alerta mais novo ou a última medição do resumo do
     * computador, o que for mais recente.
     */
    function ultimoEvento(resumo, alertas) {
        const { eventos, foiCorrigido } = eventosDoMonitor(alertas);
        if (resumo?.ultima?.em && !foiCorrigido({ em: resumo.ultima.em, valor: resumo.ultima.valor })) {
            const u = resumo.ultima;
            let motivo = 'medicao';
            if (ehHipo(u.faixa)) motivo = 'hipo';
            else if (u.faixa === 'muito_acima') motivo = 'alta';
            const hipo = (resumo.hipos ?? []).find((h) => h.saiu_em === u.em);
            if (motivo === 'medicao' && hipo) motivo = 'saiu';
            eventos.push({
                motivo, em: u.em, valor: u.valor ?? null, faixa: u.faixa, rotulo: u.rotulo,
                limite: motivo === 'hipo' ? (u.faixa === 'hipo_grave' ? resumo.metas?.hipo_grave : resumo.metas?.hipo) : motivo === 'alta' ? resumo.metas?.muito_alto : null,
                antes: motivo === 'saiu' && hipo ? { em: hipo.em, valor: hipo.valor, minutos: hipo.minutos } : undefined,
                doResumo: true,
            });
        }
        // O mais novo; no empate, o alerta (que sabe mais do que o resumo).
        eventos.sort((a, b) => b.em.localeCompare(a.em) || Number(a.doResumo === true) - Number(b.doResumo === true));

        return eventos[0] ?? null;
    }

    function textoDoLimite(evento) {
        if (evento.motivo === 'hipo') return evento.faixa === 'hipo_grave' ? `Abaixo de ${evento.limite ?? 54} (nível 2)` : `Abaixo de ${evento.limite ?? 70}`;
        if (evento.motivo === 'alta') return `Acima de ${evento.limite ?? 250}`;

        return '';
    }

    /**
     * O que a tela "Agora" do Monitor mostra.
     *
     * @returns {{tipo: string, titulo: string, texto: string, valor: number|null, guia: 'hipo'|'alta'|null, evento: object|null}}
     */
    function estadoDoMonitor({ resumo, alertas, agora, nome }) {
        const quem = nome || resumo?.nome || 'quem você acompanha';
        const e = ultimoEvento(resumo, alertas);
        if (!e) {
            return { tipo: 'vazio', titulo: 'Ainda sem medições', texto: `Assim que ${quem} medir, aparece aqui.`, valor: null, guia: null, evento: null };
        }
        const desde = minutos(ms(e.em), agora);
        const semMedicao = { tipo: 'sem_medicao', titulo: `Sem medição desde ${quando(e.em, agora)}`, texto: 'Não quer dizer que algo está errado: só que o Medaz não sabe.', valor: null, guia: null, evento: e };
        if (desde >= HORAS_DO_OK * 60) return semMedicao;

        if (e.motivo === 'hipo') {
            if (desde >= MINUTOS_DA_HIPO_AGORA) {
                return { tipo: 'sem_medicao_hipo', titulo: 'Sem medição desde a hipo', texto: `Hipo de ${e.valor ?? '—'} às ${horaDe(e.em)}. Nenhuma medição nova há ${desde} min.`, valor: e.valor, guia: 'hipo', evento: e };
            }
            if (e.antes) {
                return { tipo: 'ainda_hipo', titulo: 'Ainda em hipo', texto: `${horaDe(e.em)}, ${minusculo(e.rotulo)}. Antes, ${e.antes.valor} às ${horaDe(e.antes.em)}.`, valor: e.valor, guia: 'hipo', evento: e };
            }
            const ajuda = e.ajuda === true ? ' Precisou de ajuda (nível 3).' : '';

            return { tipo: 'hipo', titulo: `Hipo de ${quem}`, texto: `${horaDe(e.em)}, ${minusculo(e.rotulo)}. ${textoDoLimite(e)}.${ajuda}`, valor: e.valor, guia: 'hipo', evento: e };
        }
        if (e.motivo === 'alta') {
            return { tipo: 'alta', titulo: 'Glicemia muito alta', texto: `${horaDe(e.em)}, ${minusculo(e.rotulo)}. ${textoDoLimite(e)}.`, valor: e.valor, guia: 'alta', evento: e };
        }
        if (e.motivo === 'saiu' && desde < MINUTOS_DO_SAIU) {
            const depois = e.antes ? `, ${e.antes.minutos} min depois da hipo de ${e.antes.valor}` : '';

            return { tipo: 'saiu', titulo: 'Saiu da hipo', texto: `Medição das ${horaDe(e.em)}${depois}.`, valor: e.valor, guia: null, evento: e };
        }
        const faixa = FAIXAS[e.faixa] ?? '';
        const valor = e.valor !== null && e.valor !== undefined ? ` (${e.valor} mg/dL)` : '';

        return { tipo: 'ok', titulo: `Tudo ok com ${quem} no momento`, texto: `Última medição às ${horaDe(e.em)}, ${faixa}${valor}.`, valor: null, guia: null, evento: e };
    }

    /**
     * A notificação de um push. Avisa o alerta mais novo que pediu aviso e ainda não foi
     * mostrado; sem alerta novo, o "sem medição desde a hipo" (o acompanhamento de 30 min) ou
     * um aviso curto (o iPhone exige mostrar algo a cada push).
     *
     * @returns {{aviso: {tag: string, titulo: string, corpo: string}, avisados: string[]}}
     */
    function avisoDoMonitor({ alertas, avisados: jaAvisados, resumo, agora, mostrarValor = true, nome }) {
        const avisados = [...(jaAvisados ?? [])];
        // Só o que pede aviso, ainda não foi mostrado e é recente (o primeiro push depois do
        // pareamento não desenterra uma hipo de dias atrás).
        const novos = (alertas ?? []).filter((a) => a.conteudo?.avisar === true && !avisados.includes(a.id)
            && agora - ms(a.conteudo.corrigido_em ?? a.conteudo.em) <= MINUTOS_PARA_AVISAR * 60000);
        const quem = nome || resumo?.nome || (alertas ?? []).map((a) => a.conteudo?.nome).find(Boolean) || 'quem você acompanha';
        for (const a of alertas ?? []) if (!avisados.includes(a.id)) avisados.push(a.id);
        const guardar = avisados.slice(-100);
        const discreto = { tag: 'medaz-monitor', titulo: 'Alerta do Medaz', corpo: 'Toque e use o Face ID para ver.' };

        const quandoFoi = (c) => c.corrigido_em ?? c.em;
        const novo = novos.sort((a, b) => quandoFoi(a.conteudo).localeCompare(quandoFoi(b.conteudo))).at(-1);
        if (novo) {
            if (!mostrarValor && novo.conteudo.motivo !== 'teste') return { aviso: discreto, avisados: guardar };
            const c = novo.conteudo;
            const hora = horaDe(c.em);
            if (c.motivo === 'corrigido') {
                const qual = c.era === 'alta' ? 'A glicemia muito alta' : 'A hipo';
                const certo = c.excluida ? ' O registro foi excluído.' : c.novo?.valor !== null && c.novo?.valor !== undefined ? ` O valor certo é ${c.novo.valor} mg/dL.` : '';

                return { aviso: { tag: 'medaz-monitor', titulo: `Era engano: ${quem}`, corpo: `${qual} das ${hora} foi corrigida: era ${c.valor} mg/dL.${certo}` }, avisados: guardar };
            }
            if (c.motivo === 'teste') {
                return { aviso: { tag: 'medaz-monitor', titulo: 'Teste do Medaz', corpo: `Os alertas de ${quem} chegam neste iPhone. Nada aconteceu: é só um teste.` }, avisados: guardar };
            }
            if (c.motivo === 'hipo' && c.antes) {
                return { aviso: { tag: 'medaz-monitor', titulo: `${quem} ainda em hipo: ${c.valor} mg/dL`, corpo: `${hora}; antes, ${c.antes.valor} às ${horaDe(c.antes.em)}. Toque para ver o que fazer.` }, avisados: guardar };
            }
            if (c.motivo === 'hipo') {
                const ajuda = c.ajuda === true ? ' Precisou de ajuda.' : '';
                return { aviso: { tag: 'medaz-monitor', titulo: `Hipo de ${quem}: ${c.valor} mg/dL`, corpo: `${hora}, ${minusculo(c.rotulo)}. ${textoDoLimite(c)}.${ajuda} Toque para ver o que fazer.` }, avisados: guardar };
            }
            if (c.motivo === 'alta') {
                return { aviso: { tag: 'medaz-monitor', titulo: `Glicemia muito alta: ${c.valor} mg/dL`, corpo: `${quem}, ${minusculo(c.rotulo)}. ${textoDoLimite(c)}.` }, avisados: guardar };
            }
            if (c.motivo === 'saiu') {
                const depois = c.antes ? `, ${c.antes.minutos} min depois da hipo de ${c.antes.valor}` : '';
                return { aviso: { tag: 'medaz-monitor', titulo: `${quem} saiu da hipo: ${c.valor} mg/dL`, corpo: `Medição das ${hora}${depois}.` }, avisados: guardar };
            }
        }

        const estado = estadoDoMonitor({ resumo, alertas, agora, nome: quem });
        if (estado.tipo === 'sem_medicao_hipo') {
            return { aviso: mostrarValor ? { tag: 'medaz-monitor', titulo: `Sem medição desde a hipo de ${quem}`, corpo: `${estado.texto} Toque para ver o que fazer.` } : discreto, avisados: guardar };
        }

        return { aviso: { tag: 'medaz-monitor', titulo: 'Medaz', corpo: `Toque para ver como está ${quem}.` }, avisados: guardar };
    }

    // ---------------------------------------------- cifra (igual a cripto.js) --

    const codificador = new TextEncoder();

    function base64url(bytes) {
        let binario = '';
        for (const byte of new Uint8Array(bytes)) binario += String.fromCharCode(byte);

        return btoa(binario).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    function deBase64url(valor) {
        if (!/^[A-Za-z0-9_-]*$/.test(valor)) throw new Error('Base64url inválido.');
        const binario = atob(valor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (valor.length % 4)) % 4));

        return Uint8Array.from(binario, (letra) => letra.charCodeAt(0));
    }

    /** O pedido assinado (HMAC-SHA256 de "ação\ncanal\nhorário\nnonce\ndados"), como cripto.pedido. */
    async function assinar(chave, acao, canal, dados, horario = null, nonce = null) {
        const ts = horario ?? Date.now();
        const unico = nonce ?? base64url(crypto.getRandomValues(new Uint8Array(16)));
        const assinatura = await crypto.subtle.sign('HMAC', chave, codificador.encode(`${acao}\n${canal}\n${ts}\n${unico}\n${dados}`));

        return { acao, canal, ts, nonce: unico, dados, sig: base64url(assinatura) };
    }

    /** Abre o envelope (AES-256-GCM, AAD "medaz|v1|canal|tipo|id"), como cripto.decifrar. */
    async function decifrar(chave, canal, envelope) {
        const dados = JSON.parse(envelope);
        if (!dados || dados.v !== 1 || !/^[A-Za-z0-9_-]{16,64}$/.test(dados.id ?? '') || !['alerta', 'resumo'].includes(dados.t)) {
            throw new Error('Formato de envelope inválido.');
        }
        const claro = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: deBase64url(dados.iv), additionalData: codificador.encode(`medaz|v1|${canal}|${dados.t}|${dados.id}`), tagLength: 128 },
            chave,
            deBase64url(dados.ct),
        );

        return { id: dados.id, tipo: dados.t, conteudo: JSON.parse(new TextDecoder().decode(claro)) };
    }

    /**
     * Pede ao Apps Script o que é do Monitor e abre: o resumo do computador e os alertas.
     * O que não abre com a chave fica de fora.
     */
    async function buscar({ buscar: pedir = (url, opcoes) => globalThis.fetch(url, opcoes), endereco, chaveDeCifra, chaveDeAssinatura, canal }) {
        let resposta;
        try {
            const corpo = await assinar(chaveDeAssinatura, 'monitor', canal, '');
            const http = await pedir(endereco, {
                method: 'POST', body: JSON.stringify(corpo), headers: { 'Content-Type': 'text/plain;charset=utf-8' },
                redirect: 'follow', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
            });
            resposta = await http.json();
        } catch {
            return { ok: false, erro: 'rede' };
        }
        if (!resposta || resposta.ok !== true) return { ok: false, erro: resposta?.erro ?? 'resposta' };

        const alertas = [];
        for (const a of Array.isArray(resposta.alertas) ? resposta.alertas : []) {
            try {
                const aberto = await decifrar(chaveDeCifra, canal, a.envelope);
                if (aberto.tipo === 'alerta' && aberto.id === a.id) alertas.push({ id: a.id, recebido: a.recebido, conteudo: aberto.conteudo });
            } catch {
                // de outra chave ou estragado: fica de fora
            }
        }
        let resumo = null;
        if (typeof resposta.resumo === 'string') {
            try {
                const aberto = await decifrar(chaveDeCifra, canal, resposta.resumo);
                if (aberto.tipo === 'resumo') resumo = aberto.conteudo;
            } catch {
                // idem
            }
        }

        return { ok: true, resumo, alertas, atualizado: resposta.atualizado ?? null };
    }

    global.MedazMonitor = {
        alertaDaMedicao, alertaDeCorrecao, eventosDoMonitor, estadoDoMonitor, avisoDoMonitor, assinar, decifrar, buscar, ms, quando,
        OPCOES_PADRAO, MINUTOS_PARA_SEGUIR, MINUTOS_PARA_AVISAR, HORAS_DO_OK, FAIXAS,
    };
})(typeof self !== 'undefined' ? self : globalThis);
