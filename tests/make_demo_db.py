#!/usr/bin/env python3
"""Build a fake Messages database (chat.db) full of made-up people and texts.

Used by the tests and to render the demo deck and README screenshots, so no
real conversations are ever needed. Phone numbers use the fictional 555-01xx
range.

    python3 tests/make_demo_db.py OUT_DIR
"""
import datetime as dt
import json
import os
import random
import sqlite3
import sys

APPLE_EPOCH = 978307200
CHAT = "Beach House Crew"
PEOPLE = {  # handle: (name, weight, tapback generosity, signature words)
    "+15550100001": ("Alex Rivera", 1.3, 0.10, ["bro", "insane"]),
    "+15550100002": ("Sam Chen", 1.0, 0.45, ["literally", "obsessed"]),
    "+15550100003": ("Jordan Patel", 0.8, 0.20, ["lowkey", "valid"]),
    "+15550100004": ("Taylor Brooks", 0.6, 0.30, ["vibes", "bestie"]),
    "me": ("You", 1.1, 0.15, ["honestly", "lmk"]),
}
LINES = [
    "who's down for dinner friday", "running 10 min late", "this is {w}", "{w} 😂😂",
    "did anyone see that", "ok but the beach trip tho 🏖️", "send the pics!!", "{w} I can't",
    "wait what happened", "omw", "happy birthday!! 🎉", "no way 💀", "{w} {w}", "I'm crying 😭",
    "group dinner at 8?", "booked it 🙌", "the playlist is {w}", "😂", "who's driving",
    "can someone venmo me", "this aged badly", "{w} that's wild", "brb", "trip vote: june or july?",
]


def attributed(text):
    raw = text.encode("utf-8")
    assert len(raw) < 128
    return b"streamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+" + bytes([len(raw)]) + raw + b"\x86"


