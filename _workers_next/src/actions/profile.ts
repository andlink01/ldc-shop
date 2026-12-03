'use server'

import { auth } from "@/lib/auth"
import { db } from "@/lib/db"
import { loginUsers } from "@/lib/db/schema"
import { eq } from "drizzle-orm"
import { updateLoginUserEmail, updateLoginUserDesktopNotificationsEnabled } from "@/lib/db/queries"

function isValidEmail(value: string) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

export async function updateProfileEmail(emailInput: string) {
    const session = await auth()
    const userId = session?.user?.id
    if (!userId) {
        return { success: false, error: 'common.error' }
    }
    if (emailInput !== null && emailInput !== undefined && typeof emailInput !== 'string') {
        return { success: false, error: 'profile.emailInvalid' }
    }

    try {
        const rows = await db.select({ isBlocked: loginUsers.isBlocked })
            .from(loginUsers)
            .where(eq(loginUsers.userId, userId))
            .limit(1)
        if (rows[0]?.isBlocked) {
            return { success: false, error: 'buy.userBlocked' }
        }
    } catch {
        // ignore if table/column not available yet
    }

    const email = (emailInput || '').trim()
    if (email.length > 254 || (email && !isValidEmail(email))) {
        return { success: false, error: 'profile.emailInvalid' }
    }

    await updateLoginUserEmail(userId, email || null)
    return { success: true }
}

export async function updateDesktopNotifications(enabled: boolean) {
    const session = await auth()
    const userId = session?.user?.id
    if (!userId) {
        return { success: false, error: 'common.error' }
    }
    try {
        await updateLoginUserDesktopNotificationsEnabled(userId, Boolean(enabled))
        return { success: true }
    } catch {
        return { success: false, error: 'common.error' }
    }
}
