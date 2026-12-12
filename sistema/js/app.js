// Livro de Protocolo de Encomendas - portaria
// os dados ficam no navegador (IndexedDB): registros, fotos e meta

const $ = id => document.getElementById(id);
const pad = n => String(n).padStart(2, "0");
const DIA = 86400000;
const NOME = { in: "Recebimento", out: "Retirada" };

const BASE = 10000000;                      // cada aparelho tem a sua faixa de números de protocolo
const protocolo = n => (n >= BASE ? String.fromCharCode(64 + Math.floor(n / BASE)) + "-" : "") + String(n % BASE).padStart(6, "0");
const CELULAR = !!(CONFIG.aparelho === "celular");
const dmy = ts => { const d = new Date(ts); return pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + "/" + d.getFullYear(); };
const hm = ts => { const d = new Date(ts); return pad(d.getHours()) + ":" + pad(d.getMinutes()); };
const dataHora = ts => dmy(ts) + " " + hm(ts);
const diaISO = ts => { const d = new Date(ts); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };
const paraInput = ts => diaISO(ts) + "T" + hm(ts);

function el(tag, classe, texto) {
  const e = document.createElement(tag);
  if (classe) e.className = classe;
  if (texto != null) e.textContent = texto;
  return e;
}
function msg(id, texto, erro) {
  const e = $(id);
  e.textContent = texto;
  e.className = "toast" + (erro ? " err" : "");
}

let db, registros = [], aba = "in", modo = "in";
const rascunho = { in: [], out: [] };            // fotos tiradas que ainda não viraram registro
const urls = new Map();
const meta = { saldo: 0, maxN: 0, ultimoBackup: 0, exportados: [], pessoas: { in: {}, out: {} }, dev: null, cursor: "", tombas: [] };
let mudou = true;                           // há alterações locais para enviar aos outros aparelhos
const tocou = () => { mudou = true; setTimeout(() => sincronizar(), 300); };

// ---------- banco de dados ----------
const pedido = r => new Promise((ok, erro) => { r.onsuccess = () => ok(r.result); r.onerror = () => erro(r.error); });
const fim = t => new Promise((ok, erro) => { t.oncomplete = () => ok(); t.onerror = t.onabort = () => erro(t.error); });

function abrirBanco() {
  return new Promise((ok, erro) => {
    const r = indexedDB.open("encomendas-portaria", 2);
    r.onupgradeneeded = e => {
      const d = r.result;
      if (e.oldVersion < 1) {
        d.createObjectStore("records", { keyPath: "n", autoIncrement: true });
        const f = d.createObjectStore("photos", { keyPath: "id", autoIncrement: true });
        f.createIndex("rid", "rid");
        f.createIndex("ts", "ts");
      }
      if (e.oldVersion < 2) d.createObjectStore("meta", { keyPath: "k" });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => erro(r.error);
  });
}

// próximo número livre na faixa deste aparelho (escolhido à mão para não se misturar com os dos outros aparelhos)
async function proximaChave(store, guardado) {
  const de = (meta.dev || 0) * BASE;
  const c = await pedido(store.openCursor(IDBKeyRange.bound(de, de + BASE - 1), "prev"));
  return Math.max(c ? c.key : de, de + (meta[guardado] || 0)) + 1;
}
const novaFoto = async (fotos, dados) => { const id = await proximaChave(fotos, "maxF"); await pedido(fotos.add({ ...dados, id })); return id; };

async function lerRegistros() {
  const lista = await pedido(db.transaction("records").objectStore("records").getAll());
  return lista.sort((a, b) => b.ts - a.ts || b.n - a.n);
}
async function lerMeta() {
  const lista = await pedido(db.transaction("meta").objectStore("meta").getAll());
  lista.forEach(x => { meta[x.k] = x.v; });
}
async function gravarMeta() {
  const t = db.transaction("meta", "readwrite");
  for (const k in meta) t.objectStore("meta").put({ k, v: meta[k] });
  await fim(t);
}

async function salvarRegistro(reg, idsFotos) {
  const t = db.transaction(["records", "photos"], "readwrite");
  const fotos = t.objectStore("photos");
  reg.fotos = idsFotos;
  reg.mod = Date.now();
  const n = await proximaChave(t.objectStore("records"), "maxN");
  reg.n = n;
  await pedido(t.objectStore("records").add(reg));
  for (const id of idsFotos) {
    const f = await pedido(fotos.get(id));
    if (f) { f.rid = n; fotos.put(f); }
  }
  await fim(t);
  tocou();
  return n;
}
async function anularRegistro(n) {
  const t = db.transaction("records", "readwrite");
  const reg = await pedido(t.objectStore("records").get(n));
  if (reg) { reg.anulado = true; reg.mod = Date.now(); t.objectStore("records").put(reg); }
  await fim(t);
  tocou();
}
async function apagarRegistro(n) {
  const t = db.transaction(["records", "photos"], "readwrite");
  const reg = await pedido(t.objectStore("records").get(n));
  if (reg) (reg.fotos || []).concat(reg.assinatura || []).forEach(id => t.objectStore("photos").delete(id));
  t.objectStore("records").delete(n);
  await fim(t);
  meta.tombas.push(n);
  await gravarMeta();
  tocou();
}
async function addFoto(tipo, blob) {
  return novaFoto(db.transaction("photos", "readwrite").objectStore("photos"), { mode: tipo, ts: Date.now(), rid: 0, blob });
}
async function delFoto(id) {
  const t = db.transaction("photos", "readwrite");
  t.objectStore("photos").delete(id);
  await fim(t);
}
async function urlDaFoto(id) {
  if (urls.has(id)) return urls.get(id);
  const f = await pedido(db.transaction("photos").objectStore("photos").get(id)) || await baixarFotoNuvem(id);
  if (!f) return null;
  const u = URL.createObjectURL(f.blob);
  urls.set(id, u);
  return u;
}

// ---------- senha para apagar ----------
const paraHex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const deHex = h => Uint8Array.from(h.match(/../g).map(x => parseInt(x, 16)));

async function hashSenha(texto) {
  const chave = await crypto.subtle.importKey("raw", new TextEncoder().encode(texto), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: deHex(CONFIG.senha.sal), iterations: CONFIG.senha.voltas }, chave, 256);
  return paraHex(bits);
}

let falhas = 0;
function pedirSenha(texto) {
  return new Promise(ok => {
    const modal = $("senha-modal");
    $("senha-txt").textContent = texto;
    $("senha-in").value = "";
    $("senha-erro").textContent = "";
    modal.hidden = false;
    $("senha-in").focus();

    const fechar = resultado => { modal.hidden = true; $("senha-form").onsubmit = null; $("senha-cancel").onclick = null; ok(resultado); };
    $("senha-cancel").onclick = () => fechar(false);
    $("senha-form").onsubmit = async e => {
      e.preventDefault();
      const ate = Number(localStorage.getItem("enc_trava") || 0);
      if (Date.now() < ate) { $("senha-erro").textContent = "Muitas tentativas. Aguarde " + Math.ceil((ate - Date.now()) / 1000) + " s."; return; }
      try {
        if (await hashSenha($("senha-in").value) === CONFIG.senha.hash) { falhas = 0; fechar(true); return; }
      } catch (erro) {
        $("senha-erro").textContent = "Este navegador não permite conferir a senha. Use o Chrome ou o Edge.";
        return;
      }
      falhas++;
      if (falhas >= 3) { falhas = 0; localStorage.setItem("enc_trava", Date.now() + 60000); }
      $("senha-erro").textContent = "Senha incorreta.";
      $("senha-in").select();
    };
  });
}

async function apagarComSenha(r) {
  const ok = await pedirSenha("Apagar definitivamente o protocolo Nº " + protocolo(r.n) + " (" + r.nome + ", " + r.qtd + " volume(s)) e as suas fotos? Esta ação não pode ser desfeita.");
  if (!ok) return;
  await apagarRegistro(r.n);
  registros = await lerRegistros();
  resumo();
  tabela();
  msg("to-log", "Protocolo Nº " + protocolo(r.n) + " apagado.");
}

// ---------- pessoas já cadastradas (preenchimento automático) ----------
const CAMPOS = {
  in: [["nome", "i-nome"], ["doc", "i-doc"], ["tel", "i-tel"], ["transp", "i-transp"], ["unidade", "i-un"]],
  out: [["nome", "o-nome"], ["doc", "o-doc"], ["unidade", "o-un"]]
};
const chavePessoa = nome => semAcento(nome).trim();

