/**
 * Request identity headers for Meridian.
 *
 * Meridian keys its per-session turn lease on `x-opencode-session` (falling
 * back to `x-session-affinity`), picks the model tier from
 * `x-opencode-agent-mode` (primary → 1M context, subagent → 200k), and treats
 * subagent-mode requests as independent flows that may run concurrently with
 * the session's primary turn. An `x-meridian-source` starting with
 * `subagent-` forces the subagent tier as well; one starting with `fork-`
 * declares the same concurrent flow but keeps the declared tier.
 *
 * OpenCode runs a few hidden one-shot requests (title, summary) on the *same*
 * session id as the user's prompt, concurrently with it. If they carry the
 * session header they contend for the lease and whichever request waited is
 * rejected with "This session advanced while the request was waiting" — about
 * half the time that is the user's first message. Those requests are detached
 * here: no session header, subagent mode, and an `x-meridian-source` marker so
 * the proxy can still tell where they came from. This mirrors what Meridian's
 * own OpenCode plugins do.
 *
 * Compaction and the agent's own steps stay attached and can still overlap: a
 * step that rewrote its history while a compaction held the lease would get
 * the same rejection. Both carry a `fork-` source, so Meridian replays the
 * history they sent instead.
 *
 * Leaf module: no imports from index.ts or proxy.ts.
 */

export type AgentMode = "primary" | "subagent"

export interface RequestIdentity {
  sessionID: string
  /**
   * ASCII-only agent name, "unknown" when OpenCode did not pass one. Title and
   * generate one-shots are named after their request kind instead.
   */
  agentName: string
  agentMode: AgentMode
  /** True for hidden one-shots that must not share the session's lease. */
  detached: boolean
  /** `x-meridian-source` for attached requests; unset for subagents. */
  source?: string
}

/** Hidden one-shot agents OpenCode runs concurrently with the primary turn. */
export const DETACHED_AGENTS: ReadonlySet<string> = new Set(["title", "summary"])

/** Compaction runs in the session's lineage and keeps its model tier. */
export const COMPACTION_AGENT = "compaction"

/** Request kinds OpenCode runs as hidden one-shots next to the agent loop. */
const ONE_SHOT_KINDS: ReadonlySet<string> = new Set(["title", "generate"])

/**
 * Compaction carries the history it summarizes, so it needs the conversation's
 * model tier. A `fork-` source lets it run alongside the session's turn without
 * the demotion to the subagent tier that a `subagent-` source would cause.
 */
const COMPACTION_SOURCE = "fork-compaction"

/**
 * OpenCode sends the full history with every step, so replaying a stale one
 * loses nothing, while a refused one ends the turn. Subagent steps need no
 * source: their mode already declares the concurrent flow.
 */
const PRIMARY_SOURCE = "fork-primary"

/**
 * Modes of OpenCode's built-in agents, used before the agent transform runs.
 */
const BUILTIN_AGENT_MODES: Record<string, AgentMode> = {
  build: "primary",
  plan: "primary",
  general: "subagent",
  explore: "subagent",
  title: "primary",
  summary: "primary",
  compaction: "primary",
}

/** Session spellings Meridian's adapters read; attached requests set all. */
const AFFINITY_HEADERS = [
  "x-opencode-session",
  "x-session-affinity",
  "x-session-id",
] as const

/** Every header spelling that can bind a request to a session. */
const SESSION_HEADERS = [...AFFINITY_HEADERS, "x-parent-session-id"] as const

const CONTROL_HEADERS = [
  "x-meridian-source",
  "x-opencode-agent-mode",
  "x-opencode-agent-name",
  // Signed human-turn attestation for Meridian's priority routing. This plugin
  // never signs one, so any value present is stale or foreign.
  "x-meridian-opencode-turn",
] as const

/** Strip non-ASCII (e.g. zero-width spaces) that make undici reject the header. */
export function safeAgentName(raw: unknown): string {
  return String(raw ?? "unknown").replace(/[^\x20-\x7E]/g, "").trim() || "unknown"
}

/** Meridian only understands primary|subagent; "all" agents act as primary. */
export function normalizeAgentMode(mode: unknown): AgentMode {
  return mode === "subagent" ? "subagent" : "primary"
}

/**
 * Resolve an agent's mode from the assembled agent set or the built-in table.
 */
export function resolveAgentMode(
  agentName: string,
  configured: ReadonlyMap<string, string>,
): AgentMode {
  const key = agentName.toLowerCase()
  const fromConfig = configured.get(key)
  if (fromConfig !== undefined) return normalizeAgentMode(fromConfig)
  return BUILTIN_AGENT_MODES[key] ?? "primary"
}

/**
 * Identity derived from what OpenCode says about a request: the agent making
 * it and why (`kind`). Hidden one-shots are detached by kind as well as by the
 * built-in agent id.
 */
export function requestIdentity(
  input: { sessionID: string; agent: unknown; kind: string },
  agentModes: ReadonlyMap<string, string>,
): RequestIdentity {
  const agent = safeAgentName(input.agent)
  const key = agent.toLowerCase()
  const oneShot = ONE_SHOT_KINDS.has(input.kind)
  const detached = oneShot || DETACHED_AGENTS.has(key)
  const compaction = input.kind === "compaction" || key === COMPACTION_AGENT
  const agentMode = compaction ? "primary" : resolveAgentMode(agent, agentModes)
  let source: string | undefined
  if (!detached && agentMode === "primary") {
    source = compaction ? COMPACTION_SOURCE : PRIMARY_SOURCE
  }
  return {
    sessionID: String(input.sessionID),
    agentName: oneShot ? input.kind : agent,
    agentMode,
    detached,
    source,
  }
}

/** A plain record in `model.request`, the outgoing `Headers` in `http.request`. */
export type MutableHeaders = Record<string, string> | Headers

export function deleteHeader(headers: MutableHeaders, name: string): void {
  if (headers instanceof Headers) {
    headers.delete(name)
    return
  }
  const wanted = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) delete headers[key]
  }
}

function setHeader(headers: MutableHeaders, name: string, value: string): void {
  if (headers instanceof Headers) headers.set(name, value)
  else headers[name] = value
}

/**
 * Rewrite the Meridian identity headers on an outgoing Anthropic request.
 *
 * Anything already present — from provider config, another plugin, or an
 * earlier hook — is removed first, case-insensitively, so a stale session or
 * mode header can never rebind the request. `anthropic-beta` is dropped
 * because Meridian speaks to the Agent SDK, not the raw Messages API.
 */
export function applyMeridianHeaders(
  headers: MutableHeaders,
  identity: RequestIdentity,
): void {
  deleteHeader(headers, "anthropic-beta")
  for (const name of SESSION_HEADERS) deleteHeader(headers, name)
  for (const name of CONTROL_HEADERS) deleteHeader(headers, name)

  if (identity.detached) {
    setHeader(headers, "x-meridian-source", `subagent-${identity.agentName}`)
  } else {
    for (const name of AFFINITY_HEADERS) setHeader(headers, name, identity.sessionID)
    if (identity.source) setHeader(headers, "x-meridian-source", identity.source)
  }
  setHeader(
    headers,
    "x-opencode-agent-mode",
    identity.detached ? "subagent" : identity.agentMode,
  )
  setHeader(headers, "x-opencode-agent-name", identity.agentName)
}
