import db from "../db/firebase"
import { FieldValue } from "firebase-admin/firestore"
import { storedTokenClient, exporterForLeague, ExportContext, TaskStatus } from "./ea_client"

const MAX_WEEKS_PER_CYCLE = 4

// optional comma-separated allowlist for staged rollout/testing - when set, only these
// league ids get auto exported (all others are still polled but never trigger an export).
// unset means every connected league is eligible, which is the eventual steady state.
const AUTO_EXPORT_LEAGUE_ALLOWLIST = process.env.AUTO_EXPORT_LEAGUE_IDS
  ? new Set(process.env.AUTO_EXPORT_LEAGUE_IDS.split(",").map(id => id.trim()))
  : undefined

async function getLatestLeagues(): Promise<string[]> {
  const collection = db.collection("madden_data27").where("blazeId", "!=", null)
  const docs = await collection.get()
  return docs.docs.map(d => d.id)
}

function weekKey(year: number, stage: number, week: number): string {
  return `${year}-${stage}-${week}`
}

// how many of a week's games EA reports as played, and how many have player stats available
type GameCounts = { played: number, stats: number }

type AutoExportState = {
  // completed weeks whose final stats have been exported - never re-exported automatically
  exportedWeeks: Set<string>,
  // weeks that were sent while they were the league's *current* week, so downstream sites get
  // the upcoming matchups (schedule) right after an advance instead of only once the week ends
  currentWeeksSent: Set<string>,
  // advances whose rosters have been sent. kept apart from the weeks above so that retrying a
  // week that failed never sends rosters again
  rostersSentFor: Set<string>,
  // game counts of each week as of its last successful export, to notice newly finished games
  gameCounts: { [weekKey: string]: GameCounts }
}

async function getAutoExportState(leagueId: string): Promise<AutoExportState> {
  const doc = await db.collection("madden_data27").doc(leagueId).get()
  const state = doc.data()?.autoExportState
  return {
    exportedWeeks: new Set((state?.exportedWeeks as string[] | undefined) ?? []),
    currentWeeksSent: new Set((state?.currentWeeksSent as string[] | undefined) ?? []),
    rostersSentFor: new Set((state?.rostersSentFor as string[] | undefined) ?? []),
    gameCounts: (state?.gameCounts as { [weekKey: string]: GameCounts } | undefined) ?? {}
  }
}

async function markWeeksExported(leagueId: string, keys: string[], currentWeekKeys: string[] = [], gameCounts: { [weekKey: string]: GameCounts } = {}): Promise<void> {
  await db.collection("madden_data27").doc(leagueId).set({
    autoExportState: {
      ...(keys.length > 0 ? { exportedWeeks: FieldValue.arrayUnion(...keys) } : {}),
      ...(currentWeekKeys.length > 0 ? { currentWeeksSent: FieldValue.arrayUnion(...currentWeekKeys) } : {}),
      ...(Object.keys(gameCounts).length > 0 ? { gameCounts } : {}),
      lastExportedAt: FieldValue.serverTimestamp()
    }
  }, { merge: true })
}

// the league's current week, or undefined in the offseason (no schedule to send). seasonWeekType:
// 0 preseason, 1 regular season, 2-6 playoffs, 8 offseason. The Pro Bowl (seasonWeek 21) has no
// games, so during it send the Super Bowl week instead - that matchup is already set by then.
function currentWeekOf(seasonInfo: { seasonWeekType: number, seasonWeek: number }): { weekIndex: number, stageIndex: number } | undefined {
  const type = seasonInfo.seasonWeekType
  if (type < 0 || type > 6) {
    return undefined
  }
  return {
    stageIndex: type === 0 ? 0 : 1,
    weekIndex: type !== 0 && seasonInfo.seasonWeek === 21 ? 22 : seasonInfo.seasonWeek
  }
}

async function markRostersSent(leagueId: string, advanceKey: string): Promise<void> {
  await db.collection("madden_data27").doc(leagueId).set({
    autoExportState: { rostersSentFor: FieldValue.arrayUnion(advanceKey) }
  }, { merge: true })
}

// forget that a week was exported, so the next run sends it again
async function unmarkWeekExported(leagueId: string, key: string): Promise<void> {
  await db.collection("madden_data27").doc(leagueId).set({
    autoExportState: { exportedWeeks: FieldValue.arrayRemove(key) }
  }, { merge: true })
}

// the week played before the league's latest advance. undefined when there is none to fetch: the
// first preseason week, and regular season week 1 (preseason stats are no longer available by then)
function previousWeekOf(current: { weekIndex: number, stageIndex: number } | undefined): { weekIndex: number, stageIndex: number } | undefined {
  if (!current) {
    return { stageIndex: 1, weekIndex: 22 } // offseason, so the Super Bowl
  }
  if (current.weekIndex === 0) {
    return undefined
  }
  // 21 is the Pro Bowl, which has no games
  return { stageIndex: current.stageIndex, weekIndex: current.weekIndex === 22 ? 20 : current.weekIndex - 1 }
}

