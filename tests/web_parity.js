#!/usr/bin/env node
/* Checks the website's JavaScript engine (docs/app/core.js) produces the same
 * deck data as the Python tool on the same chat.db.
 *
 *   node tests/web_parity.js                       # fake demo database
 *   node tests/web_parity.js DB_DIR "Chat" [names.json] [contacts.vcf]
 *
 * Prints only which fields match, never message content. */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const core = require(path.join(ROOT, "docs/app/core.js"));
const initSqlJs = require(path.join(ROOT, "docs/vendor/sql-wasm.js"));

function findFile(dir, real) {
  for (const c of [real, real + " copy", real.replace("chat.db", "chat copy.db")]) {
    const p = path.join(dir, c);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function round(x) {
  if (Array.isArray(x)) return x.map(round);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, round(v)]));
  return typeof x === "number" ? Math.round(x * 1e6) / 1e6 : x;
}

function diff(a, b, p = "", out = []) {
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) diff(a[k], b[k], p ? `${p}.${k}` : k, out);
  } else out.push(p);
  return out;
}

(async () => {
  let [dbDir, chatName, namesFile, vcf] = process.argv.slice(2);
  if (!dbDir) {
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "gcw-parity-"));
    execFileSync("python3", [path.join(ROOT, "tests/make_demo_db.py"), dbDir]);  // also builds AddressBook/
    chatName = "Beach House Crew";
    namesFile = path.join(dbDir, "names.json");
  }
  const year = new Date().getFullYear();

  // Python side
  const py = `
import json, sys, types, io, contextlib
sys.path.insert(0, ${JSON.stringify(ROOT)})
import groupchat_wrapped as g
args = types.SimpleNamespace(contacts="none", vcf=${JSON.stringify(vcf ? [vcf] : [])}, names=${JSON.stringify(namesFile || null)}, me=None)
with contextlib.redirect_stdout(io.StringIO()):
    con, tmp = g.open_db(${JSON.stringify(dbDir)})
    names = g.load_names(args)
chat = [c for c in g.list_chats(con, names, ${year}) if c["name"] == ${JSON.stringify(chatName)}][0]
d = g.wrapped(con, chat, names, ${year})
print(json.dumps({"data": d, "link": g.share_link(d)}, ensure_ascii=False))
`;
  const pyOut = JSON.parse(execFileSync("python3", ["-c", py], { maxBuffer: 1 << 26 }).toString());
  const pyData = pyOut.data;

  // JavaScript side
  const SQL = await initSqlJs({ locateFile: (f) => path.join(ROOT, "docs/vendor", f) });
  const dbBuf = fs.readFileSync(findFile(dbDir, "chat.db"));
  const walPath = findFile(dbDir, "chat.db-wal");
  const db = core.openDatabase(SQL, new Uint8Array(dbBuf), walPath ? new Uint8Array(fs.readFileSync(walPath)) : null);
  let names = {};
  if (vcf) names = core.parseVcf(fs.readFileSync(vcf, "utf8"));
  if (namesFile) {
    const cfg = JSON.parse(fs.readFileSync(namesFile, "utf8"));
    const handles = cfg.handles || cfg;
    for (const [h, n] of Object.entries(handles)) if (!["me", "rename"].includes(h)) names[core.normHandle(h)] = n;
    const ren = cfg.rename || {};
    for (const k of Object.keys(names)) if (ren[names[k]]) names[k] = ren[names[k]];
    if (cfg.me) names[core.ME] = cfg.me;
  }
  const chat = core.listChats(db, names, year).find((c) => c.name === chatName);
  const jsData = core.wrapped(db, chat, names, year);

  if (process.argv.length <= 2) {
    // Contacts database reader: Python vs JavaScript on the fake AddressBook folder.
    const ab = path.join(dbDir, "AddressBook");
    const pyNames = JSON.parse(execFileSync("python3", ["-c", `
import json, sys
sys.path.insert(0, ${JSON.stringify(ROOT)})
import groupchat_wrapped as g
g.ADDRESSBOOK = ${JSON.stringify(ab)}
print(json.dumps(g.contacts_from_addressbook()))`]).toString());
    const jsNames = {};
    const srcs = fs.readdirSync(path.join(ab, "Sources")).map((d) => path.join(ab, "Sources", d)).concat([ab]);
    for (const dir of srcs) {
      const f = path.join(dir, "AddressBook-v22.abcddb");
      if (!fs.existsSync(f)) continue;
      for (const [k, v] of Object.entries(core.contactsFromAddressBook(SQL, new Uint8Array(fs.readFileSync(f)), null)))
        if (!(k in jsNames)) jsNames[k] = v;
    }
    const same = JSON.stringify(pyNames) === JSON.stringify(jsNames);
    console.log(`contacts py=${Object.keys(pyNames).length} js=${Object.keys(jsNames).length} → ${same ? "MATCH" : "MISMATCH"}`);
    if (!same || jsNames["5550100001"] !== "Alex Rivera") process.exit(1);
  }

  // Share links made by the CLI must open in the website's viewer unchanged.
  const fromLink = await core.decodeShare(pyOut.link.split("#")[1]);
  const linkDiff = diff(round(core.sanitizeDeck(pyData)), round(fromLink));
  console.log(`share link: ${pyOut.link.length} chars → ${linkDiff.length ? "MISMATCH " + linkDiff.slice(0, 5) : "decodes to the same deck"}`);
  if (linkDiff.length) process.exit(1);
  const jsLink = await core.encodeShare(jsData);
  if (diff(round(core.sanitizeDeck(jsData)), round(await core.decodeShare(jsLink))).length) { console.log("JS link round trip MISMATCH"); process.exit(1); }

  const d = diff(round(pyData), round(jsData));
  console.log(`messages py=${pyData.total} js=${jsData.total} · tapbacks py=${pyData.reactions} js=${jsData.reactions}`);
  if (d.length) {
    console.log(`MISMATCH in ${d.length} field(s): ${d.slice(0, 15).join(", ")}`);
    process.exit(1);
  }
  console.log("MATCH: every field of the deck data is identical");
})().catch((e) => { console.error(e); process.exit(1); });
