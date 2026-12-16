/*
 * Service worker: guarda os arquivos da página para ela abrir sem internet e
 * mostra os lembretes e alertas. O push chega vazio: o texto é decidido aqui
 * (avisos.js) com os dados do próprio iPhone. Nunca guarda pedidos ao Apps
 * Script. VERSAO é trocada pela montagem a cada mudança.
 *
 * No Monitor (etapa 22), o push também chega vazio: aqui se buscam os alertas com a chave
 * do Monitor (guardada fora do Face ID, como combinado), abrem-se e decide-se o texto
 * (monitor.js). Sem a chave ou sem internet, um aviso curto sem dado de saúde.
 */
importScripts('avisos.js', 'monitor.js');

const VERSAO = 'medaz-582615405ab4';
const ARQUIVOS = ["./","./app.css","./app.js","./armazenamento.js","./avisos.js","./camera.js","./cofre.js","./cripto.js","./envio.js","./faixas.js","./fila.js","./historico.js","./icones/icone-180.png","./icones/icone-192.png","./icones/icone-512.png","./icones/logo-claro.svg","./icones/logo.svg","./icones/nome-claro.svg","./icones/simbolo-claro.svg","./icones/simbolo.svg","./index.html","./manifest.webmanifest","./monitor.js","./periodos.js","./registros.js","./vendor/jsQR.js"];

self.addEventListener('install', (evento) => {
    evento.waitUntil(caches.open(VERSAO).then((cache) => cache.addAll(ARQUIVOS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (evento) => {
    evento.waitUntil(caches.keys()
        .then((nomes) => Promise.all(nomes.filter((nome) => nome !== VERSAO).map((nome) => caches.delete(nome))))
        .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (evento) => {
    const pedido = evento.request;
    if (pedido.method !== 'GET' || new URL(pedido.url).origin !== self.location.origin) {
        return;
    }
    evento.respondWith(caches.match(pedido, { ignoreSearch: true }).then((guardado) => guardado ?? fetch(pedido)));
});

// --- IndexedDB (o mesmo banco da página, armazenamento.js) ---
function banco() {
    return new Promise((resolver, rejeitar) => {
        const pedido = indexedDB.open('medaz', 1);
        pedido.onupgradeneeded = () => {
            const b = pedido.result;
            ['fila', 'enviados', 'falhas'].forEach((loja) => b.createObjectStore(loja, { keyPath: 'id' }));
            b.createObjectStore('config');
        };
        pedido.onsuccess = () => resolver(pedido.result);
        pedido.onerror = () => rejeitar(pedido.error);
    });
}

function ler(b, chave) {
    return new Promise((resolver) => {
        const pedido = b.transaction('config', 'readonly').objectStore('config').get(chave);
        pedido.onsuccess = () => resolver(pedido.result);
        pedido.onerror = () => resolver(undefined);
    });
}

function gravar(b, chave, valor) {
    return new Promise((resolver) => {
        const transacao = b.transaction('config', 'readwrite');
        transacao.objectStore('config').put(valor, chave);
        transacao.oncomplete = () => resolver();
        transacao.onerror = () => resolver();
    });
}

/** O push do Monitor: busca e abre os alertas, avisa o novo (ou o "sem medição desde a hipo"). */
async function avisoDoMonitor(b) {
    const generico = { tag: 'medaz-monitor', titulo: 'Alerta do Medaz', corpo: 'Toque para ver.' };
    try {
        const chaves = await ler(b, 'monitorChaves');
        const canal = await ler(b, 'canal');
        const endereco = await ler(b, 'endereco');
        if (!chaves?.cifra || !chaves?.assinatura || !canal || !endereco) return generico;
        const r = await self.MedazMonitor.buscar({ buscar: (url, opcoes) => self.fetch(url, opcoes), endereco, chaveDeCifra: chaves.cifra, chaveDeAssinatura: chaves.assinatura, canal });
        if (!r.ok) return generico;
        const { aviso, avisados } = self.MedazMonitor.avisoDoMonitor({
            alertas: r.alertas,
            avisados: (await ler(b, 'monitorAvisados')) ?? [],
            resumo: r.resumo,
            agora: Date.now(),
            mostrarValor: (await ler(b, 'monitorMostrarValor')) !== false,
        });
        await gravar(b, 'monitorAvisados', avisados);
        await gravar(b, 'monitorContato', Date.now());

        return aviso;
    } catch {
        return generico;
    }
}

self.addEventListener('push', (evento) => {
    evento.waitUntil((async () => {
        try {
            const b = await banco();
            if ((await ler(b, 'modo')) === 'monitor') {
                const aviso = await avisoDoMonitor(b);
                await self.registration.showNotification(aviso.titulo, { body: aviso.corpo, tag: aviso.tag, icon: 'icones/icone-192.png', badge: 'icones/icone-192.png' });

                return;
            }
        } catch {
            // segue como o iPhone de quem mede
        }
        let resultado = { avisos: [{ tag: 'medaz', titulo: 'Medaz', corpo: 'Hora de conferir a sua glicemia.' }], avisados: [], vencidos: [] };
        try {
            const b = await banco();
            const agora = Date.now();
            const dia = self.MedazAvisos.diaDe(agora);
            // Só o que fica em texto: a agenda dos lembretes (nomes e horários) e os
            // acompanhamentos (sem valor). O resumo e as medições estão no cofre (Face ID).
            const acompanhamentos = (await ler(b, 'acompanhamentos')) ?? [];
            resultado = self.MedazAvisos.decidirAvisos(agora, {
                lembretes: (await ler(b, 'lembretes')) ?? [],
                pulados: (await ler(b, `pulados:${dia}`)) ?? [],
                avisados: (await ler(b, 'avisados')) ?? [],
                acompanhamentos,
            });
            await gravar(b, 'avisados', resultado.avisados);
            await gravar(b, 'acompanhamentos', acompanhamentos.filter((a) => !resultado.vencidos.includes(a.id)));
        } catch {
            // sem dados locais: fica o aviso genérico
        }
        await Promise.all(resultado.avisos.map((aviso) => self.registration.showNotification(aviso.titulo, {
            body: aviso.corpo, tag: aviso.tag, icon: 'icones/icone-192.png', badge: 'icones/icone-192.png',
        })));
    })());
});

self.addEventListener('notificationclick', (evento) => {
    evento.notification.close();
    evento.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((janelas) => {
        const aberta = janelas.find((janela) => 'focus' in janela);
        return aberta ? aberta.focus() : self.clients.openWindow('./');
    }));
});
