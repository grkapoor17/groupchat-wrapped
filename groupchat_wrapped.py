#!/usr/bin/env python3
"""groupchat-wrapped: a year-in-review story deck for your iMessage group chats.

Runs 100% on your Mac. It reads a *copy* of the Messages database, works out
who talked most, who starts conversations, who's the driest texter, the
message of the year and more, then writes one self-contained HTML page you
can open, screenshot or share. Nothing is uploaded anywhere.

    python3 groupchat_wrapped.py            # pick a chat from a list
    python3 groupchat_wrapped.py --help     # all options

https://github.com/grkapoor17/groupchat-wrapped  ·  MIT licence
"""
import argparse
import base64
import datetime as dt
import glob
import json
import math
import os
import re
import shutil
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import textwrap
import zlib
from collections import Counter, defaultdict

__version__ = "0.1.2"

APPLE_EPOCH = 978307200                      # 2001-01-01 in unix seconds
ME = "__me__"
GAP_HOURS = 4                                # silence that ends a conversation
SITE = "https://grkapoor17.github.io/groupchat-wrapped/"
MESSAGES_DIR = os.path.expanduser("~/Library/Messages")
WORK_DIR = os.path.expanduser("~/Desktop/groupchat-wrapped")
ADDRESSBOOK = os.path.expanduser("~/Library/Application Support/AddressBook")
DB_FILES = ("chat.db", "chat.db-wal", "chat.db-shm")
KIND_EMOJI = ["❤️", "👍", "👎", "😂", "‼️", "❓", "🙂"]
TAPBACK_TEXT = re.compile(r"^(Loved|Liked|Disliked|Laughed at|Emphasized|Questioned|Reacted .{1,8} to) [“\"]")
URL = re.compile(r"https?://\S+|www\.\S+")
WORD = re.compile(r"[a-z][a-z']{2,}")
EMOJI = re.compile(
    "(?:[\U0001F1E6-\U0001F1FF]{2})"
    "|(?:[\U0001F300-\U0001FAFF\u2600-\u27BF\u2B50\u2B55\u231A-\u23FF]\uFE0F?[\U0001F3FB-\U0001F3FF]?"
    "(?:\u200D[\U0001F300-\U0001FAFF\u2600-\u27BF\u2640\u2642\u2764]\uFE0F?[\U0001F3FB-\U0001F3FF]?)*)")
STOP = set("""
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
""".split())


def say(msg=""):
    print(msg, flush=True)


# ------------------------------------------------------------------ database
def _copy_db(src_dir, dst_dir):
    """Copy chat.db (+ WAL/SHM) from src_dir, accepting Finder's "copy" names."""
    got_db = False
    for real in DB_FILES:
        stem_copy = real.replace("chat.db", "chat copy.db")
        for cand in (real, real + " copy", stem_copy):
            p = os.path.join(src_dir, cand)
            if os.path.isfile(p):
                shutil.copy(p, os.path.join(dst_dir, real))
                got_db = got_db or real == "chat.db"
                break
    return got_db


def _guide_copy():
    os.makedirs(WORK_DIR, exist_ok=True)
    say(textwrap.dedent(f"""
    macOS protects your Messages database, so this tool can't read it directly
    (that's a good thing). Give it a copy instead. Pick one:

      A) Copy the files with Finder (gives nothing new any permissions)
         1. Quit Messages so the copy includes your newest texts.
         2. In the Finder window that just opened (Library ▸ Messages), select
            chat.db, chat.db-shm and chat.db-wal and copy them (⌘C).
         3. Paste them (⌘V) into the "groupchat-wrapped" folder that also
            opened, on your Desktop.
         If no window opened: Finder ▸ Go ▸ Go to Folder… ▸ ~/Library/Messages

      B) Give your terminal app Full Disk Access (System Settings ▸ Privacy &
         Security ▸ Full Disk Access), restart the terminal, and run this again.
    """))
    if sys.platform == "darwin":
        subprocess.run(["open", MESSAGES_DIR], stderr=subprocess.DEVNULL)
        subprocess.run(["open", WORK_DIR], stderr=subprocess.DEVNULL)
    if not sys.stdin.isatty():
        sys.exit("Run this again once the files are copied.")
    input("Press Enter once the files are in the groupchat-wrapped folder… ")


def open_db(db_dir=None):
    """Return (connection, tempdir). Never touches the live database."""
    tmp = tempfile.mkdtemp(prefix="groupchat_wrapped_")
    sources = [db_dir] if db_dir else [MESSAGES_DIR, WORK_DIR]
    for src in sources:
        try:
            if _copy_db(src, tmp):
                say(f"Using a copy of the Messages database from {src}")
                return sqlite3.connect(os.path.join(tmp, "chat.db")), tmp
        except (PermissionError, OSError):
            continue
    if db_dir:
        sys.exit(f"Couldn't find chat.db in {db_dir}")
    _guide_copy()
    if _copy_db(WORK_DIR, tmp):
        return sqlite3.connect(os.path.join(tmp, "chat.db")), tmp
    sys.exit(f"Still no chat.db in {WORK_DIR}. Copy it there and run again.")


# ------------------------------------------------------------------ names
def norm_handle(h):
    if not h:
        return None
    if "@" in h:
        return h.strip().lower()
    d = re.sub(r"\D", "", h)
    return d[-10:] if len(d) >= 10 else d or None


def _add(names, handle, name):
    k = norm_handle(handle)
    if k and name and k not in names:
        names[k] = name.strip()


def contacts_from_addressbook():
    """Works only if the terminal has Full Disk Access."""
    names = {}
    dbs = glob.glob(os.path.join(ADDRESSBOOK, "Sources", "*", "AddressBook-v22.abcddb"))
    dbs.append(os.path.join(ADDRESSBOOK, "AddressBook-v22.abcddb"))
    for db in dbs:
        try:
            con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
            who = {pk: n for pk, n in con.execute(
                "select Z_PK, coalesce(nullif(trim(coalesce(ZFIRSTNAME,'')||' '||coalesce(ZLASTNAME,'')),''),"
                " ZORGANIZATION) from ZABCDRECORD") if n}
            for owner, val in con.execute("select ZOWNER, ZFULLNUMBER from ZABCDPHONENUMBER"):
                _add(names, val, who.get(owner))
            for owner, val in con.execute("select ZOWNER, ZADDRESS from ZABCDEMAILADDRESS"):
                _add(names, val, who.get(owner))
            con.close()
        except (sqlite3.Error, OSError):
            continue
    return names


JXA = r"""
const C = Application("Contacts");
const was = C.running();
const p = C.people;
const out = JSON.stringify({n: p.name(), ph: p.phones.value(), em: p.emails.value()});
if (!was) C.quit();
out;
"""


TERMINALS = {  # $TERM_PROGRAM → (name shown in System Settings, bundle id)
    "Apple_Terminal": ("Terminal", "com.apple.Terminal"),
    "iTerm.app": ("iTerm", "com.googlecode.iterm2"),
    "WarpTerminal": ("Warp", "dev.warp.Warp-Stable"),
    "ghostty": ("Ghostty", "com.mitchellh.ghostty"),
    "vscode": ("your editor (VS Code / Cursor)", None),
}


