"""Every field the Python backend sends is in openapi.yaml (practice T5).

The spec is the documentation the other stacks and the UI are built from; a
field the server sends but the spec never names is a field nobody else knows
about. Added with backends 2.2.0, whose new fields (actorName, canNotify,
notified, changedByName) were documented by hand.
"""
from __future__ import annotations

import pathlib
import re

from flask import Flask

from bug_report import FilesystemStore, create_blueprint

SPEC = pathlib.Path(__file__).resolve().parents[2] / "spec" / "openapi.yaml"


def _schema_properties(name: str) -> set[str]:
    """Property names of one components/schemas entry, including those of an
    allOf branch, read by indentation (no YAML dependency in this package)."""
    lines = SPEC.read_text().splitlines()
    start = lines.index(f"    {name}:")
    props: set[str] = set()
    stack: list[int] = []  # key indents of the open `properties:` blocks; only the outermost counts
    for line in lines[start + 1:]:
        if re.match(r"^ {0,4}\S", line):
            break  # the next schema
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        while stack and indent < stack[-1]:
            stack.pop()
        k = re.match(r"^\s+([A-Za-z_]\w*):", line)
        if k and len(stack) == 1 and indent == stack[0]:
            props.add(k.group(1))
        if re.match(r"^\s+properties:\s*$", line):
            stack.append(indent + 2)
    return props


def _client(tmp_path):
    def notifier(n):
        return "id-1"

    app = Flask(__name__)
    app.register_blueprint(create_blueprint(
        store=FilesystemStore(tmp_path), is_admin=lambda r: True, notifier=notifier,
        actor_identity=lambda r: {"email": "chris.hamblin@helloleap.ai", "name": "Chris Hamblin"},
    ), url_prefix="/api")
    return app.test_client()


def test_every_field_the_server_sends_is_in_the_spec(tmp_path):
    c = _client(tmp_path)
    bid = c.post("/api/bugs", json={"title": "t", "details": "d", "metaUrl": "https://x/"}).get_json()["id"]
    c.patch(f"/api/bugs/{bid}", json={"status": "triaged", "note": ""})
    other = c.post("/api/bugs", json={"details": "other"}).get_json()["id"]
    triaged = c.patch(f"/api/bugs/{bid}", json={"area": "Belt", "priority": "now", "owner": "a@example.com",
                                                "parentId": other}).get_json()
    voted = c.post(f"/api/bugs/{bid}/vote").get_json()
    dup = c.patch(f"/api/bugs/{other}", json={"duplicateOf": bid}).get_json()
    created = c.post("/api/bugs", json={"details": "again"}).get_json()
    closed = c.patch(f"/api/bugs/{bid}", json={"status": "resolved", "note": "done", "notify": True}).get_json()
    detail = c.get(f"/api/bugs/{bid}").get_json()
    summary = c.get("/api/bugs?days=1").get_json()["bugs"][0]

    summary_spec = _schema_properties("BugSummary")
    bug_spec = summary_spec | _schema_properties("Bug")
    audit_spec = _schema_properties("AuditEntry")
    assert {"actorName", "changedByName"} & (summary_spec | audit_spec) == {"actorName", "changedByName"}

    assert set(summary) - summary_spec == set()
    assert set(detail) - bug_spec == set()
    # and the other way: every property the spec names is one the server really sends
    # (`notified` appears on a PATCH response only; `canNotify` on a detail read only)
    assert summary_spec - set(summary) == set(), "the spec promises a summary field the server does not send"
    assert bug_spec - {"notified"} - set(detail) == set(), "the spec promises a detail field the server does not send"
    assert audit_spec - set(closed["audit"][0]) == set(), "the spec promises an audit field the server does not send"
    assert set(closed) - bug_spec == set()
    for row in closed["audit"]:
        assert set(row) - audit_spec == set()
    assert set(closed["notified"]) <= {"ok", "to", "error"}
    # v3: the triage fields, the duplicate decline and the new response shapes
    for resp in (triaged, dup):
        assert set(resp) - bug_spec == set()
        for row in resp["audit"]:
            assert set(row) - audit_spec == set()
    assert {"area", "priority", "owner", "parentId", "duplicateOf", "votes", "app", "product", "kind"} <= set(summary)
    assert set(voted) == _schema_properties("Voted")
    assert set(created) <= _schema_properties_of_created()


def _list_body_properties() -> set[str]:
    """The listBugs 200 body's top-level properties, from the inline schema."""
    text = SPEC.read_text()
    block = text[text.index("operationId: listBugs"):text.index("  /bugs/{id}:")]
    after = block[block.index("properties:", block.index('"200":')):]
    return set(re.findall(r"^ {18}(\w+):\s*$", after, re.M))


def test_the_list_body_is_the_same_in_the_server_the_spec_and_both_types(tmp_path):
    body = _client(tmp_path).get("/api/bugs?days=1").get_json()
    spec_keys = _list_body_properties()
    assert spec_keys == {"bugs", "canTriage"}
    assert set(body) == spec_keys
    from importlib import util
    py = pathlib.Path(__file__).resolve().parents[2] / "spec"
    mod = util.spec_from_file_location("spec_types", py / "types.py")
    m = util.module_from_spec(mod); mod.loader.exec_module(m)
    assert set(m.BugList.__annotations__) == spec_keys
    ts = (py / "types.ts").read_text()
    block = ts[ts.index("export interface BugList"):]
    assert set(re.findall(r"^  (\w+)\??:", block[:block.index("}")], re.M)) == spec_keys


def _schema_properties_of_created() -> set[str]:
    """The 201 body's properties, read from the createBug response (an inline schema)."""
    text = SPEC.read_text()
    block = text[text.index("operationId: createBug"):text.index('"400":')]
    after = block[block.index('"201":'):]
    return set(re.findall(r"^ {18}(\w+):\s*$", after, re.M))


