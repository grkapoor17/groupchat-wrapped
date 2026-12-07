/* Runs in a Web Worker so reading a large chat.db doesn't freeze the page.
 * Everything stays in this browser tab: no network requests. */
importScripts("../vendor/sql-wasm.js", "core.js");

let db = null;
const ready = initSqlJs({ locateFile: (f) => "../vendor/" + f });
const APPLE_EPOCH = 978307200;

function reply(id, type, payload) {
  postMessage(Object.assign({ id, type }, payload));
}

async function readBytes(file) {
  try {
    return new Uint8Array(await file.arrayBuffer());
  } catch (e) {
    throw new Error("UNREADABLE");
  }
}

self.onmessage = async ({ data: msg }) => {
  const { id } = msg;
  try {
    if (msg.type === "open") {
      const SQL = await ready;
      const bytes = await readBytes(msg.db);
      const magic = new TextDecoder().decode(bytes.subarray(0, 15));
      if (magic !== "SQLite format 3") throw new Error("NOT_SQLITE");
      const wal = msg.wal ? await readBytes(msg.wal) : null;
      if (db) db.close();
      db = GCW.openDatabase(SQL, bytes, wal);
      let ok = false;
      try {
        ok = db.exec("select count(*) from chat_message_join").length > 0;
      } catch (e) { /* not a Messages database */ }
      if (!ok) throw new Error("NOT_MESSAGES");
      const r = db.exec(`select min(m.date), max(m.date) from message m
                         join chat_message_join j on j.message_id=m.ROWID
                         join chat c on c.ROWID=j.chat_id where c.style=43 and m.date > 0`);
      const [lo, hi] = r.length ? r[0].values[0] : [null, null];
      const toYear = (d) => new Date((d > 1e12 ? d / 1e9 + APPLE_EPOCH : d + APPLE_EPOCH) * 1000).getFullYear();
      reply(id, "opened", { first: lo ? toYear(lo) : null, last: hi ? toYear(hi) : null });
    } else if (msg.type === "contacts") {
      // One AddressBook database per account (iCloud, Google, On My Mac…); first name wins.
      const SQL = await ready;
      const names = {};
      for (const src of msg.sources) {
        const bytes = await readBytes(src.db);
        const wal = src.wal ? await readBytes(src.wal) : null;
        try {
          for (const [k, v] of Object.entries(GCW.contactsFromAddressBook(SQL, bytes, wal))) if (!(k in names)) names[k] = v;
        } catch (e) { /* skip a database we can't parse */ }
      }
      reply(id, "contacts", { names });
    } else if (msg.type === "chats") {
      const chats = GCW.listChats(db, msg.names, msg.year)
        .map((c) => ({ ids: c.ids, name: c.name, named: c.named, n: c.n, size: c.handles.length + 1 }));
      reply(id, "chats", { chats });
    } else if (msg.type === "people") {
      reply(id, "people", { people: GCW.participants(db, msg.chat, msg.year) });
    } else if (msg.type === "build") {
      const data = GCW.wrapped(db, msg.chat, msg.names, msg.year, { quotes: msg.quotes });
      reply(id, "built", { data });
    }
  } catch (e) {
    reply(id, "error", { code: e.message, detail: String(e && e.stack || e) });
  }
};
