#!/usr/bin/env python3
"""Seed a throwaway IMAP mailbox with synthetic mail for the engine spike.

Nothing is sent: every message is written with IMAP APPEND. Output is
deterministic (fixed RNG seed and fixed "now"), so a reseed gives the same
mailbox. A manifest of what was seeded is written next to this script, for
the spike to check its bundles against.

Reads TEST_IMAP_HOST, TEST_IMAP_PORT, TEST_IMAP_USER, TEST_IMAP_PASS from the
environment or from ../.env. It refuses to run unless the user name contains
"sweeper-test". --reset deletes EVERYTHING in INBOX, Receipts and Archive, not
only seeded mail: point it at a throwaway mailbox only.

    python3 scripts/seed-test-mailbox.py            # seed (refuses if not empty)
    python3 scripts/seed-test-mailbox.py --reset    # empty INBOX, Receipts, Archive; reseed

Authentication-Results headers here are fabricated: they test parsing and the
DKIM gate's logic, not real DKIM verification.
"""
import imaplib
import json
import os
import random
import sys
import time
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import format_datetime
from pathlib import Path

SEED = 42
NOW = datetime(2026, 11, 1, 12, 0, tzinfo=timezone.utc)
FOLDERS = ["INBOX", "Receipts", "Archive"]
HERE = Path(__file__).resolve().parent
MANIFEST = HERE / "seed-test-mailbox.manifest.json"

rng = random.Random(SEED)
TO = "sweeper-test@mail.example"  # replaced with TEST_IMAP_USER in main()


def load_env():
    env = dict(os.environ)
    dotenv = HERE.parent / ".env"
    if dotenv.exists():
        for line in dotenv.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                env.setdefault(k.strip(), v.strip())
    return env


# --- sender catalogue -------------------------------------------------------
# kind: newsletter | spammy | personal | notification | receipt
# unsub: None | "https" | "mailto" | "both"; one_click: List-Unsubscribe-Post
# dkim: "aligned" (pass, d= From domain) | "unaligned" (pass, other d=) | "fail" | "none"
SENDERS = [
    dict(key="shopnews", name="Shop Weekly", addr="news@shop-weekly.example", kind="newsletter",
         count=40, unsub="both", one_click=True, dkim="aligned", read=0.05,
         subjects=["{n}% off everything this weekend", "New arrivals: autumn collection",
                   "Your basket misses you", "Last chance: sale ends tonight"]),
    dict(key="technews", name="Tech Digest", addr="digest@techdigest.example", kind="newsletter",
         count=30, unsub="https", one_click=True, dkim="aligned", read=0.6,
         subjects=["Tech Digest #{n}: what happened this week", "Tech Digest #{n}"]),
    dict(key="travel", name="Fly Cheap", addr="deals@flycheap.example", kind="newsletter",
         count=35, unsub="https", one_click=False, dkim="aligned", read=0.0,
         subjects=["Flights from {n} PLN", "Weekend getaways under {n} EUR"]),
    dict(key="charity", name="Save The Forests", addr="hello@savetheforests.example", kind="newsletter",
         count=12, unsub="mailto", one_click=False, dkim="aligned", read=0.3,
         subjects=["Our {n}th tree this month", "Thank you for your support"]),
    dict(key="esp", name="Local Bakery", addr="bakery@local-bakery.example", kind="newsletter",
         count=15, unsub="both", one_click=True, dkim="unaligned", read=0.2,
         dkim_domain="mailer-esp.example",
         subjects=["Fresh bread on Saturday", "Bakery news #{n}"]),
    dict(key="pl", name="Sklep Łódź", addr="sklep@sklep-lodz.example", kind="newsletter",
         count=18, unsub="https", one_click=True, dkim="aligned", read=0.1,
         subjects=["Zniżka {n}% na wszystko — tylko dziś!", "Nowości w sklepie: żółte kurtki"]),
    dict(key="spam1", name="Crypto Winner", addr="win@crypto-prize.example", kind="spammy",
         count=25, unsub="https", one_click=False, dkim="fail", read=0.0,
         subjects=["You have WON {n} BTC!!!", "Claim your prize now", "URGENT: account verification"]),
    dict(key="spam2", name="Pharmacy", addr="offers@cheap-pills.example", kind="spammy",
         count=20, unsub="mailto", one_click=False, dkim="none", read=0.0,
         subjects=["Best prices {n}", "Discreet delivery"]),
    dict(key="gitnotif", name="Code Host", addr="notifications@codehost.example", kind="notification",
         count=60, unsub="https", one_click=False, dkim="aligned", read=0.7,
         list_id="<project.codehost.example>",
         subjects=["[project] Issue #{n}: build fails on arm64", "[project] PR #{n} merged",
                   "Re: [project] Issue #{n}: build fails on arm64"]),
    dict(key="calendar", name="Calendar", addr="calendar-noreply@calendar.example", kind="notification",
         count=25, unsub=None, one_click=False, dkim="aligned", read=0.9,
         subjects=["Reminder: standup at 09:30", "Invitation: 1:1 ({n})"]),
    dict(key="bank", name="My Bank", addr="no-reply@mybank.example", kind="receipt",
         count=24, unsub=None, one_click=False, dkim="aligned", read=0.8, folder="Receipts",
         subjects=["Your statement for month {n}", "Card payment confirmation"]),
    dict(key="shopreceipt", name="Shop Weekly Orders", addr="orders@shop-weekly.example", kind="receipt",
         count=10, unsub=None, one_click=False, dkim="aligned", read=1.0, folder="Receipts",
         subjects=["Order #{n} confirmed", "Order #{n} shipped"]),
    dict(key="alice", name="Alice Example", addr="alice@friends.example", kind="personal",
         count=20, unsub=None, one_click=False, dkim="aligned", read=1.0,
         subjects=["Dinner on Friday?", "Re: Dinner on Friday?", "Photos from the trip"]),
    dict(key="bob", name="Bob Example", addr="bob@work.example", kind="personal",
         count=15, unsub=None, one_click=False, dkim="aligned", read=0.9,
         subjects=["Quarterly report draft", "Re: Quarterly report draft", "Contract for review"]),
]

