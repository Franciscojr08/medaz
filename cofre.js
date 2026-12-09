/*
 * Cofre do aparelho: o Face ID (ou a senha do iPhone) abre as chaves do pareamento.
 *
 * No pareamento, a página cria uma chave de acesso (passkey) com verificação do
 * usuário obrigatória e a extensão PRF do WebAuthn (iOS 18+). A cada desbloqueio,
 * o Face ID devolve os mesmos 32 bytes do PRF, que viram (HKDF) a chave AES-GCM do
 * cofre. Com ela ficam cifradas no IndexedDB as chaves do pareamento, o resumo do
 * computador e os detalhes da fila e do histórico. Sem o Face ID, nada disso abre:
 * nem esta página, nem quem copiar os dados do aparelho.
 *
 * O cofre só existe na memória enquanto a página está desbloqueada.
 */
import { base64url, deBase64url } from './cripto.js';

const texto = new TextEncoder();
const leitor = new TextDecoder();
const ROTULO_HKDF = 'medaz|cofre|v1';
const SAL_HKDF = texto.encode('medaz-cofre');
const VERIFICACAO_DO_USUARIO = 0x04; // bit UV das flags do authenticatorData

/** Erro do cofre com um código que a tela traduz. */
export class ErroDoCofre extends Error {
    constructor(codigo, mensagem) {
        super(mensagem);
        this.codigo = codigo;
    }
}

export const MENSAGENS_DO_COFRE = {
    indisponivel: 'Este iPhone não oferece a proteção com Face ID para a página. Precisa do iOS 18 ou mais novo.',
    sem_prf: 'A chave de acesso foi criada, mas o iPhone não devolveu o segredo do Face ID. Confira se as Senhas do iCloud estão ligadas (Ajustes → seu nome → iCloud → Senhas) e tente de novo.',
    sem_verificacao: 'O iPhone não confirmou o Face ID nem a senha. Tente de novo.',
    cancelado: 'Face ID cancelado. Toque de novo quando quiser.',
    falhou: 'Não foi possível usar o Face ID agora. Tente de novo.',
    nao_abre: 'O Face ID não abre as chaves deste iPhone (a chave de acesso foi apagada ou trocada). Desparear e parear de novo resolve.',
};

export function mensagemDoCofre(erro) {
    return MENSAGENS_DO_COFRE[erro?.codigo] ?? MENSAGENS_DO_COFRE.falhou;
}

export const suportaChaveDeAcesso = (janela = globalThis) => Boolean(janela.PublicKeyCredential && janela.navigator?.credentials);

function traduzir(erro) {
    if (erro instanceof ErroDoCofre) return erro;
    if (erro?.name === 'NotAllowedError' || erro?.name === 'AbortError') return new ErroDoCofre('cancelado', MENSAGENS_DO_COFRE.cancelado);
    if (erro?.name === 'NotSupportedError') return new ErroDoCofre('indisponivel', MENSAGENS_DO_COFRE.indisponivel);

    return new ErroDoCofre('falhou', MENSAGENS_DO_COFRE.falhou);
}

function bytesDoPrf(credencial) {
    const primeiro = credencial?.getClientExtensionResults?.()?.prf?.results?.first;
    if (!primeiro) return null;
    const bytes = new Uint8Array(primeiro instanceof ArrayBuffer ? primeiro : primeiro.buffer.slice(primeiro.byteOffset, primeiro.byteOffset + primeiro.byteLength));

    return bytes.length >= 32 ? bytes : null;
}

function verificouOUsuario(dadosDoAutenticador) {
    const bytes = new Uint8Array(dadosDoAutenticador ?? new ArrayBuffer(0));

    return bytes.length > 32 && (bytes[32] & VERIFICACAO_DO_USUARIO) !== 0;
}

/**
 * Cria a chave de acesso do Medaz neste iPhone (Face ID). Devolve o id da
 * credencial e, quando o iPhone já entrega na criação, os bytes do PRF.
 *
 * @returns {Promise<{credencial: string, prf: Uint8Array|null}>}
 */
