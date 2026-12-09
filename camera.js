/*
 * Câmera traseira (getUserMedia), só para o QR do pareamento (jsQR, copiado para a
 * página). A foto do visor do glicosímetro saiu na etapa 14: a glicemia é digitada.
 * Nada sai do aparelho.
 */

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
