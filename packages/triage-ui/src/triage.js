// bug-report-triage — the admin queue, as a module.
//
// The widget package files reports. This one READS them: the triage
// screen an admin works through. Backend-agnostic, same as the widget —
// it speaks the spec in ../spec (openapi.yaml for the wire format,
// report-contract.json for the lifecycle) and nothing else.
//
// Why this exists: four apps in one suite each hand-wrote this screen,
// and three of them by porting the first one's HTML. They had already
// drifted in the ways copies do — one collapsed two kinds into one, one
// rendered a field the others didn't, one had no screen at all and its
// reports could only be read by listing a file share. The store and the
// routes were shared from day one; the screen was the half nobody
// packaged, which is exactly the half a person looks at.
//
// Dependency-free and framework-free on purpose: the consuming apps are
// stdlib-Python HTTP servers, Flask templates and an Azure Functions
// app. A build step would exclude most of them.
//
// NOTE the deliberate absence of the CommonJS export token below. Any
// file carrying it gets rewritten to an ES module by vite-plugin-commonjs
// in apps that bundle, and the classic <script> tag then dies on parse —
// in dev only, which is how it stays invisible. The module hands itself
// to globalThis instead; Node tests require() the file and read it from
// there.

(function () {
  "use strict";

  // ─── The lifecycle, from packages/spec/report-contract.json ────────
  // Duplicated as literals rather than fetched: this renders a triage
  // screen, and a screen that cannot draw its own buttons until a second
  // request lands is worse than one that knows them. The test asserts
  // these equal the spec file, so they cannot drift from it.
  var STATUSES = ["open", "triaged", "resolved", "declined"];
  var OFFERED = {
    open: ["triaged", "declined"],
    triaged: ["resolved", "declined"],
    resolved: ["open"],
    declined: ["open"],
  };
  var REASON_REQUIRED_FOR = ["declined"];
  var KINDS = ["bug", "feature"];
  // Contract v4: the conversation with the reporter. Asking, answering and
  // noting are refused on a closed report (closedStatuses).
  var CLOSED_STATUSES = ["resolved", "declined"];
  var AUDIT_KINDS = ["question", "answer", "note"];
  var MESSAGE_MAX_CHARS = 2000;
  var UNREAD_LABEL = { answer: "Answered", note: "New note" };
  var SAID = { question: "asked", answer: "answered", note: "added a note" };
  var OPEN_TRIAGED = "open+triaged";
  var LABEL = {
    open: "Reopen", triaged: "Mark triaged",
    resolved: "Mark resolved", declined: "Decline",
  };

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function fmtDate(iso) {
    return String(iso || "").slice(0, 10) || "—";
  }

  // The display name the spec README defines: the stored name, else one made
  // from the address ("chris.hamblin@x" -> "Chris Hamblin"). The backends'
  // person_name() follows the same rule.
  function personName(name, email) {
    if (name && String(name).trim()) return String(name).trim();
    var local = String(email || "").trim().split("@")[0];
    return local.split(/[._-]+/).filter(Boolean).map(function (p) {
      return p.charAt(0).toUpperCase() + p.slice(1);
    }).join(" ");
  }

  function firstName(name, email) {
    return personName(name, email).split(" ")[0] || "";
  }

  // Whole days since an ISO time: "today", "1 day", "3 days".
  function waited(iso, now) {
    var t = Date.parse(iso || "");
    if (isNaN(t)) return "";
    var d = Math.max(0, Math.floor(((now == null ? Date.now() : now) - t) / 86400000));
    return d === 0 ? "today" : d === 1 ? "1 day" : d + " days";
  }

  // When the latest answer or note in a report's history was written.
  function lastReporterMessageAt(b) {
    var rows = (Array.isArray(b.audit) ? b.audit : []).filter(function (a) {
      return a.kind === "answer" || a.kind === "note";
    });
    return rows.length ? rows[rows.length - 1].changedAt : null;
  }

  // The queue floats a report the reporter has written to (an unread answer
  // or note) to the top; every other row keeps the server's order.
  function unreadFirst(bugs) {
    return bugs.filter(function (b) { return !!b.unread; })
      .concat(bugs.filter(function (b) { return !b.unread; }));
  }

  // ─── The card ──────────────────────────────────────────────────────

  function summaryHtml(b, now) {
    var tags = Array.isArray(b.tags) ? b.tags : String(b.tags || "").split(",");
    var self = tags.indexOf("agent-self-report") !== -1;
    // `kind` comes from the SERVER. It used to be re-derived from tags in
    // each viewer — two derivations of one fact, with nothing comparing
    // them, which is a parity mirror however short the function is.
    var kind = KINDS.indexOf(b.kind) !== -1 ? b.kind : null;
    return '<details class="bugt' + (self ? " bugt-self" : "") + '" data-id="' + esc(b.id) + '">'
      + "<summary>"
      + '<span class="bugt-title">' + esc(b.title || "(untitled)") + "</span>"
      + '<span class="bugt-chip bugt-st-' + esc(b.status) + '">' + esc(b.status) + "</span>"
      + (kind ? '<span class="bugt-chip bugt-kind-' + esc(kind) + '">' + esc(kind) + "</span>" : "")
      + '<span class="bugt-chip">' + esc(fmtDate(b.addedAt)) + "</span>"
      + '<span class="bugt-chip">' + esc(b.addedBy || "web") + "</span>"
      + (b.screenshot ? '<span class="bugt-chip" title="has a screenshot">📷</span>' : "")
      + (self ? '<span class="bugt-chip">agent</span>' : "")
      + (b.awaiting === "reporter"
        ? '<span class="bugt-chip bugt-waiting">Waiting on '
          + esc(firstName(b.actorName, b.actorEmail) || "the reporter")
          + (waited(b.awaitingSince, now) ? " · " + esc(waited(b.awaitingSince, now)) : "") + "</span>"
        : "")
      + (UNREAD_LABEL[b.unread] ? '<span class="bugt-chip bugt-unread">' + esc(UNREAD_LABEL[b.unread]) + "</span>" : "")
      + "</summary>"
      + '<div class="bugt-body"><div class="bugt-note">loading…</div></div>'
      + "</details>";
  }

  function kv(label, value) {
    if (!value) return "";
    return '<div class="bugt-kv"><span class="bugt-key">' + esc(label) + "</span>" + esc(value) + "</div>";
  }

  function detailHtml(b, opts) {
    var audit = Array.isArray(b.audit) ? b.audit : [];
    var auditHtml = audit.length
      ? audit.map(function (a) {
        if (AUDIT_KINDS.indexOf(a.kind) !== -1) {
          // A question, answer or note: who said it, and what, in full.
          return '<div class="bugt-audit bugt-msg bugt-msg-' + esc(a.kind) + '">' + esc(fmtDate(a.changedAt)) + " · "
            + "<strong>" + esc(personName(a.changedByName, a.changedBy) || "someone") + " " + esc(SAID[a.kind]) + "</strong>"
            + '<div class="bugt-msg-text">' + esc(a.note) + "</div></div>";
        }
        return '<div class="bugt-audit">' + esc(fmtDate(a.changedAt)) + " · "
          + esc(a.fromStatus || "new") + " → " + esc(a.toStatus)
          + (a.changedBy ? " · " + esc(a.changedBy) : "")
          + (a.note ? ' · <span class="bugt-audit-note">' + esc(a.note) + "</span>" : "")
          + "</div>";
      }).join("")
      : '<div class="bugt-note">No history recorded.</div>';

    // The chat turns the filing app bundled, where it bundles any. Stored
    // by every backend here and, until this package, displayed by none —
    // which is worse than not collecting it.
    var turns = Array.isArray(b.transcript) ? b.transcript : [];
    var transcriptHtml = turns.length
      ? '<div class="bugt-section"><strong>Conversation before the report</strong>'
        + turns.map(function (t) {
          return '<div class="bugt-turn"><span class="bugt-who">user</span>' + esc(t.user || "") + "</div>"
            + (t.assistant ? '<div class="bugt-turn"><span class="bugt-who">assistant</span>' + esc(t.assistant) + "</div>" : "");
        }).join("")
        + "</div>"
      : "";

    var shot = b.screenshot
      ? '<img class="bugt-shot" alt="The screen at the moment the report was filed" src="'
        + esc(opts.endpoint + "/" + encodeURIComponent(b.id) + "/screenshot") + '">'
      : "";

    var actions = (OFFERED[b.status] || []).map(function (to) {
      return '<button type="button" class="bugt-btn" data-to="' + esc(to) + '">'
        + esc(LABEL[to] || to) + "</button>";
    }).join(" ");

    // Ask the reporter: where they can be emailed (`canNotify`) and the report
    // is not closed. The form is inline, hidden until the button opens it.
    var who = firstName(b.actorName, b.actorEmail) || "the reporter";
    var canAsk = !!b.canNotify && CLOSED_STATUSES.indexOf(b.status) === -1;
    if (canAsk) {
      actions += (actions ? " " : "") + '<button type="button" class="bugt-btn" data-ask="open">Ask ' + esc(who) + "</button>";
    }
    var askForm = canAsk
      ? '<form class="bugt-ask" hidden>'
        + '<label class="bugt-field">Question for ' + esc(who) + " (emailed, with a link to answer)"
        + '<textarea name="question" rows="3" maxlength="' + MESSAGE_MAX_CHARS + '" required></textarea></label>'
        + '<div class="bugt-actions"><button type="submit" class="bugt-btn">Send question</button>'
        + '<button type="button" class="bugt-btn" data-ask="cancel">Cancel</button></div>'
        + '<div class="bugt-note bugt-ask-error" hidden></div>'
        + "</form>"
      : "";

    return '<div class="bugt-details">' + esc(b.details || "(no description was given)") + "</div>"
      + shot
      + kv("Report", b.id)
      + kv("Filed by", b.actorEmail)
      + kv("Page", b.metaUrl)
      + kv("Build", b.metaBuildSha)
      + kv("Browser", b.metaUserAgent)
      + transcriptHtml
      + '<div class="bugt-actions">' + actions + "</div>"
      + askForm
      + '<div class="bugt-section"><strong>History</strong>' + auditHtml + "</div>";
  }

  // ─── Mount ─────────────────────────────────────────────────────────

  function mount(opts) {
    opts = opts || {};
    var root = opts.root;
    var endpoint = opts.endpoint || "/api/bugs";
    var fetchFn = opts.fetch || (typeof fetch === "function" ? fetch : null);
    var doc = (root && root.ownerDocument) || (typeof document !== "undefined" ? document : null);
    if (!root || !doc || !fetchFn) throw new Error("triage.mount needs {root} and a fetch");

    // "open+triaged" is the default: everything not yet declined or resolved.
    // The server filters one status at a time, so it is not sent; the rows
    // are narrowed here instead.
    var state = { status: OPEN_TRIAGED, kind: "", days: "30" };

    function controlsHtml() {
      return '<div class="bugt-controls">'
        + '<label class="bugt-field">Status <select data-c="status">'
        + '<option value="' + OPEN_TRIAGED + '" selected>open + triaged</option>'
        + '<option value="">All statuses</option>'
        + STATUSES.map(function (s) {
          return '<option value="' + s + '">' + s + "</option>";
        }).join("")
        + "</select></label>"
        + '<label class="bugt-field">Kind <select data-c="kind">'
        + '<option value="">All kinds</option>'
        + KINDS.map(function (k) { return '<option value="' + k + '">' + k + "</option>"; }).join("")
        + "</select></label>"
        + '<label class="bugt-field">Days <select data-c="days">'
        + ["7", "30", "90", "365"].map(function (d) {
          return '<option value="' + d + '"' + (d === "30" ? " selected" : "") + ">" + d + "</option>";
        }).join("")
        + "</select></label>"
        + '<button type="button" class="bugt-btn" data-c="reload">Reload</button>'
        + "</div><div class=\"bugt-list\"></div>";
    }

    root.innerHTML = controlsHtml();
    var list = root.querySelector(".bugt-list");

    async function load() {
      list.innerHTML = '<div class="bugt-note">loading…</div>';
      var qs = "days=" + encodeURIComponent(state.days);
      if (state.status && state.status !== OPEN_TRIAGED) qs += "&status=" + encodeURIComponent(state.status);
      try {
        var res = await fetchFn(endpoint + "?" + qs);
        if (res.status === 403) {
          // Say what to do about it. Every app here gates reading to an
          // allowlist that fails closed, and the address to add is the
          // one people SIGN IN as — getting that wrong locks the queue to
          // nobody, which has happened to three of them.
          list.innerHTML = '<div class="bugt-note">' + esc(opts.forbiddenHint
            || "Not authorised to triage. Add the address you sign in as to the admin allowlist.") + "</div>";
          return;
        }
        if (!res.ok) throw new Error("HTTP " + res.status);
        var data = await res.json();
        var bugs = (data.bugs || []).filter(function (b) {
          // Kind is DERIVED from tags server-side, so there is no column
          // to query on — filtered here, over rows the server already
          // narrowed by status and age (open + triaged: see above).
          if (state.status === OPEN_TRIAGED && b.status !== "open" && b.status !== "triaged") return false;
          return !state.kind || (b.kind || "bug") === state.kind;
        });
        if (!bugs.length) {
          list.innerHTML = '<div class="bugt-note">Nothing here — no reports match.</div>';
          return;
        }
        var now = Date.now();
        list.innerHTML = unreadFirst(bugs).map(function (b) { return summaryHtml(b, now); }).join("");
        Array.prototype.forEach.call(list.querySelectorAll(".bugt"), function (el) {
          el.addEventListener("toggle", function () {
            if (el.open && el.dataset.loaded !== "1") loadOne(el);
          });
        });
      } catch (e) {
        list.innerHTML = '<div class="bugt-note">' + esc(e.message) + "</div>";
      }
    }

    async function loadOne(el) {
      var id = el.dataset.id;
      var body = el.querySelector(".bugt-body");
      try {
        var res = await fetchFn(endpoint + "/" + encodeURIComponent(id));
        if (!res.ok) throw new Error("HTTP " + res.status);
        var b = await res.json();
        if (b.error) throw new Error(b.error);
        body.innerHTML = detailHtml(b, { endpoint: endpoint });
        el.dataset.loaded = "1";
        Array.prototype.forEach.call(body.querySelectorAll(".bugt-actions button[data-to]"), function (btn) {
          btn.addEventListener("click", function () { transition(id, btn.dataset.to, btn); });
        });
        wireAsk(id, body);
        // Opening the report is reading what the reporter wrote: mark it read,
        // so the "Answered" / "New note" chip goes. A GET never clears it.
        // `seen` is the latest answer or note shown here: a newer one arriving
        // meanwhile keeps its chip (the server answers 409).
        if (b.unread && b.canTriage !== false) {
          Promise.resolve(fetchFn(endpoint + "/" + encodeURIComponent(id) + "/read", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ seen: lastReporterMessageAt(b) }),
          }))
            .catch(function () { /* the chip stays until a later open: harmless */ });
        }
      } catch (e) {
        // Not cached: collapsing and reopening must retry, rather than
        // leaving a permanent "could not load" on a live report.
        body.innerHTML = '<div class="bugt-note">Could not load this report: ' + esc(e.message) + "</div>";
      }
    }

    function wireAsk(id, body) {
      var form = body.querySelector(".bugt-ask");
      var open = body.querySelector('[data-ask="open"]');
      if (!form || !open) return;
      var text = form.querySelector("textarea");
      var err = form.querySelector(".bugt-ask-error");
      open.addEventListener("click", function () { form.hidden = false; open.hidden = true; text.focus(); });
      form.querySelector('[data-ask="cancel"]').addEventListener("click", function () {
        form.hidden = true; open.hidden = false;
      });
      form.addEventListener("submit", async function (e) {
        e.preventDefault();
        var send = form.querySelector('button[type="submit"]');
        var question = String(text.value || "").trim();
        if (!question) return;
        send.disabled = true;
        err.hidden = true;
        try {
          var out = await ask(id, question);
          if (out.notified && !out.notified.ok) {
            // The question is recorded either way; say plainly that the email did not go.
            alert("The question is on the report, but the email failed: " + (out.notified.error || "unknown error"));
          }
          await load();
          if (typeof opts.onChange === "function") opts.onChange();
        } catch (e2) {
          send.disabled = false;
          err.textContent = "Could not ask: " + e2.message;
          err.hidden = false;
        }
      });
    }

    async function ask(id, question) {
      var res = await fetchFn(endpoint + "/" + encodeURIComponent(id) + "/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: question }),
      });
      var data = {};
      try { data = await res.json(); } catch (e) { /* no body */ }
      if (!res.ok) throw new Error((data && data.error) || "HTTP " + res.status);
      return data;
    }

    async function transition(id, to, btn) {
      var note = "";
      if (REASON_REQUIRED_FOR.indexOf(to) !== -1) {
        // The server refuses a reason-less decline; ask here so that
        // refusal is never what the admin meets.
        var askWhy = opts.prompt || prompt;
        var why = "Why is this being declined? (recorded in the report's history)";
        note = (askWhy(why) || "").trim();
        // The server refuses a longer note; ask again with the words still there.
        while (note.length > MESSAGE_MAX_CHARS) {
          note = (askWhy(why + "\nAt most " + MESSAGE_MAX_CHARS + " characters; this is " + note.length + ".", note) || "").trim();
        }
        if (!note) return;
      }
      btn.disabled = true;
      try {
        var res = await fetchFn(endpoint + "/" + encodeURIComponent(id), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: to, note: note }),
        });
        if (!res.ok) {
          var refused = {};
          try { refused = await res.json(); } catch (e) { /* no body */ }
          throw new Error((refused && refused.error) || "HTTP " + res.status);
        }
        await load();
        if (typeof opts.onChange === "function") opts.onChange();
      } catch (e) {
        btn.disabled = false;
        if (typeof opts.onError === "function") opts.onError(e);
        else alert("Could not update: " + e.message);
      }
    }

    root.addEventListener("change", function (e) {
      var c = e.target && e.target.getAttribute && e.target.getAttribute("data-c");
      if (!c || c === "reload") return;
      state[c] = e.target.value;
      load();
    });
    root.addEventListener("click", function (e) {
      if (e.target && e.target.getAttribute && e.target.getAttribute("data-c") === "reload") load();
    });

    load();
    return { reload: load, state: state, ask: ask, transition: transition };
  }

  var api = {
    mount: mount,
    // Exposed for the contract test, and for an app that wants to render
    // its own chrome around the same lifecycle.
    STATUSES: STATUSES, OFFERED: OFFERED, KINDS: KINDS,
    REASON_REQUIRED_FOR: REASON_REQUIRED_FOR,
    CLOSED_STATUSES: CLOSED_STATUSES, AUDIT_KINDS: AUDIT_KINDS, MESSAGE_MAX_CHARS: MESSAGE_MAX_CHARS,
    _internals: {
      summaryHtml: summaryHtml, detailHtml: detailHtml, esc: esc,
      personName: personName, waited: waited, unreadFirst: unreadFirst, lastReporterMessageAt: lastReporterMessageAt,
    },
  };

  if (typeof globalThis !== "undefined") globalThis.__bugReportTriage = api;
  if (typeof window !== "undefined") window.BugReportTriage = api;
})();