def contacts_from_app():
    """Asks the Contacts app (macOS shows a one-time permission prompt)."""
    try:
        r = subprocess.run(["osascript", "-l", "JavaScript", "-e", JXA],
                           capture_output=True, text=True, timeout=240)
    except subprocess.TimeoutExpired:
        say("  Contacts didn't answer within 4 minutes, so skipping names.")
        return {}
    except OSError:
        return {}
    d = None
    if r.returncode == 0:
        try:
            d = json.loads(r.stdout)
        except ValueError:
            pass
    if d is None:
        err = (r.stderr or "").strip()
        if "-1743" in err or "Not authorized" in err or "not allowed" in err.lower():
            app, bundle = TERMINALS.get(os.environ.get("TERM_PROGRAM", ""), ("your terminal app", None))
            reset = (f"tccutil reset AppleEvents {bundle}" if bundle
                     else "tccutil reset AppleEvents <your terminal's bundle id>")
            say(f"  macOS blocked {app} from asking Contacts for names. To allow it:\n"
                f"    System Settings ▸ Privacy & Security ▸ Automation ▸ {app} ▸ turn on Contacts\n"
                f"  then run this again. If {app} isn't listed there, run\n"
                f"    {reset}\n"
                f"  and run this again to get the permission prompt back.")
        else:
            say(f"  Couldn't read Contacts: {err[-300:] or 'no details from macOS'}")
        return {}
    names = {}
    if d:
        for name, phones, emails in zip(d["n"], d["ph"], d["em"]):
            for h in (phones or []) + (emails or []):
                _add(names, h, name)
    return names


def contacts_from_vcf(path):
    names = {}
    with open(path, encoding="utf-8", errors="replace") as f:
        raw = f.read().replace("\r\n ", "").replace("\n ", "")
    for card in raw.split("BEGIN:VCARD")[1:]:
        fn, keys = None, []
        for line in card.splitlines():
            key, _, val = line.partition(":")
            k = key.split(";")[0].split(".")[-1].upper()
            if k == "FN":
                fn = val.strip()
            elif k in ("TEL", "EMAIL"):
                keys.append(val)
        for h in keys:
            _add(names, h, fn)
    return names


def load_names(args):
    names = {}
    if args.contacts == "auto":
        names = contacts_from_addressbook()
        if not names and sys.platform == "darwin":
            say("Looking up names in Contacts (macOS may ask to allow access)…")
            names = contacts_from_app()
    for v in args.vcf or []:
        names.update({k: n for k, n in contacts_from_vcf(v).items() if k not in names})
    if args.names:
        with open(args.names) as f:
            cfg = json.load(f)
        handles = cfg.get("handles", {k: v for k, v in cfg.items() if k not in ("me", "rename", "handles")})
        for h, n in handles.items():
            names[norm_handle(h)] = n
        ren = cfg.get("rename", {})
        names = {k: ren.get(v, v) for k, v in names.items()}
        if cfg.get("me"):
            names[ME] = cfg["me"]
    if args.me:
        names[ME] = args.me
    if [k for k in names if k != ME]:
        say(f"Matched names for {len([k for k in names if k != ME]):,} phone numbers / emails")
    else:
        say("No contact names found, so people will show as the last digits of their number.\n"
            "  Workaround: in Contacts, select all (⌘A) ▸ File ▸ Export ▸ Export vCard…, then run\n"
            "  again with  --vcf ~/Desktop/Contacts.vcf")
    return names


def fallback_label(h):
    if "@" in h:
        user, _, dom = h.partition("@")
        return user[:2] + "…@" + dom
    return "…" + re.sub(r"\D", "", h)[-4:]


def canon(h, names):
    """Person key. Handles mapped to the same name merge into one person."""
    if h == ME or not names:
        return h
    n = names.get(h)
    return "name:" + n if n else h


def label_for(k, names):
    if k == ME:
        return names.get(ME, "You")
    return k[5:] if k.startswith("name:") else fallback_label(k)


# ------------------------------------------------------------------ text
def decode_attributed(blob):
    """Plain text from an NSAttributedString typedstream (newer macOS)."""
    if not blob:
        return None
    i = blob.find(b"NSString")
    if i < 0:
        return None
    i += len(b"NSString") + 5
    if i >= len(blob):
        return None
    n = blob[i]
    i += 1
    if n == 0x81:
        n = int.from_bytes(blob[i:i + 2], "little")
        i += 2
    elif n == 0x82:
        n = int.from_bytes(blob[i:i + 3], "little")
        i += 3
    return blob[i:i + n].decode("utf-8", "replace")


def full_text(m):
    t = m["text"] or decode_attributed(m["body"]) or ""
    return t.replace("\ufffc", "").strip()


def display_text(m):
    t = full_text(m)
    if not t:
        return "📷 Photo / attachment" if m["att"] else "🔗 Link / app message" if m["balloon"] else "(no text)"
    return t if len(t) <= 400 else t[:400] + "…"


# ------------------------------------------------------------------ chats
def to_ts(date):
    return date / 1e9 + APPLE_EPOCH if date > 1e12 else date + APPLE_EPOCH


def list_chats(con, names, year):
    """Group chats with message counts for `year`, merging split threads."""
    lo = (dt.datetime(year, 1, 1).timestamp() - APPLE_EPOCH) * 1e9
    hi = (dt.datetime(year + 1, 1, 1).timestamp() - APPLE_EPOCH) * 1e9
    members = defaultdict(set)
    for cid, h in con.execute("select j.chat_id, h.id from chat_handle_join j join handle h on h.ROWID=j.handle_id"):
        members[cid].add(canon(norm_handle(h), names))
    counts = dict(con.execute(
        """select j.chat_id, count(*) from chat_message_join j join message m on m.ROWID=j.message_id
           where m.date >= ? and m.date < ? and coalesce(m.associated_message_type,0)=0
             and coalesce(m.item_type,0)=0
           group by j.chat_id""", (lo, hi)).fetchall())
    groups = {}
    for cid, name in con.execute("select ROWID, coalesce(display_name,'') from chat where style=43"):
        key = (name.strip(), frozenset(members[cid]))
        g = groups.setdefault(key, dict(ids=[], name=name.strip(), members=members[cid], n=0))
        g["ids"].append(cid)
        g["n"] += counts.get(cid, 0)
    chats = [g for g in groups.values() if g["n"] > 0]
    for g in chats:
        if not g["name"]:
            labels = sorted(label_for(k, names).split(" ")[0] for k in g["members"])
            g["name"] = ", ".join(labels[:3]) + (f" + {len(labels) - 3} more" if len(labels) > 3 else "")
    return sorted(chats, key=lambda g: -g["n"])


