# `bug-report-py` — Python backend

Flask blueprint implementing the [bug-report API spec](../spec/openapi.yaml). Pluggable storage; file, in-memory and PostgreSQL stores ship in the box. Version 3 adds the central-store pieces: triage fields, votes, `PostgresStore`, the proxy, the service-side trust helper and `import_reports` (sections below).

## Install

```bash
pip install "bug-report-py @ git+https://github.com/LeapAutomation/bug-report-widget.git#subdirectory=packages/backend-python"
```

## Use

```python
from flask import Flask, request
from bug_report import create_blueprint, FilesystemStore

app = Flask(__name__)

def is_admin(req):
    # Whatever your auth model is. For a single-user app, return True.
    return req.headers.get("X-Admin") == "yes"

app.register_blueprint(create_blueprint(
    store=FilesystemStore("/var/lib/bugs"),
    is_admin=is_admin,
    default_actor_email="ops@example.com",
    build_sha=lambda: read_build_sha_from_disk(),  # optional
), url_prefix="/api")
```

Routes mounted (under the prefix you pass):

| Method | Path                       | Auth-gated      |
|--------|----------------------------|-----------------|
| POST   | /bugs                      | open            |
| GET    | /bugs                      | everyone; a non-admin sees only what they may (3.2.0) |
| GET    | /bugs/{id}                 | admin, a feature, or the caller's own (3.2.0) |
| PATCH  | /bugs/{id}                 | `is_admin`      |
| GET    | /bugs/{id}/screenshot      | admin, a feature, or the caller's own (3.2.0) |
| POST   | /bugs/{id}/vote            | signed in (3.0.0), on a report they may see |
| DELETE | /bugs/{id}/vote            | signed in (3.0.0), on a report they may see |

**What a non-admin sees (3.2.0).** A caller for whom `is_admin` is false gets, from the list, only reports with `kind=feature`
(so people can see and vote on them) and their own reports (`actor_email` equals the caller, any kind). Detail, screenshot and vote
on anyone else's report are 404, the same answer as a missing id (nothing leaks); triage (PATCH) stays admin-only. A list with `status=open` therefore counts only what the caller can
see. The caller is the checked `actor_identity` when the app gave one (with `TrustedCallers`, the `X-Leap-Actor-*` headers), else the
request's own `actorEmail` (never `default_actor_email`), so without `actor_identity` this is advice, not a boundary. Admins see everything.

**Ids.** New ids are `bug-YYYYMMDD-HHMMSS-` plus 6 lowercase hex; 12 hex is accepted too (reports imported from LeapHQ), and nothing else.

## Triage fields, votes and filters (3.0.0)

`PATCH /bugs/{id}` takes `area`, `priority` (`now|next|later`), `owner` (an email), `parentId` and `duplicateOf`
with or without a `status` (a null or empty value clears a field). Each change writes an audit row whose note says
what changed (`area: none -> Cutter; priority: none -> now`); a value equal to the current one writes nothing.
`duplicateOf` also declines the report with the note `duplicate of <id>`. A `parentId` that would make a cycle is 400.

