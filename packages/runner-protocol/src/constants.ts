/**
 * Protocol deadlines (runner protocol v2, "Timers"). These are the only
 * protocol deadlines; every value is in milliseconds.
 */

/** An offer not accepted within this time goes to the next runner. */
export const OFFER_TIMEOUT_MS = 10_000;

/** The runner pings this often. Hosts answer pings without running the machine. */
export const PING_INTERVAL_MS = 15_000;

/** The runner sends metrics and renews every lease it holds this often. */
export const METRICS_INTERVAL_MS = 60_000;

/** A runner with no sign of life for this long gets no new offers. */
export const UNHEALTHY_AFTER_MS = 45_000;

/**
 * A runner with no sign of life for this long is marked `OFFLINE` and the
 * runner-offline alert fires. Its leases are left alone. User-facing copy can
 * say "about 2 minutes"; the deadline itself is 120 s (see README, Decisions).
 */
export const OFFLINE_AFTER_MS = 120_000;

/** A lease not renewed for this long (3 x metrics) makes the run `LOST`. */
export const LEASE_TTL_MS = 180_000;

/** Default `LOST` grace period (a per-workspace setting). */
export const DEFAULT_LOST_GRACE_MS = 15 * 60_000;

/**
 * Stolen runner key: two machines alternating on one key inside this window
 * revoke the key. See README, Decisions.
 */
export const KEY_SWAP_WINDOW_MS = 10 * 60_000;

/** Runner-side: a new runner image must be healthy within this time or it is rolled back. */
export const UPDATE_HEALTH_DEADLINE_MS = 5 * 60_000;
