// The triage UI, and its agreement with the spec.
//
// The point of packaging this screen was that four apps had hand-written
// it and drifted. So the assertions that matter are the ones that would
// have caught that drift: the lifecycle it draws buttons for, the kinds
// it accepts, and the fields it renders.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SPEC = JSON.parse(fs.readFileSync(
  path.join(__dirname, "..", "..", "spec", "report-contract.json"), "utf8"));

require(path.join(__dirname, "..", "src", "triage.js"));
const triage = globalThis.__bugReportTriage;

describe("the module contract", () => {
  it("hands itself to globalThis and never writes the CJS export token", () => {
    // Any file carrying that token is rewritten to an ES module by
    // vite-plugin-commonjs in apps that bundle, and the classic <script>
    // tag then dies on parse — in dev only, so it stays invisible.
    assert.ok(triage, "globalThis.__bugReportTriage missing");
    assert.equal(typeof triage.mount, "function");
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "triage.js"), "utf8");
    assert.ok(!src.includes("module." + "exports"));
  });
});

describe("it draws the lifecycle the spec declares", () => {
  it("offers exactly the spec's transitions", () => {
    assert.deepEqual(triage.OFFERED, SPEC.offered);
  });

  it("knows exactly the spec's statuses and kinds", () => {
    assert.deepEqual(triage.STATUSES, SPEC.statuses);
    assert.deepEqual(triage.KINDS, SPEC.kinds);
  });

  it("asks for a reason wherever the spec requires one", () => {
    assert.deepEqual(triage.REASON_REQUIRED_FOR, SPEC.reasonRequiredFor);
  });

  it("never offers a move the spec's server map forbids", () => {
    for (const [from, tos] of Object.entries(triage.OFFERED)) {
      for (const to of tos) {
        assert.ok(SPEC.transitions[from].includes(to),
          `offers ${from} → ${to}, which the server map does not allow`);
      }
    }
  });
});