function lembrarPessoa(r) {
  const p = {};
  CAMPOS[r.tipo].forEach(([k]) => { p[k] = r[k] || ""; });
  meta.pessoas[r.tipo][chavePessoa(r.nome)] = p;
}
function montarLista(tipo) {
  const lista = $("pes-" + tipo);
  lista.replaceChildren();
  Object.values(meta.pessoas[tipo]).sort((a, b) => a.nome.localeCompare(b.nome)).forEach(p => {
    const o = el("option");
    o.value = p.nome;
    lista.appendChild(o);
  });
}
function preencherPessoa(tipo) {
  const campoNome = $(CAMPOS[tipo][0][1]);
  const digitado = chavePessoa(campoNome.value);
  if (!digitado) return;
  let p = meta.pessoas[tipo][digitado];
  if (!p) {                                       // nome incompleto: vale se só uma pessoa combina
    const achadas = Object.keys(meta.pessoas[tipo]).filter(k => k.includes(digitado));
    if (achadas.length !== 1) return;
    p = meta.pessoas[tipo][achadas[0]];
    campoNome.value = p.nome;
  }
  CAMPOS[tipo].slice(1).forEach(([k, id]) => { $(id).value = p[k] || ""; });
}
function recarregarPessoas() {
  for (const r of registros.slice().reverse()) lembrarPessoa(r);     // do mais antigo para o mais novo
  montarLista("in");
  montarLista("out");
}
// sugestão em cinza claro dentro do campo do nome; Tab completa e preenche os outros dados
function sugestaoPara(tipo, texto) {
  const t = chavePessoa(texto);
  if (!t) return null;
  const achadas = Object.values(meta.pessoas[tipo]).filter(p => chavePessoa(p.nome).startsWith(t) && chavePessoa(p.nome) !== t);
  return achadas.sort((x, y) => x.nome.localeCompare(y.nome))[0] || null;
}
function ligarSugestao(tipo) {
  const campo = $(CAMPOS[tipo][0][1]);
  const caixa = el("div", "sug-caixa");
  campo.parentNode.insertBefore(caixa, campo);
  caixa.appendChild(campo);
  const fantasma = el("div", "sug-fantasma");
  const dica = el("small", "sug-dica", "Dica: aperte Tab para completar e preencher os dados");
  dica.hidden = true;
  caixa.append(fantasma);
  caixa.after(dica);
  let atual = null;

  function atualizar() {
    atual = campo.selectionStart === campo.value.length ? sugestaoPara(tipo, campo.value) : null;
    const st = getComputedStyle(campo);
    fantasma.style.font = st.font;
    fantasma.style.padding = st.paddingTop + " " + st.paddingRight + " " + st.paddingBottom + " " + st.paddingLeft;
    fantasma.style.borderWidth = st.borderTopWidth;
    fantasma.replaceChildren();
    if (atual) {
      fantasma.append(el("span", "sug-igual", campo.value), el("span", "sug-resto", atual.nome.slice(campo.value.length)));
    }
    dica.hidden = !atual;
  }
  campo.addEventListener("input", atualizar);
  campo.addEventListener("click", atualizar);
  campo.addEventListener("blur", () => { atual = null; fantasma.replaceChildren(); dica.hidden = true; });
  campo.addEventListener("keydown", e => {
    if (e.key === "Tab" && !e.shiftKey && atual) {
      campo.value = atual.nome;
      preencherPessoa(tipo);
      atual = null;
    }
  });
}
ligarSugestao("in");
ligarSugestao("out");

$("i-nome").addEventListener("change", () => preencherPessoa("in"));
$("o-nome").addEventListener("change", () => preencherPessoa("out"));

// ---------- editar registro ----------
const ROTULOS = { nome: "Nome", doc: "Documento", tel: "Telefone", transp: "Transportadora", unidade: "Unidade" };

function editarRegistro(r) {
  const caixa = $("ed-campos");
  caixa.replaceChildren();
  $("ed-titulo").textContent = "Editar " + NOME[r.tipo].toLowerCase() + " · Nº " + protocolo(r.n);
  $("ed-erro").textContent = "";
  const campos = CAMPOS[r.tipo].map(([k]) => k).concat("ts");
  for (const k of campos) {
    const rotulo = el("label", null, k === "ts" ? "Data e hora" : ROTULOS[k]);
    const campo = el("input");
    campo.id = "ed-" + k;
    if (k === "ts") { campo.type = "datetime-local"; campo.value = paraInput(r.ts); }
    else { campo.value = r[k] || ""; campo.required = k === "nome"; }
    caixa.append(rotulo, campo);
  }
  // fotos: as que já existem (podem ser removidas) e as novas (ainda não salvas)
  let atuais = (r.fotos || []).slice();
  const removidas = [], novas = [];
  const secao = el("div", "ed-fotos");
  const grade = el("div", "ed-grade");
  const barra = el("div", "ed-barra");
  const bFoto = el("button", "btn", "Adicionar foto (arquivo)");
  const bCam = el("button", "btn", "Fotografar com a câmera");
  const arq = el("input");
  arq.type = "file";
  arq.accept = "image/*";
  arq.multiple = true;
  arq.hidden = true;
  bFoto.type = bCam.type = "button";
  barra.append(bFoto, bCam, arq);
  secao.append(el("label", null, "Fotos (" + 0 + ")"), grade, barra);
  caixa.appendChild(secao);

  function miniatura(url, remover) {
    const item = el("div", "th");
    const img = el("img");
    img.src = url;
    const x = el("button", "x", "×");
    x.type = "button";
    x.title = "Remover esta foto";
    x.onclick = remover;
    item.append(img, x);
    return item;
  }
  async function desenhar() {
    grade.replaceChildren();
    for (const id of atuais) {
      const u = await urlDaFoto(id);
      grade.appendChild(miniatura(u || "", () => { atuais = atuais.filter(i => i !== id); removidas.push(id); desenhar(); }));
    }
    for (const n of novas) grade.appendChild(miniatura(n.url, () => { novas.splice(novas.indexOf(n), 1); URL.revokeObjectURL(n.url); desenhar(); }));
    secao.firstChild.textContent = "Fotos (" + (atuais.length + novas.length) + ")";
  }
  async function juntar(blob) { novas.push({ blob, url: URL.createObjectURL(blob) }); await desenhar(); }
  bFoto.onclick = () => arq.click();
  arq.onchange = async () => {
    for (const f of arq.files) { try { await juntar(await fotoDeArquivo(f)); } catch (e) { $("ed-erro").textContent = "Não consegui ler uma das fotos."; } }
    arq.value = "";
  };
  bCam.onclick = async () => {
    if (!aoVivo || !video.videoWidth) { $("ed-erro").textContent = "Câmera ao vivo indisponível. Use a opção de arquivo."; return; }
    bip();
    await juntar(await fotoDe(video, video.videoWidth, video.videoHeight));
  };
  desenhar();

  $("ed-modal").hidden = false;
  $("ed-nome").focus();

  const fechar = () => { $("ed-modal").hidden = true; $("ed-form").onsubmit = null; novas.forEach(n => URL.revokeObjectURL(n.url)); };
  $("ed-cancel").onclick = fechar;
  $("ed-form").onsubmit = async e => {
    e.preventDefault();
    const novo = new Date($("ed-ts").value).getTime();
    if (isNaN(novo) || novo > Date.now() + 60000) { $("ed-erro").textContent = "Informe uma data e hora válidas."; return; }
    if (atuais.length + novas.length === 0) { $("ed-erro").textContent = "O registro precisa ter ao menos 1 foto."; return; }
    const t = db.transaction(["records", "photos"], "readwrite");
    const fotos = t.objectStore("photos");
    const reg = await pedido(t.objectStore("records").get(r.n));
    campos.forEach(k => { if (k !== "ts") reg[k] = $("ed-" + k).value.trim(); });
    reg.ts = novo;
    reg.editado = true;
    removidas.forEach(id => fotos.delete(id));
    const ids = atuais.slice();
    for (const n of novas) ids.push(await novaFoto(fotos, { mode: reg.tipo, ts: novo, rid: r.n, blob: n.blob }));
    reg.fotos = ids;
    reg.qtd = ids.length;                       // cada foto conta como um volume
    delete reg._busca;
    reg.mod = Date.now();
    t.objectStore("records").put(reg);
    await fim(t);
    tocou();
    novas.forEach(n => URL.revokeObjectURL(n.url));
    removidas.forEach(id => { urls.delete(id); });
    lembrarPessoa(reg);
    montarLista(reg.tipo);
    await gravarMeta();
    registros = await lerRegistros();
    fechar();
    resumo();
    tabela();
    msg("to-log", "Protocolo Nº " + protocolo(r.n) + " atualizado.");
  };
}

// ---------- envio do comprovante por e-mail (função do Supabase) ----------
const envioLigado = () => nuvem() && CONFIG.envio && CONFIG.envio.chave;       // aviso no celular
const emailLigado = () => envioLigado() && CONFIG.envio.email;                  // envio do comprovante por e-mail (desligado)
const paraBase64 = blob => new Promise((ok, erro) => {
  const l = new FileReader();
  l.onload = () => ok(String(l.result).split(",")[1]);
  l.onerror = erro;
  l.readAsDataURL(blob);
});
async function marcarEnvio(n, estado) {
  const t = db.transaction("records", "readwrite");
  const reg = await pedido(t.objectStore("records").get(n));
  if (reg) { reg.envio = estado; t.objectStore("records").put(reg); }
  await fim(t);
}

async function enviarComprovante(reg) {
  if (!emailLigado()) return false;
  try {
    const anexos = [];
    const lista = [[reg.assinatura, "assinatura"]].concat((reg.fotos || []).map((id, i) => [id, "foto-" + (i + 1)]));
    for (const [id, nome] of lista) {
      const f = await pedido(db.transaction("photos").objectStore("photos").get(id));
      if (!f) continue;
      const ext = f.blob.type === "image/png" ? ".png" : f.blob.type === "image/webp" ? ".webp" : ".jpg";
      anexos.push({ nome: protocolo(reg.n) + "-" + nome + ext, tipo: f.blob.type, dados: await paraBase64(f.blob) });
    }
    const resp = await fetch(CONFIG.supabase.url + "/functions/v1/" + (CONFIG.envio.funcao || "enviar-comprovante"), {
      method: "POST",
      headers: { ...(await cabNuvem()), "x-portaria-chave": CONFIG.envio.chave },
      body: JSON.stringify({ assunto: NOME[reg.tipo] + " Nº " + protocolo(reg.n) + " · " + reg.nome + " · " + reg.unidade + " · " + dmy(reg.ts), texto: textoComprovante(reg), anexos })
    });
    if (!resp.ok) throw new Error(resp.status);
    await marcarEnvio(reg.n, "enviado");
    return true;
  } catch (e) {
    await marcarEnvio(reg.n, "pendente");
    return false;
  }
}

let enviando = false;
async function enviarPendentes() {
  if (enviando || !emailLigado() || !db) return;
  enviando = true;
  const recentes = Date.now() - 7 * DIA;
  for (const r of registros.slice().reverse()) {
    if (r.assinatura && r.envio !== "enviado" && r.ts > recentes) await enviarComprovante(r);
  }
  enviando = false;
  registros = await lerRegistros();
  tabela();
}
window.addEventListener("online", enviarPendentes);
setInterval(enviarPendentes, 60000);

