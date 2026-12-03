"use server"

import { getErrorText } from '@/lib/errors'
import { auth } from "@/lib/auth"
import { db, dbRun, dbExecRaw } from "@/lib/db"
import { loginUsers } from "@/lib/db/schema"
import { eq, sql } from "drizzle-orm"
import { revalidatePath } from "next/cache"
import { getSetting } from "@/lib/db/queries"
import { oncePerIsolate } from "@/lib/once"

async function safeAddColumn(table: string, column: string, definition: string) {
    try {
        await dbRun(sql.raw(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`))
    } catch (e) {
        const errorString = getErrorText(e).toLowerCase()
        if (!errorString.includes("duplicate column")) throw e
    }
}

const ensureWishlistTables = oncePerIsolate(() => createWishlistTables())

async function createWishlistTables() {
    await dbExecRaw(`
        CREATE TABLE IF NOT EXISTS wishlist_items(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            description TEXT,
            user_id TEXT,
            username TEXT,
            created_at INTEGER DEFAULT (unixepoch() * 1000)
        );
        CREATE TABLE IF NOT EXISTS wishlist_votes(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            item_id INTEGER NOT NULL REFERENCES wishlist_items(id) ON DELETE CASCADE,
            user_id TEXT NOT NULL REFERENCES login_users(user_id) ON DELETE CASCADE,
            created_at INTEGER DEFAULT (unixepoch() * 1000)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS wishlist_votes_item_user_uq ON wishlist_votes(item_id, user_id);
    `)

    await safeAddColumn('wishlist_items', 'description', 'TEXT')
    await safeAddColumn('wishlist_items', 'user_id', 'TEXT')
    await safeAddColumn('wishlist_items', 'username', 'TEXT')
    await safeAddColumn('wishlist_items', 'created_at', 'INTEGER')
    await safeAddColumn('wishlist_votes', 'created_at', 'INTEGER')
}

async function isBlockedUser(userId: string) {
    try {
        const rows = await db.select({ isBlocked: loginUsers.isBlocked })
            .from(loginUsers)
            .where(eq(loginUsers.userId, userId))
            .limit(1)
        return !!rows[0]?.isBlocked
    } catch {
        return false
    }
}

export async function submitWishlistItem(title: string, description?: string) {
    const session = await auth()
    const userId = session?.user?.id
    const username = session?.user?.username || session?.user?.name || null
    if (!userId) {
        return { success: false, error: "wishlist.loginRequired" }
    }
    try {
        const enabled = await getSetting('wishlist_enabled')
        if (enabled !== 'true') {
            return { success: false, error: "wishlist.disabled" }
        }
    } catch {
        return { success: false, error: "wishlist.disabled" }
    }
    if (await isBlockedUser(userId)) {
        return { success: false, error: "wishlist.blocked" }
    }

    const cleanTitle = (title || "").trim()
    const cleanDesc = (description || "").trim()
    if (!cleanTitle) {
        return { success: false, error: "wishlist.titleRequired" }
    }
    if (cleanTitle.length > 80) {
        return { success: false, error: "wishlist.titleTooLong" }
    }
    if (cleanDesc.length > 300) {
        return { success: false, error: "wishlist.descTooLong" }
    }

    await ensureWishlistTables()
    const now = Date.now()
    const windowCutoff = now - 10 * 60 * 1000
    const result = await dbRun<{ id: number }>(sql`
        INSERT INTO wishlist_items (title, description, user_id, username, created_at)
        SELECT ${cleanTitle}, ${cleanDesc || null}, ${userId}, ${username}, ${now}
        WHERE (SELECT COUNT(*) FROM wishlist_items WHERE user_id = ${userId} AND created_at > ${windowCutoff}) < 5
        RETURNING id
    `)
    const rows = result.results
    let id = Number(rows[0]?.id || 0)

    // Fallback to meta.last_row_id if RETURNING didn't work (older D1 behavior)
    if (!id && result?.meta?.last_row_id) {
        id = Number(result.meta.last_row_id)
    }
    if (!id) {
        return { success: false, error: "profile.messages.rateLimited" }
    }

    revalidatePath("/")
    revalidatePath("/wishlist")

    return {
        success: true,
        item: {
            id,
            title: cleanTitle,
            description: cleanDesc || null,
            username,
            createdAt: Date.now(),
            votes: 0,
            voted: false
        }
    }
}

export async function toggleWishlistVote(itemId: number) {
    const session = await auth()
    const userId = session?.user?.id
    if (!userId) {
        return { success: false, error: "wishlist.loginRequired" }
    }
    try {
        const enabled = await getSetting('wishlist_enabled')
        if (enabled !== 'true') {
            return { success: false, error: "wishlist.disabled" }
        }
    } catch {
        return { success: false, error: "wishlist.disabled" }
    }
    if (await isBlockedUser(userId)) {
        return { success: false, error: "wishlist.blocked" }
    }
    const id = Number(itemId)
    if (!id) {
        return { success: false, error: "wishlist.invalidItem" }
    }

    await ensureWishlistTables()

    const existing = await dbRun<{ id: number }>(sql`
        SELECT id FROM wishlist_votes
        WHERE item_id = ${id} AND user_id = ${userId}
        LIMIT 1
    `)
    const existingRows = existing.results
    const hasVote = existingRows.length > 0

    if (hasVote) {
        await dbRun(sql`
            DELETE FROM wishlist_votes
            WHERE item_id = ${id} AND user_id = ${userId}
        `)
    } else {
        await dbRun(sql`
            INSERT OR IGNORE INTO wishlist_votes (item_id, user_id, created_at)
            VALUES (${id}, ${userId}, (unixepoch() * 1000))
        `)
    }

    const countResult = await dbRun<{ count: number }>(sql`
        SELECT COUNT(*) AS count FROM wishlist_votes WHERE item_id = ${id}
    `)
    const countRows = countResult.results
    const count = Number(countRows[0]?.count || 0)

    revalidatePath("/")
    revalidatePath("/wishlist")

    return { success: true, voted: !hasVote, count }
}

export async function deleteWishlistItem(id: number) {
    const { checkAdmin } = await import("./admin")
    await checkAdmin()

    await dbRun(sql`
        DELETE FROM wishlist_items WHERE id = ${id}
    `)

    revalidatePath("/")
    revalidatePath("/wishlist")
    return { success: true }
}
