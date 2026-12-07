"""End-to-end smoke tests on a fake chat.db. Run: python3 -m unittest -v"""
import io
import json
import os
import re
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import groupchat_wrapped as gw  # noqa: E402
import make_demo_db  # noqa: E402


def deck_data(html):
    m = re.search(r"const D = (\{.*?\});\n", html, re.S)
    return json.loads(m.group(1).replace("<\\/", "</"))


class SmokeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.db_dir = os.path.join(cls.tmp, "db")
        make_demo_db.build(cls.db_dir)

    def run_cli(self, *extra):
        out = os.path.join(self.tmp, "out")
        args = ["--db-dir", self.db_dir, "--contacts", "none", "--names",
                os.path.join(self.db_dir, "names.json"), "--year", "2026", "--out", out, "--no-open", *extra]
        with redirect_stdout(io.StringIO()):
            gw.main(args)
        path = os.path.join(out, "beach-house-crew-2026", "index.html")
        with open(path, encoding="utf-8") as f:
            return f.read()

    def test_deck(self):
        html = self.run_cli("--chat", "Beach House")
        d = deck_data(html)
        self.assertEqual(d["chat"], "Beach House Crew")
        self.assertGreater(d["total"], 1000)
        self.assertGreater(d["reactions"], 100)
        self.assertEqual({p["label"] for p in d["people"]},
                         {"Alex Rivera", "Sam Chen", "Jordan Patel", "Taylor Brooks", "You"})
        titles = {a["title"] for a in d["awards"]}
        self.assertTrue({"Yapper of the Year", "Driest Texter", "Class Clown"} <= titles)
        self.assertEqual(d["top"][0]["n"], 4)            # the planted unanimous message
        self.assertIsNotNone(d["top"][0]["text"])
        self.assertIn("Beach House Crew · 2026 Wrapped", html)
        self.assertNotIn("<<TEMPLATE>>", html)

    def test_no_quotes(self):
        d = deck_data(self.run_cli("--chat", "1", "--no-quotes"))
        self.assertTrue(all(t["text"] is None for t in d["top"]))

    def test_me_name(self):
        d = deck_data(self.run_cli("--chat", "Beach House", "--me", "Jamie"))
        self.assertIn("Jamie", {p["label"] for p in d["people"]})
        self.assertFalse(any(p["me"] for p in d["people"]))

    def test_list_chats(self):
        with redirect_stdout(io.StringIO()):
            con, tmp = gw.open_db(self.db_dir)
        try:
            chats = gw.list_chats(con, {"5550100001": "Alex Rivera"}, 2026)
        finally:
            con.close()
        self.assertEqual(chats[0]["name"], "Beach House Crew")
        self.assertEqual(len(chats), 1)                  # unnamed chat has no 2026 messages

    def test_attributed_body(self):
        blob = make_demo_db.attributed("hello there 👋")
        self.assertEqual(gw.decode_attributed(blob), "hello there 👋")

    def test_web_template_in_sync(self):
        path = os.path.join(os.path.dirname(HERE), "docs", "app", "deck-template.html")
        with open(path, encoding="utf-8") as f:
            self.assertEqual(f.read(), gw.TEMPLATE, "run scripts/sync_web_template.py")

    def test_handles(self):
        self.assertEqual(gw.norm_handle("+1 (555) 010-0001"), "5550100001")
        self.assertEqual(gw.norm_handle("Someone@Example.com"), "someone@example.com")


if __name__ == "__main__":
    unittest.main()
