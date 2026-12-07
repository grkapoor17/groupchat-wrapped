/* groupchat-wrapped core: reads a Messages chat.db (via sql.js) and computes the
 * year-in-review data for one group chat. A line-for-line port of
 * groupchat_wrapped.py so the website and the command-line tool agree.
 * Runs in a browser Web Worker or in Node (for tests). No network access. */
(function (root) {
  "use strict";
  const APPLE_EPOCH = 978307200;
  const ME = "__me__";
  const GAP_HOURS = 4;
  const KIND_EMOJI = ["❤️", "👍", "👎", "😂", "‼️", "❓", "🙂"];
  const TAPBACK_TEXT = /^(Loved|Liked|Disliked|Laughed at|Emphasized|Questioned|Reacted .{1,8} to) [“"]/u;
  const URL_RE = /https?:\/\/\S+|www\.\S+/g;
  const WORD = /[a-z][a-z']{2,}/g;
  const EMOJI = /(?:[\u{1F1E6}-\u{1F1FF}]{2})|(?:[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{231A}-\u{23FF}]\u{FE0F}?[\u{1F3FB}-\u{1F3FF}]?(?:\u{200D}[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2640}\u{2642}\u{2764}]\u{FE0F}?[\u{1F3FB}-\u{1F3FF}]?)*)/gu;
  const SKIN = /[\u{1F3FB}-\u{1F3FF}]/gu;
  const STOP = new Set(`
the and you that was for are with his they this have from one had word but not what all were
when your can said there use each which she how their will other about out many then them these
some her would make like him into time has look two more write see number way could people than
first been call who its now find long down day did get come made may part just i'm it's don't
im dont thats that's ill i'll ive i've youre you're cant can't wont won't didnt didn't doesnt
doesn't isnt isn't wasn't also too very really much any our ours yours here where why what's
whats going gonna got gets getting being because should those over only well even still back
after before off again once both same such own while since until though tho yeah yes yea okay
lol haha hahaha lmao let let's lets let’s does went want know think need take say tell told
thing things something someone anyone there's theres who's whos he's hes she's shes we're we'll
they're theyre i'd you'll youll you'd youd we've weve they've theyve would've could've should've
`.split(/\s+/).filter(Boolean));
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const MONTH = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const WEEKDAY = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

  // ---------------------------------------------------------------- helpers
  const counter = () => new Map();
  const inc = (m, k, n = 1) => m.set(k, (m.get(k) || 0) + n);
  const mostCommon = (m, n) => {
    const a = [...m.entries()].sort((x, y) => y[1] - x[1]);
    return n == null ? a : a.slice(0, n);
  };
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const pyRound = (x) => { // Python's round-half-to-even
    const f = Math.floor(x), d = x - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  };
  const local = (ts) => new Date(ts * 1000);
  const dayKey = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  const keyToDate = (k) => new Date(Math.floor(k / 10000), Math.floor(k / 100) % 100 - 1, k % 100);
  const weekday = (d) => (d.getDay() + 6) % 7; // Monday = 0, like Python
  const fmtMD = (d) => `${MON[d.getMonth()]} ${d.getDate()}`;
  const fmtLong = (d) => `${WEEKDAY[weekday(d)]}, ${MONTH[d.getMonth()]} ${d.getDate()}`;
  const comma = (n) => n.toLocaleString("en-US");

  function rows(db, sql, params) {
    const st = db.prepare(sql);
    try {
      if (params) st.bind(params);
      const out = [];
      while (st.step()) out.push(st.get());
      return out;
    } finally {
      st.free();
    }
  }

  // ---------------------------------------------------------------- files
  /** Load chat.db bytes (optionally with its -wal) into an sql.js Database. */
  function openDatabase(SQL, dbBytes, walBytes) {
    let bytes = dbBytes;
    if (walBytes && walBytes.length > 32) bytes = applyWal(bytes, walBytes);
    // WAL-mode databases (format version 2) can't open in memory; mark as legacy.
    bytes[18] = 1;
    bytes[19] = 1;
    return new SQL.Database(bytes);
  }

  /** Apply committed frames from a SQLite WAL file onto the main database bytes. */
  function applyWal(db, wal) {
    const dv = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
    const magic = dv.getUint32(0);
    if (magic !== 0x377f0682 && magic !== 0x377f0683) return db;
    const bigEndian = magic === 0x377f0683;
    const pageSize = dv.getUint32(8);
    const salt1 = dv.getUint32(16), salt2 = dv.getUint32(20);
    let s0 = 0, s1 = 0;
    const checksum = (off, len) => {
      for (let i = off; i < off + len; i += 8) {
        const x0 = dv.getUint32(i, !bigEndian), x1 = dv.getUint32(i + 4, !bigEndian);
        s0 = (s0 + x0 + s1) >>> 0;
        s1 = (s1 + x1 + s0) >>> 0;
      }
    };
    checksum(0, 24);
    if (s0 !== dv.getUint32(24) || s1 !== dv.getUint32(28)) return db;
    const frameSize = 24 + pageSize;
    const pending = [];
    let committed = [], dbPages = 0;
    for (let off = 32; off + frameSize <= wal.length; off += frameSize) {
      if (dv.getUint32(off + 8) !== salt1 || dv.getUint32(off + 12) !== salt2) break;
      checksum(off, 8);
      checksum(off + 24, pageSize);
      if (s0 !== dv.getUint32(off + 16) || s1 !== dv.getUint32(off + 20)) break;
      pending.push([dv.getUint32(off), off + 24]);
      const commitSize = dv.getUint32(off + 4);
      if (commitSize) {
        committed = committed.concat(pending);
        pending.length = 0;
        dbPages = commitSize;
      }
    }
    if (!committed.length) return db;
    let out = db;
    const need = dbPages * pageSize;
    if (need > db.length) {
      out = new Uint8Array(need);
      out.set(db);
    }
    for (const [pgno, at] of committed) out.set(wal.subarray(at, at + pageSize), (pgno - 1) * pageSize);
    return need < out.length ? out.subarray(0, need) : out;
  }

  // ---------------------------------------------------------------- names
  function normHandle(h) {
    if (!h) return null;
    if (h.includes("@")) return h.trim().toLowerCase();
    const d = h.replace(/\D/g, "");
    return d.length >= 10 ? d.slice(-10) : d || null;
  }

  function parseVcf(text) {
    const names = {};
    const raw = text.replace(/\r\n /g, "").replace(/\n /g, "");
    for (const card of raw.split("BEGIN:VCARD").slice(1)) {
      let fn = null;
      const keys = [];
      for (const line of card.split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        const k = line.slice(0, i).split(";")[0].split(".").pop().toUpperCase();
        const val = line.slice(i + 1);
        if (k === "FN") fn = val.trim();
        else if (k === "TEL" || k === "EMAIL") keys.push(val);
      }
      if (!fn) continue;
      for (const h of keys) {
        const k = normHandle(h);
        if (k && !(k in names)) names[k] = fn;
      }
    }
    return names;
  }

  /** Names from macOS's own Contacts database (AddressBook-v22.abcddb). */
  function contactsFromAddressBook(SQL, dbBytes, walBytes) {
    const db = openDatabase(SQL, dbBytes, walBytes);
    try {
      const who = new Map(rows(db,
        `select Z_PK, coalesce(nullif(trim(coalesce(ZFIRSTNAME,'')||' '||coalesce(ZLASTNAME,'')),''), ZORGANIZATION)
         from ZABCDRECORD`).filter((r) => r[1]));
      const names = {};
      const add = (h, n) => {
        const k = normHandle(h);
        if (k && n && !(k in names)) names[k] = n.trim();
      };
      for (const [owner, val] of rows(db, "select ZOWNER, ZFULLNUMBER from ZABCDPHONENUMBER")) add(val, who.get(owner));
      for (const [owner, val] of rows(db, "select ZOWNER, ZADDRESS from ZABCDEMAILADDRESS")) add(val, who.get(owner));
      return names;
    } finally {
      db.close();
    }
  }

  function fallbackLabel(h) {
    if (h.includes("@")) {
      const [user, dom] = h.split("@");
      return user.slice(0, 2) + "…@" + dom;
    }
    return "…" + h.replace(/\D/g, "").slice(-4);
  }
  const canon = (h, names) => (h === ME || !names ? h : names[h] ? "name:" + names[h] : h);
  const labelFor = (k, names) =>
    k === ME ? (names && names[ME]) || "You" : k.startsWith("name:") ? k.slice(5) : fallbackLabel(k);

  // ---------------------------------------------------------------- text
  const NSSTRING = [78, 83, 83, 116, 114, 105, 110, 103];
  function decodeAttributed(blob) {
    if (!blob || !blob.length) return null;
    let i = -1;
    outer: for (let j = 0; j <= blob.length - 8; j++) {
      for (let k = 0; k < 8; k++) if (blob[j + k] !== NSSTRING[k]) continue outer;
      i = j;
      break;
    }
    if (i < 0) return null;
    i += 8 + 5;
    if (i >= blob.length) return null;
    let n = blob[i++];
    if (n === 0x81) { n = blob[i] | (blob[i + 1] << 8); i += 2; }
    else if (n === 0x82) { n = blob[i] | (blob[i + 1] << 8) | (blob[i + 2] << 16); i += 3; }
    return new TextDecoder("utf-8").decode(blob.subarray(i, i + n));
  }
  const fullText = (m) => ((m.text || decodeAttributed(m.body) || "").replace(/\uFFFC/g, "")).trim();
  function displayText(m) {
    const t = fullText(m);
    if (!t) return m.att ? "📷 Photo / attachment" : m.balloon ? "🔗 Link / app message" : "(no text)";
    const cp = [...t];
    return cp.length <= 400 ? t : cp.slice(0, 400).join("") + "…";
  }

  // ---------------------------------------------------------------- chats
  const toTs = (date) => (date > 1e12 ? date / 1e9 + APPLE_EPOCH : date + APPLE_EPOCH);

  function listChats(db, names, year) {
    const lo = (new Date(year, 0, 1).getTime() / 1000 - APPLE_EPOCH) * 1e9;
    const hi = (new Date(year + 1, 0, 1).getTime() / 1000 - APPLE_EPOCH) * 1e9;
    const members = new Map();
    const raw = new Map();
    for (const [cid, h] of rows(db, "select j.chat_id, h.id from chat_handle_join j join handle h on h.ROWID=j.handle_id")) {
      const n = normHandle(h);
      if (!members.has(cid)) members.set(cid, new Set());
      members.get(cid).add(canon(n, names));
      if (!raw.has(cid)) raw.set(cid, new Set());
      raw.get(cid).add(n);
    }
    const counts = new Map(rows(db,
      `select j.chat_id, count(*) from chat_message_join j join message m on m.ROWID=j.message_id
       where m.date >= ? and m.date < ? and coalesce(m.associated_message_type,0)=0
       and coalesce(m.item_type,0)=0 group by j.chat_id`, [lo, hi]));
    const groups = new Map();
    for (const [cid, name0] of rows(db, "select ROWID, coalesce(display_name,'') from chat where style=43")) {
      const name = (name0 || "").trim();
      const mem = members.get(cid) || new Set();
      const key = name + "\u0000" + [...mem].sort().join("\u0001");
      if (!groups.has(key)) groups.set(key, { ids: [], name, members: mem, handles: new Set(), n: 0 });
      const g = groups.get(key);
      g.ids.push(cid);
      for (const h of raw.get(cid) || []) g.handles.add(h);
      g.n += counts.get(cid) || 0;
    }
    const chats = [...groups.values()].filter((g) => g.n > 0);
    for (const g of chats) {
      g.named = !!g.name;
      if (!g.name) {
        const labels = [...g.members].map((k) => labelFor(k, names).split(" ")[0]).sort();
        g.name = labels.slice(0, 3).join(", ") + (labels.length > 3 ? ` + ${labels.length - 3} more` : "");
      }
      g.members = [...g.members];
      g.handles = [...g.handles];
    }
    return chats.sort((a, b) => b.n - a.n);
  }

  /** Everyone who sent a message in the chat (or is a member), with raw ids for naming. */
  function participants(db, chat, year) {
    const q = chat.ids.map(() => "?").join(",");
    const lo = (new Date(year, 0, 1).getTime() / 1000 - APPLE_EPOCH) * 1e9;
    const hi = (new Date(year + 1, 0, 1).getTime() / 1000 - APPLE_EPOCH) * 1e9;
    const out = new Map();
    for (const [id, n] of rows(db,
      `select h.id, count(*) from chat_message_join j join message m on m.ROWID=j.message_id
       join handle h on h.ROWID=m.handle_id where j.chat_id in (${q}) and m.is_from_me=0
       and m.date >= ? and m.date < ? and coalesce(m.associated_message_type,0)=0 group by h.id`,
      [...chat.ids, lo, hi])) {
      const k = normHandle(id);
      if (!k) continue;
      const p = out.get(k) || { handle: k, raw: id, n: 0 };
      p.n += n;
      out.set(k, p);
    }
    for (const [id] of rows(db,
      `select h.id from chat_handle_join j join handle h on h.ROWID=j.handle_id where j.chat_id in (${q})`, chat.ids)) {
      const k = normHandle(id);
      if (k && !out.has(k)) out.set(k, { handle: k, raw: id, n: 0 });
    }
    return [...out.values()].sort((a, b) => b.n - a.n);
  }

  function loadChat(db, ids, names) {
    const q = ids.map(() => "?").join(",");
    const rs = rows(db,
      `select m.guid, m.date, m.is_from_me, h.id, m.text, m.attributedBody,
              m.associated_message_type, m.associated_message_guid,
              m.associated_message_emoji, m.cache_has_attachments,
              m.item_type, m.balloon_bundle_id, m.thread_originator_guid
       from chat_message_join j join message m on m.ROWID=j.message_id
       left join handle h on h.ROWID=m.handle_id
       where j.chat_id in (${q}) order by m.date`, ids);
    const msgs = [], reacts = [], replies = counter();
    for (const [guid, date, fromMe, hid, text, body, atype, aguid, aemoji, att, itemType, balloon, threadRoot] of rs) {
      let sender = fromMe ? ME : normHandle(hid);
      if (!sender || !date) continue;
      sender = canon(sender, names);
      const ts = toTs(date);
      if (atype && atype >= 2000 && atype <= 3999 && aguid) {
        reacts.push([ts, sender, aguid.replace(/^(p:\d+\/|bp:)/, ""), atype, aemoji]);
      } else if ((atype || 0) === 0 && (itemType || 0) === 0) {
        if (threadRoot) inc(replies, threadRoot);
        msgs.push({ guid, ts, sender, text, body, att, balloon });
      }
    }
    const byGuid = new Map(msgs.map((m) => [m.guid, m]));
    const state = new Map(); // "reactor\u0000guid" -> [reactor, guid, kind, emoji]
    for (const [, reactor, target, atype, emoji] of reacts) {
      const m = byGuid.get(target);
      if (!m || m.sender === reactor) continue;
      const key = reactor + "\u0000" + target;
      if (atype >= 3000) state.delete(key);
      else {
        const kind = atype - 2000;
        // Map.set on an existing key keeps its position, like a Python dict update
        state.set(key, [reactor, target, kind, kind === 6 ? emoji : null]);
      }
    }
    return { msgs, state, replies, byGuid };
  }

  // ---------------------------------------------------------------- stats
  function fmtSecs(s) {
    if (s == null) return null;
    if (s < 60) return `${pyRound(s)}s`;
    if (s < 3600) return s >= 600 ? `${pyRound(s / 60)} min` : `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
    return `${(s / 3600).toFixed(1)} hrs`;
  }

  function wrapped(db, chat, names, year, opts) {
    opts = opts || {};
    const quotes = opts.quotes !== false;
    const today = opts.today || new Date();
    const { msgs, state, replies, byGuid } = loadChat(db, chat.ids, names);
    const label = (p) => labelFor(p, names);
    const yr = msgs.filter((m) => local(m.ts).getFullYear() === year);
    const prev = msgs.filter((m) => local(m.ts).getFullYear() === year - 1);
    if (!yr.length) return null;
    const total = yr.length;
    const start = new Date(year, 0, 1);
    const yearEnd = new Date(year, 11, 31);
    const todayD = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const end = todayD < yearEnd ? todayD : yearEnd;
    const daysElapsed = Math.round((end - start) / 86400000) + 1;

    const count = counter(), prevCount = counter();
    for (const m of yr) inc(count, m.sender);
    for (const m of prev) inc(prevCount, m.sender);
    const order = mostCommon(count).map(([p]) => p);
    const prevRank = new Map(mostCommon(prevCount).map(([p], i) => [p, i + 1]));
    const minMsgs = Math.max(20, pyRound(total * 0.015));

    const daily = counter();
    for (const m of yr) inc(daily, dayKey(local(m.ts)));
    const [bigDayKey, bigN] = mostCommon(daily, 1)[0];
    let best = 0, cur = 0, bestEnd = null;
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      cur = daily.get(dayKey(d)) ? cur + 1 : 0;
      if (cur > best) { best = cur; bestEnd = new Date(d); }
    }
    const bestStart = bestEnd ? new Date(bestEnd.getFullYear(), bestEnd.getMonth(), bestEnd.getDate() - (best - 1)) : null;
    const months = new Array(end.getMonth() + 1).fill(0);
    const heat = Array.from({ length: 7 }, () => new Array(24).fill(0));
    for (const m of yr) {
      const t = local(m.ts);
      months[t.getMonth()]++;
      heat[weekday(t)][t.getHours()]++;
    }
    let pk = [0, 0];
    for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) if (heat[d][h] > heat[pk[0]][pk[1]]) pk = [d, h];

    const gap = GAP_HOURS * 3600;
    const starts = counter(), replyT = new Map();
    let conversations = 0, prevM = null;
    for (const m of msgs) {
      const inYear = local(m.ts).getFullYear() === year;
      if (prevM === null || m.ts - prevM.ts >= gap) {
        if (inYear) { inc(starts, m.sender); conversations++; }
      } else if (inYear && m.sender !== prevM.sender) {
        if (!replyT.has(m.sender)) replyT.set(m.sender, []);
        replyT.get(m.sender).push(m.ts - prevM.ts);
      }
      prevM = m;
    }

    const yrGuids = new Set(yr.map((m) => m.guid));
    const given = counter(), received = counter(), laughs = counter(), pair = counter();
    const perMsg = new Map();
    for (const [reactor, target, kind, emoji] of state.values()) {
      if (!yrGuids.has(target)) continue;
      const s = byGuid.get(target).sender;
      inc(given, reactor);
      inc(received, s);
      inc(pair, reactor + "\u0000" + s);
      if (kind === 3 || emoji === "😂") inc(laughs, s);
      if (!perMsg.has(target)) perMsg.set(target, []);
      perMsg.get(target).push([kind, emoji]);
    }

    const emoAll = counter(), emoP = new Map(), wordsP = new Map(), wordsAll = counter();
    for (const m of yr) {
      const t = fullText(m);
      if (!t || TAPBACK_TEXT.test(t)) continue;
      for (let e of t.match(EMOJI) || []) {
        e = e.replace(SKIN, "");
        inc(emoAll, e);
        if (!emoP.has(m.sender)) emoP.set(m.sender, counter());
        inc(emoP.get(m.sender), e);
      }
      const lower = t.toLowerCase().replace(URL_RE, " ").replace(/’/g, "'");
      for (const w of lower.match(WORD) || []) {
        if (STOP.has(w)) continue;
        if (!wordsP.has(m.sender)) wordsP.set(m.sender, counter());
        inc(wordsP.get(m.sender), w);
        inc(wordsAll, w);
      }
    }
    const nAll = sum([...wordsAll.values()]) || 1;
    const minWord = total > 2000 ? 8 : 4;
    function signature(p) {
      const wp = wordsP.get(p) || counter();
      const nP = sum([...wp.values()]);
      let bestW = null, bestS = 0;
      for (const [w, c] of wp) {
        if (c < minWord) continue;
        const ratio = (c / nP) / ((wordsAll.get(w) - c + 1) / Math.max(1, nAll - nP));
        const score = ratio > 1 ? Math.log(ratio) * Math.sqrt(c) : 0;
        if (score > bestS && c / wordsAll.get(w) >= 0.5) { bestW = w; bestS = score; }
      }
      return [bestW, bestW ? wp.get(bestW) : 0];
    }

    const hoursBy = new Map();
    for (const m of yr) {
      if (!hoursBy.has(m.sender)) hoursBy.set(m.sender, []);
      hoursBy.get(m.sender).push(local(m.ts).getHours());
    }
    const people = order.map((p, i) => {
      const n = count.get(p);
      const rt = replyT.get(p) || [];
      const fe = mostCommon(emoP.get(p) || counter(), 1);
      const [sw, swn] = signature(p);
      const hours = hoursBy.get(p) || [];
      const reply = rt.length >= 15 ? sum(rt) / rt.length : null;
      return {
        label: label(p), me: p === ME && label(p) === "You", msgs: n, share: n / total, rank: i + 1,
        prev_rank: prevRank.get(p) || null, starts: starts.get(p) || 0, reply, reply_txt: fmtSecs(reply),
        night: hours.filter((h) => h < 5).length / n, early: hours.filter((h) => h >= 5 && h < 9).length / n,
        given: given.get(p) || 0, received: received.get(p) || 0, rpm: (received.get(p) || 0) / n,
        lpm: ((laughs.get(p) || 0) / n) * 100, gpm: (given.get(p) || 0) / n,
        emoji: fe.length && fe[0][1] >= 3 ? fe[0][0] : null, emoji_n: fe.length ? fe[0][1] : 0,
        word: sw, word_n: swn, qualifies: n >= minMsgs,
      };
    });
    const q = people.filter((p) => p.qualifies);
    const qr = q.filter((p) => p.reply != null);
    const win = (pool, key, rev = true) => {
      const ok = pool.filter((p) => key(p) != null);
      if (!ok.length) return null;
      return ok.slice().sort((a, b) => (rev ? key(b) - key(a) : key(a) - key(b)))[0];
    };

    let fan = null;
    if (pair.size) {
      const [k, n] = mostCommon(pair, 1)[0];
      const [frm, to] = k.split("\u0000");
      fan = { frm: label(frm), to: label(to), n, share: n / Math.max(1, given.get(frm) || 0) };
    }

    const awards = [];
    const award = (emoji, title, p, stat) => { if (p) awards.push({ emoji, title, who: p.label, stat }); };
    const pct0 = (x) => `${pyRound(x * 100)}%`;
    let w = people[0];
    award("🗣️", "Yapper of the Year", w, `${comma(w.msgs)} messages`);
    w = win(q, (p) => p.starts);
    award("🚪", "The Opener", w, w && `started ${w.starts} of ${conversations} convos`);
    w = win(qr, (p) => p.reply, false);
    award("⚡", "Fastest Thumbs", w, w && `${w.reply_txt} avg reply`);
    w = win(qr, (p) => p.reply);
    award("🐢", "Leaves You on Read", w, w && `${w.reply_txt} avg reply`);
    w = win(q.filter((p) => p.night >= 0.05), (p) => p.night);
    award("🦉", "Night Owl", w, w && `${pct0(w.night)} of texts after midnight`);
    w = win(q.filter((p) => p.early >= 0.05), (p) => p.early);
    award("🌅", "Early Bird", w, w && `${pct0(w.early)} of texts before 9am`);
    w = win(q, (p) => p.rpm);
    award("⭐", "Crowd Favorite", w, w && `${w.rpm.toFixed(2)} tapbacks per message`);
    w = win(q, (p) => p.lpm);
    award("😂", "Class Clown", w, w && `${w.lpm.toFixed(1)} 😂 per 100 messages`);
    w = win(people, (p) => p.given || null);
    award("🙌", "Hype Person", w, w && `${comma(w.given)} tapbacks given`);
    w = win(people.filter((p) => p.given >= 20 && p.gpm >= 1), (p) => p.gpm);
    award("👀", "Professional Lurker", w, w && `${w.gpm.toFixed(1)} tapbacks per message sent`);
    w = win(q, (p) => p.rpm, false);
    award("🏜️", "Driest Texter", w, w && `${w.rpm.toFixed(2)} tapbacks per message`);
    if (fan) awards.push({ emoji: "💘", title: "Biggest Fan", who: fan.frm, stat: `${fan.n} tapbacks on ${fan.to}'s texts` });

    const ranked = [...perMsg.entries()].sort((a, b) =>
      (b[1].length - a[1].length) ||
      ((replies.get(b[0]) || 0) - (replies.get(a[0]) || 0)) ||
      (b[1].filter(([k]) => k === 3).length - a[1].filter(([k]) => k === 3).length) ||
      (byGuid.get(b[0]).ts - byGuid.get(a[0]).ts));
    const bestN = ranked.length ? ranked[0][1].length : 0;
    const tied = ranked.filter(([, rs]) => rs.length === bestN).length;
    const top = ranked.slice(0, 3).map(([guid, rs]) => {
      const m = byGuid.get(guid);
      const chips = counter();
      for (const [k, e] of rs) inc(chips, e || KIND_EMOJI[k]);
      return {
        who: label(m.sender), n: rs.length, replies: replies.get(guid) || 0, date: fmtMD(local(m.ts)),
        text: quotes ? displayText(m) : null, chips: mostCommon(chips),
      };
    });

    return {
      chat: chat.name, year, total, prev_total: prev.length,
      per_day: total / daysElapsed, days_elapsed: daysElapsed,
      through: fmtMD(end), partial: end < yearEnd,
      big_day: { date: fmtLong(keyToDate(bigDayKey)), n: bigN },
      active_days: daily.size, streak: best,
      streak_range: bestEnd ? `${fmtMD(bestStart)} – ${fmtMD(bestEnd)}` : "",
      months, heat, peak: { dow: pk[0], hour: pk[1] }, dow_tot: heat.map(sum),
      conversations, reactions: sum([...given.values()]),
      people, awards, fan,
      top_emoji: mostCommon(emoAll, 8), top, tied, gap_hours: GAP_HOURS,
    };
  }

  // ---------------------------------------------------------------- share links
  // The whole deck lives after the "#" of the link, which browsers never send to
  // a server: JSON → deflate-raw → base64url, prefixed with a format version.
  const SHARE_PREFIX = "v1.";
  const MAX_LINK = 200000, MAX_JSON = 2000000;
  function b64url(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function unb64url(str) {
    const b = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4));
    const out = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
    return out;
  }
  async function pipe(bytes, transform, limit) {
    const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
    const parts = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (limit && n > limit) { reader.cancel(); throw new Error("BAD_LINK"); }
      parts.push(value);
    }
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
  async function encodeShare(data) {
    const json = new TextEncoder().encode(JSON.stringify(data));
    return SHARE_PREFIX + b64url(await pipe(json, new CompressionStream("deflate-raw")));
  }
  async function decodeShare(token) {
    if (typeof token !== "string" || !token.startsWith(SHARE_PREFIX) || token.length > MAX_LINK) throw new Error("BAD_LINK");
    let json;
    try {
      const bytes = await pipe(unb64url(token.slice(SHARE_PREFIX.length)), new DecompressionStream("deflate-raw"), MAX_JSON);
      json = JSON.parse(new TextDecoder().decode(bytes));
    } catch (e) {
      throw new Error("BAD_LINK");
    }
    return sanitizeDeck(json);
  }

  /** Rebuild deck data from untrusted input (a shared link) with every field type-checked. */
  function sanitizeDeck(d) {
    if (!d || typeof d !== "object") throw new Error("BAD_LINK");
    const num = (v, lo = -1e15, hi = 1e15) => {
      const x = typeof v === "number" ? v : Number(v);
      return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : 0;
    };
    const int = (v, lo, hi) => Math.round(num(v, lo, hi));
    const str = (v, max = 600) => (v == null ? "" : String(v).slice(0, max));
    const optStr = (v, max) => (v == null ? null : str(v, max));
    const optNum = (v) => (v == null ? null : num(v));
    const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
    const pairs = (v, max) => arr(v, max).map((p) => [str(Array.isArray(p) ? p[0] : "", 40), num(Array.isArray(p) ? p[1] : 0, 0)]);
    const months = arr(d.months, 12).map((v) => num(v, 0));
    return {
      chat: str(d.chat, 120), year: int(d.year, 1990, 2200), total: num(d.total, 0), prev_total: num(d.prev_total, 0),
      per_day: num(d.per_day, 0), days_elapsed: num(d.days_elapsed, 1, 366), through: str(d.through, 20),
      partial: !!d.partial,
      big_day: { date: str(d.big_day && d.big_day.date, 40), n: num(d.big_day && d.big_day.n, 0) },
      active_days: num(d.active_days, 0, 366), streak: num(d.streak, 0, 366), streak_range: str(d.streak_range, 40),
      months: months.length ? months : [0],
      heat: Array.from({ length: 7 }, (_, i) => Array.from({ length: 24 }, (_, h) =>
        num(Array.isArray(d.heat) && Array.isArray(d.heat[i]) ? d.heat[i][h] : 0, 0))),
      peak: { dow: int(d.peak && d.peak.dow, 0, 6), hour: int(d.peak && d.peak.hour, 0, 23) },
      dow_tot: Array.from({ length: 7 }, (_, i) => num(Array.isArray(d.dow_tot) ? d.dow_tot[i] : 0, 0)),
      conversations: num(d.conversations, 0), reactions: num(d.reactions, 0),
      people: arr(d.people, 300).map((p) => ({
        label: str(p && p.label, 80), me: !!(p && p.me), msgs: num(p && p.msgs, 0), share: num(p && p.share, 0, 1),
        rank: int(p && p.rank, 1, 10000), prev_rank: p && p.prev_rank != null ? int(p.prev_rank, 1, 10000) : null,
        starts: num(p && p.starts, 0), reply: optNum(p && p.reply), reply_txt: optStr(p && p.reply_txt, 20),
        night: num(p && p.night, 0, 1), early: num(p && p.early, 0, 1), given: num(p && p.given, 0),
        received: num(p && p.received, 0), rpm: num(p && p.rpm, 0), lpm: num(p && p.lpm, 0), gpm: num(p && p.gpm, 0),
        emoji: optStr(p && p.emoji, 40), emoji_n: num(p && p.emoji_n, 0), word: optStr(p && p.word, 40),
        word_n: num(p && p.word_n, 0), qualifies: !!(p && p.qualifies),
      })).filter((p) => p.label),
      awards: arr(d.awards, 20).map((a) => ({ emoji: str(a && a.emoji, 20), title: str(a && a.title, 60), who: str(a && a.who, 80), stat: str(a && a.stat, 120) })),
      fan: d.fan && typeof d.fan === "object"
        ? { frm: str(d.fan.frm, 80), to: str(d.fan.to, 80), n: num(d.fan.n, 0), share: num(d.fan.share, 0, 1) } : null,
      top_emoji: pairs(d.top_emoji, 8),
      top: arr(d.top, 3).map((t) => ({
        who: str(t && t.who, 80), n: num(t && t.n, 0), replies: num(t && t.replies, 0), date: str(t && t.date, 20),
        text: optStr(t && t.text, 600), chips: pairs(t && t.chips, 12),
      })),
      tied: num(d.tied, 0), gap_hours: num(d.gap_hours, 1, 48),
    };
  }

  function render(data, template) {
    const payload = JSON.stringify(data).replace(/<\//g, "<\\/");
    return template.replace("/*__DATA__*/{}", () => payload)
      .replace("__OGTITLE__", () => `${data.chat} · ${data.year} Wrapped`.replace(/"/g, "&quot;"));
  }

  const api = { ME, openDatabase, applyWal, normHandle, parseVcf, contactsFromAddressBook, labelFor, decodeAttributed,
                listChats, participants, wrapped, render, encodeShare, decodeShare, sanitizeDeck };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.GCW = api;
})(typeof self !== "undefined" ? self : this);
