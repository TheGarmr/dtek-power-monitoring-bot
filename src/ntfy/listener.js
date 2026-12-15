import fs from "node:fs"
import path from "node:path"

import { NTFY_URL, NTFY_TOPIC, NTFY_AUTH_TOKEN, NTFY_STATE_FILE } from "../constants.js"
import { parseNtfyEvent } from "./parser.js"

const RECONNECT_DELAY_MS = 5000
const IDLE_TIMEOUT_MS = 150_000
const STARTUP_REPLAY_MAX_AGE_S = 30 * 60
const SEEN_IDS_LIMIT = 200

function loadCursor() {
  try {
    const cursor = JSON.parse(fs.readFileSync(NTFY_STATE_FILE, "utf8"))
    if (typeof cursor?.id !== "string" || typeof cursor?.time !== "number") return null
    return cursor
  } catch {
    return null
  }
}

function saveCursor(cursor) {
  try {
    fs.mkdirSync(path.dirname(NTFY_STATE_FILE), { recursive: true })
    fs.writeFileSync(NTFY_STATE_FILE, JSON.stringify(cursor))
  } catch (error) {
    console.error("⚠️ Failed to save ntfy cursor:", error.message)
  }
}

function startupSince() {
  const cursor = loadCursor()
  const nowS = Math.floor(Date.now() / 1000)
  if (cursor && nowS - cursor.time <= STARTUP_REPLAY_MAX_AGE_S) {
    console.log(`↩️ Resuming ntfy stream after message ${cursor.id}.`)
    return cursor.id
  }
  return null
}

/**
 * Subscribe to the ntfy JSON stream and dispatch events.
 *
 * Events are handled one by one in arrival order without pausing the stream.
 * After a disconnect the stream resumes from the last received message, so
 * nothing published meanwhile is lost; a silent stream is reconnected.
 *
 * @param {{ onDown: (alias: string) => Promise<void>, onUp: (alias: string) => Promise<void> }} handlers
 */
export function startNtfyListener({ onDown, onUp }) {
  const baseUrl = `${NTFY_URL}/${NTFY_TOPIC}/json`
  let since = startupSince()
  const seenIds = []
  let queue = Promise.resolve()

  function remember(id) {
    seenIds.push(id)
    if (seenIds.length > SEEN_IDS_LIMIT) seenIds.shift()
  }

  function dispatch(event) {
    if (event.id) {
      if (seenIds.includes(event.id)) {
        console.log(`ℹ️ ntfy message ${event.id} already handled, skipping.`)
        return
      }
      remember(event.id)
      since = event.id
      if (typeof event.time === "number") saveCursor({ id: event.id, time: event.time })
    }

    const parsed = parseNtfyEvent(event)
    if (!parsed) {
      console.log("⚠️ Unrecognized ntfy event format:", JSON.stringify(event))
      return
    }

    console.log(`📩 ntfy event: ${parsed.direction} ${parsed.alias}`)
    const handler = parsed.direction === "DOWN" ? onDown : onUp
    queue = queue
      .then(() => handler(parsed.alias))
      .catch(error =>
        console.error(`❌ Failed to handle ${parsed.direction} ${parsed.alias}:`, error.message)
      )
  }

  async function connect() {
    const url = since ? `${baseUrl}?since=${encodeURIComponent(since)}` : baseUrl
    console.log(`🔌 Connecting to ntfy stream: ${url}`)

    const controller = new AbortController()
    let idleTimer
    const resetIdleTimer = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => controller.abort(new Error("stream idle")), IDLE_TIMEOUT_MS)
    }
    const connectedAt = Math.floor(Date.now() / 1000)

    try {
      const headers = {}
      if (NTFY_AUTH_TOKEN) {
        headers.Authorization = `Bearer ${NTFY_AUTH_TOKEN}`
      }

      resetIdleTimer()
      const response = await fetch(url, { headers, signal: controller.signal })

      if (!response.ok) {
        throw new Error(`ntfy HTTP ${response.status}: ${response.statusText}`)
      }

      if (!since) since = String(connectedAt)

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        resetIdleTimer()

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop()

        for (const line of lines) {
          if (!line.trim()) continue

          let event
          try {
            event = JSON.parse(line)
          } catch (parseError) {
            console.error("⚠️ Failed to parse ntfy line:", line, parseError.message)
            continue
          }

          if (event.event === "open") {
            console.log("✅ ntfy stream connected.")
          } else if (event.event === "message") {
            dispatch(event)
          }
        }
      }

      console.log("🔌 ntfy stream ended.")
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason?.message : error.message
      console.error(`❌ ntfy connection error: ${reason}`)
    } finally {
      clearTimeout(idleTimer)
    }

    console.log(`⏳ Reconnecting in ${RECONNECT_DELAY_MS / 1000}s...`)
    setTimeout(connect, RECONNECT_DELAY_MS)
  }

  connect()
}