export async function criarChaveDeAcesso({ credenciais = globalThis.navigator?.credentials, rpId, sal }) {
    if (!credenciais) throw new ErroDoCofre('indisponivel', MENSAGENS_DO_COFRE.indisponivel);
    let criada;
    try {
        criada = await credenciais.create({
            publicKey: {
                rp: { id: rpId, name: 'Medaz' },
                user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Medaz', displayName: 'Medaz neste iPhone' },
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
                attestation: 'none',
                timeout: 120000,
                extensions: { prf: { eval: { first: sal } } },
            },
        });
    } catch (erro) {
        throw traduzir(erro);
    }
    if (!criada) throw new ErroDoCofre('falhou', MENSAGENS_DO_COFRE.falhou);

    const extensoes = criada.getClientExtensionResults?.() ?? {};
    if (extensoes.prf?.enabled === false) throw new ErroDoCofre('sem_prf', MENSAGENS_DO_COFRE.sem_prf);
    const dados = criada.response?.getAuthenticatorData?.();
    if (dados && !verificouOUsuario(dados)) throw new ErroDoCofre('sem_verificacao', MENSAGENS_DO_COFRE.sem_verificacao);

    return { credencial: base64url(criada.rawId), prf: bytesDoPrf(criada) };
}

/**
 * Pede o Face ID e devolve os 32 bytes do PRF da chave de acesso do Medaz.
 *
 * @returns {Promise<Uint8Array>}
 */
export async function pedirFaceId({ credenciais = globalThis.navigator?.credentials, rpId, credencial, sal }) {
    if (!credenciais) throw new ErroDoCofre('indisponivel', MENSAGENS_DO_COFRE.indisponivel);
    let obtida;
    try {
        obtida = await credenciais.get({
            publicKey: {
                rpId,
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                allowCredentials: [{ type: 'public-key', id: deBase64url(credencial), transports: ['internal'] }],
                userVerification: 'required',
                timeout: 120000,
                extensions: { prf: { eval: { first: sal } } },
            },
        });
    } catch (erro) {
        throw traduzir(erro);
    }
    if (!obtida) throw new ErroDoCofre('falhou', MENSAGENS_DO_COFRE.falhou);
    if (!verificouOUsuario(obtida.response?.authenticatorData)) throw new ErroDoCofre('sem_verificacao', MENSAGENS_DO_COFRE.sem_verificacao);
    const prf = bytesDoPrf(obtida);
    if (!prf) throw new ErroDoCofre('sem_prf', MENSAGENS_DO_COFRE.sem_prf);

    return prf;
}

/** Chave AES-GCM do cofre (não exportável), derivada dos bytes do PRF. Apaga os bytes. */
export async function chaveDoCofre(prf) {
    const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
    prf.fill(0);

    return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: SAL_HKDF, info: texto.encode(ROTULO_HKDF) },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
    );
}

/** Cifra um valor (JSON) no cofre. O rótulo entra como AAD: um selado não serve no lugar de outro. */
export async function selar(chave, rotulo, valor) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cifrado = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: texto.encode(`medaz|cofre|${rotulo}`), tagLength: 128 },
        chave,
        texto.encode(JSON.stringify(valor)),
    );

    return { iv: base64url(iv), ct: base64url(cifrado) };
}

export async function abrir(chave, rotulo, selado) {
    if (!selado || typeof selado.iv !== 'string' || typeof selado.ct !== 'string') {
        throw new ErroDoCofre('nao_abre', MENSAGENS_DO_COFRE.nao_abre);
    }
    try {
        const claro = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: deBase64url(selado.iv), additionalData: texto.encode(`medaz|cofre|${rotulo}`), tagLength: 128 },
            chave,
            deBase64url(selado.ct),
        );

        return JSON.parse(leitor.decode(claro));
    } catch {
        throw new ErroDoCofre('nao_abre', MENSAGENS_DO_COFRE.nao_abre);
    }
}

/** Sal novo do PRF (não é segredo: fica junto do id da credencial). */
export const salNovo = () => crypto.getRandomValues(new Uint8Array(32));
