/**
 * Poll-based scheduler — replaces per-schedule cron.schedule()
 * registrations with one global tick loop that polls the schedules
 * table every SCHEDULER_TICK_SECS. The leader (winner of the
 * scheduler advisory lock) fires due schedules and advances
 * next_run_at via cron-parser. Followers no-op.
 *
 * See docs/superpowers/specs/2026-06-03-api-multi-replica-design.md §2
 * for the rationale (multi-replica safety + propagation of schedule
 * mutations without per-replica state).
 */

import { CronExpressionParser } from 'cron-parser';
import { query, withAdvisoryLock, LOCK_IDS } from './db/index.js';
import { config } from './config.js';
import { createRun } from './lib/start-run.js';

interface ScheduleRow {
  id: string;
  user_id: string;
  actor_id: string;
  /** A RUN_ACTOR_TASK schedule's task (actor_id is then its actor). */
  actor_task_id: string | null;
  cron_expression: string;
  timezone: string;
  input: unknown;
  last_run_at: Date | null;
  next_run_at: Date | null;
}

let tickHandle: ReturnType<typeof setInterval> | null = null;

export function computeNextRun(expr: string, tz: string | null | undefined): Date {
  return CronExpressionParser.parse(expr, { tz: tz || 'UTC' })
    .next()
    .toDate();
}

export async function initScheduler(): Promise<void> {
  const intervalSecs = config.schedulerTickSecs;
  console.log(`[Scheduler] Starting tick every ${String(intervalSecs)}s`);
  // Initial tick so a fresh deploy doesn't wait the full interval. Tick
  // errors must be surfaced — otherwise a transient pool exhaustion or
  // PG flap would silently freeze all schedule firing.
  runSchedulerTick().catch((err: unknown) => {
    console.error('[Scheduler] tick failed:', err);
  });
  tickHandle = setInterval(() => {
    runSchedulerTick().catch((err: unknown) => {
      console.error('[Scheduler] tick failed:', err);
    });
  }, intervalSecs * 1000);
}

export function stopScheduler(): void {
  if (tickHandle) {
    clearInterval(tickHandle);
    tickHandle = null;
  }
}

export async function runSchedulerTick(): Promise<void> {
  const r = await withAdvisoryLock(LOCK_IDS.scheduler, async (client) => {
    const due = await client.query<ScheduleRow>(
      `SELECT id, user_id, actor_id, actor_task_id, cron_expression, timezone, input,
              last_run_at, next_run_at
         FROM schedules
        WHERE is_enabled = true
          AND (next_run_at IS NULL OR next_run_at <= NOW())`
    );

    for (const s of due.rows) {
      let nextRun: Date;
      try {
        nextRun = computeNextRun(s.cron_expression, s.timezone);
      } catch (err) {
        console.error(
          `[Scheduler] Invalid cron expression for schedule ${s.id}: ${s.cron_expression} (${(err as Error).message})`
        );
        continue;
      }

      if (s.next_run_at === null) {
        // Warm-up: backfill next_run_at without firing. Legacy rows from
        // pre-multi-replica deploys land here on first contact.
        await client.query(
          'UPDATE schedules SET next_run_at = $1, modified_at = NOW() WHERE id = $2',
          [nextRun, s.id]
        );
        continue;
      }

      await triggerScheduledRun(s);
      await client.query(
        `UPDATE schedules
           SET last_run_at = NOW(), next_run_at = $1, modified_at = NOW()
         WHERE id = $2`,
        [nextRun, s.id]
      );
    }
    return due.rows.length;
  });
  if (!r.acquired) return;
}

async function triggerScheduledRun(schedule: ScheduleRow): Promise<void> {
  try {
    // A task schedule runs with the task's saved input (the schedule's own
    // input keys on top) and the task's options, as POST
    // /actor-tasks/:id/runs does. If the task was deleted between the
    // schedule firing and this read (its schedules go with it), skip.
    let task: { input: unknown; options: TaskRunOptions | null } | null = null;
    if (schedule.actor_task_id) {
      const taskRow = await query<{ input: unknown; options: TaskRunOptions | null }>(
        'SELECT input, options FROM actor_tasks WHERE id = $1',
        [schedule.actor_task_id]
      );
      task = taskRow.rows[0] ?? null;
      if (!task) {
        console.error(
          `Schedule ${schedule.id} references missing task ${schedule.actor_task_id}; skipping`
        );
        return;
      }
    }

    // Look up the actor's default_run_options so scheduled runs honor the
    // operator-configured timeout/memory instead of falling back to the
    // DB's column defaults (3600 / 1024).
    //
    // If the actor was deleted between the schedule firing and this read,
    // bail before creating storage rows + an S3 write that would orphan
    // when the downstream `runs` INSERT fails its actor_id FK check.
    const actorRow = await query<{
      default_run_options: TaskRunOptions | null;
    }>('SELECT default_run_options FROM actors WHERE id = $1', [schedule.actor_id]);
    if (!actorRow.rows[0]) {
      console.error(
        `Schedule ${schedule.id} references missing actor ${schedule.actor_id}; skipping (consider deleting the schedule)`
      );
      return;
    }
    const actorDefaults = actorRow.rows[0].default_run_options ?? null;
    const timeoutSecs = task?.options?.timeoutSecs ?? actorDefaults?.timeoutSecs ?? 3600;
    const memoryMbytes = task?.options?.memoryMbytes ?? actorDefaults?.memoryMbytes ?? 1024;

    const input = task
      ? { ...asObject(task.input), ...asObject(schedule.input) }
      : (schedule.input ?? {});

    // The same creation as a run started through the API (storages, INPUT,
    // build stamp, run row, runner wake-up).
    const run = await createRun({
      userId: schedule.user_id,
      actorId: schedule.actor_id,
      actorTaskId: schedule.actor_task_id ?? null,
      input,
      timeoutSecs,
      memoryMbytes,
      origin: 'SCHEDULER',
    });

    console.log(
      `Schedule ${schedule.id} triggered run ${run.id} for ${
        schedule.actor_task_id ? `task ${schedule.actor_task_id}` : `actor ${schedule.actor_id}`
      }`
    );
  } catch (err) {
    console.error(`Schedule ${schedule.id} failed to trigger run:`, err);
  }
}

interface TaskRunOptions {
  timeoutSecs?: number | null;
  memoryMbytes?: number | null;
}

function asObject(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}
