/* Page logic for Group Chat Wrapped. The heavy lifting happens in worker.js;
 * nothing here talks to a server except to load this site's own files. */
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const ME = GCW.ME;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const size = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : Math.max(1, Math.round(b / 1e6)) + " MB");
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "chat";

  // ---- worker plumbing
  const worker = new Worker("app/worker.js");
  let seq = 0;
  const pending = new Map();
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    (data.type === "error" ? p.reject : p.resolve)(data);
  };
  let workerError = null; // a crash while the worker starts up would otherwise hang every request
  worker.onerror = (e) => {
    workerError = { code: "WORKER", detail: `${e.message || "worker failed to start"} (${e.filename || "?"}:${e.lineno || "?"})` };
    for (const p of pending.values()) p.reject(workerError);
    pending.clear();
  };
  const call = (type, payload) => new Promise((resolve, reject) => {
    if (workerError) return reject(workerError);
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage(Object.assign({ id, type }, payload));
  });
  const template = fetch("app/deck-template.html").then((r) => r.text());

  // ---- state + ui helpers
  const st = { names: {}, me: "", year: null, chats: [], chat: null, people: [], deckUrl: null, loaded: false };
  const params = new URLSearchParams(location.search);

  function status(sel, kind, html) {
    const el = $(sel);
    el.className = "status " + (kind || "");
    el.innerHTML = (kind === "work" ? '<span class="spin"></span>' : "") + html;
  }
  function unlock(n) { $("#step" + n).classList.remove("locked"); }
  function lockFrom(n) { for (let i = n; i <= 4; i++) { $("#step" + i).classList.add("locked"); $("#step" + i).classList.remove("done"); } }
  function done(n) { $("#step" + n).classList.add("done"); }
  function scrollTo(n) { $("#step" + n).scrollIntoView({ behavior: "smooth", block: "start" }); }
  function namesForWorker() {
    const n = Object.assign({}, st.names);
    const me = st.me.trim();
    if (me && me !== "You") n[ME] = me;
    return n;
  }
  function explain(e) {
    switch (e && e.code) {
      case "UNREADABLE":
        return "Your browser wasn't allowed to read that file. macOS protects the Messages folder. " +
          "Select <b>chat.db</b> in Finder, copy it (⌘C), click your Desktop, paste (⌘V), and drag the copy here instead.";
      case "NOT_SQLITE":
        return "That file isn't a Messages database. Look for the file named exactly <b>chat.db</b>.";
      case "NOT_MESSAGES":
        return "That's a database, but not the Messages one. Use <b>chat.db</b> from <code>~/Library/Messages</code>.";
      default:
        return "Something went wrong reading your messages" +
          (e && e.detail ? `: <code>${esc(String(e.detail).split("\n")[0].slice(0, 160))}</code>` : "") +
          ". If the file is very large, Chrome usually copes best.";
    }
  }

  // ---- step 1: open chat.db
  async function openFiles(list) {
    const files = [...list];
    if (!files.length) return;
    const vcf = files.find((f) => /\.vcf$/i.test(f.name));
    const rest = files.filter((f) => f !== vcf);
    if (vcf && !rest.length) return loadVcf(vcf);
    const base = (f) => f.name.replace(/ copy$/i, "").replace(/ copy\./i, ".");
    const wal = rest.find((f) => /-wal$/i.test(base(f)));
    const db = rest.find((f) => f !== wal && !/-shm$/i.test(base(f)));
    if (!db) return status("#s1", "err", "Drop the file called <b>chat.db</b> (and <b>chat.db-wal</b> if it's there).");
    lockFrom(2);
    $("#step1").classList.remove("done");
    status("#s1", "work", `Reading ${esc(db.name)} (${size(db.size)}). Everything stays on your computer…`);
    try {
      const r = await call("open", { db, wal: wal || null });
      st.loaded = true;
      const now = new Date().getFullYear();
      const sel = $("#year");
      sel.innerHTML = "";
      if (r.first == null) throw { code: "NO_GROUPS" };
      for (let y = r.last; y >= r.first; y--) sel.add(new Option(String(y), String(y)));
      st.year = r.last >= now ? now : r.last;
      sel.value = String(st.year);
      status("#s1", "ok", "✓ Got your messages" + (wal ? ", including the newest ones." :
        ". <span style='color:var(--muted)'>(Add chat.db-wal too if you want texts from the last few hours.)</span>"));
      done(1);
      unlock(2);
      if (vcf) await loadVcf(vcf);
      await loadChats();
      if (!params.has("auto")) scrollTo(2);
    } catch (e) {
      if (e && e.code === "NO_GROUPS") status("#s1", "err", "No group chats found in this file.");
      else status("#s1", "err", explain(e));
    }
  }

  // ---- step 2: pick a chat
  async function loadChats() {
    $("#chatcount").textContent = "Loading…";
    const { chats } = await call("chats", { names: namesForWorker(), year: st.year });
    st.chats = chats;
    $("#chatcount").textContent = chats.length ? `${chats.length} group chat${chats.length > 1 ? "s" : ""} with messages in ${st.year}` : "";
    const box = $("#chats");
    if (!chats.length) {
      box.innerHTML = `<p style="color:var(--muted)">No group chat messages in ${st.year}. Try another year.</p>`;
      return;
    }
    box.innerHTML = chats.slice(0, 60).map((c, i) =>
      `<button class="chat${st.chat && st.chat.ids.join() === c.ids.join() ? " sel" : ""}" data-i="${i}">` +
      `<span class="nm">${esc(c.name)}</span><span class="n">${c.n.toLocaleString()} msgs</span></button>`).join("");
  }
  $("#chats").addEventListener("click", (e) => {
    const b = e.target.closest(".chat");
    if (b) selectChat(st.chats[+b.dataset.i]);
  });
  $("#year").addEventListener("change", async (e) => {
    st.year = +e.target.value;
    st.chat = null;
    lockFrom(3);
    await loadChats();
  });

  async function selectChat(chat) {
    st.chat = chat;
    document.querySelectorAll(".chat").forEach((b) => b.classList.toggle("sel", st.chats[+b.dataset.i] === chat));
    lockFrom(3);
    const { people } = await call("people", { chat: { ids: chat.ids }, year: st.year });
    st.people = people;
    renderPeople();
    done(2);
    unlock(3);
    if (!params.has("auto")) scrollTo(3);
  }

  async function loadVcf(file) {
    try {
      const found = GCW.parseVcf(await file.text());
      let added = 0;
      for (const [k, v] of Object.entries(found)) if (!st.names[k]) { st.names[k] = v; added++; }
      status("#svcf", "ok", `✓ Found ${Object.keys(found).length.toLocaleString()} phone numbers and emails in your contacts.`);
      $("#vcfbox").open = true;
      if (st.loaded) await loadChats();
      if (st.chat) renderPeople();
    } catch (e) {
      status("#svcf", "err", "Couldn't read that file. Export it from Contacts with File ▸ Export ▸ Export vCard….");
    }
  }

  // ---- step 3: names
  function renderPeople() {
    const rows = [`<div class="person"><div><div class="h"><b>You</b></div><div class="c">how you'll appear in the deck</div></div>` +
      `<input type="text" id="me" placeholder="You" value="${esc(st.me)}"></div>`];
    for (const p of st.people) {
      rows.push(`<div class="person"><div><div class="h" title="${esc(p.raw)}">${esc(p.raw)}</div>` +
        `<div class="c">${p.n ? p.n.toLocaleString() + " messages in " + st.year : "member, no messages this year"}</div></div>` +
        `<input type="text" data-h="${esc(p.handle)}" placeholder="Name" value="${esc(st.names[p.handle] || "")}"></div>`);
    }
    $("#people").innerHTML = rows.join("");
  }
  $("#people").addEventListener("input", (e) => {
    const t = e.target;
    if (t.id === "me") st.me = t.value;
    else if (t.dataset.h) {
      const v = t.value.trim();
      if (v) st.names[t.dataset.h] = v;
      else delete st.names[t.dataset.h];
    }
  });

  function chatTitle() {
    if (st.chat.named) return st.chat.name;
    const firsts = [...new Set(st.people.map((p) => (st.names[p.handle] || "").split(" ")[0] ||
      GCW.labelFor(p.handle, {})))].sort();
    return firsts.slice(0, 3).join(", ") + (firsts.length > 3 ? ` + ${firsts.length - 3} more` : "");
  }

  // ---- step 4: build + show
  async function build() {
    if (!st.chat) return;
    $("#build").disabled = true;
    status("#s3", "work", "Crunching the numbers…");
    try {
      const quotes = !$("#noquotes").checked;
      const { data } = await call("build", {
        chat: { ids: st.chat.ids, name: chatTitle() }, names: namesForWorker(), year: st.year, quotes,
      });
      if (!data) { status("#s3", "err", `No messages in this chat in ${st.year}.`); return; }
      const html = GCW.render(data, await template);
      if (st.deckUrl) URL.revokeObjectURL(st.deckUrl);
      st.deckUrl = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      st.slug = slug(data.chat) + "-" + data.year;
      $("#deck").src = st.deckUrl;
      $("#quotewarn").style.display = quotes ? "" : "none";
      status("#s3", "ok", `✓ ${data.total.toLocaleString()} messages, ${data.reactions.toLocaleString()} tapbacks, ${data.awards.length} awards.`);
      done(3);
      unlock(4);
      done(4);
      scrollTo(4);
    } catch (e) {
      status("#s3", "err", "Something went wrong building the deck" +
        (e && e.detail ? `: <code>${esc(String(e.detail).split("\n")[0].slice(0, 160))}</code>` : "."));
    } finally {
      $("#build").disabled = false;
    }
  }
  $("#build").addEventListener("click", build);
  $("#full").addEventListener("click", () => st.deckUrl && window.open(st.deckUrl, "_blank"));
  $("#download").addEventListener("click", () => {
    if (!st.deckUrl) return;
    const a = document.createElement("a");
    a.href = st.deckUrl;
    a.download = "index.html";
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $("#again").addEventListener("click", () => scrollTo(2));

  // ---- drag & drop, pickers, copy buttons
  for (const [zone, input, handler] of [["#drop", "#dbfile", openFiles], ["#vcfdrop", "#vcffile", (f) => loadVcf(f[0])]]) {
    const z = $(zone);
    z.addEventListener("dragover", (e) => { e.preventDefault(); z.classList.add("over"); });
    z.addEventListener("dragleave", () => z.classList.remove("over"));
    z.addEventListener("drop", (e) => {
      e.preventDefault();
      e.stopPropagation();
      z.classList.remove("over");
      if (e.dataTransfer.files.length) handler(e.dataTransfer.files);
    });
    $(input).addEventListener("change", (e) => {
      if (e.target.files.length) handler(e.target.files);
      e.target.value = "";
    });
  }
  // A drop anywhere else on the page shouldn't navigate away from it.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer.files.length) openFiles(e.dataTransfer.files);
  });
  document.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = "Copied ✓";
      setTimeout(() => (b.textContent = "Copy"), 1500);
    } catch (_) { /* clipboard blocked; the path is visible anyway */ }
  }));

  // ---- sample data (made-up people) for trying it out
  async function loadSample() {
    status("#s1", "work", "Loading a made-up group chat…");
    const [db, cfg] = await Promise.all([
      fetch("demo/sample-chat.db").then((r) => r.blob()),
      fetch("demo/sample-names.json").then((r) => r.json()),
    ]);
    for (const [h, n] of Object.entries(cfg.handles || {})) st.names[GCW.normHandle(h)] = n;
    await openFiles([new File([db], "chat.db")]);
  }
  $("#sample").addEventListener("click", (e) => { e.preventDefault(); loadSample(); });

  // ?sample&auto runs the whole flow with the sample chat (used for testing).
  if (params.has("sample")) {
    loadSample().then(async () => {
      if (params.has("auto") && st.chats.length) {
        await selectChat(st.chats[0]);
        await build();
      }
    });
  }
})();
