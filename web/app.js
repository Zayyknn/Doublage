"use strict";
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------------------------------------------------------------- données

const LANGS = [
  ["fr", "Français"], ["en", "Anglais", "English"], ["es", "Espagnol", "Español"], ["de", "Allemand", "Deutsch"],
  ["it", "Italien", "Italiano"], ["pt", "Portugais", "Português"], ["nl", "Néerlandais", "Nederlands"],
  ["ru", "Russe", "Русский"], ["pl", "Polonais", "Polski"], ["tr", "Turc", "Türkçe"], ["ar", "Arabe", "العربية"],
  ["hi", "Hindi", "हिन्दी"], ["ja", "Japonais", "日本語"], ["ko", "Coréen", "한국어"], ["zh", "Chinois", "简体中文"],
];

let settings = {};
let system = {};

async function api(path, options = {}) {
  const res = await fetch(path, options);
  if (res.status === 401) { location.href = "/login"; throw new Error("401"); }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch {}
    throw new Error(detail);
  }
  const type = res.headers.get("content-type") || "";
  return type.includes("json") ? res.json() : res;
}
const post = (path, body) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });

function toast(text, ms = 3200) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), ms);
}

function fill(select, items, value) {
  select.innerHTML = items.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");
  if (value != null && items.some(([v]) => v === String(value))) select.value = String(value);
}

const fmtSize = (n) => n > 1e9 ? (n / 1e9).toFixed(1) + " Go" : (n / 1e6).toFixed(0) + " Mo";

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------------------------------------------------------------- onglets

function show(view) {
  $$(".view").forEach((v) => v.classList.toggle("on", v.id === view));
  $$("nav.tabs button").forEach((b) => b.classList.toggle("on", b.dataset.view === view));
  window.scrollTo({ top: 0, behavior: "smooth" });
}
$$("nav.tabs button").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
document.addEventListener("click", (e) => {
  const link = e.target.closest("[data-goto]");
  if (link) { e.preventDefault(); show(link.dataset.goto); }
});

// ---------------------------------------------------------------- envoi d'une vidéo (par morceaux de 32 Mo)

async function upload(file, onProgress) {
  const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
  const CHUNK = 32 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + CHUNK, file.size);
    let res;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        res = await fetch(`/api/upload/${id}?offset=${offset}`, { method: "POST", body: file.slice(offset, end) });
        if (res.ok || res.status === 409) break;
      } catch (e) { if (attempt === 3) throw new Error("Connexion perdue pendant l'envoi"); }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    if (!res) throw new Error("Connexion perdue pendant l'envoi");
    if (res.status === 401) { location.href = "/login"; return; }
    let data;   // une page d'erreur au lieu d'une réponse (serveur arrêté, accès distant coupé) : message clair
    try { data = await res.json(); } catch { throw new Error("L'ordinateur ne répond pas : vérifie qu'il est allumé et que l'appli est ouverte."); }
    if (!res.ok && res.status !== 409) throw new Error(data.detail || "Envoi refusé");
    offset = data.size;
    onProgress(offset / file.size);
  }
  return post(`/api/upload/${id}/finish?name=${encodeURIComponent(file.name)}`);
}

// ---------------------------------------------------------------- réglages

// Réglages en rubriques : menu à gauche, une rubrique à la fois (gardée pour la prochaine visite)
const SET_PANE = "studio-set-pane";
function showPane(id) {
  if (!document.getElementById(id)) id = "set-jouer";
  document.querySelectorAll(".set-pane").forEach((p) => p.classList.toggle("on", p.id === id));
  document.querySelectorAll("#set-nav [data-pane]").forEach((b) => b.classList.toggle("on", b.dataset.pane === id));
  try { localStorage.setItem(SET_PANE, id); } catch {}
}
document.querySelectorAll("#set-nav [data-pane]").forEach((b) => b.addEventListener("click", () => showPane(b.dataset.pane)));
try { showPane(localStorage.getItem(SET_PANE) || "set-jouer"); } catch { showPane("set-jouer"); }
// « ✓ Enregistré » en haut à droite après chaque changement
let savedTimer;
window.setSaved = () => {
  const el = $("#set-saved"); el.classList.add("on");
  clearTimeout(savedTimer); savedTimer = setTimeout(() => el.classList.remove("on"), 1800);
};
$("#rerun-wizard").addEventListener("click", () => window.openWizard && window.openWizard());
$("#logout").addEventListener("click", async () => { await post("/logout"); location.href = "/login"; });

function renderSystem() {
  $("#sys-detail").textContent = system.gpu ? "Carte graphique : " + system.gpu : "Aucune carte graphique détectée : ça marche, mais plus lentement.";
}

window.doublage = { api, post, toast, upload, fmtSize, LANGS, get settings() { return settings; }, set settings(v) { settings = v; },
  get system() { return system; }, set system(v) { system = v; }, renderSystem: () => renderSystem() };

// ---------------------------------------------------------------- mise à jour depuis l'appli

