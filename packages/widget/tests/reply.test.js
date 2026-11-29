// 1.7.0: the reporter's own report. The link in a "question about your report"
// email (`?report=<id>&reply=1`) opens the question and a reply box; on an open
// report with no question waiting, the same panel takes a note.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const widget = require("../src/bug-report.js");
const { makeDom } = require("./fake-dom.js");

const SPEC = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "spec", "report-contract.json"), "utf8"));
const ID = "bug-20261008-085736-1587da";
const settle = () => new Promise((r) => setTimeout(r, 0));

const QUESTION = {
  changedAt: "2026-11-25T09:00:00Z", changedBy: "sam.triager@example.com", changedByName: "Sam Triager",
  fromStatus: "open", toStatus: "open", note: "Which graph: the day history or the timeline?", kind: "question",
};
const REPORT = {
  id: ID, title: "Add SKU to the graph", status: "open", awaiting: "reporter",
  audit: [{ changedAt: "2026-10-08T08:57:36Z", changedBy: "ana@example.com", fromStatus: null, toStatus: "open",
            note: "filed", kind: null },
          QUESTION,
          { ...QUESTION, note: "emailed Ana", kind: null }],
};

function harness({ report = REPORT, getStatus = 200, postStatus = 200, postBody = {}, search = "" } = {}) {
  const doc = makeDom();
  const calls = [];
  const replaced = [];
  const query = "?machine=7" + (search ? "&" + search : "");
  const win = {
    location: { href: "https://sv.example/day" + query + "#top", pathname: "/day", search: query },
    history: { state: null, replaceState: (_s, _t, url) => replaced.push(url) },
    navigator: { userAgent: "t" },
    setTimeout: () => 0,
  };
  const fetch = (url, init) => {
    calls.push({ url, init });
    const get = !init || init.method === "GET";
    return Promise.resolve({
      ok: (get ? getStatus : postStatus) < 400, status: get ? getStatus : postStatus,
      json: () => Promise.resolve(get ? report : postBody),
    });
  };
  const ctl = widget.createController({ document: doc, window: win, fetch, config: { reachOverDialogs: false } });
  const q = (s) => doc.getElementById("bug-report-reply" + s);
  return { doc, win, ctl, calls, replaced, q };
}

const opened = async () => { await settle(); await settle(); };

test("the link needs both report=<id> and reply=1, and a real id", () => {
  assert.equal(widget.replyParams(`?report=${ID}&reply=1`), ID);
  assert.equal(widget.replyParams(`?reply=1&x=2&report=${ID}`), ID);
  assert.equal(widget.replyParams(`?report=${ID}`), null, "report= alone may be an app's own deep link");
  assert.equal(widget.replyParams("?report=bug-1&reply=1"), null);
  assert.equal(widget.replyParams("?report=%3Cscript%3E&reply=1"), null);
  assert.equal(widget.replyParams(""), null);
});

test("the id pattern and the message limit are the spec's", () => {
  const openapi = fs.readFileSync(path.join(__dirname, "..", "..", "spec", "openapi.yaml"), "utf8");
  assert.equal(widget.BUG_ID_RE.source, /pattern: '(\^bug-[^']+)'/.exec(openapi)[1]);
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "bug-report.js"), "utf8");
  assert.match(src, new RegExp("MESSAGE_MAX_CHARS = " + SPEC.limits.messageMaxChars + ";"));
});

test("closing the panel takes report= and reply= out of the address, and nothing else", () => {
  assert.equal(widget.withoutReplyParams(`https://a/p?x=1&report=${ID}&reply=1#h`), "https://a/p?x=1#h");
  assert.equal(widget.withoutReplyParams(`https://a/p?report=${ID}&reply=1`), "https://a/p");
  assert.equal(widget.withoutReplyParams("https://a/p"), "https://a/p");
});

test("what the panel offers follows the report", () => {
  const waiting = widget.replyView(REPORT);
  assert.equal(waiting.mode, "answer");
  assert.deepEqual(waiting.thread.map((m) => [m.who, m.text]),
    [["Sam Triager asked", "Which graph: the day history or the timeline?"]]);
  assert.equal(widget.replyView({ ...REPORT, awaiting: null }).mode, "note");
  const answered = widget.replyView({ ...REPORT, awaiting: null, audit: [QUESTION,
    { ...QUESTION, kind: "answer", note: "The day history." }, { ...QUESTION, kind: "note", note: "And 9." }] });
  assert.deepEqual(answered.thread.map((m) => m.who), ["Sam Triager asked", "You answered", "You added a note"]);
  for (const status of SPEC.closedStatuses) {
    const v = widget.replyView({ ...REPORT, status, awaiting: null });
    assert.equal(v.mode, "closed");
    assert.match(v.closedText, new RegExp(status));
  }
});