// ---------- aviso (push) no celular da portaria ----------
async function avisarCelular(r) {
  if (!envioLigado()) return;
  try {
    const lista = await (await fetch(CONFIG.supabase.url + "/rest/v1/inscricoes_push?select=id,assinatura", { headers: await cabNuvem() })).json();
    if (!lista.length) return;
    const resp = await fetch(CONFIG.supabase.url + "/functions/v1/" + (CONFIG.envio.funcao || "enviar-comprovante"), {
      method: "POST",
      headers: { ...(await cabNuvem()), "x-portaria-chave": CONFIG.envio.chave },
      body: JSON.stringify({ acao: "push", inscricoes: lista, titulo: (r.tipo === "in" ? "Recebimento" : "Retirada") + " para assinar", texto: r.nome + (r.unidade ? " · " + r.unidade : "") + " · " + r.qtd + (r.qtd === 1 ? " pacote" : " pacotes") })
    });
    const res = await resp.json();
    for (const id of res.vencidas || []) {                    // celulares que não existem mais
      fetch(CONFIG.supabase.url + "/rest/v1/inscricoes_push?id=eq." + encodeURIComponent(id), { method: "DELETE", headers: await cabNuvem() }).catch(() => {});
    }
  } catch (e) {}                                              // se o aviso falhar, o celular ainda pega a retirada pela página aberta
}

// ---------- sincronização entre aparelhos (Supabase) ----------
// cada aparelho guarda tudo no próprio navegador e troca as mudanças pela nuvem
async function rest(caminho, opcoes) {
  const r = await fetch(CONFIG.supabase.url + "/rest/v1/" + caminho, { ...opcoes, headers: { ...(await cabNuvem()), ...((opcoes || {}).headers || {}) } });
  if (!r.ok) throw new Error(String(r.status));
  const texto = await r.text();
  return texto ? JSON.parse(texto) : null;
}
const gravarLinhas = (tabela, linhas) => rest(tabela, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(linhas) });
const paraDataURL = blob => new Promise((ok, erro) => { const l = new FileReader(); l.onload = () => ok(l.result); l.onerror = erro; l.readAsDataURL(blob); });
const idsDasFotos = r => (r.fotos || []).concat(r.assinatura || []);

// cada aparelho recebe um número (0 = o que já tinha registros); os protocolos dele usam a faixa desse número
async function garantirAparelho() {
  if (meta.dev != null) return;
  const todos = await lerRegistros();
  const legado = todos.some(r => r.n < BASE);
  for (let tentativa = 0; tentativa < 5; tentativa++) {
    const usados = new Set((await rest("aparelhos?select=dev")).map(x => x.dev));
    let dev = legado && !usados.has(0) ? 0 : 1;
    while (usados.has(dev)) dev++;
    try { await rest("aparelhos", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ dev }) }); }
    catch (e) { if (e.message === "409") continue; throw e; }
    if (dev > 0) await mudarFaixa(dev);
    meta.dev = dev;
    await gravarMeta();
    return;
  }
}
async function mudarFaixa(dev) {
  const t = db.transaction(["records", "photos"], "readwrite");
  const rs = t.objectStore("records"), fs = t.objectStore("photos");
  const novo = id => id < BASE ? id + dev * BASE : id;
  const fotos = await pedido(fs.getAll());
  for (const f of fotos) {                         // fotos e registros que já existiam passam para a faixa deste aparelho
    if (f.id >= BASE) continue;
    fs.delete(f.id);
    fs.put({ ...f, id: novo(f.id), rid: f.rid ? novo(f.rid) : 0 });
  }
  for (const r of await pedido(rs.getAll())) {
    if (r.n >= BASE) continue;
    rs.delete(r.n);
    rs.put({ ...r, n: novo(r.n), fotos: (r.fotos || []).map(novo), assinatura: r.assinatura ? novo(r.assinatura) : r.assinatura, sinc: undefined });
  }
  await fim(t);
  urls.clear();
  for (const m of ["in", "out"]) {
    const l = rascunho[m];
    for (const f of l) f.id = novo(f.id);
  }
}

async function baixarFotoNuvem(id) {
  if (!nuvem() || !sessao()) return null;
  try {
    const l = await rest("fotos_nuvem?id=eq." + id + "&select=id,rid,modo,ts,dados");
    if (!l.length) return null;
    const blob = await (await fetch(l[0].dados)).blob();
    const f = { id: l[0].id, rid: l[0].rid, mode: l[0].modo, ts: l[0].ts, blob, up: 1 };
    await pedido(db.transaction("photos", "readwrite").objectStore("photos").put(f));
    return f;
  } catch (e) { return null; }
}

async function empurrar() {
  const tombas = meta.tombas.slice();
  if (tombas.length) {
    await gravarLinhas("registros_nuvem", tombas.map(n => ({ n, mod: Date.now(), apagado: true, dados: null })));
    meta.tombas = meta.tombas.filter(n => !tombas.includes(n));
    await gravarMeta();
  }
  if (!mudou) return;
  mudou = false;
  try {
    const recentes = Date.now() - (CONFIG.nuvemFotosDias || 15) * DIA;
    const pendentes = (await lerRegistros()).filter(r => r.sinc === undefined || (r.mod || 0) > r.sinc);
    for (let i = 0; i < pendentes.length; i += 40) {
      const lote = pendentes.slice(i, i + 40);
      for (const r of lote) {
        for (const id of idsDasFotos(r)) {
          const f = await pedido(db.transaction("photos").objectStore("photos").get(id));
          if (!f || f.up || f.ts < recentes) continue;
          await gravarLinhas("fotos_nuvem", [{ id: f.id, rid: r.n, modo: f.mode, ts: f.ts, dados: await paraDataURL(f.blob) }]);
          f.up = 1;
          await pedido(db.transaction("photos", "readwrite").objectStore("photos").put(f));
        }
      }
      await gravarLinhas("registros_nuvem", lote.map(r => {
        const { _busca, sinc, ...dados } = r;
        return { n: r.n, mod: r.mod || r.ts, apagado: false, dados };
      }));
      const t = db.transaction("records", "readwrite");
      for (const r of lote) {
        const atual = await pedido(t.objectStore("records").get(r.n));
        if (atual && (atual.mod || 0) === (r.mod || 0)) { atual.sinc = r.mod || r.ts; if (!atual.mod) atual.mod = r.ts; t.objectStore("records").put(atual); }
        else if (atual) mudou = true;                   // mudou durante o envio: manda de novo
      }
      await fim(t);
    }
  } catch (e) { mudou = true; throw e; }
}

async function puxar() {
  // volta 10 s no tempo para não perder gravações que chegaram fora de ordem; "vistos" evita tratar de novo o que já foi tratado
  let desde = meta.cursor ? new Date(Date.parse(meta.cursor) - 10000).toISOString() : "1970-01-01T00:00:00+00:00", mudouAlgo = false;
  const inicial = !meta.cursor;
  const vistos = meta.vistos || {}, novosVistos = {}, quando = {};
  let topo = meta.cursor || "";
  for (let volta = 0; volta < 100; volta++) {
    const lote = await rest("registros_nuvem?select=n,mod,apagado,dados,atualizado&atualizado=gte." + encodeURIComponent(desde) + "&order=atualizado.asc&limit=300");
    const faltam = [];
    for (const linha of lote) {
      if (linha.atualizado > topo) topo = linha.atualizado;
      novosVistos[linha.n] = linha.mod;
      quando[linha.n] = linha.atualizado;
      if (vistos[linha.n] >= linha.mod) continue;
      const t = db.transaction(["records", "photos"], "readwrite");
      const rs = t.objectStore("records"), fs = t.objectStore("photos");
      const local = await pedido(rs.get(linha.n));
      if (linha.apagado) {
        if (local) { idsDasFotos(local).forEach(id => fs.delete(id)); rs.delete(linha.n); mudouAlgo = true; }
      } else if (!local || (local.mod || 0) < linha.mod) {
        const r = { ...linha.dados, n: linha.n, mod: linha.mod, sinc: linha.mod };
        if (local) {                                        // fotos que saíram do registro
          const novas = new Set(idsDasFotos(r));
          idsDasFotos(local).filter(id => !novas.has(id)).forEach(id => { fs.delete(id); urls.delete(id); });
        }
        rs.put(r);
        mudouAlgo = true;
        lembrarPessoa(r);
        if (!inicial) for (const id of idsDasFotos(r)) if (!(await pedido(fs.getKey(id)))) faltam.push(id);
      }
      await fim(t);
    }
    if (lote.length) desde = lote[lote.length - 1].atualizado;
    meta.cursor = topo;
    for (const id of faltam) await baixarFotoNuvem(id);       // fotos dos registros novos já vêm para este aparelho
    if (lote.length < 300) break;
  }
  const corte = topo ? Date.parse(topo) - 10000 : 0;
  meta.vistos = {};                                           // só os recentes: o resto já ficou para trás do cursor
  for (const n in novosVistos) if (Date.parse(quando[n]) >= corte) meta.vistos[n] = novosVistos[n];
  if (mudouAlgo) {
    montarLista("in"); montarLista("out");
    registros = await lerRegistros();
    resumo();
    tabela();
  }
  await gravarMeta();
}

async function limparNuvem() {                              // a nuvem só serve para trocar dados: fotos 15 dias, registros 90 dias
  if (meta.limpezaNuvem && Date.now() - meta.limpezaNuvem < DIA) return;
  const antes = dias => encodeURIComponent(new Date(Date.now() - dias * DIA).toISOString());
  await rest("fotos_nuvem?atualizado=lt." + antes(CONFIG.nuvemFotosDias || 15), { method: "DELETE" });
  await rest("registros_nuvem?atualizado=lt." + antes(CONFIG.diasHistorico + 5), { method: "DELETE" });
  meta.limpezaNuvem = Date.now();
  await gravarMeta();
}

async function podarCelular() {                              // o celular guarda só o período recente; o arquivo fica no notebook
  if (meta.podaCel && Date.now() - meta.podaCel < DIA) return;
  const limite = Date.now() - (CONFIG.diasHistorico + 10) * DIA;
  const t = db.transaction(["records", "photos"], "readwrite");
  for (const r of await pedido(t.objectStore("records").getAll())) {
    if (r.ts >= limite || r.sinc === undefined) continue;
    idsDasFotos(r).forEach(id => t.objectStore("photos").delete(id));
    t.objectStore("records").delete(r.n);
  }
  await fim(t);
  meta.podaCel = Date.now();
  await gravarMeta();
}

