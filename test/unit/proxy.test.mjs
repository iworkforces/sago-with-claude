import assert from "node:assert/strict"
import { describe, it } from "node:test"

const HOLD = "MERIDIAN_SESSION_TURN_MAX_HOLD_MS"
const LEGACY_HOLD = "CLAUDE_PROXY_SESSION_TURN_MAX_HOLD_MS"

describe("session turn watchdog", () => {
  for (const [name, overrides, expected] of [
    ["allows 30 minutes by default", {}, "1800000"],
    ["respects a shorter explicit limit", { [HOLD]: "120000" }, "120000"],
    ["does not shadow a legacy limit", { [LEGACY_HOLD]: "900000" }, undefined],
  ]) {
    it(name, async (t) => {
      const original = process.env
      t.after(() => { process.env = original })
      process.env = { ...overrides }

      // The proxy applies defaults on import, so each case needs a fresh module.
      await import(`../../src/proxy.ts?case=${encodeURIComponent(name)}`)

      assert.equal(process.env[HOLD], expected)
      assert.equal(process.env[LEGACY_HOLD], overrides[LEGACY_HOLD])
    })
  }
})