describe("the card", () => {
  const { summaryHtml, detailHtml } = triage._internals;
  const REPORT = {
    id: "bug-20260915-084210-7c327e",
    title: "Hour picker sticks",
    kind: "feature",
    tags: ["bug", "feature-request", "agent-self-report"],
    status: "triaged",
    addedBy: "agent",
    addedAt: "2026-09-15T08:42:10.000Z",
    actorEmail: "ken@example.com",
    screenshot: true,
    details: "Tapping 7.5 twice leaves the picker open.",
    metaUrl: "https://app/index.html",
    metaUserAgent: "Mozilla/5.0",
    metaBuildSha: "24598ba",
    transcript: [{ user: "log 2h", assistant: "which code?" }],
    audit: [{ changedAt: "2026-09-15T09:10:00Z", changedBy: "ken@example.com",
              fromStatus: "open", toStatus: "triaged", note: "" }],
  };

  it("shows the kind the SERVER sent, never one it re-derived", () => {
    // The drift this package exists to end: each viewer re-derived kind
    // from tags, and when a kind was retired the collapse had to be
    // remembered in every copy.
    assert.match(summaryHtml(REPORT), /bugt-kind-feature">feature</);
    const asBug = summaryHtml({ ...REPORT, kind: "bug" });
    assert.match(asBug, /bugt-kind-bug">bug</);
    // Tags still say feature-request; the card must not care.
    assert.ok(!/feature</.test(asBug));
  });

  it("ignores a kind the spec does not declare", () => {
    assert.ok(!/bugt-kind-/.test(summaryHtml({ ...REPORT, kind: "capability" })));
  });

  it("renders every detail field the spec declares", () => {
    const html = detailHtml(REPORT, { endpoint: "/api/bugs" });
    assert.match(html, /Tapping 7\.5 twice/);      // details
    assert.match(html, /24598ba/);                  // metaBuildSha
    assert.match(html, /https:\/\/app\/index\.html/); // metaUrl
    assert.match(html, /Mozilla\/5\.0/);            // metaUserAgent
    assert.match(html, /open → triaged/);           // audit
  });

  it("renders the transcript a backend bundled, and nothing when there is none", () => {
    // Stored by every backend in this repo and displayed by none before
    // this package — worse than not collecting it.
    assert.match(detailHtml(REPORT, { endpoint: "/api/bugs" }), /Conversation before the report/);
    const none = detailHtml({ ...REPORT, transcript: [] }, { endpoint: "/api/bugs" });
    assert.ok(!/Conversation before the report/.test(none));
  });

  it("offers only the transitions legal from the report's status", () => {
    const html = detailHtml(REPORT, { endpoint: "/api/bugs" }); // triaged
    assert.match(html, /data-to="resolved"/);
    assert.match(html, /data-to="declined"/);
    assert.ok(!/data-to="open"/.test(html), "a triaged row must not offer Reopen");
  });

  it("escapes everything it interpolates", () => {
    const nasty = { ...REPORT, title: '<img src=x onerror=alert(1)>',
                    details: '</div><script>alert(1)</script>' };
    assert.ok(!summaryHtml(nasty).includes("<img src=x"));
    assert.ok(!detailHtml(nasty, { endpoint: "/api/bugs" }).includes("<script>alert(1)"));
  });

  it("links a screenshot only when the report has one", () => {
    assert.match(detailHtml(REPORT, { endpoint: "/api/bugs" }), /bugt-shot/);
    assert.ok(!/bugt-shot/.test(detailHtml({ ...REPORT, screenshot: false }, { endpoint: "/api/bugs" })));
  });

  it("gives the screenshot a caption that says what it is", () => {
    // "screenshot" tells a screen-reader user nothing about why it is here.
    assert.match(detailHtml(REPORT, { endpoint: "/api/bugs" }),
      /alt="The screen at the moment the report was filed"/);
  });
});

describe("the status filter", () => {
  const MIXED = ["open", "triaged", "resolved", "declined"].map((st) => (
    { id: "bug-" + st, title: "Report " + st, status: st, kind: "bug",
      addedAt: "2026-10-13T08:00:00Z", tags: [] }));

  // A root just real enough for mount(): innerHTML, one list, two listeners.
  function mountFake() {
    const urls = [];
    const handlers = {};
    const list = { innerHTML: "", querySelectorAll: () => [] };
    const root = {
      ownerDocument: {},
      innerHTML: "",
      querySelector: (sel) => (sel === ".bugt-list" ? list : null),
      addEventListener: (type, fn) => { handlers[type] = fn; },
    };
    const fetch = async (url) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => ({ bugs: MIXED }) };
    };
    const view = triage.mount({ root, fetch });
    const choose = async (value) => {
      handlers.change({ target: { getAttribute: () => "status", value } });
      await new Promise((r) => setImmediate(r));
    };
    const settle = () => new Promise((r) => setImmediate(r));
    return { root, list, urls, choose, settle, view };
  }
  const titles = (list) => ["open", "triaged", "resolved", "declined"]
    .filter((s) => list.innerHTML.includes("Report " + s + "<"));

  it("opens on 'open + triaged', selected, above Open", () => {
    const { root } = mountFake();
    assert.match(root.innerHTML,
      /<option value="open\+triaged" selected>open \+ triaged<\/option><option value="">All statuses/);
    assert.equal((root.innerHTML.match(/ selected/g) || []).length, 2); // this + Days 30
  });

  it("shows only open and triaged reports, and sends no status parameter", async () => {
    const { list, urls, settle } = mountFake();
    await settle();
    assert.deepEqual(titles(list), ["open", "triaged"]);
    assert.ok(!/status=/.test(urls[0]), urls[0]);
  });

  it("'All statuses' shows all four", async () => {
    const { list, urls, choose } = mountFake();
    await choose("");
    assert.deepEqual(titles(list), ["open", "triaged", "resolved", "declined"]);
    assert.ok(!/status=/.test(urls[1]));
  });

  it("choosing Open sends status=open", async () => {
    const { urls, choose } = mountFake();
    await choose("open");
    assert.match(urls[1], /[?&]status=open(&|$)/);
  });
});

