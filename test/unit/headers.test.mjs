import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { applyMeridianHeaders, requestIdentity } from "../../src/headers.ts"

const SESSION = "ses_test"
const AFFINITY = ["x-opencode-session", "x-session-affinity", "x-session-id"]

function headersFor(input, agentModes = new Map(), headers = {}) {
  applyMeridianHeaders(headers, requestIdentity({ sessionID: SESSION, ...input }, agentModes))
  return headers
}

function assertAttached(headers) {
  for (const name of AFFINITY) assert.equal(headers[name], SESSION, name)
}

function assertDetached(headers) {
  for (const name of AFFINITY) assert.equal(headers[name], undefined, name)
}

describe("compaction", () => {
  for (const input of [
    { kind: "compaction", agent: "build" },
    { kind: "primary", agent: "compaction" },
  ]) {
    it(`keeps the session's tier for kind=${input.kind} agent=${input.agent}`, () => {
      const headers = headersFor(input)
      assertAttached(headers)
      // A `subagent-` source would make Meridian pick the 200k subagent model.
      assert.equal(headers["x-meridian-source"], "fork-compaction")
      assert.equal(headers["x-opencode-agent-mode"], "primary")
    })
  }
})

describe("hidden one-shots", () => {
  for (const kind of ["title", "generate"]) {
    it(`detaches kind=${kind} and names it after the kind`, () => {
      const headers = headersFor({ kind, agent: "build" })
      assertDetached(headers)
      assert.equal(headers["x-meridian-source"], `subagent-${kind}`)
      assert.equal(headers["x-opencode-agent-name"], kind)
      assert.equal(headers["x-opencode-agent-mode"], "subagent")
    })
  }

  it("detaches the summary agent by its id", () => {
    const headers = headersFor({ kind: "primary", agent: "summary" })
    assertDetached(headers)
    assert.equal(headers["x-meridian-source"], "subagent-summary")
    assert.equal(headers["x-opencode-agent-mode"], "subagent")
  })
})

describe("agent loop", () => {
  it("binds every affinity header and takes the agent's configured mode", () => {
    const headers = headersFor({ kind: "primary", agent: "Reviewer" }, new Map([["reviewer", "subagent"]]))
    assertAttached(headers)
    assert.equal(headers["x-meridian-source"], undefined)
    assert.equal(headers["x-opencode-agent-mode"], "subagent")
    assert.equal(headers["x-opencode-agent-name"], "Reviewer")
  })

  it("declares a primary step as a concurrent flow so a stale one is replayed, not refused", () => {
    const headers = headersFor({ kind: "primary", agent: "build" })
    assertAttached(headers)
    // Meridian answers 400 when a compaction advances the session while an
    // undeclared step waits; a `subagent-` source would also change its tier.
    assert.equal(headers["x-meridian-source"], "fork-primary")
    assert.equal(headers["x-opencode-agent-mode"], "primary")
  })

  it("falls back to the built-in modes", () => {
    assert.equal(headersFor({ kind: "primary", agent: "build" })["x-opencode-agent-mode"], "primary")
    assert.equal(headersFor({ kind: "primary", agent: "explore" })["x-opencode-agent-mode"], "subagent")
  })

  it("replaces stale identity headers in any casing", () => {
    const headers = headersFor({ kind: "primary", agent: "build" }, new Map(), {
      "X-Session-Affinity": "ses_other",
      "X-Parent-Session-Id": "ses_parent",
      "X-Meridian-Source": "subagent-stale",
      "X-Meridian-Opencode-Turn": "stale-attestation",
      "Anthropic-Beta": "interleaved-thinking-2025-05-14",
    })
    assert.deepEqual(Object.keys(headers).sort(), [
      ...AFFINITY,
      "x-meridian-source",
      "x-opencode-agent-mode",
      "x-opencode-agent-name",
    ].sort())
    assertAttached(headers)
    assert.equal(headers["x-meridian-source"], "fork-primary")
  })

  it("rewrites a Headers object at the HTTP boundary", () => {
    const headers = new Headers({
      "anthropic-beta": "compact-2026-01-12",
      "x-opencode-session": "ses_other",
      "content-type": "application/json",
    })
    applyMeridianHeaders(headers, requestIdentity({ sessionID: SESSION, agent: "build", kind: "compaction" }, new Map()))
    assert.equal(headers.get("anthropic-beta"), null)
    for (const name of AFFINITY) assert.equal(headers.get(name), SESSION, name)
    assert.equal(headers.get("x-meridian-source"), "fork-compaction")
    assert.equal(headers.get("content-type"), "application/json")
  })
})