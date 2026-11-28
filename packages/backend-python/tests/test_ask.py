"""Asking the reporter (contract v4, 3.4.0): ask, answer, note, read, and the one reminder.

Every scenario runs on all three stores. A fake notifier stands in for ACS.
"""
from __future__ import annotations

import json
import time

import pytest
from flask import Flask

from bug_report import create_blueprint
from bug_report.ask import reply_url, send_reminders
from bug_report.email import Notice, render
from bug_report.store import AuditEntry, BugRecord, Conflict

ANA = {"email": "ana.reporter@example.com", "name": "Ana Reporter"}     # files reports
SAM = {"email": "sam.triager@example.com", "name": "Sam Triager"}       # an admin
BOB = {"email": "bob.other@example.com", "name": "Bob Other"}           # neither
PEOPLE = {"ana": ANA, "sam": SAM, "bob": BOB}
WEEK = 7 * 86400


class FakeNotifier:
    def __init__(self, fail=None):
        self.sent: list[Notice] = []
        self.fail = fail

    def __call__(self, notice):
        if self.fail:
            raise self.fail
        self.sent.append(notice)
        return "msg-1"


def make(store, notifier):
    app = Flask(__name__)
    app.register_blueprint(create_blueprint(
        store=store, notifier=notifier, app_url="https://app.example/",
        is_admin=lambda r: r.headers.get("X-As") == "sam",
        actor_identity=lambda r: PEOPLE.get(r.headers.get("X-As", ""), "")))
    return app.test_client()


def as_(who):
    return {"X-As": who}


def file_as_ana(c, url="https://sv.example/day?machine=7#top"):
    r = c.post("/bugs", json={"details": "Add SKU to the graph", "metaUrl": url}, headers=as_("ana"))
    assert r.status_code == 201
    return r.get_json()["id"]


def ask(c, bid, q="Which graph: the day history or the timeline?", who="sam"):
    return c.post(f"/bugs/{bid}/ask", json={"question": q}, headers=as_(who))


def conversation(c, bid):
    return [(a["kind"], a["note"]) for a in c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["audit"]
            if a["kind"]]


# ----- ask ---------------------------------------------------------------------

def test_ask_records_the_question_marks_the_wait_and_emails_once(any_store):
    n = FakeNotifier()
    c = make(any_store, n)
    bid = file_as_ana(c)
    r = ask(c, bid)
    assert r.status_code == 200, r.get_json()
    body = r.get_json()
    assert body["status"] == "open"                                # the status never moves
    assert body["awaiting"] == "reporter" and body["awaitingSince"]
    assert body["notified"] == {"ok": True, "to": ANA["email"]}
    q = [a for a in body["audit"] if a["kind"] == "question"]
    assert len(q) == 1 and q[0]["note"] == "Which graph: the day history or the timeline?"
    assert (q[0]["changedBy"], q[0]["fromStatus"], q[0]["toStatus"]) == (SAM["email"], "open", "open")
    assert body["audit"][-1]["note"] == f"emailed Ana Reporter <{ANA['email']}>" and body["audit"][-1]["kind"] is None
    assert len(n.sent) == 1
    s = n.sent[0]
    assert (s.about, s.to_email, s.closer_email, s.closer_name) == ("question", ANA["email"], SAM["email"], "Sam Triager")
    assert s.note == "Which graph: the day history or the timeline?"
    assert s.reply_url == f"https://sv.example/day?machine=7&report={bid}&reply=1#top"


def test_a_failed_send_keeps_the_question_and_is_its_own_row(any_store):
    c = make(any_store, FakeNotifier(fail=RuntimeError("mail server said no")))
    bid = file_as_ana(c)
    body = ask(c, bid).get_json()
    assert body["awaiting"] == "reporter"
    assert body["notified"] == {"ok": False, "to": ANA["email"], "error": "mail server said no"}
    assert [a["kind"] for a in body["audit"]][-2:] == ["question", None]
    assert "failed: mail server said no" in body["audit"][-1]["note"]