def test_every_contract_summary_field_is_a_bugsummary_property_in_the_spec():
    import json
    contract_json = json.loads((SPEC.parent / "report-contract.json").read_text())
    assert set(contract_json["summaryFields"]) - _schema_properties("BugSummary") == set()


def test_the_vote_route_the_list_filters_and_the_patch_fields_are_in_the_spec():
    text = SPEC.read_text()
    assert "/bugs/{id}/vote:" in text and "operationId: voteBug" in text and "operationId: unvoteBug" in text
    for filt in ("app", "kind", "area", "priority"):
        assert f"name: {filt}\n" in text
    patch = text[text.index("operationId: patchBug"):text.index("/bugs/{id}/vote:")]
    for field in ("area:", "priority:", "owner:", "parentId:", "duplicateOf:"):
        assert field in patch
    assert "required: [status]" not in patch


def test_types_py_and_types_ts_name_every_v3_summary_field():
    import json
    fields = json.loads((SPEC.parent / "report-contract.json").read_text())["summaryFields"]
    # inside BugSummary only: BugPatch and BugCreate name some of the same fields
    py = (SPEC.parent / "types.py").read_text()
    py = py[py.index("class BugSummary"):py.index("class AuditEntry")]
    ts = (SPEC.parent / "types.ts").read_text()
    ts = ts[ts.index("export interface BugSummary"):ts.index("export interface AuditEntry")]
    for f in fields:
        assert re.search(rf"^\s+{f}\??:", ts, re.M), f"types.ts BugSummary lacks {f}"
        assert re.search(rf"^\s+{f}:", py, re.M), f"types.py BugSummary lacks {f}"


def test_the_id_pattern_is_the_same_in_the_spec_the_python_model_and_the_node_model():
    """3.2.0: ids end in 6 or 12 hex. The three places that match an id must carry one pattern."""
    import re
    from bug_report import models
    spec = re.search(r"pattern: '(\^bug-[^']+)'", SPEC.read_text()).group(1)
    node = re.search(r"BUG_ID_RE = /(.+)/;", (SPEC.parents[1] / "backend-node/src/models.js").read_text()).group(1)
    assert models._BUG_ID_RE.pattern == spec == node


# ---- contract v4 (3.4.0): ask, answer, note, read -------------------------------

def test_the_conversation_responses_are_in_the_spec_and_carry_the_contract_fields(tmp_path):
    import json
    contract_json = json.loads((SPEC.parent / "report-contract.json").read_text())
    c = _client(tmp_path)   # the caller is the reporter AND an admin here, so one client can do all four
    bid = c.post("/api/bugs", json={"details": "d", "metaUrl": "https://x/"}).get_json()["id"]
    asked = c.post(f"/api/bugs/{bid}/ask", json={"question": "which?"}).get_json()
    answered = c.post(f"/api/bugs/{bid}/answer", json={"answer": "that"}).get_json()
    noted = c.post(f"/api/bugs/{bid}/note", json={"note": "and"}).get_json()
    read = c.post(f"/api/bugs/{bid}/read").get_json()
    summary = next(b for b in c.get("/api/bugs?days=1").get_json()["bugs"] if b["id"] == bid)
    bug_spec = _schema_properties("BugSummary") | _schema_properties("Bug")
    audit_spec = _schema_properties("AuditEntry")
    for resp in (asked, answered, noted, read):
        assert set(resp) - bug_spec == set()
        for row in resp["audit"]:
            assert set(row) - audit_spec == set()
    assert asked["notified"]["ok"] is True
    # the server sends every field the contract lists, on a list row and on every audit row
    assert set(contract_json["summaryFields"]) - set(summary) == set()
    for row in read["audit"]:
        assert set(contract_json["auditFields"]) - set(row) == set()
    assert [r["kind"] for r in read["audit"] if r["kind"]] == contract_json["auditKinds"]


def test_the_conversation_routes_and_bodies_are_in_the_spec_and_both_types():
    text = SPEC.read_text()
    for route, op, key in (("ask", "askReporter", "question"), ("answer", "answerQuestion", "answer"),
                           ("note", "addNote", "note"), ("read", "markRead", None)):
        assert f"  /bugs/{{id}}/{route}:" in text and f"operationId: {op}" in text
        if key:
            block = text[text.index(f"operationId: {op}"):]
            block = block[:block.index("responses:")]
            assert f"required: [{key}]" in block and "maxLength: 2000" in block
    ts = (SPEC.parent / "types.ts").read_text()
    py = (SPEC.parent / "types.py").read_text()
    for name, key in (("BugAsk", "question"), ("BugAnswer", "answer"), ("BugNote", "note")):
        assert re.search(rf"export interface {name} {{\n  {key}: string;", ts), name
        assert re.search(rf"class {name}\(TypedDict\):\n    {key}: str", py), name
    for t in (ts, py):
        assert "kind" in t[t.index("AuditEntry"):]


def test_the_patch_notes_limit_in_the_spec_is_the_contracts():
    """The PATCH note's own limit was 500, and cut; it is the contract's message limit, and refused."""
    from bug_report import contract
    text = SPEC.read_text()
    block = text[text.index("                note:\n"):]
    block = block[:block.index("changedBy:")]
    assert f"maxLength: {contract.MESSAGE_MAX_CHARS}\n" in block


def test_the_package_version_is_one_number():
    """`__version__` said 3.2.0 through the whole of 3.3.0: one source, checked."""
    import bug_report
    toml = (pathlib.Path(__file__).resolve().parents[1] / "pyproject.toml").read_text()
    assert re.search(r'^version = "([^"]+)"', toml, re.M).group(1) == bug_report.__version__