async function checkLeague(leagueId: string) {
  console.log(`Checking league ${leagueId}`)
  const client = await storedTokenClient(Number(leagueId))
  const leagueInfo = await client.getLeagueInfo(Number(leagueId))

  if (leagueInfo.careerHubInfo.isLeagueAdvancing) {
    console.log(`League ${leagueId} is mid-advance, skipping this cycle`)
    return
  }

  const year = leagueInfo.careerHubInfo.seasonInfo.calendarYear
  // EA keeps reporting preseason weeks as "complete" in availableWeekInfoList forever,
  // but their weekly stats stop being fetchable once the league has moved into the
  // regular season - so preseason is only actually exportable while still in preseason.
  const stillInPreseason = leagueInfo.careerHubInfo.seasonInfo.seasonWeekType === 0
  const allCompleted = (leagueInfo.availableWeekInfoList ?? [])
    .filter(w => w.gameTotalCount > 0 && w.gamesPlayedCount === w.gameTotalCount)
  const { exportedWeeks, currentWeeksSent, rostersSentFor, gameCounts } = await getAutoExportState(leagueId)
  const unreachable = !stillInPreseason
    ? allCompleted.filter(w => w.stageIndex === 0 && !exportedWeeks.has(weekKey(year, w.stageIndex, w.weekIndex)))
    : []
  if (unreachable.length > 0) {
    const unreachableKeys = unreachable.map(w => weekKey(year, w.stageIndex, w.weekIndex))
    console.log(`League ${leagueId} has preseason week(s) no longer exportable (regular season already started), writing them off: ${unreachableKeys.join(", ")}`)
    // no EA export call for these - just close them out so we stop re-evaluating them
    await markWeeksExported(leagueId, unreachableKeys)
  }

  const completedWeeks = allCompleted.filter(w => stillInPreseason || w.stageIndex !== 0)

  const newlyCompleted = completedWeeks
    .filter(w => !exportedWeeks.has(weekKey(year, w.stageIndex, w.weekIndex)))
    .sort((a, b) => a.stageIndex - b.stageIndex || a.weekIndex - b.weekIndex)
    .slice(0, MAX_WEEKS_PER_CYCLE)

  const keys = newlyCompleted.map(w => weekKey(year, w.stageIndex, w.weekIndex))

  // after an advance, send the new current week too so its schedule (upcoming matchups) lands
  // right away - independent of whether the previous week was already exported before the
  // advance. Its stats are still empty at this point; the full week goes out again once completed.
  const current = currentWeekOf(leagueInfo.careerHubInfo.seasonInfo)
  const currentKey = current ? weekKey(year, current.stageIndex, current.weekIndex) : undefined
  const currentPending = currentKey !== undefined && !currentWeeksSent.has(currentKey)
  // already in this export as a completed week (played out but not advanced yet) - don't send it twice
  const sendCurrent = currentPending && !keys.includes(currentKey!)
  const currentKeys = currentPending ? [currentKey!] : []

  // during the week, resend the current week whenever its game counts change so scores, stats and
  // standings land as games finish. stats are tracked separately in case they lag the final score.
  const currentInfo = current
    ? (leagueInfo.availableWeekInfoList ?? []).find(w => w.stageIndex === current.stageIndex && w.weekIndex === current.weekIndex)
    : undefined
  const lastCounts = (currentKey ? gameCounts[currentKey] : undefined) ?? { played: 0, stats: 0 }
  const gamesChanged = currentInfo !== undefined
    && (currentInfo.gamesPlayedCount !== lastCounts.played || currentInfo.gamesPlayerStatsCount !== lastCounts.stats)
  if (currentInfo) {
    console.log(`League ${leagueId} week ${currentKey}: ${currentInfo.gamesPlayedCount}/${currentInfo.gameTotalCount} games played, ${currentInfo.gamesPlayerStatsCount} with stats (last exported: ${lastCounts.played} played, ${lastCounts.stats} with stats)`)
  }
  const sendGameUpdate = gamesChanged && !sendCurrent && !keys.includes(currentKey!)

  // rosters only go out once per advance, never because games or a week finished. currentWeeksSent
  // is checked too since rosters went out with those weeks before rostersSentFor was tracked.
  const advanceKey = currentKey ?? `${year}-offseason`
  const sendRosters = !rostersSentFor.has(advanceKey) && !currentWeeksSent.has(advanceKey)

  // along with the rosters, resend the week that just ended: destinations may have skipped stats of
  // players signed during that week because they weren't on any roster sent until now
  const previous = sendRosters ? previousWeekOf(current) : undefined
  const previousKey = previous ? weekKey(year, previous.stageIndex, previous.weekIndex) : undefined
  const resendPrevious = previousKey !== undefined && exportedWeeks.has(previousKey)

  if (newlyCompleted.length === 0 && !sendCurrent && !sendGameUpdate && !sendRosters) {
    return
  }

  const allKeys = [
    ...keys,
    ...(resendPrevious ? [`${previousKey} (resend after advance)`] : []),
    ...(sendCurrent ? [`${currentKey} (current)`] : []),
    ...(sendGameUpdate ? [`${currentKey} (game update)`] : [])
  ]

  if (AUTO_EXPORT_LEAGUE_ALLOWLIST && !AUTO_EXPORT_LEAGUE_ALLOWLIST.has(leagueId)) {
    console.log(`League ${leagueId} has week(s) to export (${allKeys.join(", ")}) but is not in AUTO_EXPORT_LEAGUE_IDS, skipping auto export`)
    return
  }

  console.log(`League ${leagueId} auto exporting ${sendRosters ? "with" : "without"} rosters: ${allKeys.join(", ")}`)

  const weeksToExport = newlyCompleted.map(w => ({ weekIndex: w.weekIndex, stage: w.stageIndex }))
  if (resendPrevious && previous) {
    weeksToExport.push({ weekIndex: previous.weekIndex, stage: previous.stageIndex })
  }
  if ((sendCurrent || sendGameUpdate) && current) {
    weeksToExport.push({ weekIndex: current.weekIndex, stage: current.stageIndex })
  }

  const exporter = exporterForLeague(Number(leagueId), ExportContext.AUTO)
  const { task, waitUntilDone } = exporter.exportSpecificWeeks(weeksToExport, { skipRosters: !sendRosters })
  // this runs once per Scheduler invocation, not inside a long-lived loop, so we have to
  // actually wait for the export to finish before this function (and eventually the whole
  // process) returns - otherwise the one-off dyno could exit mid-export. only persist once
  // it succeeds, so a failure just gets retried (weeks stay "not exported") next run.
  try {
    try {
      await waitUntilDone
    } finally {
      // even if something after the rosters failed, they did go out. NOT_STARTED after a successful
      // export means no destination wants rosters, which is just as done.
      if (sendRosters && task.status.rosters !== TaskStatus.ERROR) {
        await markRostersSent(leagueId, advanceKey)
      }
    }
    const failedKeys = new Set(task.status.weeklyData
      .filter(w => w.status === TaskStatus.ERROR)
      .map(w => weekKey(year, w.stage, w.weekIndex)))
    if (failedKeys.size > 0) {
      console.error(`League ${leagueId} failed to export week(s), will retry next run: ${[...failedKeys].join(", ")}`)
    }
    if (resendPrevious && failedKeys.has(previousKey!)) {
      await unmarkWeekExported(leagueId, previousKey!)
    }
    const exportedKeys = keys.filter(k => !failedKeys.has(k))
    const exportedCurrentKeys = currentKeys.filter(k => !failedKeys.has(k))
    // counts were read before the export, so a game finishing mid-export is still picked up next run
    // if team info/standings failed, leave the counts alone so the next run sends a game update again
    const exportedCounts = gamesChanged && currentInfo && !failedKeys.has(currentKey!) && task.status.leagueInfo !== TaskStatus.ERROR
      ? { [currentKey!]: { played: currentInfo.gamesPlayedCount, stats: currentInfo.gamesPlayerStatsCount } }
      : {}
    if (exportedKeys.length > 0 || exportedCurrentKeys.length > 0 || Object.keys(exportedCounts).length > 0) {
      await markWeeksExported(leagueId, exportedKeys, exportedCurrentKeys, exportedCounts)
    }
  } catch (e) {
    console.error(`Auto export failed for league ${leagueId} (${allKeys.join(", ")}): ${e}`)
  }
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// invoked by Heroku Scheduler on its own cadence (not a persistent worker dyno) - do one
// pass through every connected league and exit, rather than looping/sleeping forever.
async function runLeagueChecks() {
  const leagues = await getLatestLeagues()
  for (const leagueId of leagues) {
    // avoid any overloading of EA
    await sleep(12000)
    try {
      await checkLeague(leagueId)
    } catch (e) {
      console.error(`Error checking league ${leagueId}: ${e}`)
    }
  }
  console.log(`Check complete\n`)
  await fetch("https://hc-ping.com/82b9220a-02cf-4ca1-9385-3c8b9463cff3")
}

runLeagueChecks()
  .catch(e => console.error(`Fatal error in league check pass: ${e}`))
  .finally(() => process.exit(0))
