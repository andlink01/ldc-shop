import { auth } from "@/lib/auth"
import { redirect } from "next/navigation"
import { db } from "@/lib/db"
import { orders, loginUsers, userMessages } from "@/lib/db/schema"
import { and, eq, gt, sql, desc } from "drizzle-orm"
import { getSetting, getUserNotifications } from "@/lib/db/queries"
import { ProfileContent } from "@/components/profile-content"
import { unstable_noStore } from "next/cache"

export default async function ProfilePage() {
    unstable_noStore()
    const session = await auth()

    if (!session?.user?.id) {
        redirect("/")
    }

    const userId = session.user.id

    const [userRow, checkinRaw, statsResult, rawNotifications, clearedAtRaw] = await Promise.all([
        db.select({
            points: loginUsers.points,
            email: loginUsers.email,
            desktopNotificationsEnabled: loginUsers.desktopNotificationsEnabled,
        })
            .from(loginUsers)
            .where(eq(loginUsers.userId, userId))
            .limit(1)
            .then((rows) => rows[0] ?? null)
            .catch(() => null),
        getSetting('checkin_enabled').catch(() => null),
        db.select({
            total: sql<number>`count(*)`,
            pending: sql<number>`sum(case when ${orders.status} = 'pending' then 1 else 0 end)`,
            delivered: sql<number>`sum(case when ${orders.status} = 'delivered' then 1 else 0 end)`
        })
            .from(orders)
            .where(eq(orders.userId, userId))
            .catch(() => []),
        getUserNotifications(userId, 20).catch(() => []),
        getSetting(`user_messages_cleared_at:${userId}`).catch(() => null),
    ])

    const clearedAtParsed = Number(clearedAtRaw || 0)
    const clearedAt = Number.isFinite(clearedAtParsed) && clearedAtParsed > 0 ? clearedAtParsed : 0

    const userPoints = userRow?.points || 0
    const profileEmail = userRow?.email || null
    const desktopNotificationsEnabled = Boolean(userRow?.desktopNotificationsEnabled)
    const checkinEnabled = checkinRaw !== 'false'

    const orderStats = statsResult[0]
        ? {
            total: Number(statsResult[0].total) || 0,
            pending: Number(statsResult[0].pending) || 0,
            delivered: Number(statsResult[0].delivered) || 0
        }
        : { total: 0, pending: 0, delivered: 0 }

    const notifications = rawNotifications.map((n) => ({
        id: n.id,
        type: n.type,
        titleKey: n.titleKey,
        contentKey: n.contentKey,
        data: n.data,
        isRead: n.isRead,
        createdAt: n.createdAt ? new Date(n.createdAt).getTime() : null
    }))

    let sentMessages: Array<{ id: number; title: string; body: string; createdAt: number | null }> = []
    try {
        const rows = await db.select({
            id: userMessages.id,
            title: userMessages.title,
            body: userMessages.body,
            createdAt: userMessages.createdAt
        })
            .from(userMessages)
            .where(clearedAt > 0
                ? and(eq(userMessages.userId, userId), gt(userMessages.createdAt, new Date(clearedAt)))
                : eq(userMessages.userId, userId))
            .orderBy(desc(userMessages.createdAt))
            .limit(20)
        sentMessages = rows.map((r) => ({
            id: r.id,
            title: r.title,
            body: r.body,
            createdAt: r.createdAt ? new Date(r.createdAt).getTime() : null
        }))
    } catch {
        sentMessages = []
    }

    return (
        <ProfileContent
            user={{
                id: session.user.id,
                name: session.user.name || session.user.username || "User",
                username: session.user.username || null,
                avatar: session.user.avatar_url || null,
                email: profileEmail || session.user.email || null,
                trustLevel: session.user.trustLevel ?? 0
            }}
            points={userPoints}
            checkinEnabled={checkinEnabled}
            orderStats={orderStats}
            notifications={notifications}
            sentMessages={sentMessages}
            desktopNotificationsEnabled={desktopNotificationsEnabled}
        />
    )
}
