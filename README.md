# groupchat-wrapped

**A year-in-review story deck for your iMessage group chats.** Who carried the chat, who starts every conversation, who's the driest texter, the message of the year and a full awards ceremony, all as one tap-through page you can share with the group.

It runs entirely on your Mac. Nothing is uploaded anywhere.

![Preview of a groupchat-wrapped deck](https://raw.githubusercontent.com/grkapoor17/groupchat-wrapped/main/docs/preview.png)

**[See a live demo →](https://grkapoor17.github.io/groupchat-wrapped/demo/)** (made-up people, made-up chat)

## Make yours: no install, no Terminal

**👉 [grkapoor17.github.io/groupchat-wrapped](https://grkapoor17.github.io/groupchat-wrapped/)**

Drag your Messages folder (and, optionally, your Contacts folder) onto the page, then pick a group chat. Your deck is ready in seconds. It all runs inside your browser tab: the file is never uploaded, and the page works with Wi-Fi off once it's loaded. You need a Mac with Messages and a computer browser.

## Command-line version

For the technically inclined, the same deck from Terminal. Pick one:

```sh
# uv (https://docs.astral.sh/uv/)
uvx groupchat-wrapped

# pipx
pipx run groupchat-wrapped

# Or nothing to install: it's a single Python file with no dependencies
curl -O https://raw.githubusercontent.com/grkapoor17/groupchat-wrapped/main/groupchat_wrapped.py
python3 groupchat_wrapped.py
```

If macOS asks to install the Command Line Tools when you run `python3`, say yes. That's Apple's free developer kit, which includes Python.

It lists your group chats; pick one (or several), and your deck opens in the browser. Click or tap to go forward, ← → on a keyboard.

## Letting it read your messages

macOS protects the Messages database, so the first run usually can't read it. The tool walks you through one of two options:

1. **Copy it with Finder (recommended, no new permissions).** The tool opens two Finder windows. Copy `chat.db`, `chat.db-shm` and `chat.db-wal` from `~/Library/Messages` into the `groupchat-wrapped` folder on your Desktop, then press Enter. Quit Messages first so you get your latest texts.
2. **Give your terminal Full Disk Access** in System Settings → Privacy & Security → Full Disk Access, then restart it. Simpler, but it's a broad permission, so switch it off again afterwards if you like.

For names, the tool asks the Contacts app, and macOS shows a one-time "allow access" prompt. If you'd rather not, use `--contacts none` and people show as the last digits of their number. Or pass a Contacts export with `--vcf contacts.vcf`.

## What's in the deck

- 📈 Messages this year vs last year, the loudest day and the longest streak
- 🗓️ Peak month and the chat's prime time (weekday × hour heatmap)
- 🏆 The leaderboard, with rank changes since last year
- 🚪 Who starts conversations, and ⚡ who replies fastest (and slowest 🐢)
- ❤️ Tapbacks: the hype person, the crowd favorite, the lurker
- 🏜️ A roast of the driest texter, and 😂 the class clown
- 💘 Biggest fan: who taps back on whose texts the most
- 😭 Emoji of the year and everyone's favorite
- 🔤 Signature words: the word each person says way more than anyone else
- 🏆 Message of the year, plus a closing awards page

## Privacy

- **Local only.** The script never makes a network request. Your messages, contacts and the deck stay on your Mac until you choose to share the deck.
- **Read-only.** It works on a temporary copy of the database and never modifies Messages.
- **Locked down.** The website may only talk to its own address (a Content Security Policy), and the deck itself is blocked from making any network request, so a downloaded or shared deck can't phone home.
- **One file you can read.** All of it is in [`groupchat_wrapped.py`](https://github.com/grkapoor17/groupchat-wrapped/blob/main/groupchat_wrapped.py), with no dependencies.
- **The deck quotes real messages** on the "message of the year" slide. Run with `--no-quotes` to hide them before sharing.
- Remember your friends are in it. Share it with the group, not the internet.

## Sharing it with the group

- **Copy share link** (website) or the link the command line prints. Paste it into the group chat and friends tap through the deck on their phones. The whole deck is packed into the part of the link after the `#`, which browsers never send to a server, so nothing is uploaded or stored anywhere. Anyone with the link can open it, so keep it in the chat.
- **Save slides as photos** (website): every slide as a story-sized 1080×1920 image, sent straight to Messages, AirDrop or Photos from the Mac share sheet, or downloaded as a zip.
- **Your own web page:** the deck is also a single `index.html`, which you can host anywhere, e.g. by dragging its folder onto [app.netlify.com/drop](https://app.netlify.com/drop).

Texting the `.html` file itself usually doesn't work, because iPhones preview it without running the deck.

## Options

| Flag | What it does |
|---|---|
| `--list` | List your group chats for the year and exit |
| `--chat NAME` | Chat to wrap, by name or list number (repeatable) |
| `--year 2025` | Wrap a different year (default: this year) |
| `--me "Your Name"` | Show your name instead of "You" |
| `--no-quotes` | Hide message text in the "message of the year" slide |
| `--contacts none` | Don't look up names in Contacts |
| `--vcf FILE` | Add names from a Contacts `.vcf` export |
| `--names FILE` | JSON with name overrides, e.g. to merge someone's phone and email |
| `--db-dir DIR` | Use a folder holding a copy of `chat.db` |
| `--out DIR` | Where to write decks (default `~/Desktop/groupchat-wrapped`) |
| `--no-open` | Don't open the deck in the browser |

`--names` file format:

```json
{
  "me": "Sam",
  "handles": { "+15550100001": "Alex Rivera", "alex@icloud.com": "Alex Rivera" },
  "rename": { "Alex R": "Alex Rivera" }
}
```

Any phone numbers and emails that end up with the same name count as one person.

## FAQ

**Everyone shows up as `…1234`.** macOS blocked your terminal from asking Contacts for names (the tool prints this). Go to System Settings → Privacy & Security → Automation → Terminal and turn on Contacts. If Terminal isn't listed, run `tccutil reset AppleEvents com.apple.Terminal` and run the tool again to get the prompt. Or skip it: export your contacts (Contacts → select all → File → Export → Export vCard) and add `--vcf ~/Desktop/Contacts.vcf`.

**Someone shows up as `…1234` or `ab…@icloud.com`.** That number or email isn't on a contact card, often because they text from an Apple ID email. Add it to their card in Contacts, or map it with `--names`.

**The numbers look low.** If "Messages in iCloud" is on, your Mac might not have downloaded your full history. The deck only sees what's in this Mac's database.

**Some awards are missing.** Awards need enough data. Someone has to send at least about 1.5% of the year's messages to qualify, and the Night Owl and Early Bird awards need at least 5% of a person's texts in those hours.

**How are things defined?** A conversation starts with the first message after 4+ hours of silence. Reply speed is the average time someone takes to answer someone else within a conversation. Tapbacks are counted net of un-reacts, ignoring reactions to your own message.

## Development

The website (`docs/`) runs `docs/app/core.js`, a JavaScript port of the Python engine, on [sql.js](https://github.com/sql-js/sql.js) in a Web Worker. `node tests/web_parity.js` checks both produce identical deck data. After editing the deck template in `groupchat_wrapped.py`, run `python3 scripts/sync_web_template.py`.


```sh
python3 -m unittest discover -s tests -v       # runs on a fake chat.db
python3 tests/make_demo_db.py demo-data         # build the fake database
python3 groupchat_wrapped.py --db-dir demo-data --names demo-data/names.json --contacts none
```

The tests and demo use invented people and fictional 555-01xx numbers. No real messages are needed to work on this.

---

MIT licence. Not affiliated with Apple or Spotify.