let sincRodando = false;
async function sincronizar() {
  if (!db || !nuvem() || !sessao()) return;
  if (!navigator.onLine) { $("sinc").textContent = "Sem conexão: salvando só neste aparelho"; $("sinc").className = "off"; return; }
  if (sincRodando) return;
  sincRodando = true;
  if (!meta.cursor) { $("sinc").textContent = "Sincronizando pela primeira vez, aguarde…"; $("sinc").className = ""; }
  try {
    const semNumero = meta.dev == null;
    await garantirAparelho();
    if (semNumero) { registros = await lerRegistros(); resumo(); tabela(); }
    await empurrar();
    await puxar();
    limparNuvem().catch(() => {});
    if (CELULAR) podarCelular().catch(() => {});
    $("sinc").textContent = "Sincronizado às " + hm(Date.now());
    $("sinc").className = "";
  } catch (e) {
    $("sinc").textContent = e.message === "404" || e.message === "401" || e.message === "403" ? "Sincronização indisponível (" + e.message + ")" : "Sem conexão: salvando só neste aparelho";
    $("sinc").className = "off";
  }
  sincRodando = false;
}
window.addEventListener("online", () => sincronizar());
document.addEventListener("visibilitychange", () => { if (!document.hidden) sincronizar(); });
setInterval(() => { if (!document.hidden) sincronizar(); }, 8000);

// ---------- assinatura pelo celular (Supabase) ----------
const nuvem = () => CONFIG.supabase && CONFIG.supabase.url;
// login da portaria (Supabase Auth): a senha é digitada uma vez em cada aparelho
const SESSAO = "enc_sessao";
const sessao = () => { try { return JSON.parse(localStorage.getItem(SESSAO)); } catch (e) { return null; } };

async function pegarToken(tipo, dados) {
  const r = await fetch(CONFIG.supabase.url + "/auth/v1/token?grant_type=" + tipo, {
    method: "POST", headers: { apikey: CONFIG.supabase.chave, "Content-Type": "application/json" }, body: JSON.stringify(dados)
  });
  if (!r.ok) throw new Error(String(r.status));
  const d = await r.json();
  localStorage.setItem(SESSAO, JSON.stringify({ token: d.access_token, renova: d.refresh_token, ate: Date.now() + d.expires_in * 1000 }));
}
async function cabNuvem() {
  let s = sessao();
  if (!s) throw new Error("sem login");
  if (Date.now() > s.ate - 60000) {
    try { await pegarToken("refresh_token", { refresh_token: s.renova }); }
    catch (e) { if (e.message === "400" || e.message === "401") localStorage.removeItem(SESSAO); throw e; }
    s = sessao();
  }
  return { apikey: CONFIG.supabase.chave, Authorization: "Bearer " + s.token, "Content-Type": "application/json" };
}

let loginAberto = null;
function garantirLogin() {
  if (sessao()) return Promise.resolve(true);
  if (loginAberto) return loginAberto;
  loginAberto = new Promise(ok => {
    const modal = $("login-modal");
    $("login-in").value = "";
    $("login-erro").textContent = "";
    modal.hidden = false;
    $("login-in").focus();
    const fechar = r => { modal.hidden = true; $("login-form").onsubmit = null; $("login-cancel").onclick = null; loginAberto = null; ok(r); };
    $("login-cancel").onclick = () => fechar(false);
    $("login-form").onsubmit = async e => {
      e.preventDefault();
      $("login-erro").textContent = "Entrando…";
      try {
        await pegarToken("password", { email: CONFIG.supabase.login, password: $("login-in").value });
        fechar(true);
      } catch (erro) {
        $("login-erro").textContent = erro.message === "400" || erro.message === "401" ? "Senha incorreta." : "Sem conexão. Tente de novo.";
        $("login-in").select();
      }
    };
  });
  return loginAberto;
}
let avisoAss = null;

function textoComprovante(r) {
  return ["(anexo) (anexo)", r.nome, r.doc, r.tipo === "in" ? (r.transp || "") : r.unidade, r.qtd + (r.qtd === 1 ? " pacote" : " pacotes"), dataHora(r.ts)].join("\n");
}
async function baixarAnexos(r) {
  const itens = (r.fotos || []).map((id, i) => [id, "foto-" + (i + 1)]);
  if (r.assinatura) itens.unshift([r.assinatura, "assinatura"]);
  for (const [id, nome] of itens) {
    const f = await pedido(db.transaction("photos").objectStore("photos").get(id));
    if (f) baixar(f.blob, protocolo(r.n) + "-" + nome + (f.blob.type === "image/png" ? ".png" : f.blob.type === "image/webp" ? ".webp" : ".jpg"));
    await new Promise(ok => setTimeout(ok, 300));
  }
}

async function guardarAssinatura(r, blob) {
  const t = db.transaction(["records", "photos"], "readwrite");
  const fotoId = await novaFoto(t.objectStore("photos"), { mode: "ass", ts: Date.now(), rid: r.n, blob });
  const reg = await pedido(t.objectStore("records").get(r.n));
  reg.assinatura = fotoId;
  reg.envio = emailLigado() ? "pendente" : null;
  reg.mod = Date.now();
  t.objectStore("records").put(reg);
  await fim(t);
  tocou();
  registros = await lerRegistros();
  tabela();
  return reg;
}

async function paraJpeg(blob) {
  const img = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = img.width; c.height = img.height;
  const x = c.getContext("2d");
  x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0);
  img.close();
  return new Promise(ok => c.toBlob(ok, "image/jpeg", 0.85));
}
async function arquivosDoRegistro(r) {                         // assinatura e fotos como JPEG, para compartilhar
  const lista = [];
  const ids = (r.assinatura ? [[r.assinatura, "assinatura"]] : []).concat((r.fotos || []).map((id, i) => [id, "foto-" + (i + 1)]));
  for (const [id, nome] of ids) {
    const f = await pedido(db.transaction("photos").objectStore("photos").get(id)) || await baixarFotoNuvem(id);
    if (f) lista.push(new File([await paraJpeg(f.blob)], protocolo(r.n) + "-" + nome + ".jpg", { type: "image/jpeg" }));
  }
  return lista;
}

function mostrarConcluido(reg, texto) {
  const modal = $("ass-modal");
  $("ass-titulo").textContent = "Assinatura · protocolo Nº " + protocolo(reg.n);
  $("ass-st").textContent = texto;
  $("ass-texto").value = textoComprovante(reg);
  $("ass-texto").hidden = $("ass-copiar").hidden = $("ass-baixar").hidden = false;
  $("ass-compartilhar").hidden = !(navigator.canShare && navigator.canShare({ files: [new File(["x"], "x.jpg", { type: "image/jpeg" })] }));
  $("ass-copiar").onclick = () => { $("ass-texto").select(); navigator.clipboard.writeText($("ass-texto").value).catch(() => document.execCommand("copy")); };
  $("ass-baixar").onclick = () => baixarAnexos(reg);
  $("ass-compartilhar").onclick = async () => {
    try {
      const files = await arquivosDoRegistro(reg);
      await navigator.share({ files, text: textoComprovante(reg).split("\n").slice(1).join("\n") });
    } catch (e) {}
  };
  $("ass-fechar").textContent = "Fechar";
  $("ass-fechar").onclick = () => { modal.hidden = true; };
  modal.hidden = false;
}

// assinatura no próprio aparelho (celular): o morador/entregador assina na tela deste celular
function assinarAqui(r) {
  const modal = $("sig-modal"), tela = $("sig-c"), ctx = tela.getContext("2d");
  let riscou = false, desenhando = false;
  const rec = r.tipo === "in";
  $("sig-titulo").textContent = (rec ? "Assinatura do entregador" : "Assinatura do morador") + " · Nº " + protocolo(r.n);
  $("sig-dados").textContent = [r.nome, r.doc, rec ? r.transp : r.unidade, r.qtd + (r.qtd === 1 ? " pacote" : " pacotes")].filter(Boolean).join(" · ");
  $("sig-erro").textContent = "";
  modal.hidden = false;
  tela.width = tela.clientWidth * 2; tela.height = tela.clientHeight * 2;
  ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.strokeStyle = "#111";
  const limpar = () => { ctx.clearRect(0, 0, tela.width, tela.height); riscou = false; };
  limpar();
  const ponto = e => { const b = tela.getBoundingClientRect(); return [(e.clientX - b.left) * tela.width / b.width, (e.clientY - b.top) * tela.height / b.height]; };
  tela.onpointerdown = e => { desenhando = riscou = true; const [x, y] = ponto(e); ctx.beginPath(); ctx.moveTo(x, y); tela.setPointerCapture(e.pointerId); };
  tela.onpointermove = e => { if (!desenhando) return; const [x, y] = ponto(e); ctx.lineTo(x, y); ctx.stroke(); };
  tela.onpointerup = () => { desenhando = false; };
  $("sig-limpar").onclick = limpar;
  $("sig-pular").onclick = () => { modal.hidden = true; };
  $("sig-ok").onclick = async () => {
    if (!riscou) { $("sig-erro").textContent = "Assine no quadro branco antes de confirmar."; return; }
    const fim = document.createElement("canvas");
    fim.width = tela.width; fim.height = tela.height;
    const f = fim.getContext("2d");
    f.fillStyle = "#fff"; f.fillRect(0, 0, fim.width, fim.height); f.drawImage(tela, 0, 0);
    const blob = await new Promise(ok => fim.toBlob(ok, "image/png"));
    const reg = await guardarAssinatura(r, blob);
    modal.hidden = true;
    mostrarConcluido(reg, "Assinatura salva no protocolo. Compartilhe as fotos e o texto no WhatsApp, se quiser.");
  };
}