let update = null;
async function checkUpdate(force) {
  try { update = await api("/api/update" + (force ? "?force=true" : "")); } catch (e) { update = { error: e.message }; }
  const info = $("#upd-info");
  if (update.error && !update.latest) info.textContent = `Version ${update.current || "?"} — ${update.error}`;
  else if (update.newer) info.textContent = `Version ${update.current} — la version ${update.latest} est disponible.`;
  else info.textContent = `Version ${update.current} — à jour.`;
  $("#upd-go").classList.toggle("hidden", !update.newer);
  $("#upd-badge").classList.toggle("hidden", !update.newer);  // pastille rouge sur Réglages
  $("#set-upd-dot").classList.toggle("hidden", !update.newer);  // et sur la rubrique « Ce PC »
  $("#upd-go").textContent = update.newer ? `Mettre à jour (${update.latest})` : "Mettre à jour";
  return update;
}

async function applyUpdate() {
  const veil = $("#upd-veil"), msg = $("#upd-msg");
  veil.classList.remove("hidden");
  msg.textContent = "Téléchargement de la nouvelle version…";
  let target;
  try { target = (await post("/api/update")).latest; } catch (e) { msg.textContent = e.message; setTimeout(() => veil.classList.add("hidden"), 4000); return; }
  const started = Date.now();
  const tick = async () => {
    let r = null;
    try { r = await fetch("/api/update", { cache: "no-store" }).then((x) => x.ok ? x.json() : null); } catch {}
    if (r && r.step === "error") { msg.textContent = "La mise à jour a échoué : " + r.error; setTimeout(() => veil.classList.add("hidden"), 6000); return; }
    if (r && r.step === "manual") { msg.textContent = "Mise à jour installée. Ferme puis rouvre Studio Rythmo pour l'utiliser."; return; }
    // le nouveau moteur répond « idle » ; l'ancien, qui a déjà le nouveau fichier VERSION, dit « restart »
    if (r && r.current === target && r.step === "idle") { msg.textContent = "C'est fait, ouverture…"; location.replace("/?v=" + encodeURIComponent(target)); return; }
    if (r && r.step === "install") msg.textContent = "Installation…";
    else if (!r) msg.textContent = Date.now() - started > 60000
      ? "Redémarrage… s'il faut installer de nouveaux outils, ça peut prendre quelques minutes."
      : "Redémarrage de Studio Rythmo…";
    setTimeout(tick, 1500);
  };
  setTimeout(tick, 1500);
}

$("#upd-go").addEventListener("click", applyUpdate);
$("#upd-check").addEventListener("click", async () => {
  const u = await checkUpdate(true);
  if (!u.newer) toast(u.error && !u.latest ? u.error : "Studio Rythmo est à jour");
});

// ---------------------------------------------------------------- fond d'écran (Réglages)

const BG_KEY = "doublage.fond";
function bgMode() { try { return localStorage.getItem(BG_KEY) || "salle"; } catch { return "salle"; } }   // « salle » : la salle obscure de la DA
async function applyBackground() {
  const mode = bgMode();
  $("#bg-mode").value = mode;
  let has = false;
  try { has = (await fetch("/api/background", { method: "HEAD", cache: "no-store" })).ok; } catch {}
  const mine = has ? `url("/api/background?t=${Date.now()}")` : "";
  const src = mode === "studio" ? 'url("/fond-studio.jpg")' : mine;   // la photo fournie avec l'appli, ou la sienne
  $("#wallpaper").style.backgroundImage = src;
  $("#bg-preview").style.backgroundImage = mode === "studio" ? src : mine;
  $("#bg-remove").disabled = !has;
  document.body.classList.toggle("photo-bg", mode === "studio" || (mode === "photo" && has));
  document.body.classList.toggle("salle-bg", mode === "salle" || (mode === "photo" && !has));
}
// La photo est convertie en JPEG (2560 px au plus) avant l'envoi : les photos d'iPhone (HEIC) passent aussi.
function toJpeg(file) {
  return new Promise((ok, fail) => {
    const img = new Image(), src = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 2560 / Math.max(img.width, img.height));
      const c = document.createElement("canvas"); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(src);
      c.toBlob((b) => (b ? ok(b) : fail(new Error("Image illisible"))), "image/jpeg", 0.88);
    };
    img.onerror = () => { URL.revokeObjectURL(src); fail(new Error("Ce format d'image n'est pas lu ici")); };
    img.src = src;
  });
}
$("#bg-mode").addEventListener("change", (e) => {
  try { localStorage.setItem(BG_KEY, e.target.value); } catch {}
  applyBackground(); window.setSaved && window.setSaved();
  if (e.target.value === "photo" && $("#bg-remove").disabled) $("#bg-file").click();
});
$("#bg-file").addEventListener("change", async (e) => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  try {
    const body = await toJpeg(file);
    await api("/api/background", { method: "POST", headers: { "Content-Type": "image/jpeg" }, body });
    try { localStorage.setItem(BG_KEY, "photo"); } catch {}
    await applyBackground(); toast("Fond d'écran changé");
  } catch (err) { toast(err.message); }
});
$("#bg-remove").addEventListener("click", async () => {
  await api("/api/background", { method: "DELETE" });
  try { localStorage.setItem(BG_KEY, "aurora"); } catch {}
  applyBackground();
});

// ---------------------------------------------------------------- démarrage

(async function init() {
  try {
    [settings, system] = await Promise.all([api("/api/settings"), api("/api/system")]);
  } catch (e) { return; }
  renderSystem();
  if (window.initSetup) window.initSetup();
  checkUpdate(false);
  applyBackground();
  setInterval(() => checkUpdate(true), 30 * 60 * 1000);  // une nouvelle version apparaît sans relancer l'appli
})();
