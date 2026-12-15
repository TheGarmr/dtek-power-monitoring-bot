import { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } from "../constants.js"

const BASE_URL = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}`
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 2000
const REQUEST_TIMEOUT_MS = 15000

const MESSAGE_GONE_ERRORS = [
  "message to edit not found",
  "message can't be edited",
]

export class TelegramError extends Error {
  constructor(method, description, { definite = true, retryAfter = null } = {}) {
    super(`Telegram ${method} failed: ${description}`)
    this.description = description || ""
    this.definite = definite
    this.retryAfter = retryAfter
  }
}

export function isMessageGone(error) {
  const description = (error?.description || "").toLowerCase()
  return MESSAGE_GONE_ERRORS.some(e => description.includes(e))
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function request(method, payload) {
  let response
  try {
    response = await fetch(`${BASE_URL}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, ...payload }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new TelegramError(method, error.message, { definite: false })
  }

  let data
  try {
    data = await response.json()
  } catch {
    throw new TelegramError(method, `HTTP ${response.status}`, {
      definite: response.status < 500,
    })
  }

  if (!data.ok) {
    throw new TelegramError(method, data.description, {
      retryAfter: data.parameters?.retry_after ?? null,
    })
  }
  return data.result
}

async function requestWithRetry(method, payload, { idempotent }) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request(method, payload)
    } catch (error) {
      const canRetry = error.retryAfter !== null || (idempotent && !error.definite)
      if (!canRetry || attempt >= MAX_ATTEMPTS) throw error
      const delay = error.retryAfter !== null ? error.retryAfter * 1000 : RETRY_DELAY_MS
      console.log(`⏳ ${error.message}, retrying in ${delay / 1000}s...`)
      await sleep(delay)
    }
  }
}

export async function sendTelegramMessage(text) {
  return requestWithRetry(
    "sendMessage",
    { text, parse_mode: "HTML" },
    { idempotent: false }
  )
}

export async function editTelegramMessage(messageId, text) {
  try {
    return await requestWithRetry(
      "editMessageText",
      { message_id: messageId, text, parse_mode: "HTML" },
      { idempotent: true }
    )
  } catch (error) {
    if (error.description?.includes("message is not modified")) {
      console.log("ℹ️ Telegram message unchanged, skip edit.")
      return
    }
    throw error
  }
}

export async function deleteTelegramMessage(messageId) {
  try {
    return await requestWithRetry(
      "deleteMessage",
      { message_id: messageId },
      { idempotent: true }
    )
  } catch (error) {
    if (error.description?.includes("message to delete not found")) {
      console.log("ℹ️ Telegram message already deleted, skip delete.")
      return
    }
    throw error
  }
}
