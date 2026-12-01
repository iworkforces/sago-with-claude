import { Plugin } from "@opencode/plugin"
import { scrubOpencodeFingerprints } from "@rynfar/meridian-plugin-opencode-scrub"

import {
  COMPACTION_AGENT,
  DETACHED_AGENTS,
  applyMeridianHeaders,
  resolveAgentMode,
  safeAgentName,
  type RequestIdentity,
} from "./headers"
import { createConsoleLogger, type LogFn } from "./logger"
import {
  loadMeridianConfig,
  summarizeMeridianConfig,
} from "./meridian-config"
import {
  checkProxyHealth,
  getProxyBaseURL,
  registerCleanup,
  startProxy,
  type ProxyHandle,
} from "./proxy"
import { normalizeSystemUpdates } from "./v2-messages"

const PLUGIN_ID = "sago-with-claude"
const ANTHROPIC = "anthropic"

interface Runtime {
  proxy: ProxyHandle
  /** Loopback URL of the running proxy, without an API version suffix. */
  baseURL: string
}

interface SharedRuntime {
  ready: Promise<Runtime>
  users: number
  closing?: Promise<void>
}

// OpenCode initializes plugins per project. Cache the in-flight startup too,
// so simultaneous project loads cannot race to bind the same port.
let sharedRuntime: SharedRuntime | undefined

async function acquireRuntime(log: LogFn) {
  while (sharedRuntime?.closing) await sharedRuntime.closing
  const shared = sharedRuntime ??= {
    ready: startRuntime(log),
    users: 0,
  }
  shared.users++

  let runtime: Runtime
  try {
    runtime = await shared.ready
  } catch (error) {
    if (sharedRuntime === shared) sharedRuntime = undefined
    throw error
  }

  let released = false
  return {
    baseURL: runtime.baseURL,
    release: async () => {
      if (released) return
      released = true
      if (--shared.users > 0) return
      shared.closing = runtime.proxy.close().finally(() => {
        if (sharedRuntime === shared) sharedRuntime = undefined
      })
      await shared.closing
    },
  }
}

async function startRuntime(log: LogFn): Promise<Runtime> {
  const meridianConfig = loadMeridianConfig(log)
  const summary = summarizeMeridianConfig(meridianConfig)
  if (summary) void log("info", summary)

  const port = process.env.CLAUDE_PROXY_PORT || 3456
  const proxy = await startProxy({
    port,
    log,
    profiles: meridianConfig.profiles,
    defaultProfile: meridianConfig.defaultProfile,
  })

  const baseURL = getProxyBaseURL(proxy.port)
  void log("info", `proxy ready at ${baseURL}`)

  const unregisterCleanup = registerCleanup(proxy)
  const healthCheck = new AbortController()
  const close = proxy.close
  let closing: Promise<void> | undefined
  proxy.close = () => {
    unregisterCleanup()
    // Closing force-ends open sockets, including a /health still in flight.
    // Cancel it first so a deliberate shutdown is not logged as a failure.
    healthCheck.abort()
    return closing ??= close()
  }

  // Deliberately not awaited: this only produces log lines, and /health can
  // take seconds when Meridian's auth cache is cold. Blocking OpenCode's
  // startup on it would trade real latency for a diagnostic.
  void checkProxyHealth(proxy.port, log, healthCheck.signal)

  return { proxy, baseURL }
}

/**
 * Keep user context, but scrub OpenCode fingerprints before Meridian
 * passthrough. Operates on the joined prompt; returns undefined when nothing
 * changed so callers can leave the original parts untouched.
 */
function scrubSystemPrompt(system: string[]): string | undefined {
  const joined = system.join("\n\n")
  const scrubbed = scrubOpencodeFingerprints(joined)
  return scrubbed === joined ? undefined : scrubbed
}

type Registration = { dispose: () => Promise<void> }

