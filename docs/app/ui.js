/* Page logic for Group Chat Wrapped. The heavy lifting happens in worker.js;
 * nothing here talks to a server except to load this site's own files. */
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const ME = GCW.ME;
  const STEPS = 5;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const size = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + " GB" : Math.max(1, Math.round(b / 1e6)) + " MB");

  // ---- worker plumbing
  const worker = new Worker("app/worker.js");
  let seq = 0;
  const pending = new Map();
  let workerError = null; // a crash while the worker starts up would otherwise hang every request
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    (data.type === "error" ? p.reject : p.resolve)(data);
  };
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
  const st = {
    names: {}, me: "", year: null, chats: [], chat: null, people: [], deckUrl: null,
    loaded: false, dbFile: null, walFile: null, quotes: true,
  };
  const params = new URLSearchParams(location.search);
  const auto = params.has("auto");

  function status(sel, kind, html) {
    const el = $(sel);
    el.className = "status " + (kind || "");
    el.innerHTML = (kind === "work" ? '<span class="spin"></span>' : "") + html;
  }
  const step = (n) => $("#step" + n);
  function unlock(n) { step(n).classList.remove("locked"); }
  function lockFrom(n) { for (let i = n; i <= STEPS; i++) { step(i).classList.add("locked"); step(i).classList.remove("done"); } }
  function done(n) { step(n).classList.add("done"); }
  function scrollTo(n) { if (!auto) step(n).scrollIntoView({ behavior: "smooth", block: "start" }); }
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

  // ---- what got dropped: folders (Messages, AddressBook) or loose files
  const baseName = (f) => f.name.replace(/ copy$/i, "").replace(/ copy\./i, ".");
  const isWal = (f) => /-wal$/i.test(baseName(f));
  const isShm = (f) => /-shm$/i.test(baseName(f));
  const isVcf = (f) => /\.vcf$/i.test(f.name);
  const isAbDb = (f) => /\.abcddb$/i.test(baseName(f));
  const isAbWal = (f) => /\.abcddb-wal$/i.test(baseName(f));

  // Read a named file / folder inside a dropped folder without listing anything else.
  const fileAt = (dir, path) => new Promise((res) =>
    dir.getFile(path, {}, (fe) => fe.file(res, () => res(null)), () => res(null)));
  const dirAt = (dir, path) => new Promise((res) => dir.getDirectory(path, {}, res, () => res(null)));
  async function subdirs(dir) {
    const reader = dir.createReader(), out = [];
    for (;;) {
      const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
      if (!batch.length) return out;
      out.push(...batch.filter((e) => e.isDirectory));
    }
  }
  async function addressBookIn(root) {
    // One database per account under Sources/, plus one at the top (same order as the CLI).
    const out = [];
    const one = async (d) => {
      const db = await fileAt(d, "AddressBook-v22.abcddb");
      if (db) out.push({ db, wal: await fileAt(d, "AddressBook-v22.abcddb-wal") });
    };
    const sources = await dirAt(root, "Sources");
    if (sources) for (const d of await subdirs(sources)) await one(d);
    await one(root);
    return out;
  }
  async function gather(dataTransfer) {
    const got = { db: null, wal: null, vcf: null, ab: [], folders: [] };
    const items = [...(dataTransfer.items || [])];
    const entries = items.map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
    const loose = entries.length ? [] : [...dataTransfer.files];
    for (const e of entries) {
      if (e.isFile) { loose.push(await new Promise((res) => e.file(res, () => res(null)))); continue; }
      got.folders.push(e.name);
      for (const base of ["", "Messages/"]) {                       // the Messages folder (or Library)
        const db = await fileAt(e, base + "chat.db");
        if (db) { got.db = db; got.wal = await fileAt(e, base + "chat.db-wal"); break; }
      }
      for (const base of ["", "AddressBook", "Application Support/AddressBook"]) {
        const root = base ? await dirAt(e, base) : e;
        const found = root ? await addressBookIn(root) : [];
        if (found.length) { got.ab.push(...found); break; }
      }
    }
    sortLoose(loose.filter(Boolean), got);
    return got;
  }
  function sortLoose(files, got) {
    const abWals = files.filter(isAbWal);
    for (const f of files) {
      if (isShm(f) || isAbWal(f)) continue;
      if (isVcf(f)) got.vcf = f;
      else if (isAbDb(f)) got.ab.push({ db: f, wal: abWals.find((w) => baseName(w).startsWith(baseName(f))) || null });
      else if (isWal(f)) got.wal = f;
      else got.db = f;
    }
    return got;
  }
  async function handle(got, where) {
    const any = got.db || got.wal || got.vcf || got.ab.length;
    if (!any) {
      const what = got.folders.length ? `the “${esc(got.folders[0])}” folder` : "that";
      return status(where, "err", `Couldn't find chat.db or a contacts database in ${what}. ` +
        (where === "#svcf" ? "Drop the <b>AddressBook</b> folder from <code>~/Library/Application Support</code>."
          : "Drop the <b>Messages</b> folder from <code>~/Library</code>."));
    }
    if (got.ab.length) await loadAddressBook(got.ab);
    if (got.vcf) await loadVcf(got.vcf);
    if (got.db || got.wal) await openMessages(got.db, got.wal, got.folders);
  }

  // ---- step 1: open chat.db (+ chat.db-wal, together or one after the other)
  async function openMessages(db, wal, folders) {
    if (wal) st.walFile = wal;
    if (db) st.dbFile = db;
    if (!st.dbFile) {
      return status("#s1", "ok", "✓ Got chat.db-wal. Now drop the <b>Messages</b> folder or <b>chat.db</b>.");
    }
    const adding = !db && wal && st.loaded;      // just adding the -wal to an open database
    const keep = st.chat && st.chat.ids.join();
    lockFrom(2);
    step(1).classList.remove("done");
    status("#s1", "work", adding ? "Adding your newest texts…"
      : `Reading chat.db (${size(st.dbFile.size)}). Everything stays on your computer…`);
    try {
      const r = await call("open", { db: st.dbFile, wal: st.walFile });
      st.loaded = true;
      if (r.first == null) throw { code: "NO_GROUPS" };
      const now = new Date().getFullYear();
      const sel = $("#year");
      const prevYear = st.year;
      sel.innerHTML = "";
      for (let y = r.last; y >= r.first; y--) sel.add(new Option(String(y), String(y)));
      st.year = prevYear && prevYear >= r.first && prevYear <= r.last ? prevYear : r.last >= now ? now : r.last;
      sel.value = String(st.year);
      const read = `chat.db (${size(st.dbFile.size)})` + (st.walFile ? ` and chat.db-wal (${size(st.walFile.size)})` : "");
      status("#s1", "ok", `✓ Read ${read}${folders && folders.length ? ". Nothing else in the folder was opened." : "."}` +
        (st.walFile ? "" : " <span style='color:var(--muted)'>(Drop chat.db-wal too for texts from the last few hours.)</span>"));
      done(1);
      unlock(2);
      unlock(3);
      if (Object.keys(st.names).length) done(2);
      await loadChats();
      const again = keep && st.chats.find((c) => c.ids.join() === keep);
      if (again) await selectChat(again, { quiet: true });
      else scrollTo(Object.keys(st.names).length ? 3 : 2);
    } catch (e) {
      if (e && e.code === "NO_GROUPS") status("#s1", "err", "No group chats found in this file.");
      else status("#s1", "err", explain(e));
    }
  }

  // ---- step 2: contacts
  async function namesAdded(found, how) {
    const n = Object.keys(found).length;
    for (const [k, v] of Object.entries(found)) if (!st.names[k]) st.names[k] = v;
    status("#svcf", "ok", `✓ Got names for ${n.toLocaleString()} phone numbers and emails ${how}.`);
    done(2);
    if (st.loaded) {
      await loadChats();
      if (st.chat) {
        const again = st.chats.find((c) => c.ids.join() === st.chat.ids.join());
        if (again) st.chat = again;
        renderPeople();
      } else scrollTo(3);
    }
  }
  async function loadAddressBook(sources) {
    status("#svcf", "work", "Reading your contacts…");
    try {
      const { names } = await call("contacts", { sources });
      if (!Object.keys(names).length) throw { code: "EMPTY" };
      await namesAdded(names, `from ${sources.length} contacts database${sources.length > 1 ? "s" : ""}. Only names, numbers and emails were read`);
    } catch (e) {
      status("#svcf", "err", e && e.code === "UNREADABLE"
        ? "macOS didn't let your browser read the contacts folder. Use the vCard export below instead."
        : "Couldn't find any contacts in that folder. Try the vCard export below instead.");
      $("#vcfhelp").open = true;
    }
  }
  async function loadVcf(file) {
    try {
      const found = GCW.parseVcf(await file.text());
      if (!Object.keys(found).length) throw new Error("empty");
      await namesAdded(found, "from your export");
    } catch (e) {
      status("#svcf", "err", "Couldn't find any contacts in that file. Export it from Contacts with File ▸ Export ▸ Export vCard….");
    }
  }
  $("#skipnames").addEventListener("click", (e) => { e.preventDefault(); scrollTo(3); });

  // ---- step 3: pick a chat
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
    lockFrom(4);
    await loadChats();
  });

  async function selectChat(chat, opts) {
    st.chat = chat;
    document.querySelectorAll(".chat").forEach((b) => b.classList.toggle("sel", st.chats[+b.dataset.i] === chat));
    lockFrom(4);
    const { people } = await call("people", { chat: { ids: chat.ids }, year: st.year });
    st.people = people;
    renderPeople();
    done(3);
    unlock(4);
    if (!(opts && opts.quiet)) scrollTo(4);
  }

  // ---- step 4: names for this chat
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

  // ---- step 5: build + show
  function renderQuoteNote() {
    $("#quotewarn").innerHTML = st.quotes
      ? 'The "message of the year" slide shows real messages, so anyone with a link can read them. ' +
        '<button class="linkbtn" id="togglequotes">Hide message text</button>'
      : 'Message text is hidden on the "message of the year" slide. <button class="linkbtn" id="togglequotes">Show it again</button>';
  }
  async function build() {
    if (!st.chat) return;
    $("#build").disabled = true;
    status("#s3", "work", "Crunching the numbers…");
    try {
      const { data } = await call("build", {
        chat: { ids: st.chat.ids, name: chatTitle() }, names: namesForWorker(), year: st.year, quotes: st.quotes,
      });
      if (!data) { status("#s3", "err", `No messages in this chat in ${st.year}.`); return; }
      const html = GCW.render(data, await template);
      st.data = data;
      st.html = html;
      st.photos = null;
      st.slug = data.chat.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-" + data.year;
      st.link = new URL("v/", location.href).href + "#" + (await GCW.encodeShare(data));
      $("#sharelink").textContent = "Copy share link";
      $("#sharehint").textContent = "Paste it into your group chat. The whole deck lives inside the link, so nothing is uploaded or stored anywhere.";
      $("#photostatus").innerHTML = "";
      $("#photos").disabled = false;
      if (st.deckUrl) URL.revokeObjectURL(st.deckUrl);
      st.deckUrl = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      $("#deck").src = st.deckUrl;
      renderQuoteNote();
      status("#s3", "ok", `✓ ${data.total.toLocaleString()} messages, ${data.reactions.toLocaleString()} tapbacks, ${data.awards.length} awards.`);
      done(4);
      unlock(5);
      done(5);
      scrollTo(5);
    } catch (e) {
      status("#s3", "err", "Something went wrong building the deck" +
        (e && e.detail ? `: <code>${esc(String(e.detail).split("\n")[0].slice(0, 160))}</code>` : "."));
    } finally {
      $("#build").disabled = false;
    }
  }
  $("#build").addEventListener("click", build);
  $("#quotewarn").addEventListener("click", (e) => {
    if (e.target.id !== "togglequotes") return;
    st.quotes = !st.quotes;
    build();
  });
  $("#full").addEventListener("click", () => st.deckUrl && window.open(st.deckUrl, "_blank"));

  // ---- share link (prepared at build time so the copy happens right on the click)
  $("#sharelink").addEventListener("click", async () => {
    if (!st.link) return;
    try {
      await navigator.clipboard.writeText(st.link);
      $("#sharelink").textContent = "Link copied ✓";
      $("#sharehint").innerHTML = "Now paste it into your group chat. Anyone with the link can open the deck, so keep it in the chat.";
    } catch (e) {
      $("#sharehint").innerHTML = 'Copy this link: <input type="text" readonly id="linkbox" style="width:100%;margin-top:6px">';
      const box = $("#linkbox");
      box.value = st.link;
      box.focus();
      box.select();
    }
  });

  // ---- slides as photos: render each slide in a hidden frame, then share or zip
  let h2c = null;
  async function slidesToPngs(html, progress) {
    h2c = h2c || (await fetch("vendor/html2canvas.min.js").then((r) => r.text()));
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:450px;height:800px;border:0";
    const url = URL.createObjectURL(new Blob([html.replace("<script>", "<script>window.__GCW_STATIC=true;</script><script>")], { type: "text/html" }));
    document.body.appendChild(frame);
    try {
      await new Promise((res) => { frame.onload = res; frame.src = url; });
      const win = frame.contentWindow, doc = frame.contentDocument;
      const tag = doc.createElement("script");
      tag.textContent = h2c;
      doc.head.appendChild(tag);
      const n = doc.querySelectorAll(".slide").length;
      const out = [];
      for (let i = 0; i < n; i++) {
        progress(i, n);
        win.show(i);
        await new Promise((r) => setTimeout(r, 80));
        const canvas = await win.html2canvas(doc.getElementById("deck"), { scale: 1080 / 450, backgroundColor: "#0d0d0d", logging: false });
        out.push(await new Promise((r) => canvas.toBlob(r, "image/png")));
      }
      return out;
    } finally {
      frame.remove();
      URL.revokeObjectURL(url);
    }
  }
  $("#photos").addEventListener("click", async () => {
    if (!st.html) return;
    $("#photos").disabled = true;
    try {
      const blobs = await slidesToPngs(st.html, (i, n) => {
        $("#photostatus").innerHTML = `<span class="spin"></span>Making photo ${i + 1} of ${n}…`;
      });
      st.photos = blobs.map((b, i) => new File([b], `${st.slug}-${String(i + 1).padStart(2, "0")}.png`, { type: "image/png" }));
      const canShare = !!(navigator.canShare && navigator.canShare({ files: st.photos }));
      $("#photostatus").innerHTML = `✓ ${st.photos.length} photos ready, story-sized (1080×1920).<br>` +
        (canShare ? '<button class="btn primary" id="sharephotos">Share photos…</button>' : "") +
        '<button class="btn" id="zipphotos">Download them</button>';
    } catch (e) {
      $("#photostatus").textContent = "Couldn't make the photos in this browser. Try Chrome, or open the deck full screen and take screenshots.";
    } finally {
      $("#photos").disabled = false;
    }
  });
  $("#photostatus").addEventListener("click", async (e) => {
    if (!st.photos) return;
    if (e.target.id === "sharephotos") {
      try { await navigator.share({ files: st.photos, title: st.data.chat + " Wrapped" }); }
      catch (err) { if (err && err.name !== "AbortError") e.target.textContent = "Sharing didn't work, use Download"; }
    } else if (e.target.id === "zipphotos") {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await zip(st.photos));
      a.download = st.slug + "-photos.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
  });

  // Minimal "stored" (uncompressed) zip writer: PNGs are already compressed.
  const CRC = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  async function zip(files) {
    const parts = [], central = [];
    let offset = 0;
    for (const f of files) {
      const data = new Uint8Array(await f.arrayBuffer());
      const name = new TextEncoder().encode(f.name);
      const crc = crc32(data);
      const head = new DataView(new ArrayBuffer(30));
      [[0, 0x04034b50, 4], [4, 20, 2], [6, 0, 2], [8, 0, 2], [10, 0, 2], [12, 0x21, 2], [14, crc, 4], [18, data.length, 4],
        [22, data.length, 4], [26, name.length, 2], [28, 0, 2]].forEach(([at, v, n]) => (n === 4 ? head.setUint32(at, v, true) : head.setUint16(at, v, true)));
      const dir = new DataView(new ArrayBuffer(46));
      [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0, 2], [10, 0, 2], [12, 0, 2], [14, 0x21, 2], [16, crc, 4], [20, data.length, 4],
        [24, data.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, offset, 4]]
        .forEach(([at, v, n]) => (n === 4 ? dir.setUint32(at, v, true) : dir.setUint16(at, v, true)));
      parts.push(head, name, data);
      central.push(dir, name);
      offset += 30 + name.length + data.length;
    }
    const size = central.reduce((t, p) => t + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, offset, 4]]
      .forEach(([at, v, n]) => (n === 4 ? end.setUint32(at, v, true) : end.setUint16(at, v, true)));
    return new Blob([...parts, ...central, end], { type: "application/zip" });
  }
  $("#download").addEventListener("click", () => {
    if (!st.deckUrl) return;
    const a = document.createElement("a");
    a.href = st.deckUrl;
    a.download = "index.html";
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $("#again").addEventListener("click", () => scrollTo(3));

  // ---- drag & drop, pickers, copy buttons
  for (const [zone, input, where] of [["#drop", "#dbfile", "#s1"], ["#vcfdrop", "#vcffile", "#svcf"]]) {
    const z = $(zone);
    z.addEventListener("dragover", (e) => { e.preventDefault(); z.classList.add("over"); });
    z.addEventListener("dragleave", () => z.classList.remove("over"));
    z.addEventListener("drop", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      z.classList.remove("over");
      handle(await gather(e.dataTransfer), where);
    });
    $(input).addEventListener("change", (e) => {
      const files = [...e.target.files];
      e.target.value = "";
      if (files.length) handle(sortLoose(files, { db: null, wal: null, vcf: null, ab: [], folders: [] }), where);
    });
  }
  // A drop anywhere else on the page shouldn't navigate away from it.
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    handle(await gather(e.dataTransfer), "#s1");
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
    status("#svcf", "ok", "✓ The made-up chat comes with names already.");
    await openMessages(new File([db], "chat.db"), null, []);
  }
  $("#sample").addEventListener("click", (e) => { e.preventDefault(); loadSample(); });

  // ?sample&auto runs the whole flow with the sample chat (used for testing).
  if (params.has("sample")) {
    loadSample().then(async () => {
      if (auto && st.chats.length) {
        await selectChat(st.chats[0]);
        await build();
      }
    });
  }
})();