BIG_ATTACHMENT_SENDERS = {"bob": 6, "alice": 5, "shopnews": 2}  # how many mails get a big attachment


def msgid(idstring, dom):
    """A fixed Message-ID, so a reseed writes the same IDs."""
    return f"<{idstring}@{dom}>"


def ok(resp, what):
    """imaplib returns NO instead of raising; stop rather than record mail that wasn't written."""
    if resp[0] != "OK":
        sys.exit(f"{what} failed: {resp}")
    return resp


def wire(m):
    """The bytes the server stores (CRLF line ends), so sizes match RFC822.SIZE."""
    return m.as_bytes(policy=m.policy.clone(linesep="\r\n"))


def auth_results(s):
    dom = s["addr"].split("@")[1]
    if s["dkim"] == "none":
        return None
    if s["dkim"] == "fail":
        return f"mx.test.example; dkim=fail header.d={dom}; spf=softfail; dmarc=fail header.from={dom}"
    d = s.get("dkim_domain", dom) if s["dkim"] == "unaligned" else dom
    dmarc = "pass" if s["dkim"] == "aligned" else "none"
    return f"mx.test.example; dkim=pass header.d={d} header.s=s1; spf=pass; dmarc={dmarc} header.from={dom}"


def build(s, i, when):
    m = EmailMessage()
    dom = s["addr"].split("@")[1]
    subj = rng.choice(s["subjects"]).format(n=rng.randint(2, 90))
    m["From"] = f'{s["name"]} <{s["addr"]}>'
    m["To"] = f"Sweeper Test <{TO}>"
    m["Subject"] = subj
    m["Date"] = format_datetime(when)
    m["Message-ID"] = msgid(f'{s["key"]}{i}', dom)
    ar = auth_results(s)
    if ar:
        m["Authentication-Results"] = ar
    if s["kind"] in ("newsletter", "spammy") or s.get("list_id"):
        m["List-Id"] = s.get("list_id", f'{s["name"]} <{s["key"]}.list.{dom}>')
    u = s["unsub"]
    if u:
        parts = []
        if u in ("https", "both"):
            parts.append(f"<https://{dom}/unsubscribe?u=sweeper-test&l={s['key']}>")
        if u in ("mailto", "both"):
            parts.append(f"<mailto:unsubscribe@{dom}?subject=unsubscribe>")
        m["List-Unsubscribe"] = ", ".join(parts)
        if s["one_click"]:
            m["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
    text = f"Hello,\n\n{subj}\n\nThis is synthetic test mail #{i} from {s['name']}.\n"
    if s["kind"] in ("newsletter", "spammy"):
        m.set_content(text)
        m.add_alternative(f"<html><body><h1>{subj}</h1><p>Synthetic test mail #{i}.</p>"
                          f"<img src='https://{dom}/pixel.gif'></body></html>", subtype="html")
    else:
        m.set_content(text)
    return m


def big_attachment(m, key, i):
    size = rng.randint(1_000_000, 4_000_000)
    blob = rng.randbytes(size)
    m.add_attachment(blob, maintype="application", subtype="pdf", filename=f"{key}-document-{i}.pdf")
    return size


def edge_cases():
    """Messages that exercise parser corners. Returns (folder, msg, flags, when, label)."""
    out = []
    # no Message-ID
    m = EmailMessage(); m["From"] = "Ghost <ghost@nowhere.example>"; m["To"] = TO
    m["Subject"] = "Message without a Message-ID"; m["Date"] = format_datetime(NOW - timedelta(days=3))
    m.set_content("No Message-ID header on purpose.\n")
    out.append(("INBOX", m, "", NOW - timedelta(days=3), "no-message-id"))
    # HTML only
    m = EmailMessage(); m["From"] = "Html Only <html@htmlonly.example>"; m["To"] = TO
    m["Subject"] = "HTML-only body"; m["Date"] = format_datetime(NOW - timedelta(days=5))
    m["Message-ID"] = msgid("htmlonly", "htmlonly.example")
    m.set_content("<html><body><p>Only <b>HTML</b> here.</p><script>alert(1)</script></body></html>", subtype="html")
    out.append(("INBOX", m, "", NOW - timedelta(days=5), "html-only"))
    # very long subject
    m = EmailMessage(); m["From"] = "Verbose <long@verbose.example>"; m["To"] = TO
    m["Subject"] = "A very long subject " + "that keeps going " * 25; m["Date"] = format_datetime(NOW - timedelta(days=8))
    m["Message-ID"] = msgid("longsubj", "verbose.example")
    m.set_content("Long subject test.\n")
    out.append(("INBOX", m, "", NOW - timedelta(days=8), "long-subject"))
    # same Message-ID in two folders (label-like copy, dedup gate)
    mid = msgid("dupe", "friends.example")
    for folder in ("INBOX", "Archive"):
        m = EmailMessage(); m["From"] = "Alice Example <alice@friends.example>"; m["To"] = TO
        m["Subject"] = "Same message in two folders"; m["Date"] = format_datetime(NOW - timedelta(days=12))
        m["Message-ID"] = mid; m["Authentication-Results"] = auth_results(SENDERS[12])
        m.set_content("This message exists in INBOX and Archive with the same Message-ID.\n")
        out.append((folder, m, "\\Seen", NOW - timedelta(days=12), "duplicate-message-id"))
    # From display name spoofing a known brand, different domain
    m = EmailMessage(); m["From"] = '"My Bank" <security@mybank-alerts.example>'; m["To"] = TO
    m["Subject"] = "Your account is locked"; m["Date"] = format_datetime(NOW - timedelta(days=1))
    m["Message-ID"] = msgid("spoof", "mybank-alerts.example")
    m["Authentication-Results"] = "mx.test.example; dkim=none; spf=fail; dmarc=fail header.from=mybank-alerts.example"
    m.set_content("Click here to unlock.\n")
    out.append(("INBOX", m, "", NOW - timedelta(days=1), "display-name-spoof"))
    return out


def main():
    random.seed(SEED)  # MIME boundaries come from the global RNG
    env = load_env()
    global TO
    host, user = env["TEST_IMAP_HOST"], env["TEST_IMAP_USER"]
    TO = user
    if "sweeper-test" not in user:
        sys.exit(f"refusing: {user} doesn't look like the throwaway test mailbox")
    c = imaplib.IMAP4_SSL(host, int(env.get("TEST_IMAP_PORT", 993)))
    c.login(user, env["TEST_IMAP_PASS"])

    existing = {l.decode().rsplit(' "." ', 1)[-1].strip('"') for l in c.list()[1]}
    for f in FOLDERS:
        if f not in existing:
            ok(c.create(f), f"CREATE {f}")
    if "--reset" in sys.argv:
        for f in FOLDERS:
            if int(ok(c.select(f), f"SELECT {f}")[1][0]) > 0:
                ok(c.store("1:*", "+FLAGS.SILENT", "(\\Deleted)"), f"STORE in {f}")
                ok(c.expunge(), f"EXPUNGE {f}")
    else:
        for f in FOLDERS:
            if int(ok(c.select(f), f"SELECT {f}")[1][0]) > 0:
                sys.exit(f"{f} is not empty; run with --reset to wipe and reseed")

    manifest = {"seed": SEED, "now": NOW.isoformat(),
                "note": "Sender counts leave out the edge cases, which are listed separately with their sender.",
                "senders": [], "edge_cases": []}
    total, total_bytes = 0, 0
    for s in SENDERS:
        folder = s.get("folder", "INBOX")
        n_big = BIG_ATTACHMENT_SENDERS.get(s["key"], 0)
        seen = big = 0
        for i in range(s["count"]):
            when = NOW - timedelta(days=rng.uniform(0, 730), minutes=rng.randint(0, 1439))
            m = build(s, i, when)
            if i < n_big:
                big_attachment(m, s["key"], i); big += 1
            flags = []
            if rng.random() < s["read"]:
                flags.append("\\Seen"); seen += 1
            if s["kind"] == "personal" and rng.random() < 0.15:
                flags.append("\\Flagged")
            raw = wire(m)
            ok(c.append(folder, "(" + " ".join(flags) + ")", imaplib.Time2Internaldate(when.timestamp()), raw),
               f"APPEND to {folder}")
            total += 1; total_bytes += len(raw)
        manifest["senders"].append(dict(
            key=s["key"], address=s["addr"], domain=s["addr"].split("@")[1], kind=s["kind"], folder=folder,
            count=s["count"], seen=seen, with_big_attachment=big, unsubscribe=s["unsub"],
            one_click=s["one_click"], dkim=s["dkim"],
            unsubscribe_offered=bool(s["unsub"]) and s["dkim"] == "aligned"))
    for folder, m, flags, when, label in edge_cases():
        raw = wire(m)
        ok(c.append(folder, f"({flags})", imaplib.Time2Internaldate(when.timestamp()), raw), f"APPEND to {folder}")
        total += 1; total_bytes += len(raw)
        manifest["edge_cases"].append(dict(label=label, folder=folder, sender=str(m["From"]), subject=str(m["Subject"])[:80]))
    manifest["total_messages"] = total
    manifest["total_bytes"] = total_bytes
    for f in FOLDERS:
        manifest.setdefault("folder_counts", {})[f] = int(ok(c.select(f), f"SELECT {f}")[1][0])
    c.logout()
    MANIFEST.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(f"seeded {total} messages, {total_bytes/1e6:.1f} MB; folders {manifest['folder_counts']}")


if __name__ == "__main__":
    t = time.time(); main(); print(f"took {time.time()-t:.0f}s")
