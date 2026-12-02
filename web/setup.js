"use strict";
// Assistant de premier lancement et rubrique Téléphone des Réglages.
(function () {
  const D = window.doublage;
  const $ = (s, root = document) => root.querySelector(s);
  let setup = null;
  let timer = null;
  const mounts = new Map(); // élément -> fonction qui le dessine

  async function refresh() {
    try { setup = await D.api("/api/setup"); } catch { return; }
    [...mounts].forEach(([el, fn]) => { if (document.body.contains(el)) fn(el); else mounts.delete(el); });
    const t = setup.jobs.tunnel;
    const busy = t.running && !t.url;
    if (busy && !timer) timer = setInterval(refresh, 1500);
    if (!busy && timer) { clearInterval(timer); timer = null; }
  }
  function mount(el, fn) { mounts.set(el, fn); if (setup) fn(el); }

  // ------------------------------------------------------------ QR code (chargé à la demande)
  let qrLib = null;
  function qr(el, text) {
    const draw = () => { el.innerHTML = ""; new window.QRCode(el, { text, width: 148, height: 148, correctLevel: window.QRCode.CorrectLevel.M }); };
    if (window.QRCode) return draw();
    qrLib = qrLib || new Promise((ok, ko) => {
      const s = document.createElement("script");
      s.src = "/qrcode.min.js";
      s.onload = ok; s.onerror = ko; document.head.appendChild(s);
    });
    qrLib.then(draw).catch(() => { el.remove(); });
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ------------------------------------------------------------ téléphone
  function renderPhone(el) {
    const t = setup.jobs.tunnel;
    const lan = setup.lan[0];
    el.innerHTML = `
      ${lan ? `<p style="margin:0;color:var(--muted)">Sur le même Wi-Fi, ouvre cette adresse sur le téléphone :</p>
        <div class="qr" data-qr="lan"></div><div class="url">${lan}</div>` : ""}
      <label class="toggle" style="margin-top:8px"><span>Accès depuis partout<small>4G, travail… via un tunnel Cloudflare gratuit et sécurisé</small></span>
        <span class="switch"><input type="checkbox" data-act="remote" ${setup.remote_access ? "checked" : ""}><i></i></span></label>
      ${setup.remote_access ? (t.url ? `<div class="qr" data-qr="remote"></div><div class="url">${t.url}</div>
          <p class="hint" style="text-align:center;margin-top:4px">L'adresse change à chaque démarrage de Studio Rythmo.</p>`
        : `<div class="status"><span class="dot warn"></span>${t.error ? esc(t.error) : (t.status || "Ouverture…")}</div>`) : ""}
      ${setup.password ? `<div class="sub" style="text-align:center"><small style="color:var(--muted)">Mot de passe à entrer sur le téléphone</small><div class="url" style="font-size:17px">${esc(setup.password)}</div></div>` : ""}
      <p class="hint" style="margin-top:10px">Astuce : sur le téléphone, « Partager → Sur l'écran d'accueil » pour l'avoir comme une appli.</p>`;
    const lq = $("[data-qr=lan]", el); if (lq) qr(lq, lan);
    const rq = $("[data-qr=remote]", el); if (rq) qr(rq, t.url);
    $("[data-act=remote]", el).onchange = async (e) => {
      try { await D.post("/api/tunnel", { enable: e.target.checked }); setup.remote_access = e.target.checked; refresh(); }
      catch (err) { D.toast(err.message); }
    };
  }

  // ------------------------------------------------------------ assistant
  let step = 0;
  const STEPS = [
    (b) => {
      b.innerHTML = `<div class="lockup wiz-lockup"><img src="/icon.svg" alt=""><div class="w"><small>Studio</small><b>Rythmo</b><i></i></div></div>
        <p class="lede">À toi de jouer, la bande défile.</p>
        <div class="choices">
          <div class="choice"><span class="ic">🎙️</span><span><b>Préparer</b><small>Les voix d'origine retirées, une bande rythmo de couleur par personnage.</small></span></div>
          <div class="choice"><span class="ic">🎬</span><span><b>Jouer</b><small>Tes scènes rangées par film, avec affiches et extraits.</small></span></div>
          <div class="choice"><span class="ic">⏺</span><span><b>Enregistrer</b><small>Ta prise filmée à la webcam, réécoutée et exportée en MP4.</small></span></div>
        </div>`;
    },
    (b) => {
      b.innerHTML = `<h1>Sur ton téléphone</h1><p class="lede">Optionnel : tu peux aussi le faire plus tard dans Réglages.</p><div id="wiz-phone"></div>`;
      mount($("#wiz-phone", b), renderPhone);
    },
    (b) => {
      b.innerHTML = `<div class="big-check">✅</div><h1 style="text-align:center">C'est prêt</h1>
        <p class="lede" style="text-align:center">Prépare ta première vidéo dans <b>Préparer</b>,<br>puis joue-la dans <b>Jouer</b>.</p>`;
    },
  ];

  function draw() {
    $("#wiz-dots").innerHTML = STEPS.map((_, i) => `<i class="${i <= step ? "on" : ""}"></i>`).join("");
    STEPS[step]($("#wiz-body"));
    $("#wiz-back").classList.toggle("hidden", step === 0 || step === STEPS.length - 1);
    $("#wiz-next").textContent = step === 0 ? "C'est parti" : step === STEPS.length - 1 ? "Commencer" : "Continuer";
  }

  $("#wiz-next").onclick = async () => {
    if (step < STEPS.length - 1) { step++; draw(); return; }
    await D.post("/api/setup/finish");
    $("#wizard").classList.add("hidden");
  };
  $("#wiz-back").onclick = () => { if (step > 0) { step--; draw(); } };

  window.openWizard = () => {
    step = 0;
    $("#wizard").classList.remove("hidden");
    draw();
  };

  window.initSetup = async () => {
    await refresh();
    mount($("#phone-box"), renderPhone);
    if (setup && !setup.done) window.openWizard();
  };
})();
