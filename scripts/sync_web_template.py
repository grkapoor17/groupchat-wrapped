#!/usr/bin/env python3
"""Write the deck template embedded in groupchat_wrapped.py to docs/app/ for the website.

Run after editing TEMPLATE in groupchat_wrapped.py. tests/test_smoke.py fails if they drift."""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import groupchat_wrapped as gw  # noqa: E402

out = os.path.join(ROOT, "docs", "app", "deck-template.html")
with open(out, "w", encoding="utf-8") as f:
    f.write(gw.TEMPLATE)
print("wrote", out)