def load_chat(con, chat_ids, names):
    q = ",".join("?" * len(chat_ids))
    rows = con.execute(
        f"""select m.guid, m.date, m.is_from_me, h.id, m.text, m.attributedBody,
                   m.associated_message_type, m.associated_message_guid,
                   m.associated_message_emoji, m.cache_has_attachments,
                   m.item_type, m.balloon_bundle_id, m.thread_originator_guid
            from chat_message_join j join message m on m.ROWID=j.message_id
            left join handle h on h.ROWID=m.handle_id
            where j.chat_id in ({q}) order by m.date""", chat_ids).fetchall()
    msgs, reacts, replies = [], [], Counter()
    for (guid, date, from_me, hid, text, body, atype, aguid, aemoji,
         has_att, item_type, balloon, thread_root) in rows:
        sender = ME if from_me else norm_handle(hid)
        if not sender or not date:
            continue
        sender = canon(sender, names)
        ts = to_ts(date)
        if atype and 2000 <= atype <= 3999 and aguid:
            reacts.append((ts, sender, re.sub(r"^(p:\d+/|bp:)", "", aguid), atype, aemoji))
        elif (atype or 0) == 0 and (item_type or 0) == 0:
            if thread_root:
                replies[thread_root] += 1
            msgs.append(dict(guid=guid, ts=ts, sender=sender, text=text, body=body,
                             att=has_att, balloon=balloon))
    by_guid = {m["guid"]: m for m in msgs}
    # Net tapbacks: the last event per (reactor, message) wins; 3xxx = removed.
    state = {}
    for ts, reactor, target, atype, emoji in reacts:
        m = by_guid.get(target)
        if not m or m["sender"] == reactor:
            continue
        if atype >= 3000:
            state.pop((reactor, target), None)
        else:
            kind = atype - 2000
            state[(reactor, target)] = (kind, emoji if kind == 6 else None)
    return msgs, state, replies, by_guid


# ------------------------------------------------------------------ stats
def local(ts):
    return dt.datetime.fromtimestamp(ts)


def fmt_secs(s):
    if s is None:
        return None
    if s < 60:
        return f"{round(s)}s"
    if s < 3600:
        return f"{s / 60:.0f} min" if s >= 600 else f"{int(s // 60)}m {int(s % 60)}s"
    return f"{s / 3600:.1f} hrs"


def wrapped(con, chat, names, year, quotes=True):
    msgs, state, replies, by_guid = load_chat(con, chat["ids"], names)
    label = lambda p: label_for(p, names)
    yr = [m for m in msgs if local(m["ts"]).year == year]
    prev = [m for m in msgs if local(m["ts"]).year == year - 1]
    if not yr:
        return None
    total = len(yr)
    start = dt.date(year, 1, 1)
    end = min(dt.date.today(), dt.date(year, 12, 31))
    days_elapsed = (end - start).days + 1

    count = Counter(m["sender"] for m in yr)
    prev_count = Counter(m["sender"] for m in prev)
    order = [p for p, _ in count.most_common()]
    prev_rank = {p: i + 1 for i, (p, _) in enumerate(prev_count.most_common())}
    min_msgs = max(20, round(total * 0.015))

    daily = Counter(local(m["ts"]).date() for m in yr)
    big_day, big_n = daily.most_common(1)[0]
    best = cur = 0
    best_end = None
    d = start
    while d <= end:
        cur = cur + 1 if daily.get(d) else 0
        if cur > best:
            best, best_end = cur, d
        d += dt.timedelta(days=1)
    best_start = best_end - dt.timedelta(days=best - 1) if best_end else None
    months = [0] * end.month
    heat = [[0] * 24 for _ in range(7)]
    for m in yr:
        t = local(m["ts"])
        months[t.month - 1] += 1
        heat[t.weekday()][t.hour] += 1
    pk = max(((d, h) for d in range(7) for h in range(24)), key=lambda x: heat[x[0]][x[1]])

    gap = GAP_HOURS * 3600
    starts, reply_t = Counter(), defaultdict(list)
    conversations = 0
    prev_m = None
    for m in msgs:
        in_year = local(m["ts"]).year == year
        if prev_m is None or m["ts"] - prev_m["ts"] >= gap:
            if in_year:
                starts[m["sender"]] += 1
                conversations += 1
        elif in_year and m["sender"] != prev_m["sender"]:
            reply_t[m["sender"]].append(m["ts"] - prev_m["ts"])
        prev_m = m

    yr_guids = {m["guid"] for m in yr}
    given, received, laughs, pair = Counter(), Counter(), Counter(), Counter()
    per_msg = defaultdict(list)
    for (reactor, target), (kind, emoji) in state.items():
        if target not in yr_guids:
            continue
        s = by_guid[target]["sender"]
        given[reactor] += 1
        received[s] += 1
        pair[(reactor, s)] += 1
        if kind == 3 or emoji == "😂":
            laughs[s] += 1
        per_msg[target].append((kind, emoji))

    emo_all, emo_p = Counter(), defaultdict(Counter)
    words_p, words_all = defaultdict(Counter), Counter()
    for m in yr:
        t = full_text(m)
        if not t or TAPBACK_TEXT.match(t):
            continue
        for e in EMOJI.findall(t):
            e = re.sub("[\U0001F3FB-\U0001F3FF]", "", e)
            emo_all[e] += 1
            emo_p[m["sender"]][e] += 1
        for w in WORD.findall(URL.sub(" ", t.lower()).replace("’", "'")):
            if w not in STOP:
                words_p[m["sender"]][w] += 1
                words_all[w] += 1
    n_all = sum(words_all.values()) or 1
    min_word = 8 if total > 2000 else 4

    def signature(p):
        wp = words_p[p]
        n_p = sum(wp.values())
        best_w, best_s = None, 0
        for w, c in wp.items():
            if c < min_word:
                continue
            ratio = (c / n_p) / ((words_all[w] - c + 1) / max(1, n_all - n_p))
            score = math.log(ratio) * math.sqrt(c) if ratio > 1 else 0
            if score > best_s and c / words_all[w] >= 0.5:
                best_w, best_s = w, score
        return best_w, wp[best_w] if best_w else 0

    people = []
    for i, p in enumerate(order):
        n = count[p]
        rt = reply_t.get(p, [])
        fe = emo_p[p].most_common(1)
        sw, swn = signature(p)
        hours = [local(m["ts"]).hour for m in yr if m["sender"] == p]
        reply = statistics.mean(rt) if len(rt) >= 15 else None
        people.append(dict(
            label=label(p), me=p == ME and label(p) == "You", msgs=n, share=n / total, rank=i + 1,
            prev_rank=prev_rank.get(p), starts=starts.get(p, 0), reply=reply, reply_txt=fmt_secs(reply),
            night=sum(h < 5 for h in hours) / n, early=sum(5 <= h < 9 for h in hours) / n,
            given=given.get(p, 0), received=received.get(p, 0), rpm=received.get(p, 0) / n,
            lpm=laughs.get(p, 0) / n * 100, gpm=given.get(p, 0) / n,
            emoji=fe[0][0] if fe and fe[0][1] >= 3 else None, emoji_n=fe[0][1] if fe else 0,
            word=sw, word_n=swn, qualifies=n >= min_msgs))
    q = [p for p in people if p["qualifies"]]
    qr = [p for p in q if p["reply"] is not None]

    def win(pool, key, rev=True):
        pool = [p for p in pool if key(p) is not None]
        return sorted(pool, key=key, reverse=rev)[0] if pool else None

    fan = None
    if pair:
        (frm, to), n = pair.most_common(1)[0]
        fan = dict(frm=label(frm), to=label(to), n=n, share=n / max(1, given[frm]))

    awards = []

    def award(emoji, title, p, stat):
        if p:
            awards.append(dict(emoji=emoji, title=title, who=p["label"], stat=stat))

    w = people[0]
    award("🗣️", "Yapper of the Year", w, f"{w['msgs']:,} messages")
    w = win(q, lambda p: p["starts"])
    award("🚪", "The Opener", w, w and f"started {w['starts']} of {conversations} convos")
    w = win(qr, lambda p: p["reply"], rev=False)
    award("⚡", "Fastest Thumbs", w, w and f"{w['reply_txt']} avg reply")
    w = win(qr, lambda p: p["reply"])
    award("🐢", "Leaves You on Read", w, w and f"{w['reply_txt']} avg reply")
    w = win([p for p in q if p["night"] >= .05], lambda p: p["night"])
    award("🦉", "Night Owl", w, w and f"{w['night']:.0%} of texts after midnight")
    w = win([p for p in q if p["early"] >= .05], lambda p: p["early"])
    award("🌅", "Early Bird", w, w and f"{w['early']:.0%} of texts before 9am")
    w = win(q, lambda p: p["rpm"])
    award("⭐", "Crowd Favorite", w, w and f"{w['rpm']:.2f} tapbacks per message")
    w = win(q, lambda p: p["lpm"])
    award("😂", "Class Clown", w, w and f"{w['lpm']:.1f} 😂 per 100 messages")
    w = win(people, lambda p: p["given"] or None)
    award("🙌", "Hype Person", w, w and f"{w['given']:,} tapbacks given")
    w = win([p for p in people if p["given"] >= 20 and p["gpm"] >= 1], lambda p: p["gpm"])
    award("👀", "Professional Lurker", w, w and f"{w['gpm']:.1f} tapbacks per message sent")
    w = win(q, lambda p: p["rpm"], rev=False)
    award("🏜️", "Driest Texter", w, w and f"{w['rpm']:.2f} tapbacks per message")
    if fan:
        awards.append(dict(emoji="💘", title="Biggest Fan", who=fan["frm"],
                           stat=f"{fan['n']} tapbacks on {fan['to']}'s texts"))

    ranked = sorted(per_msg.items(), key=lambda kv: (
        -len(kv[1]), -replies[kv[0]], -sum(k == 3 for k, _ in kv[1]), -by_guid[kv[0]]["ts"]))
    best_n = len(ranked[0][1]) if ranked else 0
    tied = sum(1 for _, rs in ranked if len(rs) == best_n)
    top = []
    for guid, rs in ranked[:3]:
        m = by_guid[guid]
        top.append(dict(who=label(m["sender"]), n=len(rs), replies=replies[guid],
                        date=local(m["ts"]).strftime("%b %-d"),
                        text=display_text(m) if quotes else None,
                        chips=Counter(e or KIND_EMOJI[k] for k, e in rs).most_common()))

    return dict(
        chat=chat["name"], year=year, total=total, prev_total=len(prev),
        per_day=total / days_elapsed, days_elapsed=days_elapsed,
        through=end.strftime("%b %-d"), partial=end < dt.date(year, 12, 31),
        big_day=dict(date=big_day.strftime("%A, %B %-d"), n=big_n),
        active_days=len(daily), streak=best,
        streak_range=f"{best_start.strftime('%b %-d')} – {best_end.strftime('%b %-d')}" if best_end else "",
        months=months, heat=heat, peak=dict(dow=pk[0], hour=pk[1]), dow_tot=[sum(r) for r in heat],
        conversations=conversations, reactions=sum(given.values()),
        people=people, awards=awards, fan=fan,
        top_emoji=emo_all.most_common(8), top=top, tied=tied, gap_hours=GAP_HOURS)