@pytest.mark.parametrize("case", ["not-admin", "closed", "no-address", "no-mailer", "empty", "too-long", "missing"])
def test_ask_is_refused(any_store, case):
    n = None if case == "no-mailer" else FakeNotifier()
    c = make(any_store, n)
    if case == "no-address":
        bid = c.post("/bugs", json={"details": "anon"}).get_json()["id"]       # nobody signed in
    else:
        bid = file_as_ana(c)
    q = {"empty": "  ", "too-long": "x" * 2001}.get(case, "why?")
    if case == "closed":
        c.patch(f"/bugs/{bid}", json={"status": "declined", "note": "no"}, headers=as_("sam"))
    if case == "missing":
        bid = "bug-20260101-000000-abcdef"
    r = ask(c, bid, q, who="ana" if case == "not-admin" else "sam")
    expected = {"not-admin": 403, "closed": 409, "no-address": 409, "no-mailer": 409,
                "empty": 400, "too-long": 400, "missing": 404}[case]
    assert r.status_code == expected
    if case != "missing":
        rec = c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()
        assert rec["awaiting"] is None and not [a for a in rec["audit"] if a["kind"]]
    assert not (n and n.sent)


def test_a_question_of_exactly_the_limit_is_kept_whole(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    assert ask(c, bid, "y" * 2000).status_code == 200
    assert conversation(c, bid) == [("question", "y" * 2000)]


# ----- answer --------------------------------------------------------------------

def test_the_reporter_answers_and_the_wait_ends(any_store):
    n = FakeNotifier()
    c = make(any_store, n)
    bid = file_as_ana(c)
    ask(c, bid)
    r = c.post(f"/bugs/{bid}/answer", json={"answer": "The day history."}, headers=as_("ana"))
    assert r.status_code == 200, r.get_json()
    body = r.get_json()
    assert (body["awaiting"], body["awaitingSince"], body["unread"], body["status"]) == (None, None, "answer", "open")
    assert conversation(c, bid) == [("question", "Which graph: the day history or the timeline?"),
                                    ("answer", "The day history.")]
    ans = c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["audit"][-1]
    assert (ans["changedBy"], ans["changedByName"]) == (ANA["email"], "Ana Reporter")
    assert len(n.sent) == 1                                          # the answer emails nobody


@pytest.mark.parametrize("who", ["bob", "sam", ""])
def test_anyone_but_the_reporter_gets_the_404_a_missing_report_gets(any_store, who):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    ask(c, bid)
    missing = c.post("/bugs/bug-20260101-000000-abcdef/answer", json={"answer": "x"}, headers=as_("ana"))
    for route, key in (("answer", "answer"), ("note", "note")):
        r = c.post(f"/bugs/{bid}/{route}", json={key: "x"}, headers=as_(who))
        assert (r.status_code, r.get_json()) == (missing.status_code, missing.get_json()) == (404, {"error": "not found"})
    assert c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["awaiting"] == "reporter"


def test_an_answer_with_no_question_waiting_is_refused(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    r = c.post(f"/bugs/{bid}/answer", json={"answer": "unprompted"}, headers=as_("ana"))
    assert r.status_code == 409 and "note" in r.get_json()["error"]


def test_the_reporters_address_compares_without_case(any_store):
    c = make(any_store, FakeNotifier())
    r = c.post("/bugs", json={"details": "x"}, headers=as_("ana"))
    bid = r.get_json()["id"]
    rec = any_store.get_bug(bid)                     # the stored address in upper case
    rec.actor_email = ANA["email"].upper()
    any_store.put_bug(rec, None)
    assert c.post(f"/bugs/{bid}/note", json={"note": "hi"}, headers=as_("ana")).status_code == 200


# ----- note and read ---------------------------------------------------------------

def test_a_note_at_any_time_floats_the_report_and_emails_nobody(any_store):
    n = FakeNotifier()
    c = make(any_store, n)
    bid = file_as_ana(c)
    c.patch(f"/bugs/{bid}", json={"status": "triaged"}, headers=as_("sam"))
    r = c.post(f"/bugs/{bid}/note", json={"note": "It happens on machine 9 too."}, headers=as_("ana"))
    assert r.status_code == 200 and r.get_json()["unread"] == "note"
    assert r.get_json()["awaiting"] is None
    assert conversation(c, bid) == [("note", "It happens on machine 9 too.")]
    row = next(b for b in c.get("/bugs?days=1", headers=as_("sam")).get_json()["bugs"] if b["id"] == bid)
    assert row["unread"] == "note"
    assert n.sent == []


def test_a_closed_report_takes_no_note(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    c.patch(f"/bugs/{bid}", json={"status": "declined", "note": "won't"}, headers=as_("sam"))
    assert c.post(f"/bugs/{bid}/note", json={"note": "but"}, headers=as_("ana")).status_code == 409


def test_read_clears_unread_without_an_audit_row(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    c.post(f"/bugs/{bid}/note", json={"note": "more"}, headers=as_("ana"))
    rows = len(c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["audit"])
    assert c.post(f"/bugs/{bid}/read", headers=as_("ana")).status_code == 403
    for _ in range(2):                                                     # idempotent
        r = c.post(f"/bugs/{bid}/read", headers=as_("sam"))
        assert r.status_code == 200 and r.get_json()["unread"] is None
    assert len(r.get_json()["audit"]) == rows
    assert c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["unread"] is None   # stored, not just answered


def test_closing_clears_the_wait(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    ask(c, bid)
    c.patch(f"/bugs/{bid}", json={"status": "declined", "note": "duplicate"}, headers=as_("sam"))
    rec = c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()
    assert (rec["awaiting"], rec["awaitingSince"]) == (None, None)
    assert c.post(f"/bugs/{bid}/answer", json={"answer": "late"}, headers=as_("ana")).status_code == 409
    # triaging is not closing: the wait stays
    bid2 = file_as_ana(c)
    ask(c, bid2)
    c.patch(f"/bugs/{bid2}", json={"status": "triaged"}, headers=as_("sam"))
    assert c.get(f"/bugs/{bid2}", headers=as_("sam")).get_json()["awaiting"] == "reporter"


# ----- v3 records read back with the new fields null ----------------------------------

def test_a_v3_record_and_audit_row_read_back_with_the_new_fields_null(any_store):
    v3 = {"id": "bug-20261008-085736-1587da", "title": "t", "details": "d", "tags": ["bug"], "status": "open",
          "added_by": "web", "actor_email": ANA["email"], "added_at": "2026-10-08T08:57:36.000000Z",
          "app": "stoppages", "kind": "feature", "area": None, "priority": None, "owner": None,
          "parent_id": None, "duplicate_of": None}
    row = {"changedAt": v3["added_at"], "changedBy": "web", "fromStatus": None, "toStatus": "open", "note": "filed"}
    _write_raw_v3(any_store, v3, row)                 # exactly what a 3.3.0 server left: no v4 keys at all
    c = make(any_store, FakeNotifier())
    rec = c.get(f"/bugs/{v3['id']}", headers=as_("sam")).get_json()
    assert (rec["awaiting"], rec["awaitingSince"], rec["unread"]) == (None, None, None)
    assert rec["audit"][0]["kind"] is None


def _write_raw_v3(store, rec: dict, audit_row: dict):
    """Store a record and an audit row as 3.3.0 wrote them, bypassing this version's dataclasses."""
    from bug_report import FilesystemStore, InMemoryStore
    if isinstance(store, InMemoryStore):
        store.put_bug(BugRecord.from_dict(rec), None)
        store.append_audit(rec["id"], AuditEntry(changed_at=audit_row["changedAt"], to_status="open", note="filed"))
    elif isinstance(store, FilesystemStore):
        (store.root / f"{rec['id']}.json").write_text(json.dumps(rec))
        (store.root / f"{rec['id']}.audit.jsonl").write_text(json.dumps(audit_row) + "\n")
    else:   # PostgresStore: the jsonb as the 3.3.0 store wrote it
        from psycopg.types.json import Jsonb

        def go(cur):
            cur.execute("INSERT INTO reports(id, app, kind, status, added_at, record) VALUES(%s,%s,%s,%s,now(),%s)",
                        (rec["id"], rec["app"], rec["kind"], rec["status"], Jsonb(rec)))
            cur.execute("INSERT INTO report_audit(id, seq, entry) VALUES(%s, 1, %s)", (rec["id"], Jsonb(audit_row)))
        store._run(go)


# ----- the store's compare-and-set (the reminder's claim) --------------------------------

def test_update_bug_with_expect_writes_only_when_the_record_still_matches(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    ask(c, bid)
    since = any_store.get_bug(bid).awaiting_since
    any_store.update_bug(bid, changes={"reminded_at": "now"}, expect={"awaiting_since": since, "reminded_at": None})
    assert any_store.get_bug(bid).reminded_at == "now"
    with pytest.raises(Conflict):
        any_store.update_bug(bid, changes={"reminded_at": "again"}, expect={"reminded_at": None})
    assert any_store.get_bug(bid).reminded_at == "now"


# ----- the one reminder -------------------------------------------------------------------

def test_one_reminder_after_seven_days_then_nothing_more(any_store):
    n = FakeNotifier()
    c = make(any_store, n)
    bid = file_as_ana(c)
    ask(c, bid)
    assert send_reminders(any_store, n, app_url="https://app.example/", now=time.time() + WEEK - 60) == []
    done = send_reminders(any_store, n, app_url="https://app.example/", now=time.time() + WEEK + 60)
    assert done == [{"id": bid, "ok": True, "to": ANA["email"]}]
    reminder = n.sent[-1]
    assert (reminder.about, reminder.note, reminder.closer_email) == (
        "reminder", "Which graph: the day history or the timeline?", SAM["email"])
    assert reminder.reply_url.endswith(f"report={bid}&reply=1#top")
    assert send_reminders(any_store, n, now=time.time() + 3 * WEEK) == []     # once, ever, per question
    assert len(n.sent) == 2
    last = c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["audit"][-1]
    assert (last["note"], last["changedBy"], last["kind"]) == (f"reminded Ana Reporter <{ANA['email']}>", "reminder", None)


def test_no_reminder_once_answered_or_closed(any_store):
    n = FakeNotifier()
    c = make(any_store, n)
    answered, closed = file_as_ana(c), file_as_ana(c)
    ask(c, answered), ask(c, closed)
    c.post(f"/bugs/{answered}/answer", json={"answer": "this"}, headers=as_("ana"))
    c.patch(f"/bugs/{closed}", json={"status": "declined", "note": "no"}, headers=as_("sam"))
    assert send_reminders(any_store, n, now=time.time() + 2 * WEEK) == []


def test_asking_again_gets_its_own_reminder(any_store):
    n = FakeNotifier()
    c = make(any_store, n)
    bid = file_as_ana(c)
    ask(c, bid, "first?")
    assert len(send_reminders(any_store, n, now=time.time() + WEEK + 60)) == 1
    ask(c, bid, "second?")
    assert send_reminders(any_store, n, now=time.time() + WEEK - 60) == []    # the second question is new
    done = send_reminders(any_store, n, now=time.time() + WEEK + 60)
    assert len(done) == 1 and n.sent[-1].note == "second?"


def test_a_failed_reminder_is_recorded_and_not_retried(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    ask(c, bid)
    broken = FakeNotifier(fail=RuntimeError("quota"))
    done = send_reminders(any_store, broken, now=time.time() + WEEK + 60)
    assert done == [{"id": bid, "ok": False, "to": ANA["email"], "error": "quota"}]
    assert "reminder to Ana Reporter" in any_store.list_audit(bid)[-1].note
    assert send_reminders(any_store, FakeNotifier(), now=time.time() + 2 * WEEK) == []


def test_no_notifier_claims_nothing(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    ask(c, bid)
    assert send_reminders(any_store, None, now=time.time() + 2 * WEEK) == []
    assert any_store.get_bug(bid).reminded_at is None                     # nobody's one reminder used up


# ----- the email itself ---------------------------------------------------------------------

def _notice(**kw):
    base = dict(to_email=ANA["email"], to_name="Ana Reporter", title="Add <SKU> info", note="Which <b>graph</b>?",
                status="open", bug_id="bug-20261008-085736-1587da", closer_email=SAM["email"],
                closer_name="Sam Triager", about="question", reply_url="https://sv.example/day?report=x&reply=1")
    base.update(kw)
    return Notice(**base)


def test_the_question_email_escapes_and_links_the_reply_box():
    subject, html = render(_notice())
    assert subject == "A question about your report: Add <SKU> info"
    assert "Hi Ana," in html and "Sam Triager has a question" in html
    assert "Which &lt;b&gt;graph&lt;/b&gt;?" in html and "<b>graph" not in html
    assert '<a href="https://sv.example/day?report=x&amp;reply=1">Answer the question</a>' in html


def test_the_reminder_email_says_it_is_still_waiting():
    subject, html = render(_notice(about="reminder"))
    assert subject == "Reminder: a question about your report: Add <SKU> info"
    assert "7 days ago, and is still waiting" in html


def test_no_reply_link_says_where_to_answer_instead():
    _, html = render(_notice(reply_url=""))
    assert "Answer the question" not in html and "🐞 button" in html


def test_the_reply_link_replaces_an_old_report_parameter_and_falls_back_to_the_app():
    bug = BugRecord(id="bug-20261008-085736-1587da", title="t", details="d", tags=[], status="open",
                    added_by="web", actor_email="a@x", added_at="", meta_url="https://a.example/p?report=old&x=1")
    assert reply_url(bug) == "https://a.example/p?x=1&report=bug-20261008-085736-1587da&reply=1"
    bug.meta_url = "about:blank"
    assert reply_url(bug, "https://app.example/") == "https://app.example/?report=bug-20261008-085736-1587da&reply=1"
    assert reply_url(bug) == ""


# ----- races the review found (2026-11-28) ---------------------------------------------------

def test_read_with_seen_keeps_a_note_written_after_the_triager_looked(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    c.post(f"/bugs/{bid}/note", json={"note": "first"}, headers=as_("ana"))
    shown = c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()            # what the triager opened
    seen = [a for a in shown["audit"] if a["kind"] == "note"][-1]["changedAt"]
    c.post(f"/bugs/{bid}/note", json={"note": "second, while they read"}, headers=as_("ana"))
    r = c.post(f"/bugs/{bid}/read", json={"seen": seen}, headers=as_("sam"))
    assert r.status_code == 409
    assert c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["unread"] == "note"     # still floats up
    latest = [a for a in c.get(f"/bugs/{bid}", headers=as_("sam")).get_json()["audit"] if a["kind"] == "note"][-1]
    r = c.post(f"/bugs/{bid}/read", json={"seen": latest["changedAt"]}, headers=as_("sam"))
    assert r.status_code == 200 and r.get_json()["unread"] is None


def test_closing_ends_a_wait_the_close_did_not_see(any_store):
    """An ask landing between the PATCH's read and its write must not leave a closed report waiting."""
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    stale = any_store.get_bug(bid)                     # what the PATCH read: nothing awaited
    ask(c, bid)                                        # the ask lands
    real_get = any_store.get_bug
    reads = []   # the route's own read is stale; the store's read inside its atomic write is real
    any_store.get_bug = lambda i: (reads.append(i) or stale) if i == bid and not reads else real_get(i)
    try:
        assert c.patch(f"/bugs/{bid}", json={"status": "declined", "note": "no"}, headers=as_("sam")).status_code == 200
    finally:
        any_store.get_bug = real_get
    assert any_store.get_bug(bid).awaiting is None


def test_an_ask_that_races_a_close_is_refused(any_store):
    c = make(any_store, FakeNotifier())
    bid = file_as_ana(c)
    stale = any_store.get_bug(bid)                     # what the ask read: open
    c.patch(f"/bugs/{bid}", json={"status": "declined", "note": "no"}, headers=as_("sam"))
    real_get = any_store.get_bug
    reads = []   # the route's own read is stale; the store's read inside its atomic write is real
    any_store.get_bug = lambda i: (reads.append(i) or stale) if i == bid and not reads else real_get(i)
    try:
        r = ask(c, bid)
    finally:
        any_store.get_bug = real_get
    assert r.status_code == 409
    assert any_store.get_bug(bid).awaiting is None
