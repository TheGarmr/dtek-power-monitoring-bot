import cron from "node-cron"

import { CRON_INITIAL_INTERVAL, CRON_INTERVAL } from "../constants.js"
import {
  getInfo,
  resolveOutage,
  normalizeHouses,
} from "../monitor.js"
import { getEntry, getMonitoredAddresses, updateEntry } from "../store/store.js"
import { withAliasLock } from "../lock.js"
import {
  messageUpdatedInfo,
  messageDownNoInfo,
  messageRestoreRescheduled,
  messageNewSchedule,
} from "../telegram/messages.js"
import {
  editTelegramMessage,
  isMessageGone,
  sendTelegramMessage,
} from "../telegram/sender.js"

let jobRunning = false

async function runJob() {
  if (jobRunning) {
    console.log("[CRON] Previous run still in progress, skipping.")
    return
  }
  jobRunning = true
  try {
    const aliases = getMonitoredAddresses().map(entry => entry.alias)
    if (aliases.length === 0) return

    console.log(`[CRON] Checking ${aliases.length} monitored address(es)...`)

    for (const alias of aliases) {
      await withAliasLock(alias, () => checkEntry(alias))
    }
  } finally {
    jobRunning = false
  }
}

async function checkEntry(alias) {
  const entry = getEntry(alias)
  if (!entry) return

  try {
    const { city, street, telegramMessageId, lastInfo, downSince } = entry
    const houses = normalizeHouses(entry)
    const prevResolvedHouse = entry.resolvedHouse

    const entryInterval = (entry.checkInterval || CRON_INITIAL_INTERVAL) * 60 * 1000
    const elapsed = Date.now() - new Date(entry.lastChecked).getTime()
    if (elapsed < entryInterval) {
      const remaining = Math.ceil((entryInterval - elapsed) / 60000)
      console.log(`[CRON] ${alias}: interval not elapsed, next check in ~${remaining}m, skipping.`)
      return
    }

    const info = await getInfo({ city, street })

    const resolvedHouse = resolveOutage(info, houses)
    const hasInfo = resolvedHouse !== null
    let newScheduleNotice
    let endDateHistory = entry.endDateHistory || []

    let newMessage
    if (hasInfo) {
      const oldData = JSON.stringify(prevResolvedHouse ? (lastInfo?.data?.[prevResolvedHouse] || {}) : {})
      const newData = JSON.stringify(info?.data?.[resolvedHouse] || {})
      const timestampChanged =
        info?.updateTimestamp !== lastInfo?.updateTimestamp

      const oldEndDate =
        (prevResolvedHouse ? lastInfo?.data?.[prevResolvedHouse]?.end_date : null) ||
        endDateHistory.at(-1) ||
        null
      const newEndDate = info?.data?.[resolvedHouse]?.end_date
      if (newEndDate && oldEndDate && oldEndDate !== newEndDate) {
        endDateHistory = [...(endDateHistory.length ? endDateHistory : [oldEndDate]), newEndDate]
        console.log(`[CRON] ${alias}: restore time changed from ${oldEndDate} to ${newEndDate}, notifying.`)
        try {
          const result = await sendTelegramMessage(messageRestoreRescheduled(alias, newEndDate))
          newScheduleNotice = {
            rescheduleMessageIds: [...(entry.rescheduleMessageIds || []), result.message_id],
          }
        } catch (err) {
          console.error(`[CRON] ${alias}: failed to send reschedule notice:`, err.message)
        }
      } else if (newEndDate && !oldEndDate) {
        if (endDateHistory.at(-1) !== newEndDate) endDateHistory = [...endDateHistory, newEndDate]
        console.log(`[CRON] ${alias}: new schedule appeared, end_date: ${newEndDate}, notifying.`)
        try {
          const result = await sendTelegramMessage(messageNewSchedule(alias, newEndDate))
          newScheduleNotice = {
            newScheduleMessageId: result.message_id,
            newScheduleMessageDate: result.date,
          }
        } catch (err) {
          console.error(`[CRON] ${alias}: failed to send new schedule notice:`, err.message)
        }
      }

      if (oldData === newData && !timestampChanged) {
        console.log(`[CRON] ${alias}: no data change, refreshing check time.`)
      } else if (oldData === newData) {
        console.log(
          `[CRON] ${alias}: DTEK timestamp changed, updating message.`
        )
      }
      newMessage = messageUpdatedInfo(alias, { city, street, house: resolvedHouse }, info, endDateHistory)
    } else {
      newMessage = messageDownNoInfo(alias, { city, street, house: houses[0] }, downSince)
    }

    const newInterval = hasInfo ? CRON_INTERVAL : CRON_INITIAL_INTERVAL
    if (newInterval !== (entry.checkInterval || CRON_INITIAL_INTERVAL)) {
      console.log(`[CRON] ${alias}: switching check interval to ${newInterval}m.`)
    }
    const entryUpdates = {
      lastInfo: info,
      resolvedHouse,
      checkInterval: newInterval,
      endDateHistory,
      ...newScheduleNotice,
    }

    if (telegramMessageId) {
      try {
        await editTelegramMessage(telegramMessageId, newMessage)
      } catch (error) {
        if (!isMessageGone(error)) {
          updateEntry(alias, entryUpdates)
          console.error(`[CRON] ${alias}: edit failed, will retry next run:`, error.message)
          return
        }
        console.log(`[CRON] ${alias}: message is gone (${error.description}), sending new message.`)
        const result = await sendTelegramMessage(newMessage)
        updateEntry(alias, {
          ...entryUpdates,
          telegramMessageId: result.message_id,
          telegramMessageDate: result.date,
        })
        console.log(`[CRON] ${alias}: new Telegram message sent.`)
        return
      }
    }

    updateEntry(alias, entryUpdates)
    console.log(`[CRON] ${alias}: Telegram message updated.`)
  } catch (error) {
    console.error(`[CRON] Error checking ${alias}:`, error.message)
  }
}

async function runStartupCheck() {
  const addresses = getMonitoredAddresses()
  const stale = addresses.filter(entry => {
    const threshold = (entry.checkInterval || CRON_INITIAL_INTERVAL) * 60 * 1000
    const elapsed = Date.now() - new Date(entry.lastChecked).getTime()
    return elapsed > threshold
  })

  if (stale.length === 0) {
    console.log("[STARTUP] All monitored addresses are up to date, skipping check.")
    return
  }

  console.log(`[STARTUP] ${stale.length} address(es) overdue for check, running...`)
  await runJob()
}

export function startCron() {
  const cronExpression = `*/${CRON_INITIAL_INTERVAL} * * * *`
  console.log(
    `⏰ Cron scheduled: every ${CRON_INITIAL_INTERVAL} minutes (${cronExpression}), per-entry intervals: initial=${CRON_INITIAL_INTERVAL}m, withData=${CRON_INTERVAL}m`
  )

  runStartupCheck().catch(err => console.error("[STARTUP] Check failed:", err))

  cron.schedule(cronExpression, async () => {
    try {
      await runJob()
    } catch (err) {
      console.error("[CRON] Job failed:", err)
    }
  })
}
