"use strict";
// Studio : n'importe quelle vidéo, sans les voix d'origine, une bande rythmo de couleur par personne.
(function () {
  const D = window.doublage;
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (t) => { t = Math.max(0, t || 0); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0"); };
  const STEPS = [["Prepare input", "Préparation de la vidéo"], ["Studio: separation", "Séparation voix / ambiance et repérage des mots"],
    ["Studio: build", "Création des pistes"], ["Studio: speakers", "Détection des personnes qui parlent"]];
  const N_STEPS = STEPS.length;

  const video = $("#st-video");
  const band = $("#st-band");
  let file = null, poller = null, jobPoller = null;
  let proj = null;              // { id, title, words, clips, speakers, latency_ms, mix, finals }
  let parts = [], lines = [], keep = [];
  let who = 0;                  // la personne qu'on double
  let mode = "idle";            // idle | orig | play | countdown | record
  let countdownEnd = 0, recFrom = 0, recTo = 0, recStart = 0, playStart = 0;
  let stream = null, recorder = null, chunks = [];
  let recWithCam = false;     // la prise en cours filme aussi la webcam
  const pool = new Map();       // id de prise -> <audio>
  const vocals = new Audio();   // voix d'origine : guide, ou personnes non doublées
  const url = (name) => `/api/studio/${encodeURIComponent(proj.id)}/file/${name.split("/").map(encodeURIComponent).join("/")}`;
  const speaker = (id) => proj.speakers.find((s) => s.id === id) || proj.speakers[0];
  const latency = () => Number($("#st-lat").value) / 1000;
  const PALETTE = ["#3fa9ff", "#ff7a35", "#3ddc84", "#ffd23f", "#c77dff", "#2ee6d6", "#ff5fa2", "#a3e635"];
  let portraits = new Map();    // personne -> image de la vidéo où elle parle

  // ------------------------------------------------------------ calculs (les mêmes que côté serveur)
  function keptParts(clips) {   // une prise récente remplace l'ancienne de la même personne là où elles se chevauchent
    const out = [];
    clips.forEach((clip, i) => {
      let pieces = [[clip.from, clip.to]];
      for (const later of clips.slice(i + 1)) {
        if (later.sp !== clip.sp) continue;
        const cut = [];
        for (const [a, b] of pieces) {
          if (later.to <= a || later.from >= b) { cut.push([a, b]); continue; }
          if (later.from > a) cut.push([a, later.from]);
          if (later.to < b) cut.push([later.to, b]);
        }
        pieces = cut;
      }
      pieces.forEach(([a, b]) => b - a > 0.05 && out.push({ clip, a, b }));
    });
    return out;
  }
  function buildLines(words) {  // répliques : mots qui se suivent, même personne, moins d'1 s d'écart ; « nl » = bulle coupée à la main
    const out = [];
    words.forEach((w, i) => {
      const last = out[out.length - 1];
      if (last && last.sp === w.sp && w.s - last.e < 1.0 && !w.nl) { last.words.push(i); last.e = w.e; }
      else out.push({ sp: w.sp, s: w.s, e: w.e, words: [i] });
    });
    return out;
  }
  function keepRanges() {       // quand faire entendre la voix d'origine des personnes non doublées
    const dubbed = new Set(proj.clips.map((c) => c.sp));
    const ranges = [];
    const vo = new Set(proj.speakers.filter((s) => s.vo).map((s) => s.id));   // « voix d'origine » : déjà dans l'ambiance
    proj.words.filter((w) => !dubbed.has(w.sp) && !vo.has(w.sp)).forEach((w) => {
      const s = Math.max(0, w.s - 0.25), e = w.e + 0.3, last = ranges[ranges.length - 1];  // marges larges : pas de voix hachée
      if (last && s - last[1] < 1.2) last[1] = Math.max(last[1], e); else ranges.push([s, e]);
    });
    return ranges;
  }
  let wordRow = [];
  // Une ligne de bande par personnage, dans l'ordre de la liste : changer le personnage d'une réplique (panneau
  // Texte ou glisser) la fait passer sur la ligne de ce personnage, au même moment.
  const rowOf = (sp) => Math.max(0, proj.speakers.findIndex((s) => s.id === sp));
  function placeLines() {
    wordRow = new Array(proj.words.length).fill(0);
    for (const l of lines) {
      l.row = rowOf(l.sp);
      l.words.forEach((k) => (wordRow[k] = l.row));
    }
  }
  function refresh() {
    parts = keptParts(proj.clips); lines = buildLines(proj.words); keep = keepRanges(); placeLines(); voPendingUi();
    if (W && band.clientHeight !== ROWS() * laneH()) resize();   // nombre de personnages changé : autant de lignes
  }

  // ------------------------------------------------------------ accueil
  D.LANGS.forEach(([c, n]) => $("#st-lang").insertAdjacentHTML("beforeend", `<option value="${c}">${n}</option>`));
  $("#st-lang").insertAdjacentHTML("afterbegin", `<option value="auto">Détection auto</option>`);
  $("#st-lang").value = "fr";

  // Plusieurs vidéos d'un coup : elles sont préparées l'une après l'autre, chacune reçoit sa fiche de film
  let files = [];
  const DROP_TXT = ["Choisir une ou plusieurs vidéos", "Un extrait, un épisode ou un film entier — plusieurs d'un coup si tu veux"];
  $("#st-file").addEventListener("change", (e) => {
    files = [...e.target.files]; file = files[0] || null;
    if (!file) return;
    const size = files.reduce((t, f) => t + f.size, 0);
    $("#st-drop").classList.add("filled");
    $("#st-drop-title").textContent = files.length > 1 ? `${files.length} vidéos` : file.name;
    $("#st-drop-sub").textContent = `${D.fmtSize(size)} · touche pour changer`;
  });

  // 1. on envoie toutes les vidéos ; 2. le serveur les prépare l'une après l'autre (il continue si la page se ferme)
  $("#st-go").addEventListener("click", async () => {
    if (!files.length) return D.toast("Choisis d'abord une vidéo");
    const queue = files.slice(), items = [];
    $("#st-go").disabled = true;
    $("#st-new").classList.add("hidden");
    $("#st-run").classList.remove("hidden");
    $("#st-run-error").classList.add("hidden");
    $("#st-run-close").classList.add("hidden");
    $("#st-steps").innerHTML = "";
    for (let i = 0; i < queue.length; i++) {
      const f = queue[i];
      $("#st-queue").textContent = queue.length > 1 ? `Envoi de la vidéo ${i + 1} sur ${queue.length} : ${f.name}` : "";
      try {
        const up = await D.upload(f, (p) => {
          $("#st-run-step").textContent = `Envoi… ${D.fmtSize(f.size * p)} / ${D.fmtSize(f.size)}`;
          $("#st-run-pct").textContent = Math.round(p * 100) + " %";
          $("#st-bar").style.width = p * 100 + "%";
        });
        items.push({ source: up.path, name: f.name, source_language: $("#st-lang").value, speakers: Number($("#st-count").value) });
      } catch (err) { D.toast(`Envoi impossible : ${f.name} (${err.message})`, 6000); }
    }
    files = []; file = null; $("#st-file").value = "";
    $("#st-drop").classList.remove("filled");
    $("#st-drop-title").textContent = DROP_TXT[0]; $("#st-drop-sub").textContent = DROP_TXT[1];
    $("#st-go").disabled = false;
    if (!items.length) { runError("Aucune vidéo n'a pu être envoyée."); return; }
    try { await D.post("/api/studio/queue", { items }); } catch (err) { runError(err.message); return; }
    followQueue(queue.length === 1);
  });

  // Suit la file du serveur : vidéo en cours, étape, résumé à la fin
  let following = false;
  async function followQueue(openWhenDone) {
    if (following) return;
    following = true;
    $("#st-new").classList.add("hidden"); $("#st-run").classList.remove("hidden");
    $("#st-run-error").classList.add("hidden"); $("#st-run-close").classList.add("hidden");
    let q = null;
    while (true) {
      try {
        const [qs, s] = await Promise.all([D.api("/api/studio/queue"), D.api("/api/status")]);
        q = qs;
        const many = q.total > 1;
        $("#st-queue").textContent = q.current ? (many ? `Vidéo ${q.position} sur ${q.total} : ${q.current}` : q.current) : "";
        if (s.total_steps === N_STEPS && q.current) {
          const i = Math.max(0, s.step_index);
          const pct = s.state === "completed" ? 100 : Math.round(((i + 0.4) / N_STEPS) * 100);
          $("#st-run-step").textContent = (STEPS.find(([k]) => k === s.step) || [null, "Préparation…"])[1];
          $("#st-run-pct").textContent = pct + " %";
          $("#st-bar").style.width = pct + "%";
          $("#st-steps").innerHTML = STEPS.map(([, label], k) =>
            `<li class="${k < i || s.state === "completed" ? "done" : k === i ? "now" : ""}">${label}</li>`).join("");
        } else if (q.running) {
          $("#st-run-step").textContent = "Recherche de la fiche du film…";
        }
        if (!q.running) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 2000));
    }
    following = false;
    $("#st-queue").textContent = "";
    await loadProjects();
    const ok = q.done.length, found = q.done.filter((d) => d.film).length;
    if (q.failed.length && !ok) {
      runError(q.failed.map((f) => `${f.name} : ${f.error}`).join("\n"));
      return;
    }
    $("#st-run").classList.add("hidden"); $("#st-new").classList.remove("hidden");
    if (openWhenDone && ok === 1 && !q.failed.length) { open(q.done[0].id); return; }
    D.toast(`${ok} vidéo${ok > 1 ? "s" : ""} prête${ok > 1 ? "s" : ""}, ${found} fiche${found > 1 ? "s" : ""} de film trouvée${found > 1 ? "s" : ""}`
      + (q.failed.length ? ` — échec : ${q.failed.map((f) => f.name).join(", ")}` : ""), 9000);
  }

  function runError(message) {
    $("#st-run-error").textContent = message;
    $("#st-run-error").classList.remove("hidden");
    $("#st-run-close").classList.remove("hidden");
  }
  $("#st-run-close").onclick = () => { $("#st-run").classList.add("hidden"); $("#st-new").classList.remove("hidden"); };

  async function loadProjects() {
    const list = await D.api("/api/studio");
    const file = (p, name) => `/api/studio/${encodeURIComponent(p.id)}/file/${name}`;
    $("#st-projects").innerHTML = list.length ? list.map((p, i) => `
      <div class="scene-card" data-open="${i}" role="button" tabindex="0" title="Ouvrir">
        <button class="btn small ghost danger sc-del" data-remove="${i}" title="Supprimer la vidéo, ses prises et ses vidéos terminées">🗑</button>
        <span class="badge-lib${p.published ? " ok" : ""}">${p.published ? "✓ Bibliothèque" : "À terminer"}</span>
        <div class="poster"><video muted playsinline preload="metadata" src="${file(p, "ambiance.mp4")}#t=4"></video>
          <span class="play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></span>
          <span class="dur">${fmt(p.duration)}</span></div>
        <div class="sc-meta"><b>${esc(p.title)}</b>
          <small>${p.speakers} personnage${p.speakers > 1 ? "s" : ""}${p.clips ? ` · ${p.clips} prise${p.clips > 1 ? "s" : ""}` : ""}</small></div>
      </div>`).join("") : `<div class="empty-scenes">Aucune vidéo pour l'instant.<br><small>Choisis-en une à gauche.</small></div>`;
    $("#st-projects").querySelectorAll("[data-open]").forEach((c) => {
      c.onclick = () => open(list[c.dataset.open].id);
      c.onkeydown = (e) => { if (e.key === "Enter") open(list[c.dataset.open].id); };
    });
    // 1er clic : « Confirmer ? » pendant 4 s ; 2e clic : supprime (pas de boîte de dialogue, la fenêtre Mac les gère mal)
    $("#st-projects").querySelectorAll("[data-remove]").forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();   // ne pas ouvrir la vidéo
      if (!b.classList.contains("armed")) {
        b.classList.add("armed"); b.textContent = "Supprimer ?";
        setTimeout(() => { b.classList.remove("armed"); b.textContent = "🗑"; }, 4000);
        return;
      }
      const p = list[b.dataset.remove];
      b.disabled = true;
      try { await D.api(`/api/studio/${encodeURIComponent(p.id)}`, { method: "DELETE" }); D.toast(`« ${p.title} » supprimée`); }
      catch (e) { D.toast(e.message); }
      loadProjects();
    }));
    return list;
  }

  // ------------------------------------------------------------ ouvrir une vidéo
  // L'éditeur sert aux deux onglets : Studio (préparation complète) et Doubler (les clients : la scène, la bande,
  // le micro et la caméra, sans les outils de préparation). Il est déplacé dans l'onglet qui l'ouvre.
  let client = false;
  const editor = $("#st-editor");
  async function open(id, opts) {
    let next;
    try { next = await D.api(`/api/studio/${encodeURIComponent(id)}`); } catch (e) { return D.toast(e.message); }
    if (proj) stopAll();
    client = !!(opts && opts.client);
    if (client) { $("#db-editor-slot").appendChild(editor); $("#db-home").classList.add("hidden"); }
    else if (editor.parentElement !== $("#v-studio")) $("#v-studio").appendChild(editor);
    editor.classList.toggle("client", client);
    editor.classList.toggle("imported", !!next.imported);
    $("#st-back").textContent = client ? "← Scènes" : "← Vidéos";
    $("#st-export").href = `/api/studio/${encodeURIComponent(id)}/export`;
    $("#st-export").onclick = (e) => {   // la scène exportée emporte le son tel quel : voix d'origine à jour d'abord
      if (!proj.imported && voSig() !== (proj.voices_sig || "|")) { e.preventDefault(); D.toast("Clique d'abord sur « Mettre à jour les voix » : la scène exportée garde le son tel qu'il est.", 5000); }
    };
    $("#st-export").setAttribute("download", "");
    proj = next;
    if (client && proj.speakers.some((s) => s.vo) && proj.speakers.some((s) => !s.vo)) {   // Jouer : seulement ceux à doubler
      const vo = new Set(proj.speakers.filter((s) => s.vo).map((s) => s.id));
      proj.speakers = proj.speakers.filter((s) => !vo.has(s.id));
      proj.words = proj.words.filter((w) => !vo.has(w.sp));
    }
    dirty = false; saveState();
    resetHistory();
    proj.speakers.forEach((s) => (s.color = PALETTE[s.id % PALETTE.length]));
    pool.forEach((a) => a.pause()); pool.clear();
    portraits = new Map(); grabPortraits(proj);
    if (!client) $("#st-home").classList.add("hidden");   // une scène ouverte dans Jouer ne vide pas la page Préparer
    $("#st-editor").classList.remove("hidden");
    $("#st-title").textContent = proj.title;
    $("#st-scene-name").textContent = proj.title;
    renderFilm(); renderPublish();
    if (!client && !proj.film_checked && !proj.film) {   // nouvelle vidéo : on devine le film tout de suite (« Harry Potter 4 »…)
      const p = proj;
      D.post(`/api/studio/${encodeURIComponent(p.id)}/film/auto`).then((r) => {
        if (proj === p && r.film) { proj.film = r.film; proj.film_checked = true; renderFilm(); renderPublish(); }
      }).catch(() => {});
    }
    video.src = url("ambiance.mp4");
    vocals.src = url("vocals.m4a");
    who = proj.speakers[0].id;
    $("#st-lat").value = proj.latency_ms || 0; latText();
    const mix = proj.mix || {};
    $("#st-vgain").value = mix.voice ?? 1.2;
    $("#st-again").value = mix.ambience ?? 1;
    $("#st-keep").checked = mix.keep_original !== false;
    refresh();
    renderAll();
    const secure = window.isSecureContext && navigator.mediaDevices && window.MediaRecorder;
    $("#st-mic-warn").classList.toggle("hidden", !!secure);
    $("#st-mic-warn").textContent = secure ? "" : "Le micro du navigateur demande une adresse sécurisée (https). Sur le téléphone, ouvre Studio Rythmo avec l'adresse « Accès depuis partout » (Réglages → Téléphone).";
    $("#st-sp-warn").classList.toggle("hidden", !proj.speakers_error);
    $("#st-sp-warn").textContent = proj.speakers_error || "";
    sepInfo();
    devicesOnOpen();
    if (proj.job && proj.job.running) (proj.job.kind === "separate" ? watchSep() : watchJob());
    window.scrollTo({ top: 0 });
    resize();
  }
  function closeEditor() {
    stopAll(); camStop();
    $("#st-editor").classList.add("hidden");
    if (client) { $("#db-home").classList.remove("hidden"); loadScenes(); }
    else { $("#st-home").classList.remove("hidden"); loadProjects(); }
  }
  $("#st-back").onclick = async () => { if (dirty) await saveNow(true); closeEditor(); };

  function renderAll() { renderWho(); renderPeople(); renderClips(); renderFinals(); renderLines(); resize(); }

  function renderWho() {
    const dub = proj.speakers.filter((s) => !s.vo).length ? proj.speakers.filter((s) => !s.vo) : proj.speakers;   // voix d'origine : on ne le double pas
    if (!dub.some((s) => s.id === who)) who = dub[0].id;
    $("#st-who").innerHTML = dub.map((s) =>
      `<button class="chip ${s.id === who ? "on" : ""}" style="--c:${s.color}" data-sp="${s.id}"><i></i>${esc(s.name)}</button>`).join("");
    $("#st-who").querySelectorAll("[data-sp]").forEach((b) => (b.onclick = () => { who = Number(b.dataset.sp); renderWho(); }));
    $(".who").classList.toggle("solo", dub.length < 2);   // Jouer : un seul personnage, pas de choix à faire
  }

  // ------------------------------------------------------------ bande rythmo
  let W = 0, H = 0, DPR = 1;
  const tv = () => document.fullscreenElement === $("#st-tv");
  const ROWS = () => (proj ? Math.max(1, proj.speakers.length) : 1);
  function baseLane() {         // hauteur d'une ligne quand il y en a deux (la vitesse de défilement en dépend)
    const base = W && W < 600 ? 54 : 74;
    return tv() ? Math.round(base * Math.max(1.4, window.innerHeight / 640)) : base;
  }
  function laneH() {            // plus de personnages : des lignes un peu moins hautes, la bande reste lisible
    const base = baseLane(), n = ROWS();
    return n <= 2 ? base : Math.max(Math.round(base * 0.62), Math.round(base * 2.4 / n));
  }
  function resize() {
    if (!proj) return;
    DPR = window.devicePixelRatio || 1;
    W = band.clientWidth;
    band.style.height = (ROWS() * laneH()) + "px";
    W = band.clientWidth; H = band.clientHeight;
    band.width = W * DPR; band.height = H * DPR;
    document.documentElement.style.setProperty("--band-h", H + "px");
    fitCine();
  }
  // Mode ciné : la vidéo prend toute la hauteur que laissent le titre (au-dessus) et la bande + les commandes (en dessous)
  function fitCine() {
    if (!editor.classList.contains("cine") || client || editor.classList.contains("hidden")) { editor.style.removeProperty("--cine-h"); return; }
    const v = video.getBoundingClientRect(), stage = $("#st-editor .stage").getBoundingClientRect();
    if (!v.height) return;
    const above = v.top + window.scrollY, below = stage.bottom - v.bottom;
    editor.style.setProperty("--cine-h", Math.max(120, Math.floor(window.innerHeight - above - below - 12)) + "px");
  }
  window.addEventListener("resize", resize);
  document.addEventListener("fullscreenchange", () => setTimeout(resize, 50));
  $("#st-tv-go").onclick = () => $("#st-tv").requestFullscreen().catch(() => D.toast("Plein écran refusé par le navigateur"));
  // Commandes du plein écran : chaque bouton relaie celui d'en dessous (même état, mêmes actions)
  const tvBar = $("#st-tvbar");
  tvBar.querySelectorAll("[data-k]").forEach((b) => (b.onclick = () => $(b.dataset.k).click()));
  $("#st-tv-exit").onclick = () => document.exitFullscreen().catch(() => {});
  function tvBarSync() {
    tvBar.querySelectorAll("[data-k]").forEach((b) => {
      const src = $(b.dataset.k);
      b.classList.toggle("hidden", src.classList.contains("hidden"));
      if (b.dataset.k === "#st-pause") b.textContent = src.textContent;
    });
  }
  let tvIdle = 0;
  function tvWake() {
    tvBar.classList.remove("fade"); clearTimeout(tvIdle);
    tvIdle = setTimeout(() => { if (mode !== "idle") tvBar.classList.add("fade"); }, 2500);
  }
  $("#st-tv").addEventListener("mousemove", tvWake);
  document.addEventListener("fullscreenchange", () => {
    tvBarSync(); tvWake();
    // fenêtre de l'appli (1.5.7+) : la fenêtre entière passe en plein écran, barre des tâches comprise
    const api = window.pywebview && window.pywebview.api;
    if (api && typeof api.fullscreen === "function") api.fullscreen(!!document.fullscreenElement);
  });

  function clock() {
    if (mode === "countdown") return recFrom + Math.min(0, (performance.now() - countdownEnd) / 1000);
    return video.currentTime || 0;
  }
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  const bandPps = () => baseLane() * (W < 600 ? 3.6 : 4.4);   // pixels par seconde : assez vite pour que les mots tiennent sans se tasser
  function draw() {
    requestAnimationFrame(draw);
    if (!proj || $("#st-editor").classList.contains("hidden")) return;
    if (!W) resize();
    sync();
    const ctx = band.getContext("2d");
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const t = clock();
    const lh = laneH();
    const pps = bandPps();
    const bar = Math.round(W * 0.33);
    const focus = mode === "record" || mode === "countdown";
    const fs = Math.round(lh * 0.5);
    const textY = (r) => r * lh + lh * 0.54;

    // une ligne sombre par personnage, avec sa couleur sur le bord gauche
    for (let r = 0; r < ROWS(); r++) {
      ctx.fillStyle = r % 2 ? "#24201d" : "#2a2622"; ctx.fillRect(0, r * lh, W, lh);   // la bande : encre chaude (DA)
      if (r) { ctx.fillStyle = "#14120f"; ctx.fillRect(0, r * lh - 1, W, 2); }
      if (ROWS() > 1) { ctx.fillStyle = proj.speakers[r].color; ctx.fillRect(0, r * lh + 3, 4, lh - 6); }
    }
    // ce qui est déjà enregistré : un trait sous les répliques concernées
    for (const p of parts) {
      for (const l of lines) {
        if (l.sp !== p.clip.sp || l.e <= p.a || l.s >= p.b) continue;
        const x0 = Math.max(0, bar + (Math.max(p.a, l.s) - t) * pps), x1 = Math.min(W, bar + (Math.min(p.b, l.e) - t) * pps);
        if (x1 <= x0) continue;
        ctx.fillStyle = speaker(p.clip.sp).color; ctx.globalAlpha = 0.7;
        ctx.fillRect(x0, l.row * lh + lh - 5, x1 - x0, 3); ctx.globalAlpha = 1;
      }
    }
    // le nom du personnage une seule fois, en petit au début de sa ligne (la couleur suffit ensuite)
    const tagSize = Math.max(10, Math.round(lh * 0.19));
    ctx.textBaseline = "middle";
    tagBoxes = []; laneLabels = [];
    const dragY = (row) => drag && drag.moved ? Math.max(fs / 2, Math.min(H - fs / 2, drag.y)) : textY(row);
    if (ROWS() > 1) {
      ctx.font = `800 ${tagSize}px ${getComputedStyle(document.body).fontFamily}`;
      const canVo = !client && !proj.imported;
      for (let r = 0; r < ROWS(); r++) {
        const sp = proj.speakers[r], name = sp.name.length > 22 ? sp.name.slice(0, 21) + "…" : sp.name;
        // Préparer : le nom sert de bouton — 🎙 à doubler (voix retirée) / 🔊 voix d'origine gardée
        const label = (canVo ? (sp.vo ? "🔊 " : "🎙 ") : "") + name.toUpperCase() + (sp.vo ? " · VOIX D'ORIGINE" : "");
        ctx.globalAlpha = sp.vo ? 0.65 : 0.85; ctx.fillStyle = sp.color;
        ctx.fillText(label, 12, r * lh + tagSize * 0.95);
        if (canVo) laneLabels.push({ row: r, x0: 6, x1: 18 + ctx.measureText(label).width, y0: r * lh, y1: r * lh + tagSize * 2 });
      }
      ctx.globalAlpha = 1;
    }
    // les mots : chacun couvre exactement sa durée ; s'il est tenu longtemps, un trait le prolonge
    ctx.font = `700 ${fs}px "Arial Narrow", "Roboto Condensed", "Helvetica Neue", Arial, sans-serif`;
    boxes = [];
    // début du mot suivant sur la même ligne : un mot ne doit jamais déborder dessus
    const nextOnRow = new Array(proj.words.length).fill(Infinity), lastOnRow = {};
    proj.words.map((w, k) => k).sort((a, b) => proj.words[a].s - proj.words[b].s).forEach((k) => {
      if (drag && drag.moved && drag.set.has(k)) return;
      const r = wordRow[k] || 0;
      if (lastOnRow[r] !== undefined) nextOnRow[lastOnRow[r]] = proj.words[k].s;
      lastOnRow[r] = k;
    });
    proj.words.forEach((w, k) => {
      const shifted = drag && drag.axis === "time" && drag.set.has(k);
      const x = bar + (w.s - t + (shifted ? drag.dt : 0)) * pps;
      if (x > W + 10) return;
      const we = drag && drag.resize && drag.k === k ? drag.e : w.e;   // fin en train d'être tirée à la souris
      const width = Math.max((we - w.s) * pps, 4);
      if (x + width + 20 < -10) return;
      const s = speaker(w.sp);
      const dragged = drag && drag.axis === "row" && drag.set.has(k);
      const y = dragged ? dragY(wordRow[k] || 0) : textY(wordRow[k] || 0);
      const natural = ctx.measureText(w.w).width || 1;
      let scale = Math.max(0.55, Math.min((width - fs * 0.25) / natural, 1.3));
      const room = dragged ? Infinity : (nextOnRow[k] - w.s) * pps - fs * 0.2;   // place jusqu'au mot suivant
      if (natural * scale > room) scale = Math.max(0.02, room / natural);
      const squeeze = scale < 0.45 ? Math.max(0.4, scale / 0.45) : 1;        // très serré : le mot rapetisse aussi en hauteur
      const textEnd = x + natural * scale, end = Math.min(x + width, x + room + fs * 0.1);
      const trail = end - textEnd > fs * 1.2;   // trait derrière le mot : c'est sa durée, on le raccourcit en le glissant
      boxes.push({ k, x0: x, x1: trail ? textEnd : Math.max(textEnd, x + width * 0.9), row: wordRow[k] || 0, end, textEnd, trail });
      if (sel.has(w)) {   // mot sélectionné : un bloc surligné à sa couleur
        ctx.save(); ctx.fillStyle = s.color; ctx.strokeStyle = s.color; ctx.lineWidth = 2;
        roundRect(ctx, x - 4, y - fs * 0.6, Math.max(textEnd, x + 8) - x + 8, fs * 1.2, 6);
        ctx.globalAlpha = 0.22; ctx.fill(); ctx.globalAlpha = 1; ctx.stroke(); ctx.restore();
      }
      ctx.globalAlpha = (focus && w.sp !== who ? 0.35 : 1) * (end < bar ? 0.45 : 1) * (s.vo ? 0.4 : 1);
      ctx.fillStyle = s.color;
      ctx.save(); ctx.translate(x, y); ctx.scale(scale, squeeze); ctx.fillText(w.w, 0, 1); ctx.restore();
      if (end - textEnd > fs * 1.2) {
        ctx.fillRect(textEnd + 2, y + fs * 0.36, end - textEnd - 2, Math.max(2, fs * 0.07));
        if (sel.has(w) || (drag && drag.resize && drag.k === k)) ctx.fillRect(end - 3, y + fs * 0.12, 3, fs * 0.5);   // poignée : la fin du mot
      }
      ctx.globalAlpha = 1;
    });
    // trait de synchro : la barre rouge de la DA, avec son halo
    ctx.save(); ctx.shadowColor = "rgba(255,59,47,.9)"; ctx.shadowBlur = 10;
    ctx.fillStyle = "#ff3b2f"; ctx.fillRect(bar - 1.5, 0, 3, H); ctx.restore();
    markActiveLine(t);

    $("#st-time").textContent = fmt(t);
    $("#st-dur").textContent = fmt(video.duration || proj.duration);
    if (video.duration && document.activeElement !== $("#st-seek")) $("#st-seek").value = Math.round((Math.max(t, 0) / video.duration) * 10000);
  }
  requestAnimationFrame(draw);

  $("#st-seek").addEventListener("input", (e) => {
    if (mode === "record" || mode === "countdown") return;
    if (video.duration) video.currentTime = (e.target.value / 10000) * video.duration;
  });

  // ------------------------------------------------------------ lecture synchronisée des prises et des voix d'origine
  function audioFor(clip) {
    let a = pool.get(clip.id);
    if (!a) { a = new Audio(url("clips/" + clip.file)); a.preload = "auto"; pool.set(clip.id, a); }
    return a;
  }
  function sync() {
    const running = (mode === "play" || mode === "record") && !video.paused;
    const t = video.currentTime;
    const active = new Set();
    if (running) {
      for (const p of parts) {
        if (mode === "record" && p.clip.sp === who) continue;   // pas son ancienne prise pendant qu'on enregistre
        if (t < p.a || t >= p.b) continue;
        const target = t - p.clip.at - latency();
        if (target < 0) continue;
        const a = audioFor(p.clip);
        active.add(p.clip.id);
        a.volume = Math.min(1, Number($("#st-vgain").value) / 2);
        if (Math.abs(a.currentTime - target) > 0.15) a.currentTime = target;
        if (a.paused) a.play().catch(() => {});
      }
    }
    pool.forEach((a, id) => { if (!active.has(id) && !a.paused) a.pause(); });
    // À l'écoute : l'image filmée pendant la prise repasse dans le cadre de la caméra, calée sur sa voix
    let shown = null;
    if (running && mode === "play") {
      for (const p of parts) {
        if (!p.clip.cam || t < p.a || t >= p.b) continue;
        const target = t - p.clip.at - latency();
        if (target >= 0) { shown = { clip: p.clip, target }; break; }
      }
    }
    if (shown) {
      const src = url("clips/" + shown.clip.file);
      if (camPlay.dataset.src !== src) { camPlay.dataset.src = src; camPlay.src = src; }
      if (Math.abs(camPlay.currentTime - shown.target) > 0.2) camPlay.currentTime = shown.target;
      if (camPlay.paused) camPlay.play().catch(() => {});
      camBox.classList.add("replay");
    } else if (camBox.classList.contains("replay")) {
      camBox.classList.remove("replay"); camPlay.pause();
    }
    // voix d'origine : guide pendant l'enregistrement, ou personnes non doublées à l'écoute
    let vol = 0;
    if (running && mode === "record" && $("#st-guide").checked) vol = 0.3;
    // Sans aucune prise, « Écouter » = l'ambiance seule : sinon la voix d'origine revenait par bouts, mot par mot
    // (les « syllabes qui ressortent »), alors que le retrait des voix avait marché.
    if (running && mode === "play" && proj.clips.length && $("#st-keep").checked && keep.some(([a, b]) => t >= a && t < b)) vol = 1;
    if (vol > 0) {
      vocals.volume = vol;
      if (Math.abs(vocals.currentTime - t) > 0.15) vocals.currentTime = t;
      if (vocals.paused) vocals.play().catch(() => {});
    } else if (!vocals.paused) vocals.pause();
    video.volume = mode === "orig" ? 1 : Math.min(1, Number($("#st-again").value));
  }

  function stopAll() {
    video.pause();
    if (!$("#st-done").classList.contains("busy")) $("#st-done").classList.add("hidden");
    if (introDone) introDone(false);
    if (recorder && recorder.state !== "inactive") { recTo = video.currentTime; recorder.stop(); }
    $("#st-cd").classList.add("hidden");
    $("#st-rec").classList.add("hidden");
    const wasOrig = mode === "orig";
    mode = "idle";
    if (wasOrig && proj) swapSource("ambiance.mp4");
    buttons();
  }
  function buttons() {
    const busy = mode !== "idle";
    $("#st-stop").classList.toggle("hidden", !busy);
    $("#st-pause").classList.toggle("hidden", !(mode === "play" || mode === "orig"));  // pas de pause pendant une prise
    $("#st-pause").textContent = "⏸ Pause";
    ["#st-orig", "#st-play", "#st-record", "#st-prev", "#st-next"].forEach((s) => $(s).classList.toggle("hidden", busy));
    tvBarSync(); tvWake();
  }
  function swapSource(name) {
    const t = video.currentTime || 0;
    if (video.src.endsWith(url(name))) return Promise.resolve();
    return new Promise((ok, fail) => {
      const done = (err) => { clearTimeout(timer); video.onloadedmetadata = video.onerror = null; err ? fail(err) : ok(); };
      const timer = setTimeout(() => done(new Error(`la piste ${name} ne se charge pas`)), 20000);
      video.onloadedmetadata = () => { video.currentTime = t; done(); };
      video.onerror = () => done(new Error(`la piste ${name} est illisible`));
      video.src = url(name);
    });
  }
  // Safari (la fenêtre de l'appli sur Mac) refuse de lancer un son qui ne part pas pendant le clic : après la
  // présentation (3 à 6 s) la lecture était refusée et rien ne se passait. Un play() pendant le clic débloque
  // chaque lecteur pour la suite.
  function unlockMedia() {
    if (proj) proj.clips.forEach(audioFor);   // les prises aussi : leurs lecteurs existent dès maintenant
    [video, vocals, ...pool.values()].forEach((m) => {
      if (m.dataset.unlocked) return;
      const wasMuted = m.muted; m.muted = true;
      const p = m.play();
      const back = (ok) => { if (ok) m.dataset.unlocked = "1"; if (m !== video || mode === "idle" || mode === "intro") m.pause(); m.muted = wasMuted; };
      if (p && p.then) p.then(() => back(true), () => back(false)); else back(true);
    });
  }
  async function play(kind) {
    unlockMedia();
    stopAll();
    try { await swapSource(kind === "orig" ? "original.mp4" : "ambiance.mp4"); }
    catch (e) { return D.toast("Lecture impossible : " + e.message, 6000); }
    if (video.duration && video.currentTime >= video.duration - 0.1) video.currentTime = 0;
    mode = kind; buttons();
    if (video.currentTime < 0.3 && $("#st-intro-auto").checked && (!(await intro()) || mode !== kind)) return;
    try { await video.play(); }
    catch (e) { stopAll(); D.toast("Lecture refusée (" + (e.name || e.message) + "). Reclique sur Écouter.", 6000); }
  }

  // ------------------------------------------------------------ présentation : logo puis les personnages
  // Image de présentation de chaque personne. Celle qui parle n'est pas toujours à l'écran (Ghostface au téléphone :
  // on voit la blonde) : parmi les images prises pendant ses répliques, on garde la plus différente de celles des
  // autres personnes. Une image choisie à la main (bouton 📷 de la carte Personnes) passe avant tout.
  function grabPortraits(p) {
    const byLen = new Map();
    buildLines(p.words).forEach((l) => { if (!byLen.has(l.sp)) byLen.set(l.sp, []); byLen.get(l.sp).push(l); });
    const todo = [];
    p.speakers.forEach((s) => {
      if (typeof s.portrait === "number") { todo.push({ sp: s.id, t: s.portrait, manual: true }); return; }
      (byLen.get(s.id) || []).sort((a, b) => (b.e - b.s) - (a.e - a.s)).slice(0, 6)
        .forEach((l) => todo.push({ sp: s.id, t: (l.s + l.e) / 2 }));
    });
    const shots = [];
    const v = document.createElement("video");
    v.muted = true; v.preload = "auto"; v.src = url(p.imported ? "ambiance.mp4" : "original.mp4");   // scène importée : pas d'original
    const thumb = document.createElement("canvas"); thumb.width = 32; thumb.height = 18;
    const tctx = thumb.getContext("2d", { willReadFrequently: true });
    const dist = (a, b) => { let d = 0; for (let i = 0; i < a.length; i += 4) d += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return d / (a.length * 0.75 * 255); };
    const choose = () => {
      const talk = new Map(); (byLen.size ? [...byLen] : []).forEach(([sp, ls]) => talk.set(sp, ls.reduce((n, l) => n + l.e - l.s, 0)));
      const order = [...new Set(shots.map((x) => x.sp))].sort((a, b) => (talk.get(b) || 0) - (talk.get(a) || 0));
      const chosen = [];
      for (const sp of order) {
        const mine = shots.filter((x) => x.sp === sp), others = shots.filter((x) => x.sp !== sp);
        const manual = mine.find((x) => x.manual);
        let best = manual, score = 1;
        if (!best) for (const c of mine) {
          const near = Math.min(...[...chosen, ...others].map((o) => dist(c.px, o.px)), 1);
          if (!best || near > score) { best = c; score = near; }
        }
        const dup = !manual && chosen.length && Math.min(...chosen.map((o) => dist(best.px, o.px))) < 0.03;
        if (best && !dup) { portraits.set(sp, best.url); chosen.push(best); } else portraits.delete(sp);  // pas deux fois la même image
      }
    };
    const next = () => {
      if (proj !== p) return;
      if (!todo.length) { v.removeAttribute("src"); v.load(); choose(); if (proj === p) renderPeople(); return; }
      const job = todo.shift();
      v.addEventListener("seeked", () => {
        const c = document.createElement("canvas");
        c.width = 480; c.height = Math.round(480 * (v.videoHeight / v.videoWidth || 9 / 16));
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        tctx.drawImage(v, 0, 0, 32, 18);
        try { shots.push({ ...job, url: c.toDataURL("image/jpeg", 0.85), px: tctx.getImageData(0, 0, 32, 18).data }); } catch {}
        next();
      }, { once: true });
      v.currentTime = job.t;
    };
    v.addEventListener("loadeddata", next, { once: true });
  }
  function fitCastNames() {     // le nom tient dans son panneau : on réduit la taille jusqu'à ce qu'il ne soit plus rogné
    $("#st-intro").querySelectorAll(".cast b").forEach((b) => {
      if (!b.firstElementChild) b.innerHTML = `<span style="display:inline-block">${esc(b.textContent)}</span>`;
      b.style.fontSize = "";
      const cs = getComputedStyle(b), room = () => b.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      let size = parseFloat(cs.fontSize);
      while (b.firstElementChild.offsetWidth > room() && size > 10) { size -= 1; b.style.fontSize = size + "px"; }
    });
    const names = [...$("#st-intro").querySelectorAll(".cast b")];   // tous les noms à la même taille, la plus petite
    const min = Math.min(...names.map((b) => parseFloat(getComputedStyle(b).fontSize)));
    names.forEach((b) => (b.style.fontSize = min + "px"));
  }
  let introDone = null;
  function intro() {            // résout true quand la présentation est finie, false si on l'a arrêtée
    const box = $("#st-intro"), logo = box.querySelector(".intro-logo"), cast = box.querySelector(".intro-cast");
    cast.querySelector("h2").textContent = proj.title.replace(/\s+\d{1,2}-\d{1,2}\s+\d{1,2}h\d{2}$/, "");
    const shown = proj.speakers.filter((s) => s.intro !== false && !s.vo);   // décochées dans « Personnages et présentation », ou en voix d'origine
    cast.querySelector(".cast").style.setProperty("--n", Math.max(1, shown.length));
    cast.querySelector(".cast").innerHTML = shown.map((s, i) =>
      `<div style="--c:${s.color};--i:${i}">${portraits.has(s.id) ? `<img src="${portraits.get(s.id)}" alt="">` : ""}<b>${esc(s.name)}</b></div>`).join("");
    box.classList.remove("hidden"); logo.classList.remove("hidden"); cast.classList.add("hidden");
    return new Promise((ok) => {
      const timers = [];
      const finish = (result) => { timers.forEach(clearTimeout); box.classList.add("hidden"); box.onclick = null; introDone = null; ok(result); };
      introDone = finish;
      if (shown.length) timers.push(setTimeout(() => { logo.classList.add("hidden"); cast.classList.remove("hidden"); fitCastNames(); }, 2000));
      timers.push(setTimeout(() => finish(true), shown.length ? 2000 + 1500 + shown.length * 700 : 2200));
      box.onclick = () => finish(true);
    });
  }
  $("#st-intro-go").onclick = async () => { stopAll(); mode = "intro"; buttons(); await intro(); if (mode === "intro") { mode = "idle"; buttons(); } };
  $("#st-intro-preview").onclick = () => { $("#st-tv").scrollIntoView({ behavior: "smooth", block: "center" }); $("#st-intro-go").click(); };
  $("#st-orig").onclick = () => play("orig");
  $("#st-play").onclick = () => play("play");
  $("#st-stop").onclick = () => stopAll();
  function togglePause() {      // pause / reprise sans perdre ce qu'on écoute (Original ou Écouter)
    if (mode !== "play" && mode !== "orig") return;
    if (video.paused) { video.play().catch(() => {}); $("#st-pause").textContent = "⏸ Pause"; }
    else { video.pause(); $("#st-pause").textContent = "▶ Reprendre"; }
  }
  $("#st-pause").onclick = togglePause;
  document.addEventListener("keydown", (e) => {   // barre d'espace : pause / reprise (pas pendant qu'on tape un texte)
    if (e.code !== "Space" || !proj || $("#st-editor").classList.contains("hidden")) return;
    const tag = document.activeElement.tagName;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
    // espace = fin de la prise, même si un bouton a le focus (sinon l'espace « cliquerait » ce bouton)
    if (mode === "record" || mode === "countdown" || mode === "intro") { e.preventDefault(); stopAll(); return; }
    if (tag === "BUTTON") return;
    if (mode === "play" || mode === "orig") { e.preventDefault(); togglePause(); }
  });
  document.addEventListener("keydown", (e) => {   // touche R : lancer une prise (pratique en plein écran télé)
    if (e.key.toLowerCase() !== "r" || e.ctrlKey || e.metaKey || e.altKey || !proj || !client || $("#st-editor").classList.contains("hidden")) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    if (mode === "idle") { e.preventDefault(); $("#st-record").click(); }
  });
  video.addEventListener("ended", () => stopAll());

  // répliques de la personne choisie
  function jump(dir) {
    const t = video.currentTime;
    const mine = lines.filter((l) => l.sp === who);
    const target = dir > 0 ? mine.find((l) => l.s - 1.5 > t + 0.2) : [...mine].reverse().find((l) => l.s - 1.5 < t - 0.6);
    if (!target) return D.toast(dir > 0 ? "Plus de réplique après" : "Pas de réplique avant");
    video.currentTime = Math.max(0, target.s - 1.5);
  }
  $("#st-prev").onclick = () => jump(-1);
  $("#st-next").onclick = () => jump(1);

  // ------------------------------------------------------------ enregistrement
  function videoMime() {        // prise filmée : la voix et l'image de la webcam dans le même fichier (toujours synchrones)
    for (const t of ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm", "video/mp4"]) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
    }
    return "";
  }
  function mimeType() {
    for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
    }
    return "";
  }
  $("#st-record").onclick = async () => {
    unlockMedia();
    stopAll();
    try {
      stream = await micStream();
    } catch {
      if (window.pywebview && confirm("Le micro n'est pas accessible dans cette fenêtre. Ouvrir Studio Rythmo dans ton navigateur pour enregistrer ?")) {
        window.pywebview.api.open_browser();
        return;
      }
      return D.toast("Micro inaccessible : autorise-le dans le navigateur.", 5000);
    }
    await swapSource("ambiance.mp4");
    if (video.duration && video.currentTime >= video.duration - 0.5) video.currentTime = 0;
    if (video.currentTime < 0.3 && $("#st-intro-auto").checked) {
      mode = "intro"; buttons();
      if (!(await intro()) || mode !== "intro") return;
    }
    recFrom = video.currentTime;
    chunks = []; playStart = 0;
    // Webcam allumée : on la filme pendant la prise, pour la revoir à l'écoute
    const vtype = cam && cam.getVideoTracks().length ? videoMime() : "";
    recWithCam = !!vtype;
    const type = vtype || mimeType();
    const recStream = recWithCam ? new MediaStream([...stream.getAudioTracks(), ...cam.getVideoTracks()]) : stream;
    const opts = type ? { mimeType: type } : {};
    if (recWithCam) Object.assign(opts, { videoBitsPerSecond: 2500000, audioBitsPerSecond: 160000 });
    recorder = new MediaRecorder(recStream, opts);
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onstop = saveTake;
    recStart = performance.now();
    recorder.start(250);
    // décompte de 3 secondes : la bande défile déjà jusqu'au point de départ
    mode = "countdown"; buttons();
    countdownEnd = performance.now() + 3000;
    $("#st-cd").classList.remove("hidden");
    const count = () => {
      if (mode !== "countdown") return;
      const ms = countdownEnd - performance.now();
      if (ms > 0) {
        $("#st-cd b").textContent = Math.ceil(ms / 1000);
        $("#st-cd .cd-bar i").style.width = (ms / 30) + "%";
        requestAnimationFrame(count); return;
      }
      $("#st-cd").classList.add("hidden");
      $("#st-rec").classList.remove("hidden");
      mode = "record";
      video.addEventListener("playing", () => { playStart = performance.now(); }, { once: true });
      video.play();
    };
    count();
  };

  // Bandeau de fin de prise, par-dessus la scène : on voit que c'est enregistré, et quoi faire ensuite
  let lastTake = null, doneTimer = 0;
  function takeDone(kind, title, sub) {
    const box = $("#st-done");
    clearTimeout(doneTimer);
    box.className = "take-done" + (kind === "busy" ? " busy" : kind === "bad" ? " bad" : "");
    $("#st-done-title").textContent = title; $("#st-done-sub").textContent = sub || "";
    box.querySelector(".btns").classList.toggle("hidden", kind !== "ok");
    if (kind === "bad") doneTimer = setTimeout(() => box.classList.add("hidden"), 8000);
  }
  const hideDone = () => { clearTimeout(doneTimer); $("#st-done").classList.add("hidden"); };
  $("#st-done-close").onclick = hideDone;
  $("#st-done-play").onclick = () => { hideDone(); if (lastTake) video.currentTime = Math.max(0, lastTake.from - 0.5); $("#st-play").click(); };
  $("#st-done-redo").onclick = () => { hideDone(); if (lastTake) video.currentTime = Math.max(0, lastTake.from); $("#st-record").click(); };
  $("#st-done-export").onclick = () => { hideDone(); exportMp4(); };

  async function saveTake() {
    const from = recFrom, to = recTo;
    if (!chunks.length || !playStart || to - from < 0.3) return;
    const type = recorder.mimeType || (recWithCam ? "video/webm" : "audio/webm");
    const blob = new Blob(chunks, { type });
    const at = from - (playStart - recStart) / 1000;    // instant de la vidéo qui correspond au début du fichier
    const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : "webm";
    const q = new URLSearchParams({ sp: who, start: from.toFixed(3), end: to.toFixed(3), at: at.toFixed(3), ext, cam: recWithCam ? 1 : 0 });
    takeDone("busy", "Enregistrement de la prise…", `${speaker(who).name} · ${fmt(from)} → ${fmt(to)}`);
    try {
      const res = await fetch(`/api/studio/${encodeURIComponent(proj.id)}/clips?${q}`, { method: "POST", body: blob });
      if (!res.ok) throw new Error((await res.json()).detail);
      const clip = await res.json();
      proj.clips.push(clip);
      refresh(); renderClips(); renderPeople();
      lastTake = clip;
      takeDone("ok", "✓ Prise enregistrée", `${speaker(clip.sp).name} · ${fmt(clip.from)} → ${fmt(clip.to)}${clip.cam ? " · avec la caméra" : ""}`);
    } catch (e) { takeDone("bad", "La prise n'a pas pu être enregistrée", e.message); }
  }

  // ------------------------------------------------------------ personnes
  // ------------------------------------------------------------ voix d'origine par personnage
  // « Voix d'origine » = on ne le double pas : sa vraie voix est remise dans l'ambiance pendant ses répliques, par
  // « Mettre à jour les voix » (le serveur mixe la piste des voix déjà séparée : quelques secondes, pas de retraitement).
  function voSig() {   // même calcul que studio_core.vo_signature
    const ids = proj.speakers.filter((s) => s.vo).map((s) => s.id).sort((a, b) => a - b);
    const r = [];
    proj.words.filter((w) => ids.includes(w.sp)).sort((a, b) => a.s - b.s).forEach((w) => {
      const s = Math.max(0, w.s - 0.15), e = w.e + 0.15, last = r[r.length - 1];
      if (last && s - last[1] < 0.5) last[1] = Math.max(last[1], e); else r.push([s, e]);
    });
    return ids.join(",") + "|" + r.map(([a, b]) => a.toFixed(1) + "-" + b.toFixed(1)).join(";");
  }
  function voPendingUi() {
    if (!proj) return;
    const pending = !proj.imported && !client && voSig() !== (proj.voices_sig || "|");
    const bar = $("#st-vo-bar"), was = !bar.classList.contains("hidden");
    bar.classList.toggle("hidden", !pending);
    if (was !== pending) fitCine();   // mode ciné : le bandeau prend de la place sous les commandes
    document.querySelectorAll(".st-vo-go").forEach((b) => b.classList.toggle("primary", pending));
  }
  async function toggleVo(s) {
    if (client || proj.imported) return;
    if (s.vo) delete s.vo; else s.vo = true;
    commitHistory();
    renderWho(); renderPeople(); voPendingUi();
    await save({ speakers: proj.speakers });
    D.toast(s.vo ? `${s.name} : voix d'origine gardée. Clique sur « Mettre à jour les voix ».` : `${s.name} : à doubler (sa voix sera retirée à la mise à jour).`, 4000);
  }
  async function rebuildVoices() {
    if (!proj || proj.imported) return;
    stopAll();
    const btns = document.querySelectorAll(".st-vo-go");
    btns.forEach((b) => { b.disabled = true; b.dataset.label = b.textContent; b.textContent = "Mise à jour des voix…"; });
    try {
      if (dirty || saveTimer) await saveNow(true);   // le serveur lit les mots et les personnages enregistrés
      const t = video.currentTime || 0;
      video.removeAttribute("src"); video.load();   // la page lâche la vidéo : Windows refuse de remplacer un fichier ouvert
      let r;
      try { r = await D.post(`/api/studio/${encodeURIComponent(proj.id)}/voices`); }
      finally { if (!r) { video.src = url("ambiance.mp4"); video.addEventListener("loadedmetadata", () => { video.currentTime = t; }, { once: true }); } }
      proj.voices_sig = r.voices_sig;
      video.src = url("ambiance.mp4") + "?t=" + Date.now();
      video.addEventListener("loadedmetadata", () => { video.currentTime = t; }, { once: true });
      const kept = proj.speakers.filter((s) => s.vo).map((s) => s.name);
      D.toast(kept.length ? `Voix d'origine remise : ${kept.join(", ")}` : "Plus aucune voix d'origine : toutes les voix sont retirées", 4000);
    } catch (e) { D.toast(e.message, 6000); }
    btns.forEach((b) => { b.disabled = false; b.textContent = b.dataset.label || "🔊 Mettre à jour les voix"; });
    voPendingUi();
  }
  document.querySelectorAll(".st-vo-go").forEach((b) => (b.onclick = rebuildVoices));

  function renderPeople() {
    $("#st-people").innerHTML = proj.speakers.map((s) => {
      const n = lines.filter((l) => l.sp === s.id).length, c = proj.clips.filter((k) => k.sp === s.id).length;
      const img = portraits.get(s.id);
      return `<div class="person${s.intro === false ? " off" : ""}" style="--c:${s.color}">
        <button class="pic" data-portrait="${s.id}" title="Prendre l'image affichée en ce moment dans la vidéo">${img ? `<img src="${img}" alt="">` : "<span>📷</span>"}</button>
        <div class="who-col"><input type="text" value="${esc(s.name)}" data-sp="${s.id}" maxlength="30">
          <small>${n} réplique${n > 1 ? "s" : ""} · ${c} prise${c > 1 ? "s" : ""}${typeof s.portrait === "number" ? ` · image à ${fmt(s.portrait)} <a href="#" data-auto="${s.id}">auto</a>` : " · image auto"}</small></div>
        <label class="in-intro" title="Montrer ce personnage dans la présentation"><input type="checkbox" data-intro="${s.id}"${s.intro === false ? "" : " checked"}><span>Présentation</span></label>
        ${proj.imported ? "" : `<label class="in-intro" title="Ne pas le doubler : sa vraie voix reste dans la scène (après « Mettre à jour les voix »)"><input type="checkbox" data-vo="${s.id}"${s.vo ? " checked" : ""}><span>Voix d'origine</span></label>`}
        ${proj.speakers.length > 1 ? `<button class="btn small icon ghost danger" data-del="${s.id}" title="Supprimer ce personnage">🗑</button>` : ""}</div>`;
    }).join("");
    $("#st-people").querySelectorAll("[data-portrait]").forEach((b) => (b.onclick = async () => {
      const s = speaker(Number(b.dataset.portrait));
      s.portrait = Math.round((video.currentTime || 0) * 100) / 100;
      commitHistory(); await save({ speakers: proj.speakers });
      portraits = new Map(); grabPortraits(proj); renderPeople();
      D.toast(`Image de ${s.name} : celle de ${fmt(s.portrait)}`);
    }));
    $("#st-people").querySelectorAll("[data-auto]").forEach((a) => (a.onclick = async (e) => {
      e.preventDefault();
      delete speaker(Number(a.dataset.auto)).portrait;
      commitHistory(); await save({ speakers: proj.speakers });
      portraits = new Map(); grabPortraits(proj); renderPeople();
    }));
    // Supprimer un personnage (détecté en trop) : ses répliques passent au personnage choisi, ses prises doivent être supprimées avant
    $("#st-people").querySelectorAll("[data-del]").forEach((b) => (b.onclick = async () => {
      const s = speaker(Number(b.dataset.del));
      if (proj.clips.some((k) => k.sp === s.id)) { D.toast(`${s.name} a des prises : supprime-les d'abord (carte Prises).`, 4500); return; }
      const others = proj.speakers.filter((x) => x.id !== s.id);
      const n = proj.words.filter((w) => w.sp === s.id).length;
      let to = others[0];
      if (n && others.length > 1) {
        const pick = prompt(`Supprimer ${s.name}. À qui donner ses répliques ?\n` + others.map((x, i) => `${i + 1}. ${x.name}`).join("\n"), "1");
        if (pick === null) return;
        to = others[Math.min(others.length, Math.max(1, Number(pick) || 1)) - 1];
      } else if (!confirm(n ? `Supprimer ${s.name} ? Ses répliques passent à ${to.name}.` : `Supprimer ${s.name} ?`)) return;
      proj.words.forEach((w) => { if (w.sp === s.id) w.sp = to.id; });
      proj.speakers = others;
      if (who === s.id) who = to.id;
      commitHistory(); await save({ words: proj.words, speakers: proj.speakers });
      refresh(); renderWho(); renderLines(); renderClips();
      portraits = new Map(); grabPortraits(proj); renderPeople();
      D.toast(`${s.name} supprimé` + (n ? ` : ses répliques sont à ${to.name}` : ""));
    }));
    $("#st-people").querySelectorAll("[data-vo]").forEach((el) => el.addEventListener("change", () => {
      const s = speaker(Number(el.dataset.vo));
      if (!!s.vo !== el.checked) toggleVo(s);
    }));
    voPendingUi();
    $("#st-people").querySelectorAll("[data-intro]").forEach((el) => el.addEventListener("change", async () => {
      const s = speaker(Number(el.dataset.intro));
      if (el.checked) delete s.intro; else s.intro = false;
      commitHistory(); await save({ speakers: proj.speakers });
      renderPeople();
    }));
    $("#st-people").querySelectorAll("input[data-sp]").forEach((el) => el.addEventListener("change", async () => {
      speaker(Number(el.dataset.sp)).name = el.value.trim() || `Personne ${Number(el.dataset.sp) + 1}`;
      commitHistory(); await save({ speakers: proj.speakers });
      renderWho(); renderLines(); renderClips();
    }));
  }
  $("#st-recount-go").onclick = async () => {
    if (proj.clips.length && !confirm("Recompter peut changer qui dit quoi. Les prises déjà faites sont gardées. Continuer ?")) return;
    try { await D.post(`/api/studio/${encodeURIComponent(proj.id)}/speakers`, { count: Number($("#st-recount").value) }); watchJob(); }
    catch (e) { D.toast(e.message); }
  };
  // ------------------------------------------------------------ refaire le retrait des voix
  function sepInfo() {
    $("#st-sep-info").textContent = proj.separation === "roformer" ? "Voix retirées en haute qualité (Mel-RoFormer Bleedless)"
      : "Voix retirées avec l'ancienne méthode (Demucs) : des voix restent";
    const err = proj.separation_error && proj.separation !== "roformer";
    $("#st-sep-status").classList.toggle("hidden", !err);
    if (err) $("#st-sep-status").textContent = "Le moteur haute qualité a échoué : " + proj.separation_error;
  }
  $("#st-sep-go").onclick = async () => {
    stopAll();
    try { await D.post(`/api/studio/${encodeURIComponent(proj.id)}/separate`); watchSep(); }
    catch (e) { D.toast(e.message); }
  };
  function watchSep() {
    const st = $("#st-sep-status"), id = proj.id;
    $("#st-sep-go").disabled = true;
    st.classList.remove("hidden");
    st.innerHTML = `<div class="sep-prog"><div class="sep-line"><span id="st-sep-step">Démarrage…</span><b id="st-sep-pct">0 %</b></div>
      <div class="progress"><div id="st-sep-bar"></div></div></div>`;
    const timer = setInterval(async () => {
      let p;
      try { p = await D.api(`/api/studio/${encodeURIComponent(id)}`); } catch { return; }
      if (p.job && p.job.running) {  // avancement réel envoyé par le moteur
        const pct = Math.round((p.job.progress || 0) * 100);
        if ($("#st-sep-bar")) { $("#st-sep-bar").style.width = pct + "%"; $("#st-sep-pct").textContent = pct + " %";
          $("#st-sep-step").textContent = p.job.step || "Retrait des voix…"; }
        return;
      }
      clearInterval(timer);
      st.classList.add("hidden"); $("#st-sep-go").disabled = false;
      if (!proj || proj.id !== id) return;
      if (p.job && p.job.error) return D.toast(p.job.error, 6000);
      proj.separation = p.separation; sepInfo();
      const t = video.currentTime || 0, bust = "?t=" + Date.now();
      video.src = url("ambiance.mp4") + bust; vocals.src = url("vocals.m4a") + bust;
      video.addEventListener("loadedmetadata", () => { video.currentTime = t; }, { once: true });
      D.toast("Voix retirées en haute qualité");
    }, 2000);
  }
  function watchJob() {
    clearInterval(jobPoller);
    const st = $("#st-recount-status");
    st.classList.remove("hidden");
    st.innerHTML = `<span class="dot warn"></span>Détection…`;
    jobPoller = setInterval(async () => {
      let p;
      try { p = await D.api(`/api/studio/${encodeURIComponent(proj.id)}`); } catch { return; }
      if (p.job && p.job.running) { st.innerHTML = `<span class="dot warn"></span>Détection… ${Math.round(p.job.progress * 100)} %`; return; }
      clearInterval(jobPoller);
      st.classList.add("hidden");
      if (p.job && p.job.error) D.toast(p.job.error, 6000);
      Object.assign(proj, { words: p.words, speakers: p.speakers, speakers_error: p.speakers_error });
      proj.speakers.forEach((s) => (s.color = PALETTE[s.id % PALETTE.length]));
      portraits = new Map(); grabPortraits(proj);
      if (!proj.speakers.some((s) => s.id === who)) who = proj.speakers[0].id;
      $("#st-sp-warn").classList.toggle("hidden", !proj.speakers_error);
      $("#st-sp-warn").textContent = proj.speakers_error || "";
      refresh(); renderAll(); resetHistory();
      const n = proj.speakers.length;
      D.toast(`${n} personne${n > 1 ? "s" : ""} détectée${n > 1 ? "s" : ""}`);
    }, 1500);
  }

  // ------------------------------------------------------------ prises
  function renderClips() {
    $("#st-export-quick").classList.toggle("hidden", !proj.clips.length);   // Jouer : l'export dès qu'il y a une prise
    const sorted = [...proj.clips].sort((a, b) => a.from - b.from);
    // Jouer : les prises en ligne sous les commandes ; Préparer : la carte Prises
    $("#st-takes").innerHTML = sorted.length ? `<span class="tk-label">Prises</span>` + sorted.map((c, i) => {
      const s = speaker(c.sp);
      return `<div class="tk" style="--c:${s.color}"><i></i><span>${i + 1}. ${esc(s.name)} · ${fmt(c.from)}–${fmt(c.to)}${c.cam ? " 🎥" : ""}</span>
        <button class="tk-btn" data-go="${c.id}" title="Réécouter cette prise">▶</button><button class="tk-btn del" data-del="${c.id}" title="Supprimer cette prise">✕</button></div>`;
    }).join("") : "";
    $("#st-clips").innerHTML = sorted.length ? sorted.map((c) => {
      const s = speaker(c.sp);
      return `<div class="clip" style="--c:${s.color}"><i></i><span><b>${esc(s.name)}</b> · ${fmt(c.from)} → ${fmt(c.to)}</span>
        <button class="btn small ghost" data-go="${c.id}" title="Écouter">▶</button>
        <button class="btn small ghost danger" data-del="${c.id}" title="Supprimer">✕</button></div>`;
    }).join("") : `<p class="hint" style="margin:0">Aucune prise pour l'instant.</p>`;
    document.querySelectorAll("#st-clips [data-go], #st-takes [data-go]").forEach((b) => (b.onclick = async () => {
      const c = proj.clips.find((k) => k.id === b.dataset.go);
      stopAll(); await swapSource("ambiance.mp4");
      video.currentTime = Math.max(0, c.from - 0.5);
      play("play");
    }));
    document.querySelectorAll("#st-clips [data-del], #st-takes [data-del]").forEach((b) => (b.onclick = async () => {
      if (!b.classList.contains("armed")) {   // 1er clic : confirmer (pas de fenêtre de dialogue)
        b.classList.add("armed"); b.textContent = "Supprimer ?";
        setTimeout(() => { if (b.isConnected) { b.classList.remove("armed"); b.textContent = "✕"; } }, 3500);
        return;
      }
      await D.api(`/api/studio/${encodeURIComponent(proj.id)}/clips/${b.dataset.del}`, { method: "DELETE" });
      proj.clips = proj.clips.filter((k) => k.id !== b.dataset.del);
      refresh(); renderClips(); renderPeople();
    }));
  }

  // ------------------------------------------------------------ film (fiche de l'accueil Jouer)
  function renderFilm() {
    const f = proj.film;
    $("#st-film-now").innerHTML = f
      ? `<div class="fp">${f.poster ? `<img src="${url("poster.jpg")}?v=${encodeURIComponent((f.wiki || f.title) + (f.v || "") + (f.rev || ""))}" alt="">` : ""}</div>
         <div><b>${esc(f.title)}</b><small>${esc([f.year, f.about].filter(Boolean).join(" · "))}</small>
         <button class="btn small ghost danger" id="st-film-none">Aucun film</button></div>`
      : `<p class="hint" style="margin:0">Aucun film pour cette vidéo : elle apparaît dans « Autres scènes ».</p>`;
    $("#st-film-results").innerHTML = "";
    const none = $("#st-film-none");
    if (none) none.onclick = () => chooseFilm(null);
  }
  // Dernière étape de Préparer : la scène n'apparaît dans la Bibliothèque (et dans Jouer) qu'une fois validée ici
  const n2t = (n) => n >= 5 ? "5 personnes et +" : `${n} personne${n > 1 ? "s" : ""}`;
  function renderPublish() {
    const f = proj.film, on = !!proj.published;
    $("#st-publish").classList.toggle("done", on);
    $("#st-publish h2").textContent = on ? "✓ Dans la Bibliothèque" : "Dernière étape : la Bibliothèque";
    $("#st-pub-poster").innerHTML = f && f.poster ? `<img src="${url("poster.jpg")}?v=${encodeURIComponent((f.wiki || "") + (f.v || "") + (f.rev || ""))}" alt="">` : "🎬";
    $("#st-pub-title").textContent = f ? `${f.title}${f.year ? " (" + f.year + ")" : ""}` : "Aucun film choisi";
    $("#st-pub-hint").textContent = on ? (f ? "La scène est rangée avec ce film dans la Bibliothèque et dans Jouer." : "Elle est dans « Autres scènes » de la Bibliothèque et de Jouer.")
      : f ? "La scène sera rangée avec ce film, sa jaquette et son résumé." : "Elle sera rangée dans « Autres scènes ». Choisis le film pour avoir sa jaquette.";
    $("#st-pub-film").textContent = f ? "🎬 Changer de film" : "🎬 Choisir la jaquette du film";
    const auto = Math.min(Math.max((proj.speakers || []).filter((s) => !s.vo).length || 1, 1), 5), cur = proj.players || auto;
    $("#st-pub-pers").innerHTML = [1, 2, 3, 4, 5].map((n) => `<button data-n="${n}" class="${cur === n ? "on" : ""}${proj.players ? "" : " auto"}">
      <b>${n >= 5 ? "5+" : n}</b><small>${n === 1 ? "personne" : "personnes"}</small></button>`).join("");
    $("#st-pub-pers-hint").textContent = proj.players ? `Rangée dans « ${n2t(proj.players)} » de Jouer.`
      : `Pas encore choisi : rangée pour l'instant dans « ${n2t(auto)} » (nombre de personnages détectés). Touche le bon nombre.`;
    $("#st-pub-pers").querySelectorAll("[data-n]").forEach((b) => (b.onclick = async () => {
      const n = Number(b.dataset.n);
      try { proj.players = (await D.post(`/api/studio/${encodeURIComponent(proj.id)}/players`, { n })).players; } catch (err) { D.toast(err.message); return; }
      renderPublish();
      D.toast(`Scène rangée dans « ${n2t(n)} »`, 2500);
    }));
    $("#st-pub-go").textContent = on ? "Retirer de la Bibliothèque" : "✓ Créer la scène dans la Bibliothèque";
    $("#st-pub-go").className = on ? "btn ghost danger" : "btn primary";
  }
  $("#st-pub-go").onclick = async () => {
    const on = !proj.published;
    if (await save({ published: on })) {
      proj.published = on; renderPublish();
      D.toast(on ? `« ${proj.film ? proj.film.title : proj.title} » est dans la Bibliothèque` : "Retirée de la Bibliothèque", 4000);
    }
  };
  $("#st-pub-film").onclick = () => {
    const card = $("#st-film-q").closest(".card");
    card.classList.remove("folded");
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    if (!$("#st-film-q").value) $("#st-film-q").value = proj.title.replace(/\s+\d{1,2}-\d{1,2}\s+\d{1,2}h\d{2}$/, "").replace(/[_-]+/g, " ");
    searchFilm();
  };
  async function chooseFilm(wiki) {
    $("#st-film-results").innerHTML = `<p class="hint" style="margin:0">${wiki ? "Récupération de la fiche…" : "…"}</p>`;
    try {
      const r = await D.api(`/api/studio/${encodeURIComponent(proj.id)}/film`, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wiki }) });
      proj.film = r.film; proj.film_checked = true; renderFilm(); renderPublish();
      D.toast(r.film ? `Film : ${r.film.title}` : "Plus de film pour cette vidéo");
    } catch (e) { $("#st-film-results").innerHTML = ""; D.toast(e.message, 5000); }
  }
  async function searchFilm() {
    const q = $("#st-film-q").value.trim();
    if (!q) return;
    $("#st-film-results").innerHTML = `<p class="hint" style="margin:0">Recherche…</p>`;
    try {
      const hits = await D.api(`/api/studio/film/search?q=${encodeURIComponent(q)}`);
      $("#st-film-results").innerHTML = hits.length ? hits.map((h, i) => `<button data-hit="${i}" title="${esc(h.description)}">
          <div class="fr-p">${h.poster ? `<img src="${esc(h.poster)}" alt="" loading="lazy">` : "🎬"}</div><b>${esc(h.title.replace(/\s*\(((télé)?film|(mini-)?série)[^)]*\)$/, ""))}</b><small>${esc([h.kind === "série" ? "Série" : "", (h.description.match(/(19|20)\d{2}/) || [""])[0]].filter(Boolean).join(" · "))}</small></button>`).join("")
        : `<p class="hint" style="margin:0">Aucun film ni série trouvés : remplis la fiche à la main ci-dessous.</p>`;
      $("#st-film-results").querySelectorAll("[data-hit]").forEach((b) => (b.onclick = () => chooseFilm(hits[b.dataset.hit].title)));
    } catch (e) { $("#st-film-results").innerHTML = ""; D.toast(e.message, 5000); }
  }
  // ---- fiche remplie à la main : film ou série que la recherche ne trouve pas
  const fh = { poster: null, backdrop: null, logo: null, remove: {} };   // nouvelle image (data: ou http) par case
  let fhPick = null;
  function fhShow(key, src) {
    const drop = $(`#st-film-form .fh-img[data-key="${key}"] .fh-drop`);
    drop.style.backgroundImage = src ? `url("${src.replace(/"/g, "%22")}")` : "";
    drop.classList.toggle("has", !!src);
  }
  function fhSet(key, value) { fh[key] = value; delete fh.remove[key]; fhShow(key, value); }
  const fhRead = (file) => new Promise((ok, ko) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = ko; r.readAsDataURL(file); });
  $("#st-film-hand").onclick = () => {
    const f = proj.film || {}, form = $("#st-film-form");
    form.classList.toggle("hidden");
    if (form.classList.contains("hidden")) return;
    $("#fh-title").value = f.title || $("#st-film-q").value.trim() || proj.title.replace(/\s+\d{1,2}-\d{1,2}\s+\d{1,2}h\d{2}$/, "").replace(/[_-]+/g, " ");
    $("#fh-year").value = f.year || "";
    $("#fh-kind").value = f.kind === "série" ? "série" : "film";
    $("#fh-synopsis").value = f.synopsis || "";
    Object.assign(fh, { poster: null, backdrop: null, logo: null, remove: {} });
    const v = encodeURIComponent((f.wiki || f.title || "") + (f.v || "")) + "&t=" + Date.now();
    fhShow("poster", f.poster ? url("poster.jpg") + "?v=" + v : null);
    fhShow("backdrop", f.backdrop ? url("backdrop.jpg") + "?v=" + v : null);
    fhShow("logo", f.logo ? url("logo.png") + "?v=" + v : null);
    form.querySelectorAll(".fh-img input").forEach((i) => (i.value = ""));
    $("#fh-title").focus();
  };
  $("#fh-cancel").onclick = () => $("#st-film-form").classList.add("hidden");
  $("#st-film-form").querySelectorAll(".fh-img").forEach((box) => {
    const key = box.dataset.key, drop = box.querySelector(".fh-drop");
    drop.onclick = (e) => {
      if (drop.classList.contains("has") && e.offsetX > drop.clientWidth - 26 && e.offsetY < 26) {   // ✕ : enlever l'image
        fh[key] = null; fh.remove[key] = true; fhShow(key, null); return;
      }
      fhPick = key; $("#fh-file").value = ""; $("#fh-file").click();
    };
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", async (e) => {
      e.preventDefault(); drop.classList.remove("over");
      const file = [...e.dataTransfer.files].find((x) => x.type.startsWith("image/"));
      if (file) fhSet(key, await fhRead(file));
      else { const u = e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain"); if (/^https?:\/\//.test(u)) fhSet(key, u.trim()); }
    });
    drop.tabIndex = 0;
    drop.addEventListener("pointerdown", () => drop.focus());
    drop.addEventListener("paste", async (e) => {   // image copiée (clic droit → Copier l'image) ou son adresse
      e.preventDefault();
      const item = [...e.clipboardData.items].find((x) => x.type.startsWith("image/"));
      if (item) { fhSet(key, await fhRead(item.getAsFile())); return; }
      const u = (e.clipboardData.getData("text/plain") || "").trim();
      if (/^https?:\/\//.test(u)) fhSet(key, u);
      else D.toast("Copie d'abord une image, ou l'adresse d'une image (qui commence par http)");
    });
  });
  $("#fh-file").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (file && fhPick) fhSet(fhPick, await fhRead(file));
  });
  $("#fh-save").onclick = async () => {
    const body = { title: $("#fh-title").value.trim(), year: $("#fh-year").value.trim(), kind: $("#fh-kind").value,
      synopsis: $("#fh-synopsis").value.trim() };
    if (!body.title) { D.toast("Il faut au moins un titre"); return; }
    body.about = body.kind === "série" ? "Série" : "Film";
    for (const k of ["poster", "backdrop", "logo"]) { if (fh[k]) body[k] = fh[k]; if (fh.remove[k]) body["remove_" + k] = true; }
    const btn = $("#fh-save"); btn.disabled = true; btn.textContent = "Enregistrement…";
    try {
      const r = await D.api(`/api/studio/${encodeURIComponent(proj.id)}/film/manual`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      proj.film = r.film;
      proj.film_checked = true; renderFilm(); renderPublish();
      $("#st-film-form").classList.add("hidden");
      D.toast(`Fiche enregistrée : ${r.film.title}`);
    } catch (e) { D.toast(e.message, 5000); }
    btn.disabled = false; btn.textContent = "✓ Enregistrer la fiche";
  };
  $("#st-film-go").onclick = searchFilm;
  $("#st-film-q").addEventListener("keydown", (e) => { if (e.key === "Enter") searchFilm(); });

  // ------------------------------------------------------------ mixage
  function latText() { const v = Number($("#st-lat").value); $("#st-lat-val").textContent = `${v > 0 ? "+" : ""}${v} ms`; }
  $("#st-lat").addEventListener("input", latText);
  const saveMix = () => save({ latency_ms: Number($("#st-lat").value), mix: { voice: Number($("#st-vgain").value),
    ambience: Number($("#st-again").value), keep_original: $("#st-keep").checked } });
  ["#st-lat", "#st-vgain", "#st-again", "#st-keep"].forEach((s) => $(s).addEventListener("change", saveMix));

  async function save(data) {
    if (client && (data.words || data.speakers)) return true;   // Jouer montre une scène allégée (sans voix d'origine) : rien à réécrire
    try {
      await D.api(`/api/studio/${encodeURIComponent(proj.id)}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
      return true;
    } catch (e) { dirty = true; saveState(); D.toast(e.message); return false; }
  }

  // ------------------------------------------------------------ bouton Enregistrer
  // Les modifications partent d'elles-mêmes après un court délai ; le bouton envoie tout tout de suite (texte en
  // cours de frappe compris) et dit clairement si c'est enregistré.
  let dirty = false;
  function saveState(state) {
    document.querySelectorAll(".st-save").forEach((b) => {
      b.disabled = state === "saving";
      b.textContent = state === "saving" ? "Enregistrement…" : dirty ? "💾 Enregistrer les modifications" : "✓ Modifications enregistrées";
      b.classList.toggle("primary", dirty);
    });
  }
  function markDirty() { dirty = true; saveState(); }
  async function saveNow(quiet) {
    if (!proj) return true;
    const typing = document.activeElement;
    if (typing && typing.matches("#st-lines textarea")) applyText(Number(typing.dataset.i), typing.value);
    clearTimeout(saveTimer);
    saveState("saving");
    dirty = false;
    const ok = await save({ words: proj.words, speakers: proj.speakers, latency_ms: Number($("#st-lat").value),
      mix: { voice: Number($("#st-vgain").value), ambience: Number($("#st-again").value), keep_original: $("#st-keep").checked } });
    saveState();
    if (ok && !quiet) D.toast("Modifications enregistrées");
    return ok;
  }
  document.querySelectorAll(".st-save").forEach((b) => (b.onclick = () => saveNow()));
  document.addEventListener("keydown", (e) => {   // Ctrl+S / Cmd+S
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && proj && !$("#st-editor").classList.contains("hidden")) {
      e.preventDefault(); saveNow();
    }
  });

  $("#st-render").onclick = async () => {
    const btn = $("#st-render");
    btn.disabled = true; btn.textContent = "Montage en cours…";
    stopAll();
    try {
      await saveMix();
      const r = await D.post(`/api/studio/${encodeURIComponent(proj.id)}/render`);
      proj.finals.unshift(r.final);
      renderFinals();
      $("#st-finals").scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (e) { D.toast(e.message, 5000); }
    btn.disabled = false; btn.textContent = "Créer la vidéo";
  };

  // Exporter en MP4 (lisible dans VLC ou n'importe quel lecteur) : le montage, puis le téléchargement
  async function exportMp4() {
    const btn = $("#st-export-mp4");
    if (btn.disabled) return;
    if (!proj.clips.length) { D.toast("Enregistre au moins une prise avant d'exporter.", 4000); return; }
    btn.disabled = true; btn.textContent = "Création de la vidéo…"; $("#st-export-quick").disabled = true;
    takeDone("busy", "Création de la vidéo MP4…", "Quelques secondes, ne ferme pas l'appli");
    stopAll();
    try {
      if (!client) await saveMix();
      const r = await D.post(`/api/studio/${encodeURIComponent(proj.id)}/render`);
      proj.finals.unshift(r.final);
      renderFinals();
      const a = document.createElement("a");
      a.href = url(r.final); a.download = `${proj.title.replace(/[^\w .()'-]/g, "").trim() || "scene"}.mp4`;
      document.body.appendChild(a); a.click(); a.remove();
      takeDone("busy", "✓ Vidéo exportée", "Elle est dans ton dossier Téléchargements, et dans la Bibliothèque");
      doneTimer = setTimeout(hideDone, 7000);
    } catch (e) { takeDone("bad", "L'export a échoué", e.message); }
    btn.disabled = false; btn.textContent = "⬇ Exporter la vidéo (MP4)"; $("#st-export-quick").disabled = false;
  }
  $("#st-export-mp4").onclick = exportMp4;
  $("#st-export-quick").onclick = exportMp4;

  function renderFinals() {
    $("#st-finals").classList.toggle("hidden", !proj.finals.length);
    if (!proj.finals.length) return;
    $("#st-final-player").src = url(proj.finals[0]);
    $("#st-final-list").innerHTML = proj.finals.map((f, i) =>
      `<a class="btn small" href="${url(f)}" download>⬇ ${i === 0 ? "Dernière version" : "Version " + (proj.finals.length - i)}</a>`).join("");
  }

  // ------------------------------------------------------------ texte des répliques
  function renderLines() {
    const options = proj.speakers.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join("");
    $("#st-lines").innerHTML = lines.map((l, i) => `
      <div class="line" data-line="${i}"><div class="line-head">
        <select data-i="${i}" style="--c:${speaker(l.sp).color}">${options}</select>
        <button class="t" data-seek="${i}" title="Aller à cette réplique">${fmt(l.s)}</button></div>
        <textarea data-i="${i}" rows="1" spellcheck="true">${esc(l.words.map((k) => proj.words[k].w).join(" "))}</textarea></div>`).join("") ||
      `<p class="hint">Aucune parole détectée dans cette vidéo.</p>`;
    const grow = growLine;
    $("#st-lines").querySelectorAll("select").forEach((el) => {
      el.value = lines[el.dataset.i].sp;
      el.addEventListener("change", () => {      // le personnage change tout de suite, sur la bande aussi
        const sp = Number(el.value);
        lines[el.dataset.i].words.forEach((k) => (proj.words[k].sp = sp));
        applyWords(proj.words, true);
      });
    });
    $("#st-lines").querySelectorAll("textarea").forEach((el) => {
      requestAnimationFrame(() => grow(el));
      let timer = null;
      el.addEventListener("input", () => {        // le texte suit la frappe sur la bande
        grow(el);
        markDirty();
        clearTimeout(timer);
        timer = setTimeout(() => applyText(Number(el.dataset.i), el.value), 400);
      });
      el.addEventListener("blur", () => { clearTimeout(timer); applyText(Number(el.dataset.i), el.value, true); });
      // Entrée : coupe la réplique en deux bulles à l'endroit du curseur (même personnage, à changer ensuite si besoin).
      // Retour arrière tout au début : recolle la bulle à celle d'avant si elle avait été coupée à la main.
      el.addEventListener("keydown", (e) => {
        const i = Number(el.dataset.i);
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          clearTimeout(timer);
          const cut = el.value.slice(0, el.selectionStart).trim().split(/\s+/).filter(Boolean).length;
          applyText(i, el.value);
          const l = lines[i];
          if (!l || cut <= 0 || cut >= l.words.length) { D.toast("Place le curseur entre deux mots pour couper la réplique"); return; }
          proj.words[l.words[cut]].nl = 1;
          applyWords(proj.words, true);
          const next = $("#st-lines").querySelector(`textarea[data-i="${i + 1}"]`);
          if (next) { next.focus(); next.setSelectionRange(0, 0); }
        } else if (e.key === "Backspace" && el.selectionStart === 0 && el.selectionEnd === 0 && i > 0) {
          const l = lines[i], w = l && proj.words[l.words[0]];
          if (!w || !w.nl) return;
          e.preventDefault();
          clearTimeout(timer);
          applyText(i, el.value);
          const first = proj.words[lines[i].words[0]];
          delete first.nl;
          const prevLen = lines[i - 1].words.map((k) => proj.words[k].w).join(" ").length;
          applyWords(proj.words, true);
          const prev = $("#st-lines").querySelector(`textarea[data-i="${i - 1}"]`);
          if (prev) { prev.focus(); prev.setSelectionRange(prevLen + 1, prevLen + 1); }
        }
      });
      el.addEventListener("focus", () => { if (mode === "idle") video.currentTime = Math.max(0, lines[el.dataset.i].s - 0.8); });
    });
    $("#st-lines").querySelectorAll("[data-seek]").forEach((b) => (b.onclick = () => {
      if (mode === "record" || mode === "countdown") return;
      video.currentTime = Math.max(0, lines[b.dataset.seek].s - 0.8);
    }));
    activeLine = -1;
  }
  // Hauteur d'une réplique = son texte. Mesurée seulement quand la carte est visible : rendue cachée
  // (autre onglet, carte repliée), scrollHeight vaut 0 et on ne voyait plus que le bas des lettres.
  function growLine(el) {
    if (!el.offsetParent) return;
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }
  let linesWidth = 0;
  new ResizeObserver(([e]) => {   // la carte apparaît ou change de largeur : on remesure tout
    const w = Math.round(e.contentRect.width);
    if (w === linesWidth) return;
    linesWidth = w;   // 0 quand la carte est cachée : la prochaine apparition remesure
    $("#st-lines").querySelectorAll("textarea").forEach(growLine);
  }).observe($("#st-lines"));
  let activeLine = -1;
  function markActiveLine(t) {  // la réplique en cours est surlignée dans le panneau Texte
    const i = lines.findIndex((l) => t >= l.s - 0.3 && t < l.e + 0.3);
    if (i === activeLine) return;
    const box = $("#st-lines");
    box.querySelector(".line.now")?.classList.remove("now");
    activeLine = i;
    const el = i >= 0 && box.querySelector(`[data-line="${i}"]`);
    if (!el) return;
    el.classList.add("now");
    if (!box.contains(document.activeElement) && mode !== "idle") box.scrollTo({ top: el.offsetTop - box.offsetTop - 60, behavior: "smooth" });
  }
  // ------------------------------------------------------------ revenir en arrière
  // Chaque modification (texte, personnage d'une réplique, mot glissé sur la bande, nom, image, présentation,
  // suppression d'un personnage) garde l'état d'avant. La frappe d'une même réplique compte pour une seule étape.
  let undoStack = [], lastState = null, lastTag = "", lastAt = 0;
  const snapState = () => JSON.stringify({ words: proj.words, speakers: proj.speakers });
  function undoButtons() {
    document.querySelectorAll(".st-undo").forEach((b) => (b.disabled = !undoStack.length));
  }
  function resetHistory() {
    undoStack = []; lastState = proj ? snapState() : null; lastTag = ""; undoButtons();
  }
  function commitHistory(tag) {
    if (!proj || lastState === null) return;
    const cur = snapState();
    if (cur === lastState) return;
    const now = Date.now();
    const sameTyping = tag && tag === lastTag && now - lastAt < 2500;
    if (!sameTyping) { undoStack.push(lastState); if (undoStack.length > 200) undoStack.shift(); }
    lastState = cur; lastTag = tag || ""; lastAt = now;
    undoButtons();
  }
  async function undo() {
    if (!proj || client) return;
    const typing = document.activeElement;
    if (typing && typing.matches("#st-lines textarea, #st-people input")) typing.blur();   // la frappe en cours compte d'abord
    if (!undoStack.length) return;
    const prev = JSON.parse(undoStack.pop());
    proj.words = prev.words; proj.speakers = prev.speakers;
    proj.speakers.forEach((sp) => (sp.color = PALETTE[sp.id % PALETTE.length]));
    if (!proj.speakers.some((sp) => sp.id === who)) who = proj.speakers[0].id;
    lastState = snapState(); lastTag = "";
    undoButtons();
    refresh(); renderAll();
    portraits = new Map(); grabPortraits(proj); renderPeople();
    clearTimeout(saveTimer);
    markDirty();
    saveTimer = setTimeout(async () => { dirty = false; await save({ words: proj.words, speakers: proj.speakers }); saveState(); }, 300);
    D.toast("Modification annulée");
  }
  document.querySelectorAll(".st-undo").forEach((b) => (b.onclick = () => undo()));
  document.addEventListener("keydown", (e) => {   // Ctrl+Z / Cmd+Z, hors d'une zone de texte (elle garde son propre Ctrl+Z)
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== "z") return;
    if (!proj || client || $("#st-editor").classList.contains("hidden") || e.target.matches("input, textarea, select")) return;
    e.preventDefault(); undo();
  });

  // ------------------------------------------------------------ modifications appliquées tout de suite
  let saveTimer = null;
  function applyWords(words, rerender, tag) {
    proj.words = words;
    commitHistory(tag);
    refresh();
    if (rerender) renderLines();
    renderPeople();
    markDirty();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => { dirty = false; await save({ words: proj.words }); saveState(); }, 600);
  }
  function applyText(i, value, done) {
    const l = lines[i];
    if (!l) return;
    const text = value.trim().split(/\s+/).filter(Boolean);
    const old = l.words.map((k) => proj.words[k]);
    if (text.length === old.length && text.every((w, k) => w === old[k].w)) { if (done) renderLines(); return; }
    let fresh;
    if (text.length === old.length) fresh = text.map((w, k) => ({ ...old[k], w }));
    else {                                 // nombre de mots changé : répartis sur la durée de la réplique
      const step = (l.e - l.s) / Math.max(1, text.length);
      fresh = text.map((w, k) => ({ w, s: l.s + k * step, e: l.s + (k + 1) * step - 0.02, sp: l.sp }));
      if (old[0] && old[0].nl && fresh[0]) fresh[0].nl = 1;   // une bulle coupée à la main le reste
    }
    const first = l.words[0], last = l.words[l.words.length - 1];
    const before = lines.length;
    applyWords([...proj.words.slice(0, first), ...fresh, ...proj.words.slice(last + 1)], false, "text");
    if (done || lines.length !== before) renderLines();
  }

  // ------------------------------------------------------------ glisser un mot sur l'autre ligne de la bande
  let boxes = [], tagBoxes = [], drag = null;
  // Sélection sur la bande : chaque mot est un bloc. Clic = ce mot ; Ctrl + clic (⌘ sur Mac) = ajouter / retirer un mot,
  // comme des fichiers dans l'Explorateur ; Maj + clic = tous les mots de la ligne entre le dernier cliqué et celui-ci.
  // Glisser un mot sélectionné emmène toute la sélection. Clic dans le vide ou Échap = plus rien de sélectionné.
  let sel = new Set(), selAnchor = null, laneLabels = [];   // les mots eux-mêmes (pas leurs numéros, qui changent quand on recale)
  function hit(e) {
    const r = band.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const row = Math.min(ROWS() - 1, Math.max(0, Math.floor(y / laneH())));
    return { x, y, row, handle: boxes.find((b) => b.row === row && b.trail && x > b.textEnd + 3 && x <= b.end + 4),
             box: boxes.find((b) => b.row === row && x >= b.x0 - 3 && x <= b.x1 + 3),
             tag: tagBoxes.find((b) => b.row === row && x >= b.x0 - 3 && x <= b.x1 + 3) };
  }
  // Glisser vers la gauche ou la droite : la sélection est recalée dans le temps, sans toucher au reste de la bande — elle
  // s'arrête contre les mots non sélectionnés du même personnage. Vers le haut ou le bas : elle passe à un autre
  // personnage. Le sens est choisi au début du geste.
  function timeLimits(set) {
    let min = -Infinity, max = Infinity;
    const end = video.duration || proj.duration || 1e9;
    for (const k of set) {
      const w = proj.words[k];
      let prevEnd = 0, nextStart = end;
      proj.words.forEach((o, j) => {
        if (set.has(j) || o.sp !== w.sp) return;
        if (o.e <= w.s + 0.001) prevEnd = Math.max(prevEnd, o.e);
        else if (o.s >= w.e - 0.001) nextStart = Math.min(nextStart, o.s);
      });
      min = Math.max(min, prevEnd + 0.02 - w.s);
      max = Math.min(max, nextStart - 0.02 - w.e);
    }
    return { min: Math.min(0, min), max: Math.max(0, max) };
  }
  // Fin d'un mot (son trait) : jusqu'au mot suivant du même personnage au plus
  function endLimit(k) {
    const w = proj.words[k];
    let next = video.duration || proj.duration || w.e + 60;
    proj.words.forEach((o, j) => { if (j !== k && o.sp === w.sp && o.s >= w.s + 0.001) next = Math.min(next, o.s); });
    return Math.max(w.e, next - 0.02);
  }
  function setWordEnd(k, e) {
    const w = proj.words[k], next = { ...w, e: +e.toFixed(3) };
    const words = proj.words.slice(); words[k] = next;
    sel = new Set([next]); selAnchor = next;
    applyWords(words, true);
    D.toast(`« ${w.w} » dure maintenant ${(next.e - next.s).toFixed(1).replace(".", ",")} s`, 1800);
  }
  // Retour arrière / Suppr avec des mots sélectionnés sur la bande : leur trait raccourcit de 0,1 s par appui (Maj : 0,5 s)
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Backspace" && e.key !== "Delete") return;
    if (!proj || client || !sel.size || $("#st-editor").classList.contains("hidden")) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) || document.activeElement.isContentEditable) return;
    e.preventDefault();
    const step = e.shiftKey ? 0.5 : 0.1, words = proj.words.slice(), kept = new Set();
    let changed = 0;
    words.forEach((w, k) => {
      if (!sel.has(w)) return;
      const e2 = Math.max(w.s + 0.08, w.e - step);
      if (e2 < w.e - 0.001) { words[k] = { ...w, e: +e2.toFixed(3) }; changed++; }
      kept.add(words[k]);
    });
    if (!changed) { D.toast("Le mot est déjà au plus court", 1500); return; }
    sel = kept;
    applyWords(words, true);
  });
  const selIndexes = () => new Set(proj.words.map((w, k) => (sel.has(w) ? k : -1)).filter((k) => k >= 0));
  band.addEventListener("pointerdown", (e) => {
    if (!proj || client || mode === "record" || mode === "countdown") return;
    const h = hit(e), ctrl = e.ctrlKey || e.metaKey;
    const lab = laneLabels.find((l) => h.x >= l.x0 && h.x <= l.x1 && h.y >= l.y0 && h.y <= l.y1);
    if (lab) { toggleVo(proj.speakers[lab.row]); return; }
    if (h.handle && !ctrl && !e.shiftKey) {   // bout du trait : on raccourcit (ou rallonge) la durée du mot
      const w = proj.words[h.handle.k];
      sel = new Set([w]); selAnchor = w;
      drag = { resize: true, k: h.handle.k, x0: e.clientX, e0: w.e, e: w.e, min: w.s + 0.08, max: endLimit(h.handle.k) };
      band.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (!h.box) { if (!ctrl && !e.shiftKey) sel.clear(); return; }
    const w = proj.words[h.box.k];
    let toggleOff = false, collapse = false;
    if (ctrl) {
      if (sel.has(w)) toggleOff = true; else sel.add(w);   // un mot déjà pris se retire au relâché, s'il n'a pas bougé
      selAnchor = w;
    } else if (e.shiftKey && selAnchor && proj.words.includes(selAnchor)) {
      const a = Math.min(selAnchor.s, w.s), b = Math.max(selAnchor.s, w.s), row = wordRow[h.box.k];
      sel = new Set(proj.words.filter((o, k) => wordRow[k] === row && o.s >= a - 1e-6 && o.s <= b + 1e-6));
    } else {
      if (!sel.has(w)) sel = new Set([w]); else collapse = sel.size > 1;   // clic simple sur un mot du groupe : lui seul, s'il n'a pas bougé
      selAnchor = w;
    }
    const set = selIndexes();
    if (!set.size) return;
    drag = { set, word: w, toggleOff, collapse, from: h.box.row, y: h.y, row: h.box.row, moved: false,
             x0: e.clientX, y0: e.clientY, axis: null, dt: 0 };
    drag.lim = timeLimits(set);
    band.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sel.size && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) sel.clear();
  });
  band.addEventListener("pointermove", (e) => {
    if (!drag) { const h = proj && !client ? hit(e) : {}; band.style.cursor = h.handle ? "ew-resize" : h.box ? "grab" : ""; return; }
    if (drag.resize) {
      drag.e = Math.max(drag.min, Math.min(drag.max, drag.e0 + (e.clientX - drag.x0) / bandPps()));
      return;
    }
    const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.axis) {
      if (Math.hypot(dx, dy) < 6) return;
      drag.axis = Math.abs(dx) >= Math.abs(dy) || ROWS() < 2 ? "time" : "row";
    }
    drag.moved = true;
    if (drag.axis === "time") {
      drag.dt = Math.max(drag.lim.min, Math.min(drag.lim.max, dx / bandPps()));
      band.style.cursor = "ew-resize";
    } else {
      const h = hit(e);
      drag.y = h.y; drag.row = h.row;
      band.style.cursor = "grabbing";
    }
  });
  band.addEventListener("pointerup", () => {
    if (drag && drag.resize) {
      const { k, e0, e } = drag;
      drag = null; band.style.cursor = "";
      if (Math.abs(e - e0) >= 0.01) setWordEnd(k, e);
      return;
    }
    if (!drag) return;
    const { set, from, row, axis, dt, word, toggleOff, collapse } = drag;
    drag = null; band.style.cursor = "";
    if (!axis) {   // simple clic : mise à jour de la sélection
      if (toggleOff) sel.delete(word);
      else if (collapse) sel = new Set([word]);
      return;
    }
    const label = (ws) => { const t = ws.map((x) => x.w).join(" "); return t.length > 40 ? t.slice(0, 38) + "…" : t; };
    if (axis === "time") {
      if (Math.abs(dt) < 0.01) return;
      const words = proj.words.map((w, k) => set.has(k) ? { ...w, s: +(w.s + dt).toFixed(3), e: +(w.e + dt).toFixed(3) } : w);
      const moved = [...set].sort((a, b) => a - b).map((k) => words[k]);
      sel = new Set(moved); selAnchor = moved.includes(selAnchor) ? selAnchor : moved[moved.length - 1];
      words.sort((a, b) => a.s - b.s);   // le serveur range aussi les mots par début
      applyWords(words, true);
      D.toast(`« ${label(moved)} » ${dt > 0 ? "+" : "−"}${Math.abs(dt).toFixed(2).replace(".", ",")} s`, 2500);
      return;
    }
    if (row === from) return;
    // Les mots vont au personnage de la ligne visée (une ligne par personnage)
    const ks = [...set].sort((a, b) => a - b);
    const best = (proj.speakers[row] || {}).id;
    if (best === undefined) return;
    ks.forEach((k) => (proj.words[k] = { ...proj.words[k], sp: best }));
    const moved = ks.map((k) => proj.words[k]);
    sel = new Set(moved); selAnchor = moved[moved.length - 1];
    applyWords(proj.words, true);
    D.toast(`« ${label(moved)} » → ${speaker(best).name}`);
  });
  // Double-clic sur un mot de la bande : une zone de texte s'ouvre dessus (lecture mise en pause), Entrée valide,
  // Échap annule. Plusieurs mots tapés se partagent la durée du mot ; vide = mot supprimé.
  let bandEdit = null;
  band.addEventListener("dblclick", (e) => {
    if (!proj || client || mode === "record" || mode === "countdown") return;
    const h = hit(e);
    if (!h.box) return;
    if ((mode === "play" || mode === "orig") && !video.paused) togglePause();
    drag = null;
    editWordOnBand(h.box);
  });
  function editWordOnBand(b) {
    if (bandEdit) bandEdit.remove();
    const w = proj.words[b.k], host = $("#st-tv");
    const hr = host.getBoundingClientRect(), br = band.getBoundingClientRect(), lh = laneH();
    const inp = document.createElement("input");
    inp.className = "band-edit"; inp.value = w.w; inp.spellcheck = true;
    inp.style.setProperty("--c", speaker(w.sp).color);
    inp.style.left = Math.max(0, br.left - hr.left + b.x0 - 6) + "px";
    inp.style.top = (br.top - hr.top + b.row * lh + lh * 0.12) + "px";
    inp.style.height = Math.round(lh * 0.76) + "px";
    inp.style.fontSize = Math.round(lh * 0.42) + "px";
    inp.style.width = Math.max(120, b.x1 - b.x0 + 60) + "px";
    host.appendChild(inp); bandEdit = inp;
    inp.focus(); inp.select();
    let done = false;
    const close = (keep) => {
      if (done) return; done = true;
      inp.remove(); if (bandEdit === inp) bandEdit = null;
      if (!keep) return;
      const text = inp.value.trim().split(/\s+/).filter(Boolean);
      const k = proj.words.indexOf(w);
      if (k < 0 || (text.length === 1 && text[0] === w.w)) return;
      const step = (w.e - w.s) / Math.max(1, text.length);
      const fresh = text.map((t, i) => ({ ...w, w: t, s: w.s + i * step, e: i === text.length - 1 ? w.e : w.s + (i + 1) * step - 0.02 }));
      fresh.slice(1).forEach((f) => delete f.nl);
      applyWords([...proj.words.slice(0, k), ...fresh, ...proj.words.slice(k + 1)], true);
    };
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); close(true); }
      else if (e.key === "Escape") { e.preventDefault(); close(false); }
      e.stopPropagation();
    });
    inp.addEventListener("blur", () => close(true));
  }

  $("#st-delete").onclick = async () => {
    const b = $("#st-delete");
    if (!b.classList.contains("armed")) {  // pas de confirm() : la fenêtre de l'appli Mac ne l'affiche pas toujours
      b.classList.add("armed"); b.textContent = "Cliquer encore pour supprimer";
      setTimeout(() => { b.classList.remove("armed"); b.textContent = "Supprimer la vidéo"; }, 4000);
      return;
    }
    b.classList.remove("armed"); b.textContent = "Supprimer la vidéo";
    await D.api(`/api/studio/${encodeURIComponent(proj.id)}`, { method: "DELETE" });
    $("#st-back").click();
  };

  // ------------------------------------------------------------ micro et caméra
  const PREF = "studio-devices";
  const prefs = (() => { try { return JSON.parse(localStorage.getItem(PREF)) || {}; } catch { return {}; } })();
  if (!prefs.cornerV2) { prefs.cornerV2 = 1; if (prefs.corner === "br") delete prefs.corner; }   // 1.x : la caméra passe en haut à droite par défaut
  const keepPrefs = () => { try { localStorage.setItem(PREF, JSON.stringify(prefs)); } catch {} };
  const devWarn = (text) => { $("#st-dev-warn").textContent = text || ""; $("#st-dev-warn").classList.toggle("hidden", !text); };
  let meterCtx = null, meterSrc = null, meterRaf = 0;

  let watchingDevices = false;
  async function listDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    // Ancienne appli Mac : lister les appareils interroge aussi la caméra, et macOS ferme l'appli. Rien du tout.
    if (macWindowWithoutCamera()) return;
    if (!watchingDevices && navigator.mediaDevices.addEventListener) {
      watchingDevices = true;
      navigator.mediaDevices.addEventListener("devicechange", listDevices);
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    const fillSel = (sel, kind, none, chosen) => {
      const items = all.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications");
      sel.innerHTML = `<option value="">${none}</option>` + items.map((d, i) =>
        `<option value="${esc(d.deviceId)}">${esc(d.label || (kind === "audioinput" ? "Micro " : "Caméra ") + (i + 1))}</option>`).join("");
      sel.value = items.some((d) => d.deviceId === chosen) ? chosen : "";
    };
    fillSel($("#st-mic"), "audioinput", "Micro par défaut", prefs.mic);
    fillSel($("#st-camsel"), "videoinput", "Caméra par défaut", prefs.cam);
  }

  // Le micro branché sur l'ordinateur (choisi dans la liste, sinon celui par défaut)
  async function micStream() {
    if (stream && stream.active && stream.zMic === (prefs.mic || "")) return stream;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    if (prefs.mic) audio.deviceId = { exact: prefs.mic };
    try { stream = await navigator.mediaDevices.getUserMedia({ audio }); }
    catch (e) {
      if (!prefs.mic) throw e;
      delete audio.deviceId; stream = await navigator.mediaDevices.getUserMedia({ audio });   // micro débranché : celui par défaut
    }
    stream.zMic = prefs.mic || "";
    meter(stream);
    listDevices();   // les noms des micros ne sont donnés qu'une fois l'accès autorisé
    return stream;
  }
  function meter(s) {           // niveau du micro en direct
    try {
      meterCtx = meterCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (meterCtx.state === "suspended") meterCtx.resume();
      if (meterSrc) meterSrc.disconnect();
      meterSrc = meterCtx.createMediaStreamSource(s);
      const an = meterCtx.createAnalyser(); an.fftSize = 512; meterSrc.connect(an);
      const buf = new Float32Array(an.fftSize);
      cancelAnimationFrame(meterRaf);
      const tick = () => {
        if (!s.active) { $("#st-meter").style.width = "0"; return; }
        an.getFloatTimeDomainData(buf);
        let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v));
        $("#st-meter").style.width = Math.min(100, Math.round(Math.sqrt(peak) * 110)) + "%";
        meterRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch {}
  }
  function noAccess(what) {
    let msg = window.isSecureContext ? `${what} inaccessible : autorise-le dans la fenêtre qui s'affiche, ou dans les réglages de confidentialité de l'ordinateur.`
      : `${what} demande une adresse sécurisée (https) : sur un autre appareil, utilise l'adresse « Accès depuis partout » (Réglages → Téléphone).`;
    if (window.pywebview) msg += " Si rien ne marche dans la fenêtre de l'appli, ouvre Studio Rythmo dans ton navigateur (Chrome, Safari…).";
    devWarn(msg);
  }
  $("#st-mic").addEventListener("change", async (e) => {
    prefs.mic = e.target.value; keepPrefs();
    try { await micStream(); devWarn(""); } catch { noAccess("Micro"); }
  });
  $("#st-mic-test").onclick = async () => {
    try { await micStream(); devWarn(""); D.toast("Parle : la barre doit bouger"); } catch { noAccess("Micro"); }
  };

  // Retour de la webcam : ton image par-dessus la scène (dans l'écran, donc aussi en plein écran télé)
  let cam = null;
  const camBox = $("#st-cam-box");
  const camPlay = document.createElement("video");   // relecture de l'image filmée pendant une prise
  camPlay.muted = true; camPlay.playsInline = true; camPlay.preload = "auto"; camPlay.className = "cam-replay";
  camBox.appendChild(camPlay);
  function camLook() {
    camBox.className = "cam " + (prefs.corner || "tr") + ($("#st-cam-mirror").checked ? " mirror" : "") + (cam ? "" : " hidden");
    camBox.style.setProperty("--cam-w", (prefs.size || 24) + "%");
  }
  // Fenêtre de l'appli Mac installée avant la 1.5.4 : pas d'autorisation caméra dans l'application, et macOS la
  // ferme net dès qu'elle touche la webcam (crash « NSCameraUsageDescription »). On ne la demande pas : on propose
  // le navigateur, ou la nouvelle appli (DMG).
  // (la fenêtre WebKit de l'appli n'a pas « Safari/ » dans son identité, contrairement à Safari et Chrome)
  const macWindowWithoutCamera = () => /Mac/i.test(navigator.platform || navigator.userAgent)
    && (!!window.pywebview || !/Safari\//.test(navigator.userAgent))
    && !(window.pywebview && window.pywebview.api && typeof window.pywebview.api.camera_ok === "function");
  async function camStart() {
    if (macWindowWithoutCamera()) {
      $("#st-cam-on").checked = false; prefs.camOn = false; keepPrefs(); camLook();
      devWarn("Ta version de l'appli Mac n'a pas le droit d'utiliser la caméra (macOS la fermerait). Installe la nouvelle appli : "
        + "« StudioRythmo-Mac.dmg » sur la page de la dernière version (github.com/Zayyknn/Doublage/releases). En attendant, la webcam marche dans le navigateur.");
      $("#st-dev-warn").insertAdjacentHTML("beforeend", ` <button class="btn small" id="st-open-browser" style="margin-top:8px">Ouvrir dans le navigateur</button>`);
      $("#st-open-browser").onclick = () => window.pywebview.api.open_browser();
      return;
    }
    camStop(true);
    const video = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (prefs.cam) video.deviceId = { exact: prefs.cam };
    try { cam = await navigator.mediaDevices.getUserMedia({ video }); }
    catch (e) {
      if (prefs.cam) { delete video.deviceId; try { cam = await navigator.mediaDevices.getUserMedia({ video }); } catch {} }
      if (!cam) { $("#st-cam-on").checked = false; prefs.camOn = false; keepPrefs(); noAccess("La caméra"); camLook(); return; }
    }
    devWarn("");
    $("#st-cam").srcObject = cam;
    $("#st-cam").play().catch(() => {});
    camLook(); listDevices();
  }
  function camStop(keep) {
    if (cam) cam.getTracks().forEach((t) => t.stop());
    cam = null; $("#st-cam").srcObject = null;
    if (!keep) camLook();
  }
  $("#st-cam-on").addEventListener("change", (e) => { prefs.camOn = e.target.checked; keepPrefs(); e.target.checked ? camStart() : camStop(); });
  $("#st-camsel").addEventListener("change", (e) => { prefs.cam = e.target.value; keepPrefs(); if (cam) camStart(); });
  $("#st-cam-mirror").addEventListener("change", (e) => { prefs.mirror = e.target.checked; keepPrefs(); camLook(); });
  $("#st-cam-size").addEventListener("input", (e) => { prefs.size = Number(e.target.value); keepPrefs(); camLook(); });
  $("#st-cam-move").onclick = () => {
    const order = ["br", "bl", "tl", "tr"];
    prefs.corner = order[(order.indexOf(prefs.corner || "tr") + 1) % 4]; keepPrefs(); camLook();
  };
  $("#st-cam-mirror").checked = prefs.mirror !== false;
  $("#st-cam-size").value = prefs.size || 24;
  function devicesOnOpen() {    // à l'ouverture d'une scène : la caméra revient si elle était allumée
    listDevices();
    if (macWindowWithoutCamera()) { prefs.camOn = false; keepPrefs(); }   // jamais de caméra rallumée toute seule là
    $("#st-cam-on").checked = !!prefs.camOn;
    if (prefs.camOn && !cam) camStart(); else camLook();
  }

  // ------------------------------------------------------------ onglet Doubler (clients)
  // Accueil façon Netflix / IPTVX : la scène du film défile en fond (comme une bande-annonce), le titre et « Jouer »
  // au centre ; rangée d'affiches des films, rangée de toutes les scènes ; un clic sur une affiche ouvre sa fiche.
  let nfGroups = [], nfHero = 0, nfTimer = 0, nfAutoBusy = false, nfShown = false, nfHeroKey = null;
  const sceneFile = (p, name) => `/api/studio/${encodeURIComponent(p.id)}/file/${name}`;
  const nfName = (g) => g.film ? g.film.title : (g.scenes.length > 1 ? "Autres scènes" : g.scenes[0].title);
  const nfPoster = (g) => { const p = g.scenes.find((x) => x.film && x.film.poster); return p ? sceneFile(p, "poster.jpg") : ""; };
  // ---- catégorie « Nombre de personnes » : le tag de la scène, sinon le nombre de personnages détectés
  const PERS = [1, 2, 3, 4, 5];
  const PERS_COL = ["#3fa9ff", "#ff7a35", "#3ddc84", "#ffd23f", "#c77dff"];
  const nfPlayers = (p) => p.players || Math.min(Math.max(p.speakers || 1, 1), 5);
  const persTitle = (n) => n >= 5 ? "5 personnes et +" : `${n} personne${n > 1 ? "s" : ""}`;
  let nfAll = [];
  // Affiche de film : un panneau d'image par personne (images HD des scènes : celles de la catégorie d'abord),
  // étalonnées dans la couleur du nombre, grand titre, accroche, « Studio Rythmo présente » et bloc de crédits.
  const PERS_TXT = [null,
    { t: "En solo", tag: "Une scène. Une voix. La tienne." },
    { t: "À deux", tag: "Chacun sa réplique." },
    { t: "À trois", tag: "Trois voix. Une seule bande." },
    { t: "À quatre", tag: "La bande est au complet." },
    { t: "La troupe", tag: "Tout le monde au micro." }];
  // Visuels sans texte de films cultes, rangés selon le nombre de héros. Pour chacun, la zone à garder visible
  // (visage principal, trouvé par détection de visages) : [identifiant IMDb, x0, y0, x1, y1] en fractions de l'image.
  const CULT = [null,
    [["tt7286456", 0.0, 0.08, 0.34, 0.75], ["tt0075314", 0.09, 0.16, 0.41, 0.87], ["tt0075148", 0.28, 0, 0.81, 1], ["tt0103064", 0.44, 0.08, 0.68, 0.52], ["tt0086250", 0.36, 0.13, 0.61, 0.69], ["tt2911666", 0.43, 0.09, 0.51, 0.28]],   // Joker, Taxi Driver, Rocky, Terminator 2, Scarface, John Wick
    [["tt0110912", 0.25, 0.15, 0.55, 0.81], ["tt0119654", 0.54, 0.02, 0.67, 0.31], ["tt1675434", 0.12, 0.17, 0.23, 0.43], ["tt0088763", 0.57, 0.08, 0.69, 0.34], ["tt0112442", 0.62, 0.03, 0.72, 0.24], ["tt0120812", 0.62, 0.22, 0.8, 0.55], ["tt0103074", 0.05, 0.06, 0.55, 1]],   // Pulp Fiction, MIB, Intouchables, Retour vers le futur, Bad Boys, Rush Hour, Thelma & Louise
    [["tt0060196", 0.64, 0.27, 0.77, 0.56], ["tt0133093", 0.47, 0.05, 0.62, 0.37], ["tt0241527", 0.44, 0.11, 0.67, 0.62], ["tt1119646", 0, 0, 0.34, 0.87]],   // Le Bon la Brute le Truand, Matrix, Harry Potter, Very Bad Trip
    [["tt0087332", 0.36, 0.12, 0.66, 0.62], ["tt0076759", 0.41, 0.27, 0.56, 0.61], ["tt0100758", 0.38, 0.66, 0.62, 0.95], ["tt0092005", 0.28, 0.35, 0.6, 1], ["tt0032138", 0.4, 0.08, 0.62, 0.55]],   // SOS Fantômes, Star Wars, Tortues Ninja, Stand by Me, Magicien d'Oz
    [["tt0848228", 0.4, 0.3, 0.62, 0.78], ["tt0105236", 0.03, 0.16, 0.19, 0.51], ["tt0240772", 0.68, 0.03, 0.9, 0.52], ["tt0089218", 0.36, 0.12, 0.62, 0.62], ["tt0120737", 0.35, 0.3, 0.67, 1], ["tt0250223", 0.46, 0.29, 0.73, 0.9]],   // Avengers, Reservoir Dogs, Ocean's Eleven, Goonies, Seigneur des anneaux, Astérix
  ];
  function persPool(n) {   // les visuels du nombre, dans un ordre qui change chaque jour
    const list = CULT[Math.min(n, 5)], day = Math.floor(Date.now() / 864e5);
    return list.map((_, i) => list[(i + day) % list.length]);
  }
  // Style d'un panneau (pw × ph, en unités de l'affiche) : zoom pour que la zone tienne dans la largeur, sans
  // descendre sous 62 % de la hauteur du panneau couverte, et zone placée vers le haut (au-dessus du titre).
  function persFrame([, x0, y0, x1, y1], pw, ph) {
    const AR = 9 / 16, bw = Math.max(x1 - x0, 0.05), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const cover = Math.max(pw, ph / AR);                       // largeur affichée pour couvrir tout le panneau
    let D = Math.min(cover, (0.9 * pw) / bw);                  // la zone tient dans 90 % de la largeur
    D = Math.max(D, (0.62 * ph) / AR, pw);                     // mais l'image couvre au moins le haut du panneau
    const Hd = D * AR;
    const ox = D > pw ? Math.min(0, Math.max(pw - D, pw / 2 - D * cx)) : 0;
    const oy = Math.min(0, Math.max(Hd > ph ? ph - Hd : 0.55 * ph - Hd, 0.3 * ph - Hd * cy));
    const px = D > pw + 0.5 ? (ox / (pw - D)) * 100 : 50;
    const py = Math.abs(ph - Hd) > 0.5 ? (oy / (ph - Hd)) * 100 : 0;
    return `background-size:${((D / pw) * 100).toFixed(1)}% auto;background-position:${px.toFixed(1)}% ${py.toFixed(1)}%`;
  }
  function persPoster(n, wide) {
    const pool = persPool(n), k = Math.min(n, 5), txt = PERS_TXT[Math.min(n, 5)];
    const panels = Array.from({ length: k }, (_, i) => {
      const art = pool[i % pool.length];
      // panneaux de l'affiche (600 × 900, zone élargie à 720 × 972) ou de la bannière (1600 × 700 → 1728 × 784)
      const W = wide ? 1728 : 720, H = wide ? 784 : 972, gap = wide ? 9.6 : 7.2, pw = (W - gap * (k - 1)) / k;
      return `<i style="background-image:url('/api/studio/cult/${art[0]}');${persFrame(art, pw, H)}"></i>`;
    }).join("");
    const billing = "STUDIO RYTHMO PRÉSENTE UNE PRODUCTION @RAPHICOLLAS · UNE SCÈNE À JOUER " + (n > 1 ? `À ${k >= 5 ? "CINQ ET PLUS" : ["", "", "DEUX", "TROIS", "QUATRE"][k]}` : "EN SOLO")
      + " · BANDE RYTHMO DE COULEUR · SÉPARATION DES VOIX · VOTRE VOIX DANS LE RÔLE PRINCIPAL";
    return `<div class="pers-svg mp mp-${k}${wide ? " mp-wide" : ""}" style="--mp:${PERS_COL[k - 1]}">
      <div class="mp-panels">${panels}</div><div class="mp-grade"></div>
      <div class="mp-top">Studio Rythmo présente</div>
      <div class="mp-title"><small>${persTitle(n)}</small><b>${txt.t}</b><em>${txt.tag}</em></div>
      ${wide ? "" : `<div class="mp-bill"><span>${billing}</span><b>La bande défile · Prochainement dans ton salon</b></div>`}</div>`;
  }
  function nfPersGroup(n) {
    const scenes = nfAll.filter((p) => nfPlayers(p) === n);
    return { key: `pers-${n}`, pers: n, scenes,
      film: { title: persTitle(n), genres: [], synopsis: n === 1 ? "Les scènes à jouer seul : un seul personnage, toute la bande pour toi."
        : `Les scènes à jouer à ${n >= 5 ? "5 et plus" : n} : chacun son personnage, chacun sa couleur sur la bande.` } };
  }
  const nfAbout = (g) => g.film && g.film.about ? g.film.about.replace(/,?\s*sorti(e)? en \d{4}/, "").trim() : "";
  // Extrait de 10 s de la scène, muet : au tiers de la scène (20 s au plus). onEnd : appelé à la fin de l'extrait
  // (accueil : on passe au film suivant) ; sans onEnd (fiche), l'extrait tourne en boucle.
  const CLIP = 10;
  // bandes noires incrustées dans la vidéo : on n'affiche que l'image (object-view-box), mesurée une fois par scène
  const nfFrames = new Map();
  async function nfCrop(v, p) {
    v.style.objectViewBox = "";
    let f = nfFrames.get(p.id);
    if (!f) { try { f = await D.api(`/api/studio/${encodeURIComponent(p.id)}/frame`); nfFrames.set(p.id, f); } catch { return; } }
    if (v.dataset.src !== sceneFile(p, "ambiance.mp4") || !f.W || (f.w >= f.W && f.h >= f.H)) return;
    const pc = (a, b) => (100 * a / b).toFixed(3) + "%";
    v.style.objectViewBox = `inset(${pc(f.y, f.H)} ${pc(f.W - f.w - f.x, f.W)} ${pc(f.H - f.h - f.y, f.H)} ${pc(f.x, f.W)})`;
  }
  function nfVideo(v, p, onEnd) {
    const src = sceneFile(p, "ambiance.mp4");
    setTimeout(() => nfCrop(v, p), 0);
    v._want = true; v._onEnd = onEnd || null;   // _want remis à false quand on repasse à l'image
    const startClip = () => { try { v._clipStart = Math.min((v.duration || 0) * 0.3, 20); v.currentTime = v._clipStart; } catch {} };
    v.ontimeupdate = () => {
      if (v._clipStart == null || v.currentTime < v._clipStart + CLIP) return;
      if (v._onEnd) { const f = v._onEnd; v._onEnd = null; f(); } else v.currentTime = v._clipStart;
    };
    v.onended = () => { if (v._onEnd) { const f = v._onEnd; v._onEnd = null; f(); } else startClip(); };
    if (v.dataset.src === src && v.readyState >= 1) {
      startClip(); if (v.readyState >= 2) v.classList.add("on"); v.play().catch(() => {}); return;
    }
    v.classList.remove("on"); v._clipStart = null; v.dataset.src = src; v.src = src;
    v.onloadedmetadata = startClip;
    v.onloadeddata = () => { if (!v._want) return; v.classList.add("on"); v.play().catch(() => {}); };
  }
  // logo du titre ; image de fond : celle du film (TMDB) si on l'a, sinon une image nette de la scène, en pleine
  // définition et au bon format (la première image de l'extrait : l'image se fond dans la vidéo)
  const nfArt = (g, name) => { const p = g.scenes.find((x) => x.film && x.film[name === "logo.png" ? "logo" : "backdrop"]);
    return p ? sceneFile(p, name) + "?v=" + encodeURIComponent((p.film.tmdb_id || "") + (p.film.v || "")) : ""; };
  const nfStill = (g) => `/api/studio/${encodeURIComponent(g.scenes[0].id)}/still`;
  // Fond, au choix (Réglages, ou le bouton en bas à gauche de l'accueil) : « image-video » (défaut) l'image puis
  // l'extrait de 10 s, « video » l'extrait seul, « image » l'image seule.
  const FOND = "studio-fond-accueil";
  // Mise en page de l'accueil Jouer : la nouvelle par défaut, l'ancienne (1.5.36) d'un interrupteur dans Réglages
  const NF_CLASSIC = "nf-classic";
  const nfClassic = () => { try { return localStorage.getItem(NF_CLASSIC) === "1"; } catch { return false; } };
  document.documentElement.classList.toggle("nf-classic", nfClassic());
  if ($("#nf-classic")) {
    $("#nf-classic").checked = nfClassic();
    $("#nf-classic").addEventListener("change", (e) => {
      try { localStorage.setItem(NF_CLASSIC, e.target.checked ? "1" : ""); } catch {}
      document.documentElement.classList.toggle("nf-classic", e.target.checked);
      D.toast(e.target.checked ? "Ancienne mise en page de Jouer" : "Nouvelle mise en page de Jouer", 2500);
    });
  }
  const nfMode = () => { try { return localStorage.getItem(FOND) || "image-video"; } catch { return "image-video"; } };
  function nfBackdrop(img, video, g, onDone) {
    if (g.pers) {   // groupe « n personnes » : la bannière dessinée, pas d'image ni de vidéo de film
      const box = img.closest(".nf-sheet-top") || img.parentNode;
      video.pause(); video.classList.remove("on"); img.classList.remove("on");
      box.querySelector(".pers-svg")?.remove(); box.insertAdjacentHTML("afterbegin", persPoster(g.pers, true));
      return;
    }
    (img.closest(".nf-sheet-top") || img.parentNode).querySelector(".pers-svg")?.remove();
    const src = nfArt(g, "backdrop.jpg") || nfStill(g), mode = nfMode();
    // titre déjà écrit dans l'image du film (réglé sur la fiche) : pas de logo par-dessus tant que l'image est là
    const box = img.closest(".nf-sheet-top") || $("#db-home"), artTitle = !!nfArt(g, "backdrop.jpg") && nfTitleInArt(g);
    const showTitle = (on) => box.classList.toggle("art-title", !on);
    clearTimeout(img._t);
    const tok = (img._tok = (img._tok || 0) + 1);   // les minuteries d'un ancien affichage n'agissent plus
    const done = onDone ? () => { if (img._tok === tok) onDone(); } : null;
    if (mode === "video") { showTitle(true); img.classList.remove("on"); nfVideo(video, g.scenes[0], done); return; }
    showTitle(!artTitle);
    video._want = false; video._onEnd = null; video.pause(); video.classList.remove("on");
    if (img.dataset.src !== src) { img.classList.remove("on"); img.dataset.src = src; img.onload = () => img.classList.add("on"); img.src = src; }
    else img.classList.add("on");
    if (mode === "image") { if (done) img._t = setTimeout(done, 7000); return; }
    img._t = setTimeout(() => {   // un court instant d'image, puis l'extrait prend le relais
      if (img._tok !== tok) return;
      nfVideo(video, g.scenes[0], done);
      video.addEventListener("playing", () => { if (img._tok === tok) { img.classList.remove("on"); showTitle(true); } }, { once: true });
    }, 2500);
  }
  function nfFondButton() {   // Réglages → Accueil de Jouer : la vignette choisie
    document.querySelectorAll("[data-fond]").forEach((t) => t.classList.toggle("on", t.dataset.fond === nfMode()));
  }
  function nfSetFond(m) {
    try { localStorage.setItem(FOND, m); } catch {}
    nfFondButton();
    if (nfGroups.length) nfShowHero(nfHero);
  }
  const nfTitleInArt = (g) => g.scenes.some((x) => x.film && x.film.title_in_art);
  async function nfToggleTitleInArt(g) {
    const on = !nfTitleInArt(g);
    await Promise.all(g.scenes.filter((x) => x.film).map((x) => {
      x.film.title_in_art = on;
      return fetch(`/api/studio/${encodeURIComponent(x.id)}/film/title-in-art`, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on }) }).catch(() => {});
    }));
    nfSheet(g);
    if (nfGroups[nfHero] === g) nfShowHero(nfHero);
  }
  function nfLogo(img, title, g) {
    const logo = g.pers ? "" : nfArt(g, "logo.png");
    const pf = g.scenes.find((x) => x.film && x.film.logo);
    img.classList.toggle("hidden", !logo); title.classList.toggle("as-logo", !!logo);
    img.classList.toggle("dark", !!(pf && pf.film.logo_dark));   // logo noir : affiché en blanc
    if (logo) { img.src = logo; img.alt = nfName(g); }
  }
  // La grande boucle : chaque film de la Bibliothèque passe en grand, son extrait de 10 s, puis le suivant
  function nfNext() {
    clearTimeout(nfTimer);
    const busy = $("#db-home").classList.contains("hidden") || !$("#nf-modal").classList.contains("hidden") || !document.querySelector("#v-dub.on");
    if (busy) { nfTimer = setTimeout(nfNext, 2000); return; }   // on reprend quand l'accueil est de nouveau à l'écran
    nfShowHero(nfHero + 1);
  }
  function nfShowHero(k) {
    if (!nfGroups.length) return;
    nfHero = (k + nfGroups.length) % nfGroups.length;
    const g = nfGroups[nfHero], n = g.scenes.length;
    nfHeroKey = g.key;
    clearTimeout(nfTimer);
    nfTimer = setTimeout(nfNext, 25000);   // filet de sécurité si la vidéo ne se lance pas
    nfBackdrop($("#nf-bgi"), $("#nf-bgv"), g, nfNext);
    $("#nf-title").textContent = nfName(g);
    nfLogo($("#nf-logo"), $("#nf-title"), g);
    const genres = g.film && g.film.genres && g.film.genres.length ? g.film.genres.slice(0, 2).join(" · ") : nfAbout(g);
    $("#nf-meta").textContent = [g.film && g.film.year, genres, `${n} scène${n > 1 ? "s" : ""}`].filter(Boolean).join("  ·  ");
    $("#nf-play").classList.remove("hidden"); $("#nf-info-btn").classList.remove("hidden");
    $("#nf-play span").textContent = n > 1 ? "Jouer" : "Jouer la scène";
    $("#nf-play").onclick = () => (n > 1 ? nfSheet(g) : open(g.scenes[0].id, { client: true }));
    $("#nf-info-btn").onclick = () => nfSheet(g);
    $("#nf-dots").innerHTML = nfGroups.length > 1 ? nfGroups.map((_, i) => `<i class="${i === nfHero ? "on" : ""}" data-h="${i}"></i>`).join("") : "";
    $("#nf-dots").querySelectorAll("[data-h]").forEach((d) => (d.onclick = () => nfShowHero(Number(d.dataset.h))));
  }
  setTimeout(() => {
    document.querySelectorAll("[data-fond]").forEach((t) => (t.onclick = () => { nfSetFond(t.dataset.fond); window.setSaved && window.setSaved(); }));
    nfFondButton();
  }, 0);
  function nfSheet(g, opts = {}) {   // la fiche du film, comme dans IPTVX ; opts.manage : depuis la Bibliothèque (supprimer)
    const n = g.scenes.length, total = g.scenes.reduce((t, p) => t + (p.duration || 0), 0);
    nfBackdrop($("#nf-sheet-bgi"), $("#nf-sheet-v"), g);
    $("#nf-sheet-title").textContent = nfName(g);
    nfLogo($("#nf-sheet-logo"), $("#nf-sheet-title"), g);
    $("#nf-sheet-tag").textContent = (g.film && g.film.tagline) || "";
    const f = g.film || {};
    const hm = f.minutes ? `${Math.floor(f.minutes / 60)} h ${String(f.minutes % 60).padStart(2, "0")} min` : "";
    $("#nf-sheet-chips").innerHTML = [f.year ? `<span>${esc(f.year)}</span>` : "", hm ? `<span>⏱ ${hm}</span>` : "",
      f.rating ? `<span class="star">★ ${esc(f.rating)}</span>` : "", `<span>${n} scène${n > 1 ? "s" : ""} à jouer</span>`,
      ...(f.genres || []).slice(0, 3).map((x) => `<span>${esc(x)}</span>`)].filter(Boolean).join("");
    const syn = $("#nf-sheet-syn");
    syn.textContent = g.film && g.film.synopsis ? g.film.synopsis : "Mets ton casque, choisis ta scène : la bande défile, à toi de jouer.";
    syn.classList.remove("open");
    $("#nf-modal").classList.remove("hidden");
    document.documentElement.classList.add("nf-lock");   // la page derrière ne défile plus
    requestAnimationFrame(() => $("#nf-sheet-more").classList.toggle("hidden", syn.scrollHeight <= syn.clientHeight + 2));
    $("#nf-sheet-more").onclick = () => { syn.classList.toggle("open"); $("#nf-sheet-more").textContent = syn.classList.contains("open") ? "⌃ Afficher moins" : "⌄ Afficher plus"; };
    $("#nf-sheet-more").textContent = "⌄ Afficher plus";
    const ta = $("#nf-sheet-art");   // l'image du film porte déjà son titre : on masque le logo par-dessus
    ta.classList.toggle("hidden", !!g.pers || !nfArt(g, "backdrop.jpg") || !nfArt(g, "logo.png"));
    ta.textContent = nfTitleInArt(g) ? "🔤 Afficher le logo sur l'image" : "🔤 Le titre est déjà sur l'image : masquer le logo";
    ta.onclick = () => nfToggleTitleInArt(g);
    $("#nf-sheet-scenes").innerHTML = g.scenes.map((p, i) => `
      <div class="nf-sc" data-sc="${i}"><div class="th"><video muted playsinline preload="metadata" src="${sceneFile(p, "ambiance.mp4")}#t=4"></video><span>▶</span></div>
        <div class="tx"><b>${esc(p.title)}</b><small>${fmt(p.duration)} · ${p.speakers} personnage${p.speakers > 1 ? "s" : ""}${p.clips ? ` · ${p.clips} prise${p.clips > 1 ? "s" : ""}` : ""}</small>
          <div class="pers-tag" title="Nombre de personnes pour jouer la scène"><span>👥</span>${PERS.map((k) => `<button data-pers="${k}" class="${nfPlayers(p) === k ? "on" : ""}${p.players ? "" : " auto"}">${k >= 5 ? "5+" : k}</button>`).join("")}</div></div>
        ${opts.manage ? `<button class="btn small ghost danger sc-del" data-del title="Supprimer la scène, ses prises et ses vidéos">🗑 Supprimer</button>` : ""}
        <button class="btn go">▶ Jouer</button></div>`).join("");
    $("#nf-sheet-scenes").querySelectorAll("[data-del]").forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();   // le bouton ne lance pas la scène
      if (!b.classList.contains("armed")) {   // 1er clic : on arme, 2e clic : on supprime (pas de fenêtre de confirmation)
        b.classList.add("armed"); b.textContent = "Confirmer ?";
        clearTimeout(b._t); b._t = setTimeout(() => { b.classList.remove("armed"); b.textContent = "🗑 Supprimer"; }, 3500);
        return;
      }
      const row = b.closest("[data-sc]"), p = g.scenes[row.dataset.sc];
      try { await D.api(`/api/studio/${encodeURIComponent(p.id)}`, { method: "DELETE" }); } catch (err) { D.toast(err.message); return; }
      D.toast(`« ${p.title} » supprimée`, 3000);
      nfPersDirty = true;
      g.scenes = g.scenes.filter((x) => x !== p);
      if (!g.scenes.length) { nfClose(); return; }
      nfSheet(g, opts);
    }));
    $("#nf-sheet-scenes").querySelectorAll("[data-sc]").forEach((r) => r.querySelectorAll("[data-pers]").forEach((b) => (b.onclick = async (e) => {
      e.stopPropagation();   // le tag ne lance pas la scène
      const p = g.scenes[r.dataset.sc], n = Number(b.dataset.pers);
      try { p.players = (await D.post(`/api/studio/${encodeURIComponent(p.id)}/players`, { n })).players; } catch (err) { D.toast(err.message); return; }
      r.querySelectorAll("[data-pers]").forEach((x) => x.classList.toggle("on", Number(x.dataset.pers) === n));
      r.querySelectorAll("[data-pers]").forEach((x) => x.classList.remove("auto"));
      D.toast(`Scène rangée dans « ${persTitle(n)} »`, 2200);
      nfPersDirty = true;
    })));
    $("#nf-sheet-scenes").querySelectorAll("[data-sc]").forEach((r) => (r.onclick = () => {
      nfClose();
      if (!document.querySelector("#v-dub.on")) document.querySelector('nav.tabs [data-view="v-dub"]').click();
      open(g.scenes[r.dataset.sc].id, { client: true });
    }));
  }
  let nfPersDirty = false;
  function nfClose() { if (nfPersDirty) { nfPersDirty = false; setTimeout(loadScenes, 0); } $("#nf-modal").classList.add("hidden"); $("#nf-sheet-v").pause(); document.documentElement.classList.remove("nf-lock"); }
  document.body.appendChild($("#nf-modal"));   // la fiche s'ouvre aussi depuis la Bibliothèque
  $("#nf-close").onclick = nfClose;
  $("#nf-modal").addEventListener("click", (e) => { if (e.target.id === "nf-modal") nfClose(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#nf-modal").classList.contains("hidden")) nfClose(); });
  new MutationObserver(() => { if ($("#db-home").classList.contains("hidden")) { $("#nf-bgv").pause(); nfClose(); } })
    .observe($("#db-home"), { attributes: true, attributeFilter: ["class"] });

  // Bibliothèque : toutes les vidéos rangées par film (affiche, nombre de scènes) ; un clic ouvre la fiche
  function renderLibFilms() {
    const box = $("#lib-films");
    if (!nfGroups.length) { box.innerHTML = `<div class="empty-scenes">Aucune vidéo pour l'instant.<br><small>Importe une vidéo, ou prépare-en une nouvelle.</small></div>`; return; }
    box.innerHTML = nfGroups.map((g, k) => {
      const pp = nfPoster(g), n = g.scenes.length;
      return `<button class="lib-film" data-film="${k}"><div class="pp">${pp ? `<img src="${pp}" alt="" loading="lazy">` : `<span class="ph">${esc(nfName(g))}</span>`}</div>
        <b>${esc(nfName(g))}</b><small>${[g.film && g.film.year, `${n} scène${n > 1 ? "s" : ""}`].filter(Boolean).join(" · ")}</small></button>`;
    }).join("");
    box.querySelectorAll("[data-film]").forEach((b) => (b.onclick = () => nfSheet(nfGroups[b.dataset.film], { manage: true })));
  }
  // Réglages : clé TMDB (logos, images de fond, jaquettes fr)
  async function tmdbField() {
    try { const s = await D.api("/api/settings"); const k = s["tmdb.api_key"];
      $("#tmdb-key").placeholder = k && k.set ? `Clé enregistrée (…${k.end})` : "Colle ta clé TMDB"; } catch {}
  }
  document.querySelector('nav.tabs [data-view="v-settings"]').addEventListener("click", tmdbField);
  $("#tmdb-save").onclick = async () => {
    const v = $("#tmdb-key").value.trim();
    if (!v) { D.toast("Colle d'abord ta clé TMDB."); return; }
    try {
      await D.post("/api/settings", { "tmdb.api_key": v });
      await D.post("/api/studio/films/refresh");
      $("#tmdb-key").value = ""; tmdbField();
      D.toast("Clé TMDB enregistrée : les fiches des films se mettent à jour à l'ouverture de Jouer.", 5000);
    } catch (e) { D.toast(e.message, 5000); }
  };
  // Réglages : toutes les fiches cherchées d'un coup, une scène après l'autre (Wikipédia limite le débit)
  $("#films-scan").onclick = async () => {
    const btn = $("#films-scan"), state = $("#films-scan-state");
    btn.disabled = true; state.classList.remove("hidden");
    let ids = [], found = 0;
    try { ids = (await D.post("/api/studio/films/rescan")).ids; } catch (e) { state.textContent = e.message; btn.disabled = false; return; }
    for (let i = 0; i < ids.length; i++) {
      state.textContent = `Recherche… ${i + 1} / ${ids.length}`;
      try { const r = await D.post(`/api/studio/${encodeURIComponent(ids[i])}/film/auto`); if (r.film) found++; } catch {}
    }
    state.textContent = `${found} fiche${found > 1 ? "s" : ""} de film sur ${ids.length} scène${ids.length > 1 ? "s" : ""}`
      + (found < ids.length ? " — pour les autres, choisis le film dans la carte Film de Préparer" : "");
    btn.disabled = false;
    loadScenes();
  };
  $("#nf-add").onclick = () => document.querySelector('nav.tabs [data-view="v-lib"]').click();
  $("#lib-prepare").onclick = () => document.querySelector('nav.tabs [data-view="v-studio"]').click();
  document.querySelector('nav.tabs [data-view="v-lib"]').addEventListener("click", () => loadScenes());

  async function loadScenes() {
    let list = [];
    try { list = (await D.api("/api/studio")).filter((p) => p.published); } catch (e) { return; }
    nfAll = list;
    const groups = new Map();
    list.forEach((p) => {
      const key = p.film ? p.film.wiki : "__autres";
      if (!groups.has(key)) groups.set(key, { key, film: p.film, scenes: [] });
      groups.get(key).scenes.push(p);
    });
    nfGroups = [...groups.values()].sort((a, b) => (a.key === "__autres") - (b.key === "__autres"));
    if (!nfGroups.length) {
      $("#nf-title").textContent = "Jouer"; $("#nf-meta").textContent = "Aucune scène pour l'instant : prépare-en une dans Préparer, ou ajoute une vidéo avec +";
      $("#nf-play").classList.add("hidden"); $("#nf-info-btn").classList.add("hidden"); $("#nf-bgv").removeAttribute("src");
      $("#nf-rows").innerHTML = ""; $("#nf-dots").innerHTML = ""; renderLibFilms();
      return;
    }
    // la boucle continue d'elle-même ; on ne la relance que si le film affiché a changé (fiche trouvée entre-temps…)
    const cur = nfGroups.findIndex((g) => g.key === nfHeroKey);
    if (!nfShown || cur < 0) { nfShown = true; nfShowHero(0); }
    else if (cur !== nfHero) nfHero = cur;
    // rangées façon Netflix : récents, puis les catégories connues (Marvel, Disney, Super-héros, Comédie…)
    const films = nfGroups.filter((g) => g.film);
    const rows = [];
    if (films.length) rows.push(["Récemment ajoutés", films]);
    const ORDER = ["Marvel", "DC", "Disney", "Super-héros", "Animation", "Comédie", "Action", "Aventure", "Science-fiction", "Horreur", "Drame", "Famille", "Films français"];
    ORDER.forEach((c) => { const inCat = films.filter((g) => (g.film.cats || []).includes(c)); if (inCat.length) rows.push([c, inCat]); });
    const others = nfGroups.find((g) => g.key === "__autres");
    const persRow = `<section class="nf-row"><h3>Nombre de personnes</h3><div class="nf-scroll">${PERS.map((n) => {
      const c = nfAll.filter((p) => nfPlayers(p) === n).length;
      return `<button class="nf-film pers-film${c ? "" : " empty"}" data-pers-group="${n}" title="${persTitle(n)} · ${c} scène${c > 1 ? "s" : ""}">
        <div class="pp">${persPoster(n)}</div><small class="pers-count">${c ? `${c} scène${c > 1 ? "s" : ""}` : "Aucune scène"}</small></button>`;
    }).join("")}</div></section>`;
    $("#nf-rows").innerHTML = rows.map(([title, gs], r) => `<section class="nf-row"><h3>${esc(title)}</h3><div class="nf-scroll">${gs.map((g) => {
      const pp = nfPoster(g), k = nfGroups.indexOf(g);
      return `<button class="nf-film" data-film="${k}" title="${esc(nfName(g))}"><div class="pp">${pp ? `<img src="${pp}" alt="${esc(nfName(g))}" loading="lazy">` : `<span class="ph">${esc(nfName(g))}</span>`}</div></button>`;
    }).join("")}</div></section>${r === 0 ? persRow : ""}`).join("") + (rows.length ? "" : persRow) + (others ? `<section class="nf-row"><h3>Autres scènes</h3><div class="nf-scroll">${others.scenes.map((p) => `
      <button class="nf-wide" data-scene="${esc(p.id)}" title="Jouer : ${esc(p.title)}"><video muted playsinline preload="metadata" src="${sceneFile(p, "ambiance.mp4")}#t=4"></video>
        <b>${esc(p.title)}</b><small>${fmt(p.duration)}</small></button>`).join("")}</div></section>` : "");
    $("#nf-rows").querySelectorAll("[data-film]").forEach((b) => (b.onclick = () => nfSheet(nfGroups[b.dataset.film])));
    $("#nf-rows").querySelectorAll("[data-pers-group]").forEach((b) => (b.onclick = () => {
      const g = nfPersGroup(Number(b.dataset.persGroup));
      if (!g.scenes.length) return D.toast(`Aucune scène à ${persTitle(g.pers).toLowerCase()} pour l'instant : tague tes scènes dans leur fiche (👥).`, 4500);
      nfSheet(g);
    }));
    $("#nf-rows").querySelectorAll("[data-scene]").forEach((b) => (b.onclick = () => open(b.dataset.scene, { client: true })));
    renderLibFilms();
    // fiches pas encore cherchées : une à la fois (Wikipédia), puis on réaffiche
    const todo = list.filter((p) => !p.film_checked);
    if (todo.length && !nfAutoBusy) {
      nfAutoBusy = true;
      let found = false;
      for (const p of todo) {
        try { const r = await D.post(`/api/studio/${encodeURIComponent(p.id)}/film/auto`); if (r.film) found = true; } catch {}
      }
      nfAutoBusy = false;
      if (found && !$("#db-home").classList.contains("hidden")) loadScenes();
    }
  }
  const DROP_SUB = "";
  async function importScene(f) {
    if (!f) return;
    $("#db-drop").classList.add("filled");
    $("#db-drop-title").textContent = f.name;
    $("#db-drop-sub").textContent = D.fmtSize(f.size);
    $("#db-up").classList.remove("hidden");
    const step = (text, p) => { $("#db-up-step").textContent = text; $("#db-up-pct").textContent = Math.round(p * 100) + " %"; $("#db-up-bar").style.width = p * 100 + "%"; };
    try {
      const up = await D.upload(f, (p) => step(`Envoi… ${D.fmtSize(f.size * p)} / ${D.fmtSize(f.size)}`, p * 0.9));
      step("Préparation de la scène…", 0.95);
      const r = await D.post("/api/studio/import", { source: up.path, name: f.name });
      step("Prête", 1);
      D.toast(r.rythmo ? "Scène ajoutée avec sa bande rythmo" : "Vidéo ajoutée, sans bande rythmo (exporte la scène depuis Préparer pour l'avoir)", 5000);
      loadScenes();   // elle apparaît dans la Bibliothèque (et dans Jouer, rangée avec son film)
    } catch (e) { D.toast("Import impossible : " + e.message, 6000); }
    $("#db-up").classList.add("hidden");
    $("#db-drop").classList.remove("filled");
    $("#db-drop-title").textContent = "⬆ Importer une vidéo";
    $("#db-drop-sub").textContent = DROP_SUB;
    $("#db-file").value = "";
  }
  async function importMany(list) {   // plusieurs vidéos glissées ou choisies : importées l'une après l'autre
    for (const f of [...list]) await importScene(f);
  }
  $("#db-file").addEventListener("change", (e) => importMany(e.target.files));
  const dbDrop = $("#v-lib");   // la vidéo peut être glissée n'importe où sur la Bibliothèque
  ["dragenter", "dragover"].forEach((t) => dbDrop.addEventListener(t, (e) => { e.preventDefault(); dbDrop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => dbDrop.addEventListener(t, (e) => { e.preventDefault(); dbDrop.classList.remove("over"); }));
  dbDrop.addEventListener("drop", (e) => importMany(e.dataTransfer.files));
  // Changer d'onglet pendant qu'une scène est ouverte dans l'autre : on la referme proprement
  document.querySelector('[data-view="v-dub"]').addEventListener("click", () => {
    if (proj && !client && !editor.classList.contains("hidden")) { stopAll(); camStop(); }
    if (!client || editor.classList.contains("hidden")) { $("#db-home").classList.remove("hidden"); loadScenes(); }
  });
  document.querySelector('[data-view="v-studio"]').addEventListener("click", () => {
    if (client) {   // l'éditeur était dans Jouer : on le referme et on revient à la liste des vidéos de Préparer
      if (!editor.classList.contains("hidden")) closeEditor();
      client = false;
      editor.classList.add("hidden");
      editor.classList.remove("client", "imported");
      $("#v-studio").appendChild(editor);
    }
    if (editor.classList.contains("hidden")) $("#st-home").classList.remove("hidden");
  });
  loadScenes();

  // ------------------------------------------------------------ Préparer : mode ciné
  const CINE = "studio-cine";
  const setCine = (on) => { editor.classList.toggle("cine", on); try { localStorage.setItem(CINE, on ? "1" : ""); } catch {} if (on) window.scrollTo({ top: 0 }); setTimeout(resize, 30); };
  $("#st-cine").onclick = () => setCine(!editor.classList.contains("cine"));
  try { if (localStorage.getItem(CINE)) editor.classList.add("cine"); } catch {}

  // ------------------------------------------------------------ Préparer : cartes repliables
  // Un clic sur le titre replie ou déplie la carte ; l'état est gardé. Dans Jouer, tout reste ouvert.
  const FOLD = "studio-folded";
  let folded = (() => { try { return JSON.parse(localStorage.getItem(FOLD)) || null; } catch { return null; } })()
    || ["Micro et caméra", "Options de lecture", "Mixage"];
  // la dernière étape (Bibliothèque, nombre de personnes) reste toujours ouverte : elle ne doit pas se cacher
  document.querySelectorAll("#st-editor .card:not(.stage):not(#st-publish)").forEach((card) => {
    const h = card.querySelector(":scope > h2");
    if (!h) return;
    const key = h.textContent.trim();
    card.classList.add("foldable");
    card.classList.toggle("folded", folded.includes(key));
    h.title = "Replier / déplier";
    h.addEventListener("click", () => {
      if (client) return;
      card.classList.toggle("folded");
      folded = card.classList.contains("folded") ? [...new Set([...folded, key])] : folded.filter((k) => k !== key);
      try { localStorage.setItem(FOLD, JSON.stringify(folded)); } catch {}
      if (!card.classList.contains("folded")) setTimeout(resize, 30);
    });
  });

  // Barre du haut : transparente sur l'affiche, noire dès qu'on fait défiler (comme Netflix)
  const navBar = document.querySelector("nav.tabs");
  const navSolid = () => navBar.classList.toggle("solid", window.scrollY > 40 || !document.querySelector("#v-dub.on") || !$("#db-home") || $("#db-home").classList.contains("hidden"));
  window.addEventListener("scroll", navSolid, { passive: true });
  document.querySelectorAll("nav.tabs [data-view]").forEach((b) => b.addEventListener("click", () => setTimeout(navSolid, 0)));
  new MutationObserver(navSolid).observe($("#db-home"), { attributes: true, attributeFilter: ["class"] });
  navSolid();

  // ------------------------------------------------------------ démarrage
  document.querySelector('[data-view="v-studio"]').addEventListener("click", () => { loadProjects(); setTimeout(resize, 50); });
  (async () => {   // une file en cours (lancée ici ou depuis un autre écran) : on la suit, même après un rechargement
    try {
      const q = await D.api("/api/studio/queue");
      if (q.running) followQueue(q.total === 1);
    } catch {}
  })();
})();