`POST /bugs/{id}/vote` and `DELETE /bugs/{id}/vote` need only a signed-in caller (the `actor_identity` email; without
that hook, the body's `actorEmail`), one vote per person, case-insensitively. `GET /bugs` filters by `app`, `kind`,
`area` and `priority` as well as `status` and `days`. Every summary carries `kind`, `app`, `product`, `area`,
`priority`, `owner`, `parentId`, `duplicateOf` and `votes`, and (3.3.0) `myVote`, whether the caller has voted (false with no
identity; a store with `voted_among` is asked once per list). A repeat POST is a 200 with `voted: true`; DELETE with nothing to take
back answers `voted: false`; both carry the current `votes`. `GET /bugs` also carries a top-level `canTriage` and the detail carries one: the `is_admin` answer for the caller (3.3.0), the signal for showing triage controls. The Node backend sends neither `myVote` nor `canTriage`.

**Claims mode and `canTriage`.** `myVote` is asked for the same person `_caller_email` gives (the checked identity, or without
`actor_identity` the request's own `actorEmail`), never `default_actor_email`: an anonymous caller reads `false` even after the
default actor has voted, and a caller who claims that address reads `true` (claims are unchecked in that mode, as for filing).
`canTriage` is only as good as the `is_admin` you pass: the default is `lambda req: True`, so an app that does not pass `is_admin`
tells everyone `canTriage: true`. A store with `add_vote` but no `voted_among` still votes; `voted` then reports what was asked. A record written before v3 has them null and `votes` 0.
`create_blueprint(app_stamp=lambda req: "placements")` stamps the app a report is filed under (the body's `app` is
never read); `guard=` refuses a request before any route runs.

## PostgresStore (3.0.0)

```python
# pip install "bug-report-py[postgres]"     # psycopg 3
import psycopg
from bug_report import create_blueprint
from bug_report.pg import PostgresStore

store = PostgresStore(lambda: psycopg.connect(dsn))   # a connection factory: one per operation
store.ensure_schema()                                  # idempotent: reports, report_audit, report_votes
create_blueprint(store=store, ...)
```

The factory is called for every operation and the connection used as a context manager (commit, then close), so a
service whose password is a short-lived Entra token passes a factory that fetches a fresh one; a pool's
`pool.connection` works too. The `record` jsonb column holds what `FilesystemStore` writes (the same JSON, key for key;
jsonb does not keep key order or whitespace); `app`, `kind`, `status`, `added_at`, `area`, `priority`, `owner`,
`parent_id` and `duplicate_of` are copies lifted out for the list filters, and `kind` there is the effective kind
(stored, else derived from the tags). `since` is filtered on the `added_at` column. `update_bug` (what PATCH calls) is one
transaction: `SELECT ... FOR UPDATE` on the row, then one UPDATE, so two PATCHes of different fields both land.
Database errors surface as `StoreError`.

## Moving an app's reports into the central store (3.0.0)

```python
from bug_report import FilesystemStore, ImportMismatch, import_reports
from bug_report.pg import PostgresStore

counts = import_reports(FilesystemStore("/data/bugs"), PostgresStore(connect), app="placements")
# {"copied": {"open": 12, "declined": 3}, "skipped": {}, "audit": 41, "screenshots": 9, "votes": 0}
```

**One run, at cutover, with the app's writes frozen.** It keeps ids, audit rows, screenshots and votes; a report that has
no `app` gets this one, which must be in `contract.APP_PRODUCTS` (else `ValueError`, nothing touched). A second run over
a finished import copies nothing (those reports are counted under `skipped`). It first compares every report already
in the destination with the source (status, triage fields, votes, audit length and last audit row); if any differs it raises
`ImportMismatch` with `.ids` and writes nothing, so a source edited after the first run is noticed, not half-merged.
There is no resume: a run that died half-way shows up as differing ids on the next.

## An app's `/api/bugs` as a proxy to the central service (3.0.0)

```python
from bug_report import create_proxy_blueprint
from bug_report.identity import person_provider

app.register_blueprint(create_proxy_blueprint(
    central_url="https://leaphq-reports.internal/api/bugs",
    app="placements",
    token_provider=lambda: credential.get_token(SCOPE).token,        # the app's own managed identity
    person_provider=person_provider(trust_easyauth=True),            # the signed-in person
), url_prefix="/api")
```

Every route (POST, list, detail, PATCH, vote, screenshot) is forwarded with its method, query, body and content type,
and the service's status, body, content type and `Location` come back unchanged (a 302 to a signed screenshot URL is
not followed). Each forwarded request carries `Authorization: Bearer <token_provider()>`, `X-Leap-Actor-Email` and
`X-Leap-Actor-Name` (percent-encoded) from `person_provider()`, and `X-Leap-App: <app>`; the browser's own
`Authorization` and `X-Leap-*` headers are dropped. A 401/403 the service marks as a refusal of the APP (`X-Leap-Trust-Refusal`, set by `guard=`; 3.0.1) comes back as a
502 `the reports service refused this app`, the real status and body going to the log: a client that reads a 401 as "your
sign-in failed" (a seal laptop's outbox) must never be told that about a setup mistake. The blueprint's own 403 (not an admin)
and 401 (sign in to vote) pass through. A list with no `app` query is asked for as `app=<this app>` (3.0.1); an explicit `app`
passes through. A `..` path segment is refused (400). A service that cannot be reached is a 502, and a token or identity that cannot be
produced is a 502 with nothing sent; the 502 bodies are generic (the reason goes to the log, not the browser). Standard library only (`http.client`; it never sends `Connection: close`, which Azure Container Apps' internal ingress answers by cutting large responses short).

### Without Flask: `bug_report.proxy.forward` (3.1.0)

An app that is not Flask (a standard-library `http.server`, say) calls the proxy's core directly. The blueprint above is a
thin wrapper over it, so every rule is the same:

```python
from bug_report.proxy import forward

status, body, headers = forward(
    method, rest, query, body, browser_headers,      # rest: "" | "<id>" | "<id>/vote" | "<id>/screenshot"; query: no "?"
    central_url="http://leaphq-reports/api/bugs", app="report",
    token_provider=lambda: credential.get_token(SCOPE).token,
    person_provider=lambda: {"email": "ann@example.com", "name": "Ann"},
)
# write `status`, `headers` and `body` back to the browser
```

It returns `(status, body_bytes, headers_dict)` and never raises for a service or network problem (those are 502s). The
package still depends on Flask and `import bug_report` imports it; `forward()` itself uses no Flask. `rest` may be raw from the request line (`a%20b`, `%2e%2e`) or already decoded; it is decoded once and `..`, `.` and `\` segments are refused (400, nothing sent) either way.

## The service side: who is calling (3.0.0)

```python
from bug_report import TrustedCallers, create_blueprint

callers = TrustedCallers(
    trusted_apps={"<placements client id>": "placements", "<seal client id>": "sealviewer"},
    verify_token=verify_entra_token,          # YOURS: raw bearer token -> claims dict, or raise. No JWT code here.
)
create_blueprint(store=store, actor_identity=callers.actor_identity, app_stamp=callers.app_stamp,
                 guard=callers.guard, is_admin=callers.is_admin_in(BUG_ADMINS))
```

**`verify_token` must check the signature, the issuer, the audience and the expiry.** A verifier that only decodes the
token makes every trusted client id spoofable: anyone can write `azp` into a token they made up. (The service uses PyJWT
with the tenant's signing keys; this library has no JWT dependency, by design.)

**Every request needs a valid app token; there is no person path** (Ken, 2026-11-14). `trusted_caller(request,
trusted_apps, verify_token)` is the function underneath. No bearer token is 401, and the service never reads
`X-Ms-Client-Principal` or Tailscale headers, whatever else the request carries. A verifier that raises or returns no claims
is 401; a token whose `azp` or `appid` claim is not in `trusted_apps` is 403; neither falls back to anything. Only behind a
good token from a trusted app are `X-Leap-Actor-Email` / `-Name` believed, and `app` is the mapped name. A disagreeing
`X-Leap-App` is ignored, and the response says which won: `X-Leap-App-Used` and `X-Leap-App-Ignored` headers, `app` and
`appIgnored` in the POST body.

**Filing for another app (3.5.0).** `TrustedCallers(trusted_apps, verify_token, file_for={"leaphq": {"report", "fleet"}})`
lets the named caller file a report INTO one of those apps by sending `X-Leap-App: report`; the report is stamped
`report` and `X-Leap-App-Used` says so. Only the stamp on a new report changes: triage is still decided by the person.
A claim outside the caller's set still loses, as above.

`bug_report.identity` holds the person logic for an APP behind its own gateway (its `trusted_person()`, handed to
`create_proxy_blueprint`): `trusted_person`, `trusted_identity`, `entra_claims`, `env_flag`. `trust_easyauth=True` believes
EasyAuth's `X-Ms-Client-Principal`; `loopback_headers=True` (off by default) believes Tailscale Serve's headers from a
loopback peer only. Nothing reads the environment for you. The central service does not use any of this.

## Emailing the reporter on close (2.2.0)

```python
# pip install "bug-report-py[email]"   # azure-communication-email, azure-identity
from bug_report import create_blueprint, AcsNotifier

create_blueprint(
    store=store,
    actor_identity=lambda req: {"email": signed_in_address(req), "name": signed_in_name(req)},
    notifier=AcsNotifier.from_env(),   # None when not configured: no emails, no tick box
    app_url="https://sv.example.com",  # linked when the report has no page URL
)
```

`PATCH {status, note, notify: true}` on a change to `resolved`/`declined` writes the change and its audit row, then
emails the reporter and writes a second audit row with the outcome. A failed send never undoes the change; the
response carries `notified: {ok, to, error?}`. Environment for `AcsNotifier.from_env()`: `ACS_ENDPOINT` (managed
identity; `BUG_NOTIFY_CLIENT_ID` for a user-assigned one) or `ACS_CONNECTION_STRING`, `BUG_NOTIFY_SENDER`,
`BUG_NOTIFY_DOMAINS` (comma list; an address outside it is refused). Any `notifier(notice) -> message id` that
raises on failure works in its place.

## Asking the reporter a question (3.4.0, contract v4)

A triager can ask the person who filed a report a question without closing it. Waiting on the reporter is a field
(`awaiting`), not a status: the report stays open or triaged. Needs the same `notifier` and `actor_identity` as above.

| Route | Who | What it does |
|---|---|---|
| `POST /bugs/<id>/ask {question}` | admin | Audit row `kind: question`; `awaiting: "reporter"`, `awaitingSince: now`; then emails the reporter the question with a link to `<their page>?report=<id>&reply=1`, which opens the widget's reply box (widget 1.7.0). The outcome is its own audit row and `notified` in the response, as for closing. 409 on a closed report, or where `canNotify` is false. |
| `POST /bugs/<id>/answer {answer}` | the reporter | Audit row `kind: answer`; clears `awaiting`; `unread: "answer"`. 409 when no question is waiting. |
| `POST /bugs/<id>/note {note}` | the reporter | Any time on an open or triaged report. Audit row `kind: note`; `unread: "note"`. |
| `POST /bugs/<id>/read {seen?}` | admin | `unread` back to null (no audit row). The triage UI calls it when a triager opens the report, with `seen` = the latest answer or note it showed; one written since keeps the marker (409). |

"The reporter" is the caller whose address equals the report's `actorEmail` (without case), checked as for what a
non-admin may see. Anyone else, an admin included, gets the 404 a missing report gets. Texts are at most 2000
characters (a 400, never cut). Answers and notes email nobody: the queue shows them. Closing a report clears `awaiting`.

**The one reminder.** The library has no scheduler. `send_reminders(store, notifier, app_url=...)` emails each reporter
whose question has waited 7 days (`contract.REMINDER_AFTER_DAYS`) with no answer, once per question, and records
`reminded <name> <address>` (or the failure) in the audit. It is safe to run as often as you like: each question is claimed by a compare-and-set on the record before anything
is sent, so it is never sent twice (across processes on `PostgresStore`; one job at a time on `FilesystemStore`, whose
lock is per process), and a failed send is not retried. With no notifier it claims nothing. A service runs it from a scheduled job:

```python
from bug_report import send_reminders
for r in send_reminders(store, AcsNotifier.from_env(), app_url=APP_URL):
    print(r)   # {"id", "ok", "to", "error"?}
```

**Stores.** No schema change: the new fields live in the record (the JSON file, or the `record` jsonb column), like
every field the list does not filter on, and audit rows gain `kind` inside their JSON. A record written before 3.4.0
reads back with the new fields null. `update_bug` takes `expect={attr: value}` and raises `Conflict` (changing
nothing) when the record no longer holds those values.

Open-by-default for POST and single-bug GET is deliberate: any user (or agent) can file, and the user who filed should be able to read back their own report. Tighten in your own auth wrapper if your threat model needs it.

## Stores

| Class | Purpose |
|---|---|
| `InMemoryStore` | Tests, dev. Dict-backed; lost on process restart. |
| `FilesystemStore(root)` | Single-host production. One JSON per bug + audit JSONL + votes JSONL + PNG. What `claude-tmux-dashboard` runs in production. |
| `bug_report.pg.PostgresStore(connect)` | The central store (3.0.0); see above. Needs `bug-report-py[postgres]`. |

To plug in another backend (SQLite, S3, …) implement the `Store` protocol — see [`bug_report/store.py`](bug_report/store.py). The blueprint depends on the protocol only.

## Tests

```bash
cd packages/backend-python
pip install -e ".[test]"
pytest
```

The blueprint suite runs against every store (in-memory, filesystem, PostgreSQL). Any new `Store` implementation should be added to the `store` fixture in `test_blueprint.py` and the `any_store` fixture in `tests/conftest.py` and will be exercised by the same contract.

The PostgreSQL tests use a real server: set `BUG_REPORT_PG_DSN` (a server you can create schemas on; each test gets its own schema), or have Homebrew's `postgresql@16` installed and a throwaway one is started on a free port in a temp directory. With neither, they skip and say why; under `CI=true` a missing Postgres fails instead.

## Invariants enforced

- **Every successful PATCH writes an audit row.** A no-op (status == current status, no field change, no note) MUST NOT add a row. A non-blank note without a status change is its own row (from = to), never dropped. A note over 2000 characters is a 400, never cut.
- **Screenshot is optional always.** POST without one returns 201.
- **`addedBy=agent` auto-adds `agent-self-report` tag.** Agent-filed bugs are first-class entries in the same queue, marked so admins can spot them.
- **Body limits server-enforced.** 10 KB details, 5 MB screenshot. Form/JSON both supported.