async function pedirAssinatura(r) {
  if (CELULAR) return assinarAqui(r);
  if (!nuvem()) return;
  if (!(await garantirLogin())) return;
  const modal = $("ass-modal"), st = $("ass-st");
  const id = r.n + "-" + Date.now().toString(36);
  let parar = false, falhas = 0;
  $("ass-titulo").textContent = "Assinatura · protocolo Nº " + protocolo(r.n);
  $("ass-texto").hidden = $("ass-copiar").hidden = $("ass-baixar").hidden = $("ass-compartilhar").hidden = true;
  $("ass-fechar").textContent = "Pular assinatura";
  st.textContent = "Enviando o pedido ao celular da portaria…";
  modal.hidden = false;

  const apagarPedido = async () => { try { await fetch(CONFIG.supabase.url + "/rest/v1/assinaturas?id=eq." + encodeURIComponent(id), { method: "DELETE", headers: await cabNuvem() }); } catch (e) {} };
  $("ass-fechar").onclick = () => { parar = true; modal.hidden = true; apagarPedido(); };

  try {
    const resp = await fetch(CONFIG.supabase.url + "/rest/v1/assinaturas", { method: "POST", headers: { ...(await cabNuvem()), Prefer: "return=minimal" },
      body: JSON.stringify({ id, status: "pendente", resumo: { tipo: r.tipo, protocolo: protocolo(r.n), nome: r.nome, doc: r.doc, unidade: r.unidade, transp: r.transp, qtd: r.qtd } }) });
    if (!resp.ok) throw new Error(resp.status);
  } catch (e) {
    st.textContent = "Sem conexão com o serviço de assinatura. O registro foi salvo; use o botão “Assinar” no histórico quando a internet voltar.";
    return;
  }
  avisarCelular(r);
  st.textContent = "Passe o celular da portaria para " + (r.tipo === "in" ? "o entregador" : "o morador") + " assinar. Aguardando a assinatura…";

  while (!parar) {
    await new Promise(ok => setTimeout(ok, 2000));
    if (parar) return;
    try {
      const resp = await fetch(CONFIG.supabase.url + "/rest/v1/assinaturas?id=eq." + encodeURIComponent(id) + "&select=status,assinatura", { headers: await cabNuvem() });
      const linha = (await resp.json())[0];
      falhas = 0;
      if (!linha || linha.status !== "assinado") continue;

      const blob = await (await fetch(linha.assinatura)).blob();
      parar = true;
      const reg = await guardarAssinatura(r, blob);
      await apagarPedido();                      // a assinatura não fica guardada na pedido da nuvem
      mostrarConcluido(reg, emailLigado() ? "Assinatura recebida. Enviando o comprovante por e-mail…" : "Assinatura recebida e salva no protocolo. Copie o texto e envie com os anexos.");
      if (emailLigado()) {
        const enviado = await enviarComprovante(reg);
        $("ass-st").textContent = enviado ? "Assinatura recebida e comprovante enviado por e-mail." : "Assinatura salva. O e-mail não saiu agora; o sistema tenta de novo sozinho.";
        registros = await lerRegistros();
        tabela();
      }
    } catch (e) {
      if (++falhas === 3) st.textContent = "Sem conexão. Tentando de novo… (o registro já está salvo)";
    }
  }
}

// ---------- galeria ----------
function abrirGaleria(itens, inicio, titulo) {
  let i = inicio;
  const fundo = el("div", "lb"), img = el("img"), legenda = el("div", "lb-cap");
  const anterior = el("button", "lb-nav l", "‹"), proxima = el("button", "lb-nav r", "›"), fechar = el("button", "lb-x", "×");

  async function mostrar() {
    const it = itens[i];
    img.src = it.url || await urlDaFoto(it.id) || "";
    legenda.textContent = (titulo ? titulo + " · " : "") + "Foto " + (i + 1) + " de " + itens.length;
    anterior.hidden = proxima.hidden = itens.length < 2;
  }
  const ir = d => { i = (i + d + itens.length) % itens.length; mostrar(); };
  const teclas = e => {
    if (!document.body.contains(fundo)) return document.removeEventListener("keydown", teclas);
    if (e.key === "Escape") fundo.remove();
    if (e.key === "ArrowLeft") ir(-1);
    if (e.key === "ArrowRight") ir(1);
  };
  anterior.onclick = e => { e.stopPropagation(); ir(-1); };
  proxima.onclick = e => { e.stopPropagation(); ir(1); };
  fechar.onclick = () => fundo.remove();
  fundo.onclick = e => { if (e.target === fundo) fundo.remove(); };
  document.addEventListener("keydown", teclas);
  fundo.append(img, legenda, anterior, proxima, fechar);
  document.body.appendChild(fundo);
  mostrar();
}

// ---------- relógio ----------
function relogio() {
  const d = new Date();
  const texto = d.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("clk-d").textContent = texto.charAt(0).toUpperCase() + texto.slice(1);
  $("clk-t").textContent = hm(d);
}

// ---------- fotos (720p, até maxFotoKB cada) ----------
const FORMATO = document.createElement("canvas").toDataURL("image/webp").startsWith("data:image/webp") ? "image/webp" : "image/jpeg";
const paraBlob = (canvas, q) => new Promise(ok => canvas.toBlob(ok, FORMATO, q));

async function fotoDe(fonte, w, h) {
  const escala = Math.min(1, 1280 / Math.max(w, h), 720 / Math.min(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(w * escala);
  canvas.height = Math.round(h * escala);
  const ctx = canvas.getContext("2d");
  if (fonte === video && $("flip").checked) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }   // imagem invertida
  ctx.drawImage(fonte, 0, 0, canvas.width, canvas.height);

  let blob;
  for (const q of [0.65, 0.5, 0.4, 0.3, 0.22]) {
    blob = await paraBlob(canvas, q);
    if (blob.size <= CONFIG.maxFotoKB * 1024) break;
  }
  return blob;
}
async function fotoDeArquivo(arquivo) {
  const img = await createImageBitmap(arquivo, { imageOrientation: "from-image" });
  const blob = await fotoDe(img, img.width, img.height);
  img.close();
  return blob;
}

function miniaturas(m) {
  const caixa = $("th-" + m);
  caixa.replaceChildren();
  rascunho[m].forEach((f, i) => {
    const item = el("div", "th");
    const img = el("img");
    img.src = f.url;
    img.alt = "Volume " + (i + 1);
    img.onclick = () => abrirGaleria(rascunho[m].map(x => ({ url: x.url })), i, "Volumes fotografados");
    const x = el("button", "x", "×");
    x.type = "button";
    x.title = "Remover esta foto";
    x.onclick = () => removerFoto(m, f);
    item.append(img, el("span", "no", String(i + 1)), x);
    caixa.appendChild(item);
  });
  $("n-" + m).textContent = rascunho[m].length;
  caixa.scrollTop = caixa.scrollHeight;
}
async function guardarFoto(m, blob) {
  const id = await addFoto(m, blob);
  rascunho[m].push({ id, url: URL.createObjectURL(blob) });
  miniaturas(m);
}
async function removerFoto(m, f) {
  rascunho[m] = rascunho[m].filter(x => x !== f);
  URL.revokeObjectURL(f.url);
  miniaturas(m);
  await delFoto(f.id);
}
for (const m of ["in", "out"]) {
  let confirmando = false;
  $("clr-" + m).onclick = async e => {
    if (!rascunho[m].length) return;
    if (!confirmando) {
      confirmando = true;
      e.target.textContent = "Toque de novo para descartar";
      setTimeout(() => { confirmando = false; e.target.textContent = "Descartar fotos"; }, 4000);
      return;
    }
    confirmando = false;
    e.target.textContent = "Descartar fotos";
    const lista = rascunho[m];
    rascunho[m] = [];
    miniaturas(m);
    for (const f of lista) { URL.revokeObjectURL(f.url); await delFoto(f.id); }
  };
}

// ---------- câmera ----------
let stream = null, aoVivo = false;
const video = $("vid");

function statusCamera(texto, erro) {
  const e = $("camstat");
  e.textContent = texto;
  e.className = "camstat" + (erro ? " err" : "");
}
function falhaCamera(erro) {
  aoVivo = false;
  $("live").classList.add("hide");
  let texto = "Câmera ao vivo indisponível. ";
  if (erro.name === "NotAllowedError" || erro.name === "SecurityError") texto += "Permita o acesso à câmera no ícone da barra de endereços e recarregue a página. ";
  else if (erro.name === "NotReadableError") texto += "A câmera está em uso por outro programa. ";
  else texto += "Nenhuma câmera encontrada neste computador. ";
  statusCamera(texto + "Enquanto isso, use “Enviar foto de um arquivo”.", true);
  const b = el("button", "lnk", " Tentar de novo");
  b.type = "button";
  b.onclick = () => ligarCamera();
  $("camstat").appendChild(b);
}
async function ligarCamera(idCamera) {
  if (stream) stream.getTracks().forEach(t => t.stop());
  if (!navigator.mediaDevices) return falhaCamera({ name: "NotFoundError" });
  statusCamera("Iniciando a câmera…");
  const tamanho = { width: { ideal: 1280 }, height: { ideal: 720 } };
  try {
    const opcoes = idCamera ? { deviceId: { exact: idCamera }, ...tamanho } : { facingMode: { ideal: "environment" }, ...tamanho };
    stream = await navigator.mediaDevices.getUserMedia({ video: opcoes, audio: false });
    video.srcObject = stream;
    video.play().catch(() => {});
    aoVivo = true;
    $("live").classList.remove("hide");
    statusCamera(CELULAR ? "Câmera ligada. Toque em “Fotografar volume”." : "Câmera ligada. Aperte a barra de espaço para fotografar.");
    stream.getVideoTracks()[0].addEventListener("ended", () => falhaCamera({ name: "NotReadableError" }));

    const cameras = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput");
    const lista = $("cam-sel");
    lista.hidden = cameras.length < 2;
    lista.replaceChildren();
    const atual = stream.getVideoTracks()[0].getSettings().deviceId;
    cameras.forEach((c, i) => {
      const o = el("option", null, c.label || "Câmera " + (i + 1));
      o.value = c.deviceId;
      o.selected = c.deviceId === atual;
      lista.appendChild(o);
    });
  } catch (erro) {
    if (idCamera) { localStorage.removeItem("enc_cam"); return ligarCamera(); }
    falhaCamera(erro);
  }
}
$("cam-sel").onchange = e => { localStorage.setItem("enc_cam", e.target.value); ligarCamera(e.target.value); };

$("flip").checked = localStorage.getItem("enc_flip") === "1";
video.style.transform = $("flip").checked ? "scaleX(-1)" : "";
$("flip").onchange = e => {
  localStorage.setItem("enc_flip", e.target.checked ? "1" : "0");
  video.style.transform = e.target.checked ? "scaleX(-1)" : "";
};

let audio = null;
function bip() {
  if (!$("snd").checked) return;
  audio = audio || new AudioContext();
  const osc = audio.createOscillator(), vol = audio.createGain();
  osc.frequency.value = 1150;
  vol.gain.value = 0.05;
  osc.connect(vol);
  vol.connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + 0.06);
}
$("snd").checked = localStorage.getItem("enc_snd") !== "0";
$("snd").onchange = e => localStorage.setItem("enc_snd", e.target.checked ? "1" : "0");

