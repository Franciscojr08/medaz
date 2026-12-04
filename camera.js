/*
 * Câmera traseira (getUserMedia): QR do pareamento (jsQR, copiado para a página)
 * e foto do visor recortada pelo quadro de enquadramento. Nada sai do aparelho.
 */
import { lerVisor, paraCinza } from './leitor-visor.js';

export async function ligar(video) {
    const fluxo = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
    video.srcObject = fluxo;
    video.setAttribute('playsinline', '');
    await video.play();

    return fluxo;
}

export function desligar(video) {
    const fluxo = video.srcObject;
    if (fluxo) fluxo.getTracks().forEach((faixa) => faixa.stop());
    video.srcObject = null;
}

/** Procura um QR em cada quadro até achar (ou até `parar()` ser chamado). */
export function procurarQr(video, aoLer) {
    const tela = document.createElement('canvas');
    const contexto = tela.getContext('2d', { willReadFrequently: true });
    let ativo = true;

    const quadro = () => {
        if (!ativo) return;
        if (video.readyState >= 2 && video.videoWidth) {
            const escala = Math.min(1, 800 / video.videoWidth);
            tela.width = Math.round(video.videoWidth * escala);
            tela.height = Math.round(video.videoHeight * escala);
            contexto.drawImage(video, 0, 0, tela.width, tela.height);
            const imagem = contexto.getImageData(0, 0, tela.width, tela.height);
            const achado = window.jsQR(imagem.data, imagem.width, imagem.height, { inversionAttempts: 'dontInvert' });
            if (achado?.data) {
                ativo = false;
                aoLer(achado.data);

                return;
            }
        }
        requestAnimationFrame(quadro);
    };
    requestAnimationFrame(quadro);

    return () => { ativo = false; };
}

/**
 * Tira a foto, recorta o quadro do visor (proporções do vídeo) e lê.
 * @returns {Promise<{valor: number|null, texto: string, foto: Blob}>}
 */
export async function fotografarVisor(video, quadro) {
    const tela = document.createElement('canvas');
    const largura = video.videoWidth;
    const altura = video.videoHeight;
    const x = Math.round(quadro.x * largura);
    const y = Math.round(quadro.y * altura);
    const l = Math.round(quadro.largura * largura);
    const a = Math.round(quadro.altura * altura);

    const escala = Math.min(1, 360 / l);
    tela.width = Math.round(l * escala);
    tela.height = Math.round(a * escala);
    const contexto = tela.getContext('2d', { willReadFrequently: true });
    contexto.drawImage(video, x, y, l, a, 0, 0, tela.width, tela.height);
    const imagem = contexto.getImageData(0, 0, tela.width, tela.height);
    const leitura = lerVisor({ largura: tela.width, altura: tela.height, cinza: paraCinza(imagem.data, tela.width, tela.height) });
    const foto = await new Promise((resolver) => tela.toBlob(resolver, 'image/jpeg', 0.8));

    return { ...leitura, foto };
}
