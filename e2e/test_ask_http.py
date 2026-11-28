"""Asking the reporter, over real HTTP (contract v4, backends 3.4.0).

Python only: the Node backend has no mailer and no conversation routes (documented, not ported;
no app runs it since the central store went live). Drives ask -> email -> answer -> read through
a running server with the stand-in mailer, so a break in the wiring fails here.
"""
from __future__ import annotations

import json

import requests

CHRIS = {"X-Test-User": "chris.hamblin@helloleap.ai", "X-Test-Name": "Chris Hamblin"}   # files the report
KEN = {"X-Test-User": "ken.moynihan@helloleap.ai", "X-Test-Name": "Ken Moynihan"}       # asks


def _sent(outbox) -> list[dict]:
    return [json.loads(line) for line in outbox.read_text().splitlines()] if outbox.exists() else []


def test_ask_email_answer_and_read_over_http(python_mailer_server):
    base, outbox = python_mailer_server
    bid = requests.post(base, json={"title": "Add SKU to the graph", "details": "d",
                                    "metaUrl": "https://sv.example/day"}, headers=CHRIS, timeout=5).json()["id"]
    before = len(_sent(outbox))

    asked = requests.post(f"{base}/{bid}/ask", json={"question": "Which graph?"}, headers=KEN, timeout=5)
    assert asked.status_code == 200, asked.text
    assert (asked.json()["status"], asked.json()["awaiting"]) == ("open", "reporter")
    n = _sent(outbox)[before:]
    assert len(n) == 1
    assert (n[0]["about"], n[0]["note"], n[0]["to_email"], n[0]["closer_email"]) == (
        "question", "Which graph?", "chris.hamblin@helloleap.ai", "ken.moynihan@helloleap.ai")
    assert n[0]["reply_url"] == f"https://sv.example/day?report={bid}&reply=1"

    # someone else's answer is a 404, the same as a missing report
    assert requests.post(f"{base}/{bid}/answer", json={"answer": "x"}, headers=KEN, timeout=5).status_code == 404
    ans = requests.post(f"{base}/{bid}/answer", json={"answer": "The day history."}, headers=CHRIS, timeout=5)
    assert ans.status_code == 200, ans.text
    assert (ans.json()["awaiting"], ans.json()["unread"]) == (None, "answer")
    row = next(b for b in requests.get(f"{base}?days=1", timeout=5).json()["bugs"] if b["id"] == bid)
    assert row["unread"] == "answer"
    assert requests.post(f"{base}/{bid}/read", headers=KEN, timeout=5).json()["unread"] is None
    kinds = [(a["kind"], a["note"]) for a in requests.get(f"{base}/{bid}", timeout=5).json()["audit"] if a["kind"]]
    assert kinds == [("question", "Which graph?"), ("answer", "The day history.")]
    assert len(_sent(outbox)) == before + 1          # the answer emailed nobody