async function tirarFoto() {
  if (emHistorico()) return;
  if (!aoVivo) return $("file").click();
  if (!video.videoWidth) return statusCamera("A câmera ainda está carregando…");
  const quadro = $("live");
  quadro.classList.add("flash");
  setTimeout(() => quadro.classList.remove("flash"), 120);
  bip();
  try { await guardarFoto(modo, await fotoDe(video, video.videoWidth, video.videoHeight)); }
  catch (e) { msg("to-" + modo, "Não consegui salvar a foto. Tente de novo.", true); }
}
$("shoot").onclick = tirarFoto;
$("pickfile").onclick = () => $("file").click();
$("file").onchange = async e => {
  const m = modo;
  for (const arquivo of e.target.files) {
    try { await guardarFoto(m, await fotoDeArquivo(arquivo)); }
    catch (erro) { msg("to-" + m, "Não consegui ler uma das fotos.", true); }
  }
  e.target.value = "";
};

// barra de espaço = foto (só quando não há caixa de texto ativa)
function digitando() {
  const a = document.activeElement;
  if (!a) return false;
  if (a.tagName === "TEXTAREA" || a.tagName === "SELECT") return true;
  return a.tagName === "INPUT" && !["button", "checkbox", "radio", "file", "submit"].includes(a.type);
}
function espacoLivre(e) {
  return e.code === "Space" && !emHistorico() && !e.ctrlKey && !e.altKey && !e.metaKey &&
    !digitando() && !document.querySelector(".lb, .modal:not([hidden])");
}
document.addEventListener("keydown", e => { if (espacoLivre(e)) { e.preventDefault(); if (!e.repeat) tirarFoto(); } });
document.addEventListener("keyup", e => { if (espacoLivre(e)) e.preventDefault(); });
window.addEventListener("pagehide", () => { if (stream) stream.getTracks().forEach(t => t.stop()); });

// ---------- abas ----------
const emHistorico = () => aba === "hin" || aba === "hout";
const tipoHistorico = () => aba === "hout" ? "out" : "in";

function trocarAba(nova) {
  aba = nova;
  if (!emHistorico()) modo = nova;
  document.body.classList.toggle("m-out", nova === "out" || nova === "hout");
  for (const k of ["in", "out", "hin", "hout"]) $("tab-" + k).setAttribute("aria-selected", k === nova);
  $("view-reg").hidden = emHistorico();
  $("view-hist").hidden = !emHistorico();
  $("p-in").hidden = $("ph-in").hidden = modo !== "in";
  $("p-out").hidden = $("ph-out").hidden = modo !== "out";
  if (emHistorico()) {
    $("hist-title").textContent = "Histórico de " + (tipoHistorico() === "in" ? "recebimentos" : "retiradas");
    tabela();
  }
  window.scrollTo({ top: 0 });
}
for (const k of ["in", "out", "hin", "hout"]) {
  $("tab-" + k).onclick = () => { trocarAba(k); if (k.startsWith("h")) $("q").focus(); };
}

// ---------- data e hora do registro ----------
const ajustando = { in: false, out: false };
function textoHorario(k) {
  const campo = $("dt-" + k);
  return ajustando[k] && campo.value ? dataHora(new Date(campo.value).getTime()) + " (informado)" : "automáticos, no momento de registrar";
}
function horarioDe(k) {
  const campo = $("dt-" + k);
  const t = new Date(campo.value).getTime();
  return ajustando[k] && !isNaN(t) ? t : Date.now();
}
for (const k of ["in", "out"]) {
  $("w-" + k).textContent = textoHorario(k);
  $("adj-" + k).onclick = () => {
    ajustando[k] = !ajustando[k];
    const campo = $("dt-" + k);
    campo.hidden = !ajustando[k];
    campo.min = paraInput(Date.now() - 7 * DIA);       // só dá para ajustar até 7 dias atrás
    campo.max = paraInput(Date.now());
    if (ajustando[k]) campo.value = paraInput(Date.now());
    $("adj-" + k).textContent = ajustando[k] ? "Voltar ao automático" : "Ajustar";
    $("w-" + k).textContent = textoHorario(k);
  };
  $("dt-" + k).onchange = () => { $("w-" + k).textContent = textoHorario(k); };
}

// ---------- registrar ----------
const valor = id => $(id).value.trim();

function ligarFormulario(m) {
  $("f-" + m).addEventListener("submit", async e => {
    e.preventDefault();
    const botao = e.target.querySelector(".save");
    botao.disabled = true;
    try {
      if (!rascunho[m].length) throw { aviso: "Fotografe ao menos 1 volume antes de registrar." };
      const reg = m === "in"
        ? { tipo: "in", transp: valor("i-transp"), nome: valor("i-nome"), doc: valor("i-doc"), tel: valor("i-tel"), unidade: valor("i-un") }
        : { tipo: "out", nome: valor("o-nome"), doc: valor("o-doc"), unidade: valor("o-un") };
      reg.ts = horarioDe(m);
      reg.qtd = rascunho[m].length;
      reg.anulado = false;

      const n = await salvarRegistro(reg, rascunho[m].map(f => f.id));
      lembrarPessoa(reg);
      montarLista(m);
      await gravarMeta();
      rascunho[m].forEach(f => URL.revokeObjectURL(f.url));
      rascunho[m] = [];
      miniaturas(m);
      e.target.reset();
      ajustando[m] = false;
      $("dt-" + m).hidden = true;
      $("adj-" + m).textContent = "Ajustar";
      $("w-" + m).textContent = textoHorario(m);

      registros = await lerRegistros();
      resumo();
      reg.n = n; pedirAssinatura(reg);
      msg("to-" + m, NOME[m] + " registrada: protocolo Nº " + protocolo(n) + ", " + reg.qtd + " volume(s), " + dataHora(reg.ts) + ".");
      document.activeElement.blur();
      verificarExportacao();
    } catch (erro) {
      msg("to-" + m, erro.aviso || "Não foi possível salvar. Tente de novo.", true);
    }
    botao.disabled = false;
  });
}
ligarFormulario("in");
ligarFormulario("out");

// ---------- resumo do dia ----------
function resumo() {
  const hoje = diaISO(Date.now());
  const dev = meta.dev || 0;
  let guarda = meta.saldo, recHoje = 0, retHoje = 0, maior = meta.maxN;
  for (const r of registros) {
    if (Math.floor(r.n / BASE) === dev) maior = Math.max(maior, r.n % BASE);
    if (r.anulado) continue;
    guarda += r.tipo === "in" ? r.qtd : -r.qtd;
    if (diaISO(r.ts) === hoje) { if (r.tipo === "in") recHoje += r.qtd; else retHoje += r.qtd; }
  }
  $("stGuard").textContent = guarda;
  $("stIn").textContent = recHoje;
  $("stOut").textContent = retHoje;
  $("stNext").textContent = "Nº " + protocolo(dev * BASE + maior + 1);
}

// ---------- histórico e busca ----------
const semAcento = s => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const soNumeros = s => String(s || "").replace(/\D/g, "");

function textoBusca(r) {
  if (r._busca) return r._busca;
  const d = new Date(r.ts), dd = pad(d.getDate()), mm = pad(d.getMonth() + 1), aa = d.getFullYear();
  const semana = d.toLocaleDateString("pt-BR", { weekday: "long" }) + " " + d.toLocaleDateString("pt-BR", { month: "long" });
  r._busca = semAcento([
    protocolo(r.n), r.n, r.nome, r.doc, soNumeros(r.doc), r.tel, soNumeros(r.tel), r.transp, r.unidade,
    dd + "/" + mm + "/" + aa, dd + "/" + mm, (+dd) + "/" + (+mm) + "/" + aa, (+dd) + "/" + (+mm),
    aa + "-" + mm + "-" + dd, hm(r.ts), pad(d.getHours()) + "h" + pad(d.getMinutes()), semana, NOME[r.tipo], r.anulado ? "anulado" : ""
  ].join(" "));
  return r._busca;
}

function filtrar() {
  const tipo = tipoHistorico();
  const periodo = $("fper").value, dia = $("fdia").value;
  const termos = semAcento($("q").value).split(/\s+/).filter(Boolean);
  const ampliou = termos.length > 0 && periodo === "today" && !dia;     // buscando, "Hoje" vira todo o período

  let de = 0, ate = Infinity;
  if (dia) { de = new Date(dia + "T00:00:00").getTime(); ate = de + DIA; }
  else if (periodo === "today" && !ampliou) de = new Date(diaISO(Date.now()) + "T00:00:00").getTime();
  else if (periodo !== "all" && periodo !== "today") de = Date.now() - Number(periodo) * DIA;

  const lista = registros.filter(r => r.tipo === tipo && r.ts >= de && r.ts < ate && termos.every(t => textoBusca(r).includes(t)));
  return { lista, ampliou };
}

const COLUNAS = {
  in: [["n", "Protocolo"], ["ts", "Data e hora"], ["nome", "Entregador"], ["doc", "Documento"], ["tel", "Telefone"], ["transp", "Transportadora"], ["unidade", "Unidade"], ["qtd", "Volumes"], ["fotos", "Fotos"], ["act", ""]],
  out: [["n", "Protocolo"], ["ts", "Data e hora"], ["nome", "Morador"], ["doc", "Documento"], ["unidade", "Unidade"], ["qtd", "Volumes"], ["fotos", "Fotos"], ["act", ""]]
};

