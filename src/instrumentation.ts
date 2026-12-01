export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Opening the DB runs migrations, so the schema is ready before the first request.
    const { getDb } = await import("./db/client");
    getDb();
    const { startScheduler } = await import("./lib/simplefin/scheduler");
    startScheduler();
    const { startBackupScheduler } = await import("./lib/backup/scheduler");
    startBackupScheduler();
    const { startRuleSuggestScheduler } = await import("./lib/ai/rule-runner");
    startRuleSuggestScheduler();
    const { startAutoCategorizeScheduler } = await import("./lib/ai/auto-categorize-runner");
    startAutoCategorizeScheduler();
    const { startExchangeRateScheduler } = await import("./lib/finance/exchange-scheduler");
    startExchangeRateScheduler();
    const { rescheduleAutomations } = await import("./lib/automations/scheduler");
    rescheduleAutomations();
  }
}