# ------------------------------------------------------------------ output
def render(data):
    payload = json.dumps(data, ensure_ascii=False).replace("</", "<\\/")
    return (TEMPLATE.replace("/*__DATA__*/{}", payload)
            .replace("__OGTITLE__", f"{data['chat']} · {data['year']} Wrapped".replace('"', "&quot;")))


def share_link(data):
    """A link whose #fragment holds the whole deck (never sent to any server)."""
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    z = zlib.compressobj(9, zlib.DEFLATED, -15)
    packed = base64.urlsafe_b64encode(z.compress(raw) + z.flush()).decode().rstrip("=")
    return f"{SITE}v/#v1.{packed}"


def slugify(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-") or "chat"


def pick_chats(chats, wanted):
    if wanted:
        out = []
        for w in wanted:
            if w.isdigit() and 1 <= int(w) <= len(chats):
                out.append(chats[int(w) - 1])
                continue
            hit = [c for c in chats if c["name"].lower() == w.lower()] or \
                  [c for c in chats if w.lower() in c["name"].lower()]
            if not hit:
                sys.exit(f'No group chat matching "{w}". Run with --list to see them.')
            out.append(hit[0])
        return out
    if not sys.stdin.isatty():
        sys.exit("Pass --chat NAME (see --list) when not running interactively.")
    ans = input("\nWhich chat? Enter a number, or several like 1,3 [1]: ").strip() or "1"
    return pick_chats(chats, [a.strip() for a in ans.split(",") if a.strip()])


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="groupchat-wrapped",
        description="Make a year-in-review story deck for an iMessage group chat. Runs locally; nothing is uploaded.")
    ap.add_argument("--year", type=int, default=dt.date.today().year, help="year to wrap (default: this year)")
    ap.add_argument("--chat", action="append", metavar="NAME", help="chat name or list number (repeatable)")
    ap.add_argument("--list", action="store_true", help="list your group chats and exit")
    ap.add_argument("--me", metavar="NAME", help='your name in the deck (default: "You")')
    ap.add_argument("--no-quotes", action="store_true", help="hide message text in 'message of the year'")
    ap.add_argument("--contacts", choices=["auto", "none"], default="auto",
                    help="look up names in Contacts (default) or skip it")
    ap.add_argument("--vcf", action="append", metavar="FILE", help="extra names from a Contacts .vcf export")
    ap.add_argument("--names", metavar="FILE", help='JSON: {"me": "...", "handles": {"+1555...": "Alex"}, "rename": {...}}')
    ap.add_argument("--db-dir", metavar="DIR", help="folder holding a copy of chat.db (+ -wal/-shm)")
    ap.add_argument("--out", metavar="DIR", default=WORK_DIR, help=f"where to write decks (default: {WORK_DIR})")
    ap.add_argument("--no-open", action="store_true", help="don't open the deck in your browser")
    ap.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    args = ap.parse_args(argv)

    if sys.platform != "darwin" and not args.db_dir:
        sys.exit("This reads the macOS Messages database, so it needs a Mac (or --db-dir with a copy of chat.db).")
    con, tmp = open_db(args.db_dir)
    try:
        names = load_names(args)
        chats = list_chats(con, names, args.year)
        if not chats:
            sys.exit(f"No group chat messages found in {args.year}.")
        if args.list or not args.chat:
            say(f"\nYour group chats in {args.year}:")
            for i, c in enumerate(chats[:25], 1):
                say(f"  {i:>2}. {c['name']}  ({c['n']:,} messages)")
            if args.list:
                return
        picked = pick_chats(chats, args.chat)
        written = []
        for chat in picked:
            say(f"\nCrunching {chat['name']}…")
            data = wrapped(con, chat, names, args.year, quotes=not args.no_quotes)
            if not data:
                say(f"  no {args.year} messages, skipped")
                continue
            folder = os.path.join(args.out, f"{slugify(chat['name'])}-{args.year}")
            os.makedirs(folder, exist_ok=True)
            path = os.path.join(folder, "index.html")
            with open(path, "w", encoding="utf-8") as f:
                f.write(render(data))
            written.append((path, folder, share_link(data)))
            say(f"  {data['total']:,} messages · {data['reactions']:,} tapbacks")
            for a in data["awards"][:6]:
                say(f"  {a['emoji']}  {a['title']}: {a['who']}")
            say(f"  → {path}")
    finally:
        con.close()
        shutil.rmtree(tmp, ignore_errors=True)

    if not written:
        return
    if not args.no_open and sys.platform == "darwin":
        for path, _, _ in written:
            subprocess.run(["open", path])
    say(textwrap.dedent(f"""
    Done! Tap or use ← → to flip through the deck.

    To share it, paste this link into your group chat. The whole deck lives
    inside the link, so nothing is uploaded or stored anywhere:
    """))
    for _, _, link in written:
        say(link + "\n")
    say(textwrap.dedent(f"""\
    Heads up: the deck quotes real messages{" (hidden, you used --no-quotes)" if args.no_quotes else ""}.
    Anyone with the link can see it. Use --no-quotes to leave them out.
    """))


