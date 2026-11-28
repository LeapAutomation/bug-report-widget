"""Emailing the reporter, and the one reminder of an unanswered question (contract v4, 3.4.0).

The blueprint's routes (close with ``notify``, ``/ask``) and :func:`send_reminders` share
:func:`email_reporter`: the report and its own audit rows are written FIRST, then the
email is sent, and the outcome is one more audit row. A failed send never undoes the
write and never raises.

The service has no scheduler. :func:`send_reminders` is the whole of the reminder: a
scheduled job calls it (once a day is plenty), and it is safe to call as often as you
like. Each question is claimed with an atomic compare-and-set on the record
(``reminded_at`` from null to now) before anything is sent, so two runs never send the
same reminder twice, and a question answered or replaced in the meantime is skipped.
"Atomic" is across processes on ``PostgresStore`` (a row lock); ``FilesystemStore``'s
lock is per process, so run one job at a time there.
"""
from __future__ import annotations

import logging
import time
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from . import contract
from .email import Notice
from .models import now_iso, person_name
from .store import AuditEntry, Conflict, NotFound

log = logging.getLogger(__name__)

#: who the reminder's audit rows say acted: nobody did, the schedule did
REMINDER_ACTOR = "reminder"


def reply_url(bug, app_url: str = "") -> str:
    """The link in a question email: the page the report was filed from (else ``app_url``),
    with ``report=<id>&reply=1`` added to its query, which opens the widget's reply box.
    "" when neither is an http(s) URL."""
    base = next((u for u in (bug.meta_url, app_url) if (u or "").startswith(("http://", "https://"))), "")
    if not base:
        return ""
    parts = urlsplit(base)
    query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k not in ("report", "reply")]
    query += [("report", bug.id), ("reply", "1")]
    return urlunsplit(parts._replace(query=urlencode(query)))


def email_reporter(store, notifier, bug, *, about: str, text: str, by_email: str, by_name: str,
                   changed_by: str, changed_by_name: str, app_url: str = "") -> dict:
    """Send ``bug``'s reporter one email (``about``: closed | question | reminder) and record
    the outcome as an audit row (from = to = the report's status). Returns
    ``{"ok", "to", "error"?}``. Never raises."""
    to = bug.actor_email
    who = person_name(bug.actor_name, to) or "the reporter"
    error = ""
    if notifier is None:
        error = "email is not set up on this server"
    elif not to:
        error = "this report has no address to email"
    else:
        try:
            notifier(Notice(
                to_email=to, to_name=person_name(bug.actor_name, to),
                title=bug.title, note=text.strip(), status=bug.status,
                bug_id=bug.id, filed_at=bug.added_at, page_url=bug.meta_url,
                app_url=app_url, closer_email=by_email, closer_name=person_name(by_name, by_email),
                about=about, reply_url=reply_url(bug, app_url) if about != "closed" else "",
            ))
        except Exception as e:  # noqa: BLE001 — the outcome is recorded, not raised
            log.warning("bug notify (%s): %s: %s", about, bug.id, e)
            error = (str(e) or type(e).__name__)[:200]
    label = f"{who} <{to}>" if to else who
    if about == "reminder":
        note = f"reminder to {label} failed: {error}" if error else f"reminded {label}"
    else:
        note = f"email to {label} failed: {error}" if error else f"emailed {label}"
    store.append_audit(bug.id, AuditEntry(
        changed_at=now_iso(), to_status=bug.status, from_status=bug.status,
        changed_by=changed_by, changed_by_name=changed_by_name, note=note[:500],
    ))
    out = {"ok": not error, "to": to}
    if error:
        out["error"] = error
    return out


def _cutoff_iso(now: float, days: int) -> str:
    # the same shape as now_iso(), so the two compare as text
    return time.strftime("%Y-%m-%dT%H:%M:%S.000000Z", time.gmtime(now - days * 86400))


def send_reminders(store, notifier, *, app_url: str = "", now: float | None = None) -> list[dict]:
    """Remind each reporter whose question has waited ``contract.REMINDER_AFTER_DAYS`` or more, ONCE.

    Looks at every open and triaged report with ``awaiting`` set, ``awaiting_since`` at
    least that old and no reminder yet for that question. Claims each (sets
    ``reminded_at`` only if the question is still the same one and unreminded), then
    emails and writes the outcome to the audit. Returns one ``{"id", "ok", "to",
    "error"?}`` per reminder attempted. A failed send is not retried: one reminder, then
    nothing more, as decided.

    ``notifier`` None: nothing is claimed and nothing is sent (an empty list), so a job
    run where email is not set up does not use up anyone's one reminder.
    """
    if notifier is None:
        log.warning("bug reminders: no notifier; nothing sent")
        return []
    now = time.time() if now is None else now
    cutoff = _cutoff_iso(now, contract.REMINDER_AFTER_DAYS)
    done: list[dict] = []
    for status in (s for s in contract.STATUSES if not contract.is_closed(s)):
        for bug in list(store.list_bugs(status=status, since_iso="")):
            if bug.awaiting != "reporter" or bug.reminded_at or not bug.awaiting_since:
                continue
            if bug.awaiting_since > cutoff:
                continue
            try:
                bug = store.update_bug(bug.id, changes={"reminded_at": now_iso()},
                                       expect={"awaiting": "reporter", "awaiting_since": bug.awaiting_since,
                                               "reminded_at": None})
            except (Conflict, NotFound):
                continue  # answered, asked again, closed or reminded by another run since the list was read
            question = next((a for a in reversed(store.list_audit(bug.id)) if a.kind == "question"), None)
            if question is None:   # cannot happen through the routes; never send an empty question
                log.warning("bug reminders: %s awaits the reporter but has no question row", bug.id)
                continue
            asker_email = question.changed_by if "@" in (question.changed_by or "") else ""
            out = email_reporter(store, notifier, bug, about="reminder", text=question.note,
                                 by_email=asker_email, by_name=question.changed_by_name,
                                 changed_by=REMINDER_ACTOR, changed_by_name="", app_url=app_url)
            done.append({"id": bug.id, **out})
    return done
