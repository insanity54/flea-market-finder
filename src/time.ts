// Evaluate wall-clock schedules in a stable timezone. Market-local times are converted
// explicitly with Intl in src/schedule.ts, so the server timezone must not leak in.
process.env.TZ = "UTC";