TEMPLATE = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="robots" content="noindex,nofollow">
<meta property="og:title" content="__OGTITLE__">
<meta property="og:description" content="Tap through the year in the group chat">
<title>Year in the chat</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 64 64%22%3E%3Cdefs%3E%3ClinearGradient id=%22g%22 x1=%220%22 y1=%220%22 x2=%221%22 y2=%221%22%3E%3Cstop offset=%220%22 stop-color=%22#6250d6%22/%3E%3Cstop offset=%22.62%22 stop-color=%22#d55181%22/%3E%3Cstop offset=%221%22 stop-color=%22#eda100%22/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width=%2264%22 height=%2264%22 rx=%2215%22 fill=%22url%28#g%29%22/%3E%3Cpath d=%22M17 15h30a8 8 0 0 1 8 8v13a8 8 0 0 1-8 8H31l-11 8.5V44h-3a8 8 0 0 1-8-8V23a8 8 0 0 1 8-8z%22 fill=%22#fff%22/%3E%3Ccircle cx=%2222.5%22 cy=%2229.5%22 r=%223.6%22 fill=%22#6250d6%22/%3E%3Ccircle cx=%2232%22 cy=%2229.5%22 r=%223.6%22 fill=%22#9a4fb0%22/%3E%3Ccircle cx=%2241.5%22 cy=%2229.5%22 r=%223.6%22 fill=%22#d55181%22/%3E%3C/svg%3E">
<style>
*{box-sizing:border-box;margin:0}
html,body{height:100%}
body{background:#0d0d0d;color:#fff;font:16px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;display:grid;place-items:center;overflow:hidden;-webkit-font-smoothing:antialiased}
.deck{position:relative;height:min(94vh,840px);aspect-ratio:9/16;max-width:100vw;border-radius:28px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.6);user-select:none;cursor:pointer}
@media (max-width:520px){.deck{height:100vh;height:100dvh;border-radius:0;aspect-ratio:auto;width:100vw}}
.bars{position:absolute;top:14px;left:14px;right:14px;display:flex;gap:4px;z-index:5}
.bars i{flex:1;height:3px;border-radius:2px;background:rgba(255,255,255,.28);transition:background .3s}
.bars i.on{background:#fff}
.bars i.done{background:rgba(255,255,255,.7)}
.top{position:absolute;top:26px;left:18px;right:18px;display:flex;justify-content:space-between;font-size:12px;opacity:.75;z-index:5;letter-spacing:.02em}
.slide{position:absolute;inset:0;padding:68px 24px 36px;display:none;flex-direction:column;justify-content:center;gap:14px;overflow:hidden}
.slide.active{display:flex}
.slide>*{max-width:100%;min-width:0}
.slide::after{content:"";position:absolute;inset:0;background:radial-gradient(120% 80% at 100% 0%,rgba(255,255,255,.14),transparent 60%);pointer-events:none}
.in{opacity:0;transform:translateY(16px);animation:up .6s cubic-bezier(.2,.8,.2,1) forwards;animation-delay:var(--d,0s)}
@keyframes up{to{opacity:1;transform:none}}
.kick{font-size:13px;font-weight:600;letter-spacing:.14em;text-transform:uppercase;opacity:.8}
.h{font-size:32px;font-weight:800;line-height:1.08;letter-spacing:-.02em}
.mega{font-size:88px;font-weight:900;line-height:.95;letter-spacing:-.04em}
.name{font-size:46px;font-weight:900;line-height:1;letter-spacing:-.03em;word-break:break-word}
.p{font-size:17px;opacity:.92}
.small{font-size:13px;opacity:.75}
.pill{display:inline-flex;align-self:flex-start;gap:6px;align-items:center;background:rgba(255,255,255,.18);border-radius:99px;padding:6px 12px;font-weight:600;font-size:14px}
.list{display:flex;flex-direction:column;gap:7px}
.row{display:grid;grid-template-columns:22px minmax(0,1fr) auto;gap:10px;align-items:center;font-size:15px}
.row .r{font-weight:800;opacity:.7;text-align:right}
.row .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}
.row .v{font-variant-numeric:tabular-nums;opacity:.9;white-space:nowrap}
.row .mv{font-size:11px;opacity:.75;margin-left:6px}
.track{grid-column:2/4;height:6px;border-radius:3px;background:rgba(255,255,255,.15);margin-top:-3px}
.track b{display:block;height:100%;border-radius:3px;background:#fff;width:0;transition:width 1s cubic-bezier(.2,.8,.2,1) .3s}
.cols{display:flex;align-items:flex-end;gap:5px;height:190px;margin-top:6px}
.cols div{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:6px}
.cols span{width:100%;border-radius:5px 5px 2px 2px;background:rgba(255,255,255,.4);height:0;transition:height .9s cubic-bezier(.2,.8,.2,1)}
.cols .pk span{background:#fff}
.cols em{font-style:normal;font-size:11px;opacity:.7}
.cols .lab{font-size:11px;font-weight:700;opacity:1}
.heat{display:grid;grid-template-columns:24px repeat(24,minmax(0,1fr));gap:2px;font-size:10px;margin-top:8px}
.heat i{aspect-ratio:1;border-radius:2px;background:#fff}
.heat b{font-weight:500;opacity:.7;align-self:center;white-space:nowrap;overflow:visible}
.emo-big{font-size:120px;line-height:1}
.emo-row{display:flex;flex-wrap:wrap;gap:8px}
.emo-row span{background:rgba(255,255,255,.16);border-radius:12px;padding:6px 10px;font-size:20px}
.emo-row small{font-size:12px;opacity:.8;margin-left:4px}
.bubble{background:#fff;color:#0b0b0b;border-radius:20px 20px 20px 6px;padding:14px 16px;font-size:17px;line-height:1.35;white-space:pre-wrap;word-break:break-word;max-height:260px;overflow:auto;box-shadow:0 10px 30px rgba(0,0,0,.25)}
.bubble.sm{font-size:14px;padding:10px 12px;max-height:90px}
.meta{font-size:13px;opacity:.85}
.chips{display:flex;flex-wrap:wrap;gap:5px}
.chips span{background:rgba(255,255,255,.2);border-radius:99px;padding:2px 9px;font-size:13px}
.awards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));width:100%;gap:6px;overflow:auto}
.aw{display:flex;flex-direction:column;gap:2px;background:rgba(255,255,255,.1);border-radius:14px;padding:8px 10px;min-width:0}
.aw .e{font-size:14px;margin-right:5px;letter-spacing:0;vertical-align:-1px}
.aw .t{font-size:9.5px;letter-spacing:.06em;text-transform:uppercase;opacity:.75;margin-top:2px}
.aw .w{font-weight:800;font-size:14px;line-height:1.15;overflow-wrap:anywhere}
.aw .s{font-size:11px;opacity:.8;line-height:1.25}
.stats{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.stats div{background:rgba(255,255,255,.12);border-radius:16px;padding:14px}
.stats b{display:block;font-size:30px;font-weight:900;letter-spacing:-.02em}
.stats span{font-size:12px;opacity:.8}
.float{position:absolute;font-size:30px;animation:fl 6s ease-in-out infinite;opacity:.9;pointer-events:none}
.float.bub{background:rgba(255,255,255,.18);border-radius:18px 18px 18px 4px;padding:8px 12px;font-size:22px}
@keyframes fl{50%{transform:translateY(-14px) rotate(-4deg)}}
.btn{align-self:flex-start;background:#fff;color:#0b0b0b;border:0;border-radius:99px;padding:10px 18px;font:inherit;font-weight:700;cursor:pointer}
.static .in{opacity:1!important;transform:none!important;animation:none!important}
.static .track b,.static .cols span{transition:none!important}
.credit{color:#fff;text-decoration:none;margin-top:6px}
@media (max-height:720px){.slide{padding-top:54px;gap:10px}.awards{gap:5px}.aw{padding:6px 9px}.aw .t{font-size:9px}.aw .w{font-size:13px}.aw .s{font-size:10.5px}.mega{font-size:76px}.name{font-size:40px}}
.credit:hover{text-decoration:underline}
.hint{position:fixed;bottom:10px;left:0;right:0;text-align:center;font-size:12px;color:#898781}
@media (max-width:520px){.hint{display:none}}
</style>
</head>
<body>
<div class="deck" id="deck" role="region" aria-roledescription="carousel">
  <div class="bars" id="bars"></div>
  <div class="top"><span id="chatname"></span><span id="count"></span></div>
  <div id="slides"></div>
</div>
<div class="hint">Click or tap · ← → keys · each slide is screenshot-sized</div>
<script>
const D = /*__DATA__*/{};
const G = {violet:['#6250d6','#1f165c'],blue:['#2a78d6','#0d2f5c'],orange:['#eb6834','#6e250a'],aqua:['#1baf7a','#074a33'],
  pink:['#d55181','#5e1430'],red:['#e34948','#5e1212'],gold:['#c98500','#4d3000'],ink:['#3a3a37','#0b0b0b'],green:['#0ca30c','#033803']};
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONL=['January','February','March','April','May','June','July','August','September','October','November','December'];
const DOW=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const qt=s=>s==null?'<i style="opacity:.6">🔒 message hidden</i>':esc(s);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=n=>Math.round(n).toLocaleString();
const hr=h=>(h%12||12)+(h<12?'am':'pm');
const d=(i)=>`style="--d:${(i*0.12).toFixed(2)}s"`;
const num=(n,dec=0)=>`<span data-count="${n}" data-dec="${dec}">0</span>`;
const P=D.people, Q=P.filter(p=>p.qualifies);
const award=t=>D.awards.find(a=>a.title===t);

const STATIC=/static/.test(location.search)||window.__GCW_STATIC===true;
if (STATIC) document.body.classList.add('static');
const S=[];
// 1 cover
S.push({bg:'violet', html:`
  ${(D.top_emoji.slice(0,5)).map((e,i)=>`<div class="float ${i%2?'':'bub'}" style="top:${[11,17,80,86,74][i]}%;${i%2?'right':'left'}:${[8,12,10,14,62][i]}%;animation-delay:${i*.7}s">${esc(e[0])}</div>`).join('')}
  <div class="kick in" ${d(0)}>${D.year} in</div>
  <div class="name in" ${d(1)} style="font-size:56px">${esc(D.chat)}</div>
  <div class="p in" ${d(2)}>${P.length} people. ${fmt(D.total)} messages.</div>
  <div class="small in" ${d(4)} style="margin-top:24px">Tap to start →</div>`});

// 2 total
const delta = D.prev_total ? (D.total-D.prev_total)/D.prev_total : null;
S.push({bg:'blue', html:`
  <div class="kick in" ${d(0)}>This year you all sent</div>
  <div class="mega in" ${d(1)}>${num(D.total)}</div>
  <div class="h in" ${d(2)}>messages</div>
  <div class="p in" ${d(3)}>That's <b>${Math.round(D.per_day)}</b> a day${D.partial?`, as of ${esc(D.through)}`:''}.</div>
  ${delta!==null?`<div class="pill in" ${d(4)}>${delta>=0?'▲':'▼'} ${Math.abs(Math.round(delta*100))}% vs ${D.year-1} (${fmt(D.prev_total)})</div>`:''}`});

// 3 big day
S.push({bg:'orange', html:`
  <div class="kick in" ${d(0)}>Loudest day of the year</div>
  <div class="h in" ${d(1)}>${esc(D.big_day.date)}</div>
  <div class="mega in" ${d(2)}>${num(D.big_day.n)}</div>
  <div class="p in" ${d(3)}>messages in one day. Something happened.</div>
  <div class="p in" ${d(5)} style="margin-top:18px">The chat was active on <b>${D.active_days}</b> of ${D.days_elapsed} days. Longest streak: <b>${D.streak} days in a row</b> <span class="small">(${esc(D.streak_range)})</span>.</div>`});

// 4 months
const mx=Math.max(...D.months), pkm=D.months.indexOf(mx);
S.push({bg:'aqua', html:`
  <div class="kick in" ${d(0)}>Month by month</div>
  <div class="h in" ${d(1)}>${MONL[pkm]} was peak ${esc(D.chat)}</div>
  <div class="p in" ${d(2)}>${fmt(mx)} messages that month.</div>
  <div class="cols in" ${d(3)}>${D.months.map((v,i)=>`<div class="${i===pkm?'pk':''}" title="${MONL[i]}: ${fmt(v)} messages">${i===pkm?`<em class="lab">${fmt(v)}</em>`:''}<span data-h="${(v/mx*100).toFixed(1)}"></span><em>${MON[i][0]}</em></div>`).join('')}</div>`});

// 5 prime time
const maxH=Math.max(...D.heat.flat()), bd=D.dow_tot.indexOf(Math.max(...D.dow_tot)), qd=D.dow_tot.indexOf(Math.min(...D.dow_tot));
S.push({bg:'ink', html:`
  <div class="kick in" ${d(0)}>Prime time</div>
  <div class="h in" ${d(1)}>The chat comes alive on ${DOW[D.peak.dow]}s around ${hr(D.peak.hour)}</div>
  <div class="p in" ${d(2)}>${DOW[bd]} is the busiest day. ${DOW[qd]} is the quietest.</div>
  <div class="heat in" ${d(3)}>${D.heat.map((r,i)=>`<b>${DOW[i].slice(0,2)}</b>`+r.map((v,h)=>`<i title="${DOW[i]} ${hr(h)}: ${v}" style="opacity:${v?(.08+.92*Math.pow(v/maxH,.8)).toFixed(2):.04}"></i>`).join('')).join('')}
    <b></b>${Array.from({length:24},(_,h)=>`<b style="font-size:9px">${h%6===0?hr(h):''}</b>`).join('')}</div>`});

// 6 leaderboard
const top6=P.slice(0,6), rest=P.length-6;
const mv=p=>!D.prev_total?'':p.prev_rank==null?'<span class="mv">new</span>':p.prev_rank>p.rank?`<span class="mv">▲${p.prev_rank-p.rank}</span>`:p.prev_rank<p.rank?`<span class="mv">▼${p.rank-p.prev_rank}</span>`:'<span class="mv">—</span>';
S.push({bg:'red', html:`
  <div class="kick in" ${d(0)}>Who carried the chat</div>
  <div class="h in" ${d(1)}>${P[0].me?'You talked the most':esc(P[0].label)+' talked the most'}</div>
  <div class="p in" ${d(2)}>${Math.round(P[0].share*100)}% of every message this year.</div>
  <div class="list in" ${d(3)} style="margin-top:8px">${top6.map(p=>`<div class="row"><span class="r">${p.rank}</span><span class="nm">${esc(p.label)}${mv(p)}</span><span class="v">${fmt(p.msgs)}</span><div class="track"><b data-w="${(p.msgs/P[0].msgs*100).toFixed(1)}"></b></div></div>`).join('')}
  ${rest>0?`<div class="small">+ ${rest} more ${rest===1?'person':'people'}</div>`:''}</div>
  ${D.prev_total?`<div class="small in" ${d(5)}>Arrows show the change in rank from ${D.year-1}.</div>`:''}`});

// 7 opener
const op=award('The Opener'), starters=[...Q].sort((a,b)=>b.starts-a.starts).slice(0,5);
if (op) S.push({bg:'gold', html:`
  <div class="kick in" ${d(0)}>🚪 The Opener</div>
  <div class="name in" ${d(1)}>${esc(op.who)}</div>
  <div class="p in" ${d(2)}>breaks the silence. After ${D.gap_hours}+ quiet hours, they're the one who texts first.</div>
  <div class="list in" ${d(3)} style="margin-top:10px">${starters.map((p,i)=>`<div class="row"><span class="r">${i+1}</span><span class="nm">${esc(p.label)}</span><span class="v">${p.starts} of ${D.conversations}</span><div class="track"><b data-w="${(p.starts/starters[0].starts*100).toFixed(1)}"></b></div></div>`).join('')}</div>`});

// 8 reply speed
const rs=[...Q].filter(p=>p.reply!=null).sort((a,b)=>a.reply-b.reply);
if (rs.length>=2) S.push({bg:'green', html:`
  <div class="kick in" ${d(0)}>⚡ Reply speed</div>
  <div class="h in" ${d(1)}>${esc(rs[0].label)} ${rs[0].me?'have':'has'} the fastest thumbs</div>
  <div class="p in" ${d(2)}>${esc(rs[0].reply_txt)} on average to answer someone. ${esc(rs[rs.length-1].label)} takes ${esc(rs[rs.length-1].reply_txt)}. 🐢</div>
  <div class="list in" ${d(3)} style="margin-top:8px">${rs.slice(0,7).map((p,i)=>`<div class="row"><span class="r">${i+1}</span><span class="nm">${esc(p.label)}</span><span class="v">${esc(p.reply_txt)}</span><div class="track"><b data-w="${(p.reply/rs[Math.min(6,rs.length-1)].reply*100).toFixed(1)}"></b></div></div>`).join('')}</div>
  <div class="small in" ${d(5)}>Average time to reply to someone else, within a live conversation.</div>`});

// 9 tapbacks
const hype=award('Hype Person'), fav=award('Crowd Favorite'), lurk=award('Professional Lurker');
S.push({bg:'pink', html:`
  <div class="kick in" ${d(0)}>Tapbacks</div>
  <div class="mega in" ${d(1)}>${num(D.reactions)}</div>
  <div class="h in" ${d(2)}>❤️ 😂 ‼️ 👍 handed out</div>
  ${hype?`<div class="p in" ${d(3)} style="margin-top:12px">🙌 <b>${esc(hype.who)}</b> is the hype person: ${esc(hype.stat)}.</div>`:''}
  ${fav?`<div class="p in" ${d(4)}>⭐ <b>${esc(fav.who)}</b> is the crowd favorite: ${esc(fav.stat)}.</div>`:''}
  ${lurk?`<div class="p in" ${d(5)}>👀 <b>${esc(lurk.who)}</b> is a professional lurker: ${esc(lurk.stat)}.</div>`:''}`});

// 10 driest
const dry=award('Driest Texter');
if (dry) { const dp=P.find(p=>p.label===dry.who);
S.push({bg:'gold', html:`
  <div class="float" style="top:16%;right:12%">🌵</div><div class="float" style="bottom:12%;right:20%;animation-delay:1s">🏜️</div>
  <div class="kick in" ${d(0)}>A roast</div>
  <div class="h in" ${d(1)}>Driest texter of ${D.year}</div>
  <div class="name in" ${d(2)}>${esc(dry.who)}</div>
  <div class="p in" ${d(3)}><b>${dp.rpm.toFixed(2)}</b> tapbacks per message. The chat average is ${(D.reactions/D.total).toFixed(2)}.</div>
  <div class="p in" ${d(5)}>${dp.me?`Yes, that's you. Be funnier in ${D.year+1}.`:`Read, but rarely loved.`}</div>`}); }

// 11 class clown
const clown=award('Class Clown'), funny=[...Q].sort((a,b)=>b.lpm-a.lpm).slice(0,5);
if (clown) S.push({bg:'orange', html:`
  <div class="kick in" ${d(0)}>😂 Class clown</div>
  <div class="name in" ${d(1)}>${esc(clown.who)}</div>
  <div class="p in" ${d(2)}>${esc(clown.stat)}. Nobody gets more laughs per text.</div>
  <div class="list in" ${d(3)} style="margin-top:10px">${funny.map((p,i)=>`<div class="row"><span class="r">${i+1}</span><span class="nm">${esc(p.label)}</span><span class="v">${p.lpm.toFixed(1)}</span><div class="track"><b data-w="${(p.lpm/funny[0].lpm*100).toFixed(1)}"></b></div></div>`).join('')}</div>
  <div class="small in" ${d(5)}>😂 tapbacks received per 100 messages</div>`});

// 12 biggest fan
if (D.fan) S.push({bg:'red', html:`
  <div class="kick in" ${d(0)}>💘 Biggest fan</div>
  <div class="name in" ${d(1)}>${esc(D.fan.frm)}</div>
  <div class="h in" ${d(2)} style="opacity:.8">→ ${esc(D.fan.to)}</div>
  <div class="p in" ${d(3)}><b>${D.fan.n}</b> tapbacks on ${esc(D.fan.to)}'s texts. That's ${Math.round(D.fan.share*100)}% of all ${esc(D.fan.frm)}'s reactions this year.</div>`});

// 13 emoji
const pe=Q.filter(p=>p.emoji).slice(0,8);
if (D.top_emoji.length) S.push({bg:'violet', html:`
  <div class="kick in" ${d(0)}>Emoji of the year</div>
  <div class="emo-big in" ${d(1)}>${esc(D.top_emoji[0][0])}</div>
  <div class="p in" ${d(2)}>used ${fmt(D.top_emoji[0][1])} times</div>
  <div class="emo-row in" ${d(3)}>${D.top_emoji.slice(1,8).map(([e,n])=>`<span>${esc(e)}<small>${n}</small></span>`).join('')}</div>
  ${pe.length?`<div class="list in" ${d(5)} style="margin-top:10px;gap:4px">${pe.map(p=>`<div class="row" style="grid-template-columns:minmax(0,1fr) auto"><span class="nm" style="font-weight:500">${esc(p.label)}</span><span class="v">${esc(p.emoji)} ×${p.emoji_n}</span></div>`).join('')}</div>`:''}`});

// 14 words
const pw=Q.filter(p=>p.word);
if (pw.length) S.push({bg:'blue', html:`
  <div class="kick in" ${d(0)}>Signature words</div>
  <div class="h in" ${d(1)}>Basically trademarked</div>
  <div class="p in" ${d(2)}>The word each person says way more than anyone else.</div>
  <div class="list in" ${d(3)} style="margin-top:10px;gap:10px">${pw.slice(0,8).map(p=>`<div class="row" style="grid-template-columns:minmax(0,1fr) auto"><span class="nm" style="font-weight:500">${esc(p.label)}</span><span class="v"><b style="font-size:19px">“${esc(p.word)}”</b> <span class="small">×${p.word_n}</span></span></div>`).join('')}</div>`});

// 15 message of the year
if (D.top.length){ const t=D.top[0];
S.push({bg:'aqua', html:`
  <div class="kick in" ${d(0)}>🏆 Message of the year</div>
  ${D.tied>3?`<div class="p in" ${d(1)}>${D.tied} messages got a tapback from all ${t.n} others. The tiebreaker is thread replies, then 😂.</div>`:''}
  <div class="bubble in" ${d(2)}>${qt(t.text)}</div>
  <div class="meta in" ${d(3)}><b>${esc(t.who)}</b> · ${esc(t.date)} · ${t.n} tapbacks${t.replies?` · ${t.replies} replies`:''}</div>
  <div class="chips in" ${d(3)}>${t.chips.map(([e,n])=>`<span>${esc(e)} ${n}</span>`).join('')}</div>
  ${D.top.slice(1).map((r,i)=>`<div class="in" ${d(5+i)} style="margin-top:8px"><div class="bubble sm">${qt(r.text)}</div><div class="meta" style="margin-top:4px">#${i+2} · ${esc(r.who)} · ${esc(r.date)} · ${r.n} tapbacks</div></div>`).join('')}`}); }

// 16 awards
S.push({bg:'ink', html:`
  <div class="kick in" ${d(0)}>The ${D.year} awards</div>
  <div class="awards in" ${d(1)}>${D.awards.map(a=>`<div class="aw"><div class="t"><span class="e">${esc(a.emoji)}</span>${esc(a.title)}</div><div class="w">${esc(a.who)}</div><div class="s">${esc(a.stat)}</div></div>`).join('')}</div>`});

// 17 outro
S.push({bg:'violet', html:`
  <div class="kick in" ${d(0)}>That's a wrap on</div>
  <div class="name in" ${d(1)}>${esc(D.chat)} ${D.year}</div>
  <div class="stats in" ${d(2)} style="margin-top:10px">
    <div><b>${fmt(D.total)}</b><span>messages</span></div>
    <div><b>${fmt(D.reactions)}</b><span>tapbacks</span></div>
    <div><b>${D.active_days}</b><span>days active</span></div>
    <div><b>${fmt(D.conversations)}</b><span>conversations</span></div></div>
  <div class="p in" ${d(4)} style="margin-top:8px">See you in ${D.year+1}. 👋</div>
  <button class="btn in" ${d(5)} id="replay">↺ Watch again</button>
  <a class="small in credit" ${d(6)} href="https://grkapoor17.github.io/groupchat-wrapped/" target="_blank" rel="noopener">make your own: Group Chat Wrapped ↗</a>`});

// ---- deck mechanics
const slides=document.getElementById('slides'), bars=document.getElementById('bars');
slides.innerHTML=S.map(s=>`<section class="slide" style="background:linear-gradient(160deg,${G[s.bg][0]},${G[s.bg][1]})">${s.html}</section>`).join('');
bars.innerHTML=S.map(()=>'<i></i>').join('');
document.getElementById('chatname').textContent=`${D.chat} · ${D.year}`;
document.title=`${D.chat} · ${D.year}`;
const els=[...slides.children]; let cur=0;
function countUp(el){ const end=+el.dataset.count, dec=+el.dataset.dec, t0=performance.now();
  if (STATIC){ el.textContent=dec?end.toFixed(dec):end.toLocaleString(); return; }
  const step=t=>{ const k=Math.min(1,(t-t0)/1100), v=end*(1-Math.pow(1-k,3)); el.textContent=dec?v.toFixed(dec):Math.round(v).toLocaleString(); if(k<1) requestAnimationFrame(step); };
  requestAnimationFrame(step); }
function show(i){
  cur=Math.max(0,Math.min(S.length-1,i));
  els.forEach((e,k)=>{ e.classList.toggle('active',k===cur); });
  const s=els[cur];
  s.querySelectorAll('.in').forEach(e=>{ e.style.animation='none'; e.offsetHeight; e.style.animation=''; });
  s.querySelectorAll('[data-count]').forEach(countUp);
  s.querySelectorAll('[data-w]').forEach(b=>{ if (STATIC){ b.style.width=b.dataset.w+'%'; return; } b.style.width='0'; requestAnimationFrame(()=>requestAnimationFrame(()=>b.style.width=b.dataset.w+'%')); });
  s.querySelectorAll('[data-h]').forEach(b=>{ b.style.height='0'; setTimeout(()=>b.style.height=b.dataset.h+'%',STATIC?0:350); });
  [...bars.children].forEach((b,k)=>{ b.className=k<cur?'done':k===cur?'on':''; });
  document.getElementById('count').textContent=`${cur+1} / ${S.length}`;
  // keep #N in sync, but never overwrite a share link's #data
  if (/^#?\d*$/.test(location.hash)) { try { if (location.hash!=='#'+(cur+1)) history.replaceState(null,'','#'+(cur+1)); } catch (e) {} }
}
document.getElementById('deck').addEventListener('click',e=>{
  if (e.target.closest('a')) return;
  if (e.target.id==='replay'){ show(0); return; }
  const sc=e.target.closest('.awards,.bubble');
  if (sc && sc.scrollHeight>sc.clientHeight) return;
  const r=e.currentTarget.getBoundingClientRect();
  show(cur + (e.clientX-r.left < r.width*.3 ? -1 : 1));
});
// a different share link opened in this same tab: load that deck instead
addEventListener('hashchange',()=>{ if (!/^#?\d*$/.test(location.hash)) location.reload(); });
addEventListener('keydown',e=>{
  if (['ArrowRight',' ','Enter'].includes(e.key)){ e.preventDefault(); show(cur+1); }
  if (e.key==='ArrowLeft') show(cur-1);
});
show((parseInt(location.hash.slice(1))||1)-1);
</script>
</body>
</html>
"""

if __name__ == "__main__":
    main()