/**
 * v2 tells us *why* a request is made (`kind`) as well as which agent makes
 * it, so the hidden one-shots can be detached by kind and not only by the
 * built-in agent id.
 */
function identityV2(
  input: { sessionID: string; agent: unknown; kind: string },
  agentModes: ReadonlyMap<string, string>,
): RequestIdentity {
  const agentName = safeAgentName(input.agent)
  const key = agentName.toLowerCase()
  const detached =
    input.kind === "title" ||
    input.kind === "generate" ||
    DETACHED_AGENTS.has(key)
  const compaction = input.kind === "compaction" || key === COMPACTION_AGENT
  return {
    sessionID: String(input.sessionID),
    agentName,
    // Compaction stays in the session's lineage; the source marker lets
    // Meridian pick the subagent tier for it without splitting the session.
    agentMode: compaction
      ? "primary"
      : resolveAgentMode(agentName, agentModes),
    detached,
    source: compaction && !detached ? "subagent-compaction" : undefined,
  }
}

const setup: Plugin.Plugin["setup"] = async (ctx) => {
  const log = createConsoleLogger()
  const agentModes = new Map<string, string>()
  const registrations: Registration[] = []

  const { release, baseURL } = await acquireRuntime(log)
  // The Anthropic SDK resolves `/messages` (and `/models`) against this URL.
  const anthropicBaseURL = `${baseURL}/v1`

  let disposal: Promise<void> | undefined
  const dispose = () => disposal ??= (async () => {
    const results = await Promise.allSettled(
      registrations.splice(0).map(async (registration) => registration.dispose()),
    )
    results.push(...await Promise.allSettled([release()]))
    const failures = results
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason)
    if (failures.length > 0) {
      throw new AggregateError(failures, `${PLUGIN_ID}: failed to clean up`)
    }
  })()

  try {
    // Capture each project's assembled agent set, including built-in agents.
    registrations.push(
      await ctx.agent.transform((editor) => {
        agentModes.clear()
        for (const agent of editor.list()) {
          agentModes.set(String(agent.id).toLowerCase(), agent.mode)
        }
      }),
    )

    registrations.push(
      await ctx.session.hook(
        "model.request",
        (input) => {
          input.baseURL = anthropicBaseURL
          applyMeridianHeaders(input.headers, identityV2(input, agentModes))
        },
        { providerID: ANTHROPIC },
      ),
    )

    // `model.request` is not the last word on headers: OpenCode 2's Anthropic
    // transport merges its own betas — always `interleaved-thinking`, plus
    // `compact-*` and `mid-conversation-output-config-*` once compaction or an
    // output config is in play — into `anthropic-beta` in a later `prepare`
    // step. Meridian forwards surviving betas to the Claude Agent SDK, and the
    // CLI refuses custom betas on subscription auth ("custom betas are only
    // available for api key users"), which takes the subprocess down mid-turn.
    // `http.request` runs on the assembled request, so this is the last hop
    // where the header can still be dropped.
    registrations.push(
      await ctx.session.hook(
        "http.request",
        (input) => {
          input.request.headers.delete("anthropic-beta")
        },
        { providerID: ANTHROPIC },
      ),
    )

    // Every request that carries a system prompt: the agent loop, compaction,
    // titles, and plugin-driven generation.
    for (const name of ["context", "compaction", "title", "generate"] as const) {
      registrations.push(
        await ctx.session.hook(
          name,
          (input) => {
            normalizeSystemUpdates(input.messages)
            const scrubbed = scrubSystemPrompt(input.system.map((part) => part.text))
            if (scrubbed !== undefined) {
              input.system.splice(0, input.system.length, {
                type: "text",
                text: scrubbed,
              })
            }
          },
          { providerID: ANTHROPIC },
        ),
      )
    }
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${PLUGIN_ID}: setup and cleanup failed`,
        { cause: error },
      )
    }
    throw error
  }

  return dispose
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup,
})