test("the email's link opens the question and a reply box by itself", async () => {
  const h = harness({ search: `report=${ID}&reply=1` });
  h.ctl.inject();
  await opened();
  assert.equal(h.calls[0].url, `/api/bugs/${ID}`);
  assert.equal(h.q("-heading").textContent, "A question about your report");
  assert.equal(h.q("-title").textContent, "“Add SKU to the graph”");
  const rows = h.q("-thread").children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].getAttribute("data-kind"), "question");
  assert.equal(rows[0].children[1].textContent, QUESTION.note);
  assert.equal(h.q("-label").textContent, "Your answer");
  assert.equal(h.q("-text").style.display, "block");
  assert.equal(h.q("-text").getAttribute("maxlength"), "2000");
  assert.equal(h.q("-send").textContent, "Send answer");
});

test("no reply=1, no panel", async () => {
  const h = harness({ search: `report=${ID}` });
  h.ctl.inject();
  await settle();
  assert.equal(h.q(""), null);
  assert.equal(h.calls.length, 0);
});

test("sending the answer posts it, closes the panel, thanks them and cleans the address", async () => {
  const h = harness({ search: `report=${ID}&reply=1` });
  h.ctl.inject();
  await opened();
  h.q("-text").value = "  The day history.  ";
  h.q("-send").click();
  await opened();
  const post = h.calls[1];
  assert.equal(post.url, `/api/bugs/${ID}/answer`);
  assert.equal(post.init.method, "POST");
  assert.deepEqual(JSON.parse(post.init.body), { answer: "The day history." });
  assert.equal(h.q(""), null, "the panel closed");
  assert.match(h.doc.getElementById("bug-report-toast").textContent, /answer is with the report/);
  assert.deepEqual(h.replaced, ["https://sv.example/day?machine=7#top"]);
});

test("with no question waiting it takes a note, through /note", async () => {
  const h = harness({ report: { ...REPORT, awaiting: null } });
  h.ctl.openReport(ID);
  await opened();
  assert.equal(h.q("-heading").textContent, "Your report");
  assert.equal(h.q("-label").textContent, "Add a note to your report");
  h.q("-text").value = "It happens on machine 9 too.";
  h.q("-send").click();
  await opened();
  assert.equal(h.calls[1].url, `/api/bugs/${ID}/note`);
  assert.deepEqual(JSON.parse(h.calls[1].init.body), { note: "It happens on machine 9 too." });
});

test("a closed report shows its thread and takes nothing", async () => {
  const h = harness({ report: { ...REPORT, status: "resolved", awaiting: null } });
  h.ctl.openReport(ID);
  await opened();
  assert.match(h.q("-closed").textContent, /resolved/);
  assert.notEqual(h.q("-send").style.display, "inline-block", "the send button is never shown");
});

test("someone else's report (404) says to sign in as the reporter", async () => {
  const h = harness({ getStatus: 404 });
  h.ctl.openReport(ID);
  await opened();
  assert.match(h.q("-title").textContent, /Sign in as the person who filed it/);
  assert.notEqual(h.q("-send").style.display, "inline-block", "the send button is never shown");
});

test("a refusal keeps the panel open, says why, and lets them try again", async () => {
  const h = harness({ postStatus: 409, postBody: { error: "no question is waiting for an answer; add a note instead" } });
  h.ctl.openReport(ID);
  await opened();
  h.q("-text").value = "x";
  h.q("-send").click();
  await opened();
  assert.ok(h.q(""), "still open");
  assert.match(h.q("-error").textContent, /add a note instead/);
  assert.equal(h.q("-send").disabled, false);
});

test("an empty reply is not sent", async () => {
  const h = harness();
  h.ctl.openReport(ID);
  await opened();
  h.q("-text").value = "   ";
  h.q("-send").click();
  await settle();
  assert.equal(h.calls.length, 1);
  assert.match(h.q("-error").textContent, /write something/);
});

test("the question's text is shown as text, never as markup", async () => {
  const h = harness({ report: { ...REPORT, title: "<img src=x>", audit: [{ ...QUESTION, note: "<b>bold</b>" }] } });
  h.ctl.openReport(ID);
  await opened();
  assert.equal(h.q("-thread").children[0].children[1].textContent, "<b>bold</b>");
  assert.equal(h.q("-title").textContent, "“<img src=x>”");
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "bug-report.js"), "utf8");
  const panel = src.slice(src.indexOf("function buildReplyPanel"), src.indexOf("// ─── Controller (one per page)"));
  assert.ok(panel.length > 100 && !/innerHTML/.test(panel), "the panel builds with textContent only");
});

test("a refusal shaped {code, message} (LeapHQ) shows the message, not [object Object] (1.7.1)", async () => {
  const h = harness({ postStatus: 409, postBody: { error: { code: "closed", message: "this report is closed" } } });
  h.ctl.openReport(ID);
  await opened();
  h.q("-text").value = "x";
  h.q("-send").click();
  await opened();
  assert.equal(h.q("-error").textContent, "this report is closed");
});

test("errorText reads both refusal shapes and falls back on anything else", () => {
  assert.equal(widget.errorText({ error: "too long" }, "fb"), "too long");
  assert.equal(widget.errorText({ error: { code: "x", message: "closed" } }, "fb"), "closed");
  for (const body of [{}, null, { error: {} }, { error: { code: "x" } }, { error: 42 }, { error: "" }]) {
    assert.equal(widget.errorText(body, "fb"), "fb", JSON.stringify(body));
  }
});