def build(out_dir, seed=7):
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "chat.db")
    if os.path.exists(path):
        os.remove(path)
    rnd = random.Random(seed)
    con = sqlite3.connect(path)
    con.executescript("""
    create table handle (ROWID integer primary key, id text);
    create table chat (ROWID integer primary key, display_name text, style integer, chat_identifier text);
    create table chat_handle_join (chat_id integer, handle_id integer);
    create table chat_message_join (chat_id integer, message_id integer);
    create table message (ROWID integer primary key, guid text, date integer, is_from_me integer,
        handle_id integer, text text, attributedBody blob, associated_message_type integer default 0,
        associated_message_guid text, associated_message_emoji text, cache_has_attachments integer default 0,
        item_type integer default 0, balloon_bundle_id text, thread_originator_guid text);
    """)
    hid = {}
    for i, h in enumerate([h for h in PEOPLE if h != "me"], 1):
        con.execute("insert into handle values (?,?)", (i, h))
        hid[h] = i
    con.execute("insert into chat values (1, ?, 43, 'chat0001')", (CHAT,))
    con.execute("insert into chat values (2, '', 43, 'chat0002')")  # an unnamed group
    for h, i in hid.items():
        con.execute("insert into chat_handle_join values (1, ?)", (i,))
    for h in list(hid)[:2]:
        con.execute("insert into chat_handle_join values (2, ?)", (hid[h],))

    senders = list(PEOPLE)
    weights = [PEOPLE[s][1] for s in senders]
    rowid = 0
    sent = []  # (guid, sender, ts)

    def add(chat, sender, ts, **kw):
        nonlocal rowid
        rowid += 1
        guid = f"DEMO-{rowid:06d}"
        date = int((ts - APPLE_EPOCH) * 1e9)
        con.execute("""insert into message (ROWID, guid, date, is_from_me, handle_id, text, attributedBody,
                       associated_message_type, associated_message_guid, associated_message_emoji,
                       cache_has_attachments, thread_originator_guid) values (?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (rowid, guid, date, int(sender == "me"), hid.get(sender, 0), kw.get("text"),
                     kw.get("body"), kw.get("atype", 0), kw.get("aguid"), kw.get("emoji"),
                     kw.get("att", 0), kw.get("thread")))
        con.execute("insert into chat_message_join values (?, ?)", (chat, rowid))
        return guid

    day = dt.date(2025, 1, 1)
    end = min(dt.date.today() - dt.timedelta(days=1), dt.date(2026, 12, 31))
    while day <= end:
        busy = 3.0 if day.month in (6, 7) else 1.0          # summer trip planning
        busy *= 1.6 if day.year == 2026 else 1.0             # chat grew this year
        for _ in range(rnd.choices([0, 1, 2, 3], [4, 5, 2, 1])[0]):
            hour = rnd.choices(range(24), [1, 1, 1, 0, 0, 0, 0, 1, 2, 2, 3, 3, 4, 4, 3, 3, 4, 5, 7, 8, 9, 8, 5, 3])[0]
            ts = dt.datetime(day.year, day.month, day.day, hour, rnd.randrange(60)).timestamp()
            for _ in range(int(rnd.randint(3, 14) * busy)):
                s = rnd.choices(senders, weights)[0]
                ts += rnd.expovariate(1 / 90)
                text = rnd.choice(LINES).replace("{w}", rnd.choice(PEOPLE[s][3]), 1).replace("{w}", rnd.choice(PEOPLE[s][3]))
                if rnd.random() < 0.06:
                    g = add(1, s, ts, att=1, text="￼")
                elif rnd.random() < 0.15:
                    g = add(1, s, ts, body=attributed(text))
                else:
                    g = add(1, s, ts, text=text)
                sent.append((g, s, ts))
                for r in senders:                            # tapbacks
                    if r == s:
                        continue
                    chance = PEOPLE[r][2] * (1.6 if s == "+15550100002" else 1.0) * 0.35
                    if rnd.random() < chance:
                        kind = rnd.choices([0, 1, 2, 3, 4, 5, 6], [5, 2, 0.3, 6, 3, 0.2, 1])[0]
                        add(1, r, ts + rnd.uniform(5, 600), atype=2000 + kind, aguid=f"p:0/{g}",
                            emoji="😂" if kind == 6 else None)
        day += dt.timedelta(days=1)
    # one legendary message everyone reacts to
    g, s, ts = sent[len(sent) * 2 // 3]
    for r in senders:
        if r != s:
            add(1, r, ts + 30, atype=2003, aguid=f"p:0/{g}")
    con.commit()
    con.close()
    names = {"handles": {h: v[0] for h, v in PEOPLE.items() if h != "me"}}
    with open(os.path.join(out_dir, "names.json"), "w") as f:
        json.dump(names, f, indent=2)
    return path


def build_addressbook(out_dir):
    """A fake ~/Library/Application Support/AddressBook folder for the demo people."""
    def make(path, people):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if os.path.exists(path):
            os.remove(path)
        con = sqlite3.connect(path)
        con.executescript("""
        create table ZABCDRECORD (Z_PK integer primary key, ZFIRSTNAME text, ZLASTNAME text, ZORGANIZATION text);
        create table ZABCDPHONENUMBER (Z_PK integer primary key, ZOWNER integer, ZFULLNUMBER text);
        create table ZABCDEMAILADDRESS (Z_PK integer primary key, ZOWNER integer, ZADDRESS text);
        """)
        for pk, (first, last, org, phones, emails) in enumerate(people, 1):
            con.execute("insert into ZABCDRECORD values (?,?,?,?)", (pk, first, last, org))
            for ph in phones:
                con.execute("insert into ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) values (?,?)", (pk, ph))
            for em in emails:
                con.execute("insert into ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) values (?,?)", (pk, em))
        con.commit()
        con.close()

    root = os.path.join(out_dir, "AddressBook")
    make(os.path.join(root, "Sources", "0000-FAKE-ICLOUD", "AddressBook-v22.abcddb"), [
        ("Alex", "Rivera", None, ["+1 (555) 010-0001"], ["alex@example.com"]),
        ("Sam", "Chen", None, ["555.010.0002"], []),
        ("Jordan", "Patel", None, ["+15550100003"], []),
        (None, None, "Beach House Rentals", ["+1 555 010 0099"], []),
    ])
    make(os.path.join(root, "AddressBook-v22.abcddb"), [
        ("Taylor", "Brooks", None, ["(555) 010-0004"], []),
        ("Alexander", "Rivera", None, ["+1 555 010 0001"], []),   # loses to the Sources copy
    ])
    return root


if __name__ == "__main__":
    out = sys.argv[1] if len(sys.argv) > 1 else "demo-data"
    print(build(out))
    print(build_addressbook(out))
