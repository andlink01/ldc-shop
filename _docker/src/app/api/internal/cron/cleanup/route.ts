import { NextResponse } from "next/server";
import { safeEqual } from "@/lib/crypto";
import { cancelExpiredOrders, cleanupExpiredCardsIfNeeded, ensureDatabaseInitialized, backfillProductAggregatesOnce } from "@/lib/db/queries";
import { fulfillPendingOrders } from '@/lib/fulfillment'
import { enqueueExpiryAlerts, processInventoryEvents } from '@/lib/inventory-events'

const CRON_TOKEN_HEADER = "x-cron-cleanup-token";
const CARD_CLEANUP_THROTTLE_MS = 60 * 1000;

function getCronToken(): string | null {
    const token = process.env.CRON_CLEANUP_TOKEN?.trim();
    if (token) return token;
    const oauthSecret = process.env.OAUTH_CLIENT_SECRET?.trim();
    return oauthSecret || null;
}

function isAuthorized(request: Request, expectedToken: string): boolean {
    const received = request.headers.get(CRON_TOKEN_HEADER)?.trim();
    return safeEqual(received, expectedToken);
}

export async function POST(request: Request) {
    const expectedToken = getCronToken();
    if (!expectedToken) {
        return NextResponse.json(
            { success: false, error: "cleanup_token_not_configured" },
            { status: 500 }
        );
    }

    if (!isAuthorized(request, expectedToken)) {
        return NextResponse.json(
            { success: false, error: "unauthorized" },
            { status: 401 }
        );
    }

    const startedAt = Date.now();
    await ensureDatabaseInitialized();
    try { await backfillProductAggregatesOnce() } catch { console.error("[cron-cleanup] aggregate backfill deferred") }

    const failedSteps: string[] = [];
    const [cardsResult, ordersResult] = await Promise.allSettled([
        cleanupExpiredCardsIfNeeded(CARD_CLEANUP_THROTTLE_MS),
        cancelExpiredOrders(),
    ]);

    if (cardsResult.status === "rejected") {
        failedSteps.push("cards_cleanup");
        console.error("[cron-cleanup] cards cleanup failed");
    }
    if (ordersResult.status === "rejected") {
        failedSteps.push("orders_cleanup");
        console.error("[cron-cleanup] orders cleanup failed");
    }

    let fulfillment: Awaited<ReturnType<typeof fulfillPendingOrders>> | null = null;
    try {
        fulfillment = await fulfillPendingOrders(undefined, 50);
    } catch {
        failedSteps.push("fulfillment");
        console.error("[cron-cleanup] fulfillment failed");
    }

    let expiryAlerts: Awaited<ReturnType<typeof enqueueExpiryAlerts>> | null = null;
    try {
        expiryAlerts = await enqueueExpiryAlerts();
    } catch {
        failedSteps.push("expiry_alerts");
        console.error("[cron-cleanup] expiry alerts failed");
    }

    let notifications: Awaited<ReturnType<typeof processInventoryEvents>> | null = null;
    try {
        notifications = await processInventoryEvents();
    } catch {
        failedSteps.push("notifications");
        console.error("[cron-cleanup] inventory events failed");
    }

    const durationMs = Date.now() - startedAt;
    const payload = {
        success: failedSteps.length === 0,
        ...(failedSteps.length ? { error: "cleanup_failed", failedSteps } : {}),
        durationMs,
        cardsCleanupRan: cardsResult.status === "fulfilled" ? cardsResult.value : null,
        cancelledOrderCount: ordersResult.status === "fulfilled" ? ordersResult.value.length : null,
        fulfillment,
        expiryAlerts,
        notifications,
    };

    return NextResponse.json(payload, { status: failedSteps.length ? 500 : 200 });
}
