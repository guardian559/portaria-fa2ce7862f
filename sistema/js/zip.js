// ler e gravar arquivos .zip
// textos (csv, json) são comprimidos; fotos já são webp/jpg, então só entram no zip

const tabelaCrc = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = tabelaCrc[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

const comprimirBlob = blob => new Response(blob.stream().pipeThrough(new CompressionStream("deflate-raw"))).blob();
const descomprimirBlob = blob => new Response(blob.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();

// arquivos: [{ nome, dados, comprimir }]  (dados = Blob ou texto)
async function criarZip(arquivos, progresso) {
  const partes = [], central = [];
  const agora = new Date();
  const hora = (agora.getHours() << 11) | (agora.getMinutes() << 5) | (agora.getSeconds() >> 1);
  const data = ((agora.getFullYear() - 1980) << 9) | ((agora.getMonth() + 1) << 5) | agora.getDate();
  let pos = 0;

  for (let i = 0; i < arquivos.length; i++) {
    const a = arquivos[i];
    const original = a.dados instanceof Blob ? a.dados : new Blob([a.dados]);
    const crc = crc32(new Uint8Array(await original.arrayBuffer()));
    const corpo = a.comprimir ? await comprimirBlob(original) : original;
    const metodo = a.comprimir ? 8 : 0;
    const nome = new TextEncoder().encode(a.nome);

    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 0x0800, true);
    h.setUint16(8, metodo, true);
    h.setUint16(10, hora, true);
    h.setUint16(12, data, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, corpo.size, true);
    h.setUint32(22, original.size, true);
    h.setUint16(26, nome.length, true);
    partes.push(h.buffer, nome, corpo);
    central.push({ nome, crc, metodo, comp: corpo.size, tam: original.size, pos });
    pos += 30 + nome.length + corpo.size;
    if (progresso && i % 200 === 0) progresso(i, arquivos.length);
  }

  const inicio = pos;
  for (const c of central) {
    const d = new DataView(new ArrayBuffer(46));
    d.setUint32(0, 0x02014b50, true);
    d.setUint16(4, 20, true);
    d.setUint16(6, 20, true);
    d.setUint16(8, 0x0800, true);
    d.setUint16(10, c.metodo, true);
    d.setUint16(12, hora, true);
    d.setUint16(14, data, true);
    d.setUint32(16, c.crc, true);
    d.setUint32(20, c.comp, true);
    d.setUint32(24, c.tam, true);
    d.setUint16(28, c.nome.length, true);
    d.setUint32(42, c.pos, true);
    partes.push(d.buffer, c.nome);
    pos += 46 + c.nome.length;
  }

  const fim = new DataView(new ArrayBuffer(22));
  fim.setUint32(0, 0x06054b50, true);
  fim.setUint16(8, central.length, true);
  fim.setUint16(10, central.length, true);
  fim.setUint32(12, pos - inicio, true);
  fim.setUint32(16, inicio, true);
  partes.push(fim.buffer);
  return new Blob(partes, { type: "application/zip" });
}

// devolve { nomeDoArquivo: Blob }
async function lerZip(arquivo) {
  const cauda = new DataView(await arquivo.slice(Math.max(0, arquivo.size - 65557)).arrayBuffer());
  let i = cauda.byteLength - 22;
  while (i >= 0 && cauda.getUint32(i, true) !== 0x06054b50) i--;
  if (i < 0) throw new Error("zip inválido");

  const qtd = cauda.getUint16(i + 10, true);
  const tamCentral = cauda.getUint32(i + 12, true);
  const posCentral = cauda.getUint32(i + 16, true);
  const central = new DataView(await arquivo.slice(posCentral, posCentral + tamCentral).arrayBuffer());

  const itens = {};
  let p = 0;
  for (let k = 0; k < qtd; k++) {
    const metodo = central.getUint16(p + 10, true);
    const comp = central.getUint32(p + 20, true);
    const nl = central.getUint16(p + 28, true);
    const el = central.getUint16(p + 30, true);
    const cl = central.getUint16(p + 32, true);
    const off = central.getUint32(p + 42, true);
    const nome = new TextDecoder().decode(new Uint8Array(central.buffer, p + 46, nl));
    const lh = new DataView(await arquivo.slice(off, off + 30).arrayBuffer());
    const ini = off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    const corpo = arquivo.slice(ini, ini + comp);
    itens[nome] = metodo === 8 ? await descomprimirBlob(corpo) : corpo;
    p += 46 + nl + el + cl;
  }
  return itens;
}
