/*
 * Leitura do visor do glicosímetro (dígitos de 7 segmentos), no próprio aparelho.
 * Recebe o recorte do visor em tons de cinza e devolve o número lido. É uma ajuda:
 * o paciente SEMPRE confere e pode corrigir antes de enviar.
 *
 * Passos: limiar de Otsu (separa dígito de fundo; inverte se o visor for aceso),
 * projeção das colunas para achar cada caractere, descarte do que é pequeno
 * (ponto, "mg/dL", sujeira) e leitura dos 7 segmentos de cada dígito por regiões.
 */

// Segmentos: a (topo), b (alto direito), c (baixo direito), d (base), e (baixo esquerdo), f (alto esquerdo), g (meio).
const REGIOES = {
    a: [0.25, 0.75, 0.0, 0.16],
    b: [0.7, 1.0, 0.14, 0.44],
    c: [0.7, 1.0, 0.56, 0.86],
    d: [0.25, 0.75, 0.84, 1.0],
    e: [0.0, 0.3, 0.56, 0.86],
    f: [0.0, 0.3, 0.14, 0.44],
    g: [0.25, 0.75, 0.42, 0.58],
};

const DIGITOS = {
    abcdef: '0', bc: '1', abdeg: '2', abcdg: '3', bcfg: '4', acdfg: '5', acdefg: '6', cdefg: '6',
    abc: '7', abcf: '7', abcdefg: '8', abcdfg: '9', abcfg: '9',
};

/** RGBA (ImageData.data) → tons de cinza. */
export function paraCinza(rgba, largura, altura) {
    const cinza = new Uint8Array(largura * altura);
    for (let i = 0, p = 0; i < cinza.length; i++, p += 4) {
        cinza[i] = (rgba[p] * 299 + rgba[p + 1] * 587 + rgba[p + 2] * 114) / 1000;
    }

    return cinza;
}

export function limiarOtsu(cinza) {
    const histograma = new Array(256).fill(0);
    for (const v of cinza) histograma[v]++;
    const total = cinza.length;
    let somaTotal = 0;
    for (let i = 0; i < 256; i++) somaTotal += i * histograma[i];

    let somaFundo = 0;
    let pesoFundo = 0;
    let melhor = 0;
    let limiar = 127;
    for (let t = 0; t < 256; t++) {
        pesoFundo += histograma[t];
        if (pesoFundo === 0) continue;
        const pesoFrente = total - pesoFundo;
        if (pesoFrente === 0) break;
        somaFundo += t * histograma[t];
        const mediaFundo = somaFundo / pesoFundo;
        const mediaFrente = (somaTotal - somaFundo) / pesoFrente;
        const variancia = pesoFundo * pesoFrente * (mediaFundo - mediaFrente) ** 2;
        if (variancia > melhor) {
            melhor = variancia;
            limiar = t;
        }
    }

    return limiar;
}

/**
 * @param {{largura: number, altura: number, cinza: Uint8Array}} imagem
 * @returns {{texto: string, valor: number|null}}
 */
export function lerVisor({ largura, altura, cinza }) {
    const limiar = limiarOtsu(cinza);
    const escuro = new Uint8Array(largura * altura);
    let totalEscuro = 0;
    for (let i = 0; i < escuro.length; i++) {
        escuro[i] = cinza[i] <= limiar ? 1 : 0;
        totalEscuro += escuro[i];
    }
    if (totalEscuro > escuro.length / 2) {
        for (let i = 0; i < escuro.length; i++) escuro[i] = 1 - escuro[i]; // visor aceso: dígito claro
    }

    const pontoDe = (x, y) => escuro[y * largura + x];
    const minimoNaColuna = Math.max(1, Math.round(altura * 0.03));

    // Faixas de colunas com tinta = candidatos a caractere.
    const faixas = [];
    let inicio = -1;
    for (let x = 0; x <= largura; x++) {
        let soma = 0;
        if (x < largura) for (let y = 0; y < altura; y++) soma += pontoDe(x, y);
        if (x < largura && soma >= minimoNaColuna) {
            if (inicio < 0) inicio = x;
        } else if (inicio >= 0) {
            faixas.push([inicio, x - 1]);
            inicio = -1;
        }
    }

    const caixas = faixas.map(([x0, x1]) => {
        let y0 = -1;
        let y1 = -1;
        for (let y = 0; y < altura; y++) {
            let soma = 0;
            for (let x = x0; x <= x1; x++) soma += pontoDe(x, y);
            if (soma > 0) {
                if (y0 < 0) y0 = y;
                y1 = y;
            }
        }

        return { x0, x1, y0, y1, l: x1 - x0 + 1, a: y1 - y0 + 1 };
    }).filter((c) => c.y0 >= 0);

    const maisAlta = Math.max(0, ...caixas.map((c) => c.a));
    const digitos = caixas.filter((c) => c.a >= maisAlta * 0.6 && c.a >= altura * 0.25);

    const texto = digitos.map((c) => {
        if (c.l < c.a * 0.35) {
            return '1';
        }
        let segmentos = '';
        for (const [nome, [rx0, rx1, ry0, ry1]] of Object.entries(REGIOES)) {
            const xa = c.x0 + Math.floor(rx0 * c.l);
            const xb = c.x0 + Math.max(Math.floor(rx0 * c.l), Math.ceil(rx1 * c.l) - 1);
            const ya = c.y0 + Math.floor(ry0 * c.a);
            const yb = c.y0 + Math.max(Math.floor(ry0 * c.a), Math.ceil(ry1 * c.a) - 1);
            let tinta = 0;
            let area = 0;
            for (let y = ya; y <= yb; y++) {
                for (let x = xa; x <= xb; x++) {
                    tinta += pontoDe(x, y);
                    area++;
                }
            }
            if (area > 0 && tinta / area > 0.35) segmentos += nome;
        }

        return DIGITOS[segmentos] ?? '?';
    }).join('');

    const valor = /^\d{2,3}$/.test(texto) && Number(texto) >= 20 && Number(texto) <= 600 ? Number(texto) : null;

    return { texto, valor };
}
