"""Ask the reporter, end to end in a real browser (contract v4: widget 1.7.0, triage-ui 1.2.0,
bug-report-py 3.4.0).

A triager asks from the triage queue; the email's link opens the reporter's page with the
question and a reply box; the answer comes back to the queue as "Answered", floated to the top,
and is in the history. Runs the shipped src/ files against the real Flask blueprint, with a stand-in
mailer. Who is signed in is a cookie (a real app takes it from its sign-in).
"""
from __future__ import annotations

import pathlib
import threading

import pytest
from flask import Flask, Response, request
from playwright.sync_api import expect, sync_playwright
from werkzeug.serving import make_server

from bug_report import InMemoryStore, create_blueprint

PKGS = pathlib.Path(__file__).resolve().parents[3]
WIDGET = PKGS / "widget" / "src" / "bug-report.js"
TRIAGE_JS = PKGS / "triage-ui" / "src" / "triage.js"
TRIAGE_CSS = PKGS / "triage-ui" / "src" / "triage.css"
PEOPLE = {"ana": {"email": "ana.reporter@example.com", "name": "Ana Reporter"},
          "sam": {"email": "sam.triager@example.com", "name": "Sam Triager"}}

APP_PAGE = """<!doctype html><html><head><title>Day</title>
<script>window.BugReportConfig = { reachOverDialogs: false };</script>
<script src="/static/bug-report.js" defer></script></head><body><h1>Day history</h1></body></html>"""
QUEUE_PAGE = """<!doctype html><html><head><title>Queue</title><link rel="stylesheet" href="/static/triage.css">
<script>window.__bugReportSkipAutoInit = true;</script><script src="/static/triage.js"></script></head>
<body><div id="q"></div><script>BugReportTriage.mount({ root: document.getElementById("q") });</script></body></html>"""


@pytest.fixture(scope="module")
def server():
    sent = []
    app = Flask(__name__)
    app.register_blueprint(create_blueprint(
        store=InMemoryStore(), notifier=lambda n: sent.append(n) or "id-1", app_url="",
        is_admin=lambda r: r.cookies.get("who") == "sam",
        actor_identity=lambda r: PEOPLE.get(r.cookies.get("who", ""), ""),
    ), url_prefix="/api")

    @app.get("/static/<name>")
    def static_file(name):
        path = {"bug-report.js": WIDGET, "triage.js": TRIAGE_JS, "triage.css": TRIAGE_CSS}[name]
        return Response(path.read_text(), mimetype="text/css" if name.endswith(".css") else "text/javascript")

    @app.get("/day")
    def day():
        return APP_PAGE

    @app.get("/queue")
    def queue():
        return QUEUE_PAGE

    srv = make_server("127.0.0.1", 0, app, threaded=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}", sent
    srv.shutdown()


@pytest.fixture(params=["chromium", "webkit"])
def browser(request):
    with sync_playwright() as p:
        b = getattr(p, request.param).launch()
        yield b
        b.close()


def signed_in(browser, base, who):
    ctx = browser.new_context()
    ctx.add_cookies([{"name": "who", "value": who, "url": base}])
    return ctx.new_page()


def test_ask_from_the_queue_answer_from_the_link_and_see_it_in_the_queue(server, browser):
    base, sent = server
    ana = signed_in(browser, base, "ana")
    ana.goto(f"{base}/day?machine=7")
    r = ana.request.post(f"{base}/api/bugs", data={"title": "Add SKU to the graph", "details": "Add SKU",
                                                   "metaUrl": f"{base}/day?machine=7"})
    bid = r.json()["id"]

    # the triager asks, from the queue's inline form
    sam = signed_in(browser, base, "sam")
    sam.goto(f"{base}/queue")
    row = sam.locator(f'details[data-id="{bid}"]')
    row.locator("summary").click()
    row.get_by_role("button", name="Ask Ana").click()
    row.locator("textarea").fill("Which graph: the day history or the timeline?")
    row.get_by_role("button", name="Send question").click()
    expect(sam.locator(f'details[data-id="{bid}"] .bugt-waiting')).to_have_text("Waiting on Ana · today")

    # the email's link opens the question and the reply box on the reporter's page
    question = [n for n in sent if n.about == "question"][-1]
    assert question.reply_url == f"{base}/day?machine=7&report={bid}&reply=1"
    ana.goto(question.reply_url)
    panel = ana.locator("#bug-report-reply")
    expect(panel.locator("#bug-report-reply-heading")).to_have_text("A question about your report")
    expect(panel).to_contain_text("Which graph: the day history or the timeline?")
    ana.locator("#bug-report-reply-text").fill("The day history.")
    ana.locator("#bug-report-reply-send").click()
    expect(ana.locator("#bug-report-toast")).to_contain_text("your answer is with the report")
    expect(panel).to_have_count(0)
    assert "report=" not in ana.url and "machine=7" in ana.url

    # back in the queue: answered, floated to the top, and in the history
    sam.goto(f"{base}/queue")
    first = sam.locator("details.bugt").first
    expect(first).to_have_attribute("data-id", bid)
    expect(first.locator(".bugt-unread")).to_have_text("Answered")
    expect(first.locator(".bugt-waiting")).to_have_count(0)
    first.locator("summary").click()
    expect(first.locator(".bugt-msg-answer")).to_contain_text("Ana Reporter answered")
    expect(first.locator(".bugt-msg-answer")).to_contain_text("The day history.")
    # opening it marked it read: the chip is gone on the next load
    sam.wait_for_load_state("networkidle")
    sam.goto(f"{base}/queue")
    expect(sam.locator(f'details[data-id="{bid}"]')).to_be_visible()
    expect(sam.locator(f'details[data-id="{bid}"] .bugt-unread')).to_have_count(0)