function celulaFotos(r) {
  const caixa = el("div", "ph");
  const itens = r.fotos.concat(r.assinatura || []).map(id => ({ id }));
  const titulo = "Protocolo Nº " + protocolo(r.n);
  r.fotos.slice(0, 3).forEach((id, i) => {
    const img = el("img");
    img.alt = "Foto " + (i + 1);
    urlDaFoto(id).then(u => { if (u) img.src = u; else img.style.visibility = "hidden"; });
    img.onclick = () => abrirGaleria(itens, i, titulo);
    caixa.appendChild(img);
  });
  if (r.fotos.length > 3) {
    const b = el("button", null, "ver " + r.fotos.length);
    b.type = "button";
    b.onclick = () => abrirGaleria(itens, 0, titulo);
    caixa.appendChild(b);
  }
  if (r.assinatura) {
    const s = el("button", null, "assinatura");
    s.type = "button";
    s.onclick = () => abrirGaleria(itens, itens.length - 1, titulo);
    caixa.appendChild(s);
    if (r.envio) {
      const e = el("span", "env " + r.envio, r.envio === "enviado" ? "✉ enviado" : "✉ pendente");
      e.title = r.envio === "enviado" ? "Comprovante enviado por e-mail" : "Ainda não enviado; o sistema tenta de novo sozinho";
      caixa.appendChild(e);
    }
  }
  return caixa;
}

function celulaAcoes(r) {
  const caixa = document.createDocumentFragment();
  if (r.anulado) caixa.appendChild(el("span", "tag-void", "Anulado "));
  else {
    const anular = el("button", "void-btn", "Anular");
    anular.type = "button";
    anular.onclick = async () => {
      if (!anular.dataset.certeza) {
        anular.dataset.certeza = 1;
        anular.textContent = "Confirmar anulação";
        setTimeout(() => { anular.dataset.certeza = ""; anular.textContent = "Anular"; }, 4000);
        return;
      }
      await anularRegistro(r.n);
      registros = await lerRegistros();
      resumo();
      tabela();
    };
    caixa.appendChild(anular);
  }
  if ((nuvem() || CELULAR) && !r.assinatura && !r.anulado) {
    const assinar = el("button", "void-btn", "Assinar");
    assinar.type = "button";
    assinar.onclick = () => pedirAssinatura(r);
    caixa.appendChild(assinar);
  }
  const editar = el("button", "void-btn", "Editar");
  editar.type = "button";
  editar.onclick = () => editarRegistro(r);
  caixa.appendChild(editar);
  if (CONFIG.senha) {
    const apagar = el("button", "void-btn", "Apagar");
    apagar.type = "button";
    apagar.onclick = () => apagarComSenha(r);
    caixa.appendChild(apagar);
  }
  return caixa;
}

function tabela() {
  if (!emHistorico()) return;
  const tipo = tipoHistorico(), colunas = COLUNAS[tipo];
  const { lista, ampliou } = filtrar();
  const volumes = lista.reduce((s, r) => s + (r.anulado ? 0 : r.qtd), 0);

  $("bk-count").textContent = lista.length + " registro(s) · " + volumes + " volume(s)";
  $("q-note").textContent = ampliou ? "Buscando em todo o período." : "";
  $("q-clr").hidden = !$("q").value;

  const cabecalho = el("tr");
  colunas.forEach(([k, nome]) => cabecalho.appendChild(el("th", "c-" + k, nome)));
  $("thead").replaceChildren(cabecalho);

  const corpo = $("rows");
  corpo.replaceChildren();
  $("tw").hidden = lista.length === 0;
  $("empty").hidden = lista.length > 0;
  if (!lista.length) {
    $("empty").textContent = registros.some(r => r.tipo === tipo) ? "Nenhum registro encontrado com esses filtros." : "Ainda não há " + (tipo === "in" ? "recebimentos" : "retiradas") + " registrados.";
    return;
  }

  for (const r of lista.slice(0, 500)) {
    const linha = el("tr", r.anulado ? "void" : "");
    for (const [k, nome] of colunas) {
      const td = el("td", "c-" + k);
      td.dataset.label = nome;
      if (k === "n") td.textContent = "Nº " + protocolo(r.n);
      else if (k === "ts") td.textContent = dataHora(r.ts);
      else if (k === "fotos") { if (r.fotos && r.fotos.length) td.appendChild(celulaFotos(r)); else td.textContent = "—"; }
      else if (k === "act") td.appendChild(celulaAcoes(r));
      else td.textContent = r[k] || "—";
      linha.appendChild(td);
    }
    corpo.appendChild(linha);
  }
  if (lista.length > 500) $("q-note").textContent = "Mostrando os 500 mais recentes. Refine a busca ou exporte a planilha.";
}

$("q").addEventListener("input", tabela);
$("q-clr").onclick = () => { $("q").value = ""; tabela(); $("q").focus(); };
$("fper").addEventListener("change", () => { $("fdia").value = ""; tabela(); });
$("fdia").addEventListener("change", () => { if ($("fdia").value) $("fper").value = "all"; tabela(); });
$("b-clr").onclick = () => { $("q").value = ""; $("fdia").value = ""; $("fper").value = "today"; tabela(); };

