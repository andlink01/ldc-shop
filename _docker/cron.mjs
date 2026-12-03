import cron from 'node-cron';

const INTERNAL_APP_URL = `http://127.0.0.1:${process.env.PORT || 3000}`;
const CRON_TOKEN = (process.env.CRON_CLEANUP_TOKEN || process.env.OAUTH_CLIENT_SECRET || '').trim();
let inFlight = false;

cron.schedule('* * * * *', async () => {
    if (!CRON_TOKEN) {
        console.warn('[cron] cleanup skipped: neither CRON_CLEANUP_TOKEN nor OAUTH_CLIENT_SECRET is configured');
        return;
    }
    if (inFlight) {
        console.warn('[cron] previous cleanup still running, skipping this tick');
        return;
    }
    inFlight = true;
    try {
        const res = await fetch(`${INTERNAL_APP_URL}/api/internal/cron/cleanup`, {
            method: 'POST',
            headers: { 'x-cron-cleanup-token': CRON_TOKEN },
            signal: AbortSignal.timeout(55_000),
        });
        if (!res.ok) {
            console.error(`[cron] cleanup failed: ${res.status}`);
        }
    } catch (err) {
        console.error('[cron] cleanup error:', err instanceof Error ? err.message : String(err));
    } finally {
        inFlight = false;
    }
});

console.log('[cron] Cleanup scheduler started (every minute)');