describe("asking the reporter (contract v4)", () => {
  const { summaryHtml, detailHtml, waited, unreadFirst, personName } = triage._internals;
  const NOW = Date.parse("2026-11-28T12:00:00Z");
  const OPEN = {
    id: "bug-20261008-085736-1587da", title: "Add SKU to the graph", kind: "feature", tags: [],
    status: "open", addedBy: "web", addedAt: "2026-10-08T08:57:36Z", screenshot: false,
    actorEmail: "nigel.smith@example.com", actorName: "", details: "d", canNotify: true, canTriage: true,
    awaiting: null, awaitingSince: null, unread: null, audit: [],
  };

  it("knows the spec's closed statuses, audit kinds and message limit", () => {
    assert.deepEqual(triage.CLOSED_STATUSES, SPEC.closedStatuses);
    assert.deepEqual(triage.AUDIT_KINDS, SPEC.auditKinds);
    assert.equal(triage.MESSAGE_MAX_CHARS, SPEC.limits.messageMaxChars);
  });

  it("names people the way the spec README says", () => {
    assert.equal(personName("", "chris.hamblin@x"), "Chris Hamblin");
    assert.equal(personName("Ana Reporter", "x@y"), "Ana Reporter");
    assert.equal(personName("", "ken@x"), "Ken");
  });

  it("shows who the report waits on, and for how long", () => {
    const html = summaryHtml({ ...OPEN, awaiting: "reporter", awaitingSince: "2026-11-25T09:00:00Z" }, NOW);
    assert.match(html, /bugt-waiting">Waiting on Nigel · 3 days</);
    assert.equal(waited("2026-11-28T08:00:00Z", NOW), "today");
    assert.equal(waited("2026-11-27T08:00:00Z", NOW), "1 day");
    assert.ok(!/bugt-waiting/.test(summaryHtml(OPEN, NOW)), "no chip when nothing is awaited");
  });

  it("says Answered or New note until a triager reads it", () => {
    assert.match(summaryHtml({ ...OPEN, unread: "answer" }, NOW), /bugt-unread">Answered</);
    assert.match(summaryHtml({ ...OPEN, unread: "note" }, NOW), /bugt-unread">New note</);
    assert.ok(!/bugt-unread/.test(summaryHtml(OPEN, NOW)));
  });

  it("floats a report with an unread answer or note to the top, keeping the rest in order", () => {
    const rows = ["a", "b", "c", "d"].map((id) => ({ id, unread: id === "c" ? "note" : null }));
    assert.deepEqual(unreadFirst(rows).map((r) => r.id), ["c", "a", "b", "d"]);
  });

  it("offers Ask only where the reporter can be emailed and the report is open or triaged", () => {
    assert.match(detailHtml(OPEN, { endpoint: "/api/bugs" }), /data-ask="open">Ask Nigel</);
    assert.match(detailHtml({ ...OPEN, status: "triaged" }, { endpoint: "/api/bugs" }), /data-ask="open"/);
    assert.ok(!/data-ask/.test(detailHtml({ ...OPEN, canNotify: false }, { endpoint: "/api/bugs" })));
    assert.ok(!/data-ask/.test(detailHtml({ ...OPEN, status: "resolved" }, { endpoint: "/api/bugs" })));
    assert.match(detailHtml(OPEN, { endpoint: "/api/bugs" }), /<form class="bugt-ask" hidden>.*maxlength="2000"/s);
  });

  it("shows the question, the answer and a note in the history, escaped and in full", () => {
    const html = detailHtml({ ...OPEN, audit: [
      { changedAt: "2026-11-25T09:00:00Z", changedBy: "ken.moynihan@x", changedByName: "Ken Moynihan",
        fromStatus: "open", toStatus: "open", note: "Which <b>graph</b>?", kind: "question" },
      { changedAt: "2026-11-26T09:00:00Z", changedBy: "nigel.smith@example.com", changedByName: "",
        fromStatus: "open", toStatus: "open", note: "The day history.", kind: "answer" },
      { changedAt: "2026-11-27T09:00:00Z", changedBy: "nigel.smith@example.com", changedByName: "",
        fromStatus: "open", toStatus: "open", note: "Machine 9 too.", kind: "note" },
      { changedAt: "2026-11-25T09:00:01Z", changedBy: "ken.moynihan@x", fromStatus: "open", toStatus: "open",
        note: "emailed Nigel", kind: null },
    ] }, { endpoint: "/api/bugs" });
    assert.match(html, /<strong>Ken Moynihan asked<\/strong><div class="bugt-msg-text">Which &lt;b&gt;graph&lt;\/b&gt;\?/);
    assert.match(html, /<strong>Nigel Smith answered<\/strong><div class="bugt-msg-text">The day history\./);
    assert.match(html, /<strong>Nigel Smith added a note<\/strong>/);
    assert.match(html, /open → open · ken\.moynihan@x · <span class="bugt-audit-note">emailed Nigel/);
  });

  it("asks through POST /<id>/ask and surfaces the server's refusal", async () => {
    const calls = [];
    const list = { innerHTML: "", querySelectorAll: () => [] };
    const root = { ownerDocument: {}, innerHTML: "", addEventListener() {},
                   querySelector: (sel) => (sel === ".bugt-list" ? list : null) };
    let refuse = false;
    const fetch = async (url, init) => {
      calls.push([url, init]);
      if (url.endsWith("/ask") && refuse) return { ok: false, status: 409, json: async () => ({ error: "this report has no address to ask" }) };
      return { ok: true, status: 200, json: async () => (url.endsWith("/ask") ? { notified: { ok: true } } : { bugs: [] }) };
    };
    const view = triage.mount({ root, fetch, endpoint: "/api/bugs" });
    const out = await view.ask(OPEN.id, "Which graph?");
    const [url, init] = calls.find(([u]) => u.endsWith("/ask"));
    assert.equal(url, `/api/bugs/${OPEN.id}/ask`);
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { question: "Which graph?" });
    assert.deepEqual(out.notified, { ok: true });
    refuse = true;
    await assert.rejects(view.ask(OPEN.id, "again"), /no address to ask/);
  });
});

describe("declining", () => {
  function mountDecline(prompts, answer) {
    const sent = [], asked = [], errors = [];
    const list = { innerHTML: "", querySelectorAll: () => [] };
    const root = { ownerDocument: {}, innerHTML: "", addEventListener() {},
                   querySelector: (sel) => (sel === ".bugt-list" ? list : null) };
    const fetch = async (url, init) => {
      if (init && init.method === "PATCH") { sent.push(JSON.parse(init.body)); return answer; }
      return { ok: true, status: 200, json: async () => ({ bugs: [] }) };
    };
    const prompt = (msg, was) => { asked.push([msg, was]); return prompts.shift(); };
    const view = triage.mount({ root, fetch, prompt, endpoint: "/api/bugs", onError: (e) => errors.push(e.message) });
    return { view, sent, asked, errors };
  }
  const OK = { ok: true, status: 200, json: async () => ({}) };

  it("asks again for a reason over the limit, with the words kept, and sends nothing until it fits", async () => {
    const long = "y".repeat(2001);
    const { view, sent, asked } = mountDecline([long, "shorter"], OK);
    await view.transition("bug-1", "declined", {});
    assert.equal(asked.length, 2);
    assert.match(asked[1][0], /At most 2000 characters; this is 2001\./);
    assert.equal(asked[1][1], long);
    assert.deepEqual(sent, [{ status: "declined", note: "shorter" }]);
    const gaveUp = mountDecline([long, null], OK);
    await gaveUp.view.transition("bug-1", "declined", {});
    assert.deepEqual(gaveUp.sent, []);
  });

  it("shows the server's reason when a move is refused", async () => {
    const { view, errors } = mountDecline(["why"], { ok: false, status: 400, json: async () => ({ error: "note is at most 2000 characters" }) });
    await view.transition("bug-1", "declined", {});
    assert.deepEqual(errors, ["note is at most 2000 characters"]);
  });
});

describe("marking read (contract v4)", () => {
  it("sends the time of the latest answer or note it showed", () => {
    const { lastReporterMessageAt } = triage._internals;
    assert.equal(lastReporterMessageAt({ audit: [
      { kind: "question", changedAt: "1" }, { kind: "answer", changedAt: "2" },
      { kind: null, changedAt: "3" }, { kind: "note", changedAt: "4" }, { kind: "question", changedAt: "5" }] }), "4");
    assert.equal(lastReporterMessageAt({ audit: [] }), null);
  });
});