// ---------- planilha e impressão ----------
function baixar(blob, nome) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const linhaCSV = campos => campos.map(c => '"' + String(c == null ? "" : c).replace(/"/g, '""') + '"').join(";");

$("b-csv").onclick = () => {
  const tipo = tipoHistorico();
  const linhas = [linhaCSV(["Protocolo", "Data", "Hora", tipo === "in" ? "Entregador" : "Morador", "Documento"].concat(
    tipo === "in" ? ["Telefone", "Transportadora", "Unidade", "Volumes", "Situação"] : ["Unidade", "Volumes", "Situação"]))];
  for (const r of filtrar().lista.slice().reverse()) {
    const base = [protocolo(r.n), dmy(r.ts), hm(r.ts), r.nome, r.doc];
    const resto = tipo === "in" ? [r.tel, r.transp, r.unidade, r.qtd, r.anulado ? "Anulado" : "Ok"] : [r.unidade, r.qtd, r.anulado ? "Anulado" : "Ok"];
    linhas.push(linhaCSV(base.concat(resto)));
  }
  baixar(new Blob(["﻿" + linhas.join("\r\n")], { type: "text/csv;charset=utf-8" }), (tipo === "in" ? "recebimentos-" : "retiradas-") + diaISO(Date.now()) + ".csv");
  msg("to-log", "Planilha gerada com os registros do filtro atual.");
};

$("b-print").onclick = () => {
  const tipo = tipoHistorico(), dia = $("fdia").value, busca = $("q").value.trim();
  $("print-title").textContent = "Livro de Protocolo · Histórico de " + (tipo === "in" ? "recebimentos" : "retiradas");
  $("print-info").textContent = (dia ? "Data: " + dia.split("-").reverse().join("/") : "Período: " + $("fper").selectedOptions[0].textContent) +
    (busca ? " · Busca: “" + busca + "”" : "") + " · emitido em " + dataHora(Date.now()) + " · " + filtrar().lista.length + " registro(s)";
  window.print();
};

// ---------- exportar histórico (zip) ----------
async function exportarHistorico(progresso) {
  if (nuvem() && sessao()) {                       // fotos de outros aparelhos que ainda não vieram para cá
    for (const r of await lerRegistros()) for (const id of idsDasFotos(r)) {
      if (!(await pedido(db.transaction("photos").objectStore("photos").getKey(id)))) await baixarFotoNuvem(id);
    }
  }
  const t = db.transaction(["records", "photos"]);
  const regs = (await pedido(t.objectStore("records").getAll())).sort((a, b) => a.n - b.n);
  const fotos = new Map((await pedido(t.objectStore("photos").getAll())).map(f => [f.id, f]));
  if (!regs.length) throw new Error("sem registros");

  const inicio = Math.min(...regs.map(r => r.ts)), termino = Math.max(...regs.map(r => r.ts));
  const base = "Registro de Encomendas " + dmy(inicio).replaceAll("/", "-") + " a " + dmy(termino).replaceAll("/", "-");

  const arquivos = [], dados = [], csv = [linhaCSV(["Protocolo", "Tipo", "Data", "Hora", "Nome", "Documento", "Telefone", "Transportadora", "Unidade", "Volumes", "Situação"])];
  for (const r of regs) {
    const nomes = [];
    (r.fotos || []).forEach((id, i) => {
      const f = fotos.get(id);
      if (!f) return;
      const nome = "fotos/" + protocolo(r.n) + "-" + (i + 1) + (f.blob.type === "image/webp" ? ".webp" : ".jpg");
      nomes.push(nome);
      arquivos.push({ nome: base + "/" + nome, dados: f.blob, comprimir: true });
    });
    let nomeAss = null;
    if (r.assinatura && fotos.get(r.assinatura)) {
      nomeAss = "assinaturas/" + protocolo(r.n) + ".png";
      arquivos.push({ nome: base + "/" + nomeAss, dados: fotos.get(r.assinatura).blob });
    }
    const { _busca, ...limpo } = r;
    dados.push({ ...limpo, fotos: nomes, assinatura: nomeAss });
    csv.push(linhaCSV([protocolo(r.n), NOME[r.tipo], dmy(r.ts), hm(r.ts), r.nome, r.doc, r.tel, r.transp, r.unidade, r.qtd, r.anulado ? "Anulado" : "Ok"]));
  }
  const dev = meta.dev || 0;
  const maiorN = Math.max(0, ...regs.filter(r => Math.floor(r.n / BASE) === dev).map(r => r.n % BASE));
  arquivos.unshift(
    { nome: base + "/registros.csv", dados: "﻿" + csv.join("\r\n"), comprimir: true },
    { nome: base + "/dados.json", dados: JSON.stringify({ app: "encomendas", versao: 2, exportadoEm: new Date().toISOString(), saldo: meta.saldo, maxN: Math.max(meta.maxN, maiorN), registros: dados }), comprimir: true }
  );

  const zip = await criarZip(arquivos, progresso);
  baixar(zip, base + ".zip");
  meta.ultimoBackup = Date.now();
  meta.exportados = regs.map(r => r.n);
  await gravarMeta();
  return { nome: base + ".zip", tamanho: zip.size, registros: regs.length, fotos: arquivos.length - 2 };
}
const emMB = bytes => (bytes / 1048576).toFixed(1).replace(".", ",") + " MB";

$("b-bkp").onclick = async () => {
  msg("to-log", "Gerando o arquivo ZIP do histórico…");
  try {
    const r = await exportarHistorico();
    msg("to-log", "Arquivo gerado: " + r.nome + " (" + emMB(r.tamanho) + ", " + r.registros + " registro(s), " + r.fotos + " foto(s)). Guarde em outro lugar.");
  } catch (e) { msg("to-log", "Não há registros para exportar ou não foi possível gerar o arquivo.", true); }
};

// ---------- importar histórico ----------
$("b-rst").onclick = () => $("rst-file").click();
$("rst-file").onchange = async e => {
  const arquivo = e.target.files[0];
  e.target.value = "";
  if (!arquivo) return;
  try {
    const itens = await lerZip(arquivo);
    const chave = Object.keys(itens).find(k => k.endsWith("dados.json"));
    if (!chave) throw new Error("sem dados.json");
    const pasta = chave.slice(0, -"dados.json".length);
    const dados = JSON.parse(await itens[chave].text());
    const limite = Date.now() - CONFIG.diasHistorico * DIA;
    const validos = dados.registros.filter(r => r.ts >= limite);
    if (!confirm("Importar " + validos.length + " registro(s) deste arquivo? Registros com o mesmo número serão substituídos. Registros com mais de " + CONFIG.diasHistorico + " dias não são importados (" + (dados.registros.length - validos.length) + " ignorado(s)).")) return;

    const vazio = registros.length === 0;
    const t = db.transaction(["records", "photos"], "readwrite");
    const rs = t.objectStore("records"), fs = t.objectStore("photos");
    for (const r of validos) {
      const antigo = await pedido(rs.get(r.n));
      if (antigo) (antigo.fotos || []).forEach(id => fs.delete(id));
      const ids = [];
      for (const nome of r.fotos || []) {
        const b = itens[pasta + nome];
        if (b) ids.push(await novaFoto(fs, { mode: r.tipo, ts: r.ts, rid: r.n, blob: b.slice(0, b.size, nome.endsWith(".webp") ? "image/webp" : "image/jpeg") }));
      }
      let idAss = null;
      const bAss = r.assinatura && itens[pasta + r.assinatura];
      if (bAss) idAss = await novaFoto(fs, { mode: "ass", ts: r.ts, rid: r.n, blob: bAss.slice(0, bAss.size, "image/png") });
      rs.put({ ...r, fotos: ids, assinatura: idAss, sinc: undefined });
    }
    await fim(t);
    if (vazio) meta.saldo = dados.saldo || 0;
    for (const r of validos) if (Math.floor(r.n / BASE) === (meta.dev || 0)) meta.maxN = Math.max(meta.maxN, r.n % BASE);
    await gravarMeta();
    tocou();
    urls.clear();
    registros = await lerRegistros();
    resumo();
    tabela();
    msg("to-log", "Histórico importado: " + validos.length + " registro(s).");
    verificarExportacao();
  } catch (erro) { msg("to-log", "Arquivo inválido ou ilegível. Use um ZIP gerado por este sistema.", true); }
};

// ---------- exportação obrigatória (3 meses ou 1 GB) ----------
async function espacoUsado() {
  try { return (await navigator.storage.estimate()).usage || 0; } catch (e) { return 0; }
}

async function limparExportados() {
  const t = db.transaction(["records", "photos"], "readwrite");
  const rs = t.objectStore("records"), fs = t.objectStore("photos");
  const exportados = new Set(meta.exportados);
  for (const r of await pedido(rs.getAll())) {
    if (!exportados.has(r.n)) continue;
    if (!r.anulado) meta.saldo += r.tipo === "in" ? r.qtd : -r.qtd;     // o saldo "em guarda" continua certo
    if (Math.floor(r.n / BASE) === (meta.dev || 0)) meta.maxN = Math.max(meta.maxN, r.n % BASE);
    idsDasFotos(r).forEach(id => { fs.delete(id); if (Math.floor(id / BASE) === (meta.dev || 0)) meta.maxF = Math.max(meta.maxF || 0, id % BASE); });
    rs.delete(r.n);
  }
  await fim(t);
  meta.usoBase = 0;
  meta.exportados = [];
  await gravarMeta();
}

function abrirExportacao(motivo) {
  const modal = $("ex-modal");
  if (!modal.hidden) return;
  const datas = registros.map(r => r.ts);
  const periodo = dmy(Math.min(...datas)) + " a " + dmy(Math.max(...datas));
  $("ex-motivo").textContent = motivo === "espaco"
    ? "O histórico chegou a 1 GB. Antes de continuar, exporte o histórico para um arquivo ZIP."
    : "O histórico completou 3 meses. Antes de continuar, exporte o histórico para um arquivo ZIP.";
  $("ex-info").textContent = registros.length + " registro(s) · período " + periodo + ". Guarde o arquivo em outro lugar (HD externo, pen drive ou nuvem). Depois que o arquivo for gerado, o histórico é limpo deste computador. Até lá, tudo continua salvo.";
  $("ex-st").textContent = "";
  $("ex-2").hidden = true;
  $("ex-1").hidden = false;
  $("ex-1").disabled = false;
  modal.hidden = false;
}
$("ex-1").onclick = async e => {
  e.target.disabled = true;
  $("ex-st").textContent = "Gerando o arquivo ZIP, aguarde…";
  try {
    const r = await exportarHistorico((i, total) => { $("ex-st").textContent = "Gerando o arquivo ZIP… " + i + " de " + total; });
    $("ex-st").textContent = "Arquivo gerado: " + r.nome + " (" + emMB(r.tamanho) + "). Confira se ele foi salvo na pasta de downloads e guarde em outro lugar.";
    await limparExportados();
    registros = await lerRegistros();
    resumo();
    tabela();
    $("ex-st").textContent += " Histórico limpo deste computador.";
    $("ex-1").hidden = true;
    $("ex-2").hidden = false;
    $("ex-2").disabled = false;
    return;
  } catch (erro) { $("ex-st").textContent = "Não foi possível gerar o arquivo. Tente de novo."; }
  e.target.disabled = false;
};
$("ex-2").onclick = async e => {
  e.target.disabled = true;
  $("ex-modal").hidden = true;
  msg("to-log", "Histórico exportado e limpo. Um novo período foi iniciado.");
};

async function verificarExportacao() {
  const uso = await espacoUsado();
  const limite = CONFIG.limiteMB * 1048576;
  $("stor").textContent = "Versão 16 · " + (Object.keys(meta.pessoas.in).length + Object.keys(meta.pessoas.out).length) + " pessoa(s) salvas · Espaço usado: " + emMB(uso) + " de " + CONFIG.limiteMB + " MB";

  const aviso = $("aviso");
  aviso.hidden = true;
  if (!registros.length || CELULAR) return;           // no celular quem exporta é o notebook
  const inicioCiclo = Math.min(...registros.map(r => r.ts));
  const idade = (Date.now() - inicioCiclo) / DIA;
  const novo = uso;
  if (idade >= CONFIG.diasHistorico) return abrirExportacao("prazo");
  if (novo >= limite) return abrirExportacao("espaco");

  const faltam = Math.ceil(CONFIG.diasHistorico - idade);
  if (faltam <= CONFIG.avisoDias || novo >= limite * 0.9) {
    aviso.textContent = novo >= limite * 0.9
      ? "O histórico está perto de 1 GB (" + emMB(uso) + "). A exportação será exigida ao chegar no limite."
      : "Faltam " + faltam + " dia(s) para a exportação obrigatória do histórico (3 meses).";
    const b = el("button", "btn", "Exportar agora");
    b.type = "button";
    b.onclick = () => $("b-bkp").click();
    aviso.append(" ", b);
    aviso.hidden = false;
  }
}

// ---------- início ----------
async function iniciar() {
  relogio();
  setInterval(relogio, 15000);
  trocarAba("in");
  try { db = await abrirBanco(); }
  catch (e) {
    statusCamera("Armazenamento local indisponível. Abra o arquivo no Chrome ou no Edge.", true);
    return;
  }
  await lerMeta();
  registros = await lerRegistros();

  // fotos soltas (sem registro) há mais de 7 dias são descartadas
  const soltas = await pedido(db.transaction("photos").objectStore("photos").index("rid").getAll(IDBKeyRange.only(0)));
  for (const f of soltas.sort((a, b) => a.ts - b.ts)) {
    if (f.ts < Date.now() - 7 * DIA) { await delFoto(f.id); continue; }
    rascunho[f.mode === "out" ? "out" : "in"].push({ id: f.id, url: URL.createObjectURL(f.blob) });
  }
  miniaturas("in");
  miniaturas("out");
  recarregarPessoas();
  resumo();
  enviarPendentes();
  if (nuvem()) garantirLogin().then(ok => ok && sincronizar());
  verificarExportacao();
  setInterval(verificarExportacao, 3600000);
  ligarCamera(localStorage.getItem("enc_cam") || undefined);
}
iniciar();

// ---------- versão para celular (instalável) ----------
if (CELULAR) {
  document.title = "Portaria · Encomendas";
  document.body.classList.add("celular");
  $("b-bkp").hidden = $("b-rst").hidden = true;
  $("rodape").textContent = "Os registros ficam neste celular e são sincronizados com o notebook da portaria. O arquivo mensal (ZIP) é exportado no notebook.";
  const barra = document.querySelector(".tabs-in");
  const ir = el("a", "tab", "Assinaturas");
  ir.href = "../";
  ir.title = "Abrir a tela de assinaturas pedidas pelo computador";
  barra.appendChild(ir);
}
if (location.protocol.startsWith("http")) {
  const m = document.createElement("link");
  m.rel = "manifest"; m.href = "manifest.webmanifest";
  document.head.appendChild(m);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
