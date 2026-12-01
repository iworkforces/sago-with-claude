export type LogLevel = "debug" | "info" | "warn" | "error"
export type LogFn = (level: LogLevel, message: string) => Promise<unknown>

const ERROR_PATTERNS =
  /authenticat|credentials|expired|not logged in|exit(?:ed)? with code|crash|unhealthy|401|402|billing|subscription/i
const WARN_PATTERNS =
  /rate.limit|429|overloaded|503|stale.session|timeout|timed out/i

/**
 * OpenCode captures stderr into its log stream. Drop debug lines so the
 * proxy's per-request chatter does not flood it.
 */
export function createConsoleLogger(): LogFn {
  return async (level, message) => {
    if (level === "debug") return
    console.error(`[sago-with-claude] ${level}: ${message}`)
  }
}

/**
 * Classify a proxy log message into a log level.
 */
export function classifyProxyLog(msg: string): LogLevel {
  if (ERROR_PATTERNS.test(msg)) return "error"
  if (WARN_PATTERNS.test(msg)) return "warn"
  return "debug"
}
