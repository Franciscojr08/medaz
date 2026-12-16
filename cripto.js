/*
 * Cifra e assinatura da página do iPhone (WebCrypto). É a mesma conta de
 * App\Support\Integracao\Envelope e Assinatura no PHP e de medaz.gs: os três têm
 * de bater (teste com os vetores de tests/Fixtures/integracao-vetores.json).
 *
 * - Envelope: AES-256-GCM, IV de 12 bytes, etiqueta de 16 bytes no fim; AAD =
 *   "medaz|v1|<canal>|<tipo>|<id>". A chave de cifra nunca sai do aparelho.
 * - Pedido: HMAC-SHA256 de "ação\ncanal\nhorário\nnonce\ndados", em base64url.
 */

const VERSAO = 1;
// 'hipo' (a hipo com ajuda sem medição) e 'alerta' (para o Monitor) desde a etapa 22;
// 'correcao' e 'exclusao' (corrigir ou excluir um registro já enviado) desde a etapa 24.
export const TIPOS = ['medicao', 'insulina', 'atividade', 'refeicao', 'marcador', 'caneta', 'hipo', 'correcao', 'exclusao', 'pareamento', 'resumo', 'alerta'];
const texto = new TextEncoder();
const leitor = new TextDecoder();

export function base64url(bytes) {
    let binario = '';
    for (const byte of new Uint8Array(bytes)) {
        binario += String.fromCharCode(byte);
    }

    return btoa(binario).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function deBase64url(valor) {
    if (!/^[A-Za-z0-9_-]*$/.test(valor)) {
        throw new Error('Base64url inválido.');
    }
    const normal = valor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (valor.length % 4)) % 4);
    const binario = atob(normal);

    return Uint8Array.from(binario, (letra) => letra.charCodeAt(0));
}

export function aad(canal, tipo, id) {
    return `medaz|v${VERSAO}|${canal}|${tipo}|${id}`;
}

/** Chave AES-GCM não exportável a partir dos 32 bytes do pareamento. */
export async function chaveDeCifra(bytes) {
    if (bytes.length !== 32) {
        throw new Error('A chave de cifra tem de ter 32 bytes.');
    }

    return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Chave HMAC não exportável (assinatura dos pedidos ou código de conferência). */
export async function chaveHmac(bytes) {
    return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

export async function cifrar(chave, canal, tipo, conteudo, id = null, iv = null) {
    if (!TIPOS.includes(tipo)) {
        throw new Error('Tipo de envelope desconhecido.');
    }
    const identificador = id ?? base64url(crypto.getRandomValues(new Uint8Array(16)));
    const vetor = iv ?? crypto.getRandomValues(new Uint8Array(12));
    const cifrado = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: vetor, additionalData: texto.encode(aad(canal, tipo, identificador)), tagLength: 128 },
        chave,
        texto.encode(JSON.stringify(conteudo)),
    );

    return JSON.stringify({ v: VERSAO, id: identificador, t: tipo, iv: base64url(vetor), ct: base64url(cifrado) });
}

export async function decifrar(chave, canal, envelope) {
    let dados;
    try {
        dados = JSON.parse(envelope);
    } catch {
        throw new Error('Formato de envelope inválido.');
    }
    if (!dados || dados.v !== VERSAO || typeof dados.id !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(dados.id)
        || !TIPOS.includes(dados.t) || typeof dados.iv !== 'string' || typeof dados.ct !== 'string') {
        throw new Error('Formato de envelope inválido.');
    }

    let claro;
    try {
        claro = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: deBase64url(dados.iv), additionalData: texto.encode(aad(canal, dados.t, dados.id)), tagLength: 128 },
            chave,
            deBase64url(dados.ct),
        );
    } catch {
        throw new Error('O envelope não confere com a chave deste pareamento.');
    }

    return { id: dados.id, tipo: dados.t, conteudo: JSON.parse(leitor.decode(claro)) };
}

export function textoAssinado(acao, canal, horario, nonce, dados) {
    return `${acao}\n${canal}\n${horario}\n${nonce}\n${dados}`;
}

export async function pedido(chaveDeAssinatura, acao, canal, dados, horario = null, nonce = null) {
    const ts = horario ?? Date.now();
    const unico = nonce ?? base64url(crypto.getRandomValues(new Uint8Array(16)));
    const assinatura = await crypto.subtle.sign('HMAC', chaveDeAssinatura, texto.encode(textoAssinado(acao, canal, ts, unico, dados)));

    return { acao, canal, ts, nonce: unico, dados, sig: base64url(assinatura) };
}

/** Código de 6 dígitos que o PC e o iPhone mostram para conferir o pareamento. */
export async function codigoDeConferencia(bytesDaChaveDeCifra, canal) {
    const chave = await chaveHmac(bytesDaChaveDeCifra);
    const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', chave, texto.encode(`medaz-conferencia|${canal}`)));
    const numero = ((hmac[0] << 24) >>> 0) + (hmac[1] << 16) + (hmac[2] << 8) + hmac[3];

    return String(numero % 1000000).padStart(6, '0');
}

/**
 * Lê o QR do pareamento: {"medaz":1,"c":canal,"k":chave de cifra,"m":chave de assinatura,"u":endereço do Apps Script}.
 * Devolve os bytes das chaves; quem chama guarda as chaves não exportáveis.
 */
export function lerPacoteDePareamento(conteudoDoQr) {
    let pacote;
    try {
        pacote = JSON.parse(conteudoDoQr);
    } catch {
        throw new Error('Este QR não é de pareamento do Medaz.');
    }
    if (!pacote || pacote.medaz !== 1 || !/^[A-Za-z0-9_-]{22}$/.test(pacote.c ?? '')
        || typeof pacote.k !== 'string' || typeof pacote.m !== 'string'
        || typeof pacote.u !== 'string' || !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(pacote.u)) {
        throw new Error('Este QR não é de pareamento do Medaz.');
    }
    let cifra;
    let assinatura;
    try {
        cifra = deBase64url(pacote.k);
        assinatura = deBase64url(pacote.m);
    } catch {
        throw new Error('Este QR não é de pareamento do Medaz.');
    }
    if (cifra.length !== 32 || assinatura.length !== 32) {
        throw new Error('Este QR não é de pareamento do Medaz.');
    }

    // O QR do Monitor (etapa 22) diz o modo e o nome de quem será acompanhado.
    const monitor = pacote.modo === 'monitor';
    const nome = monitor && typeof pacote.n === 'string' ? pacote.n.trim().slice(0, 40) : '';

    return { canal: pacote.c, chaveDeCifra: cifra, chaveDeAssinatura: assinatura, endereco: pacote.u, modo: monitor ? 'monitor' : 'paciente', nome };
}
