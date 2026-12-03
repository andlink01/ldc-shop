'use server'

import { getErrorMessage } from '@/lib/errors'

import { cancelPendingOrder as cancelInventoryOrder } from '@/lib/order-transitions'
import { fulfillPaidOrder } from '@/lib/fulfillment'
import { scheduleInventoryEvents } from '@/lib/inventory-events'
import { isOrderOwner } from '@/lib/order-access'
import { moneyCents } from '@/lib/order-policy'
import { auth } from "@/lib/auth"
import { queryOrderStatus } from "@/lib/epay"
import { processOrderFulfillment } from "@/lib/order-processing"
import { revalidatePath } from "next/cache"
import { db } from "@/lib/db"
import { orders } from "@/lib/db/schema"
import { eq } from "drizzle-orm"
import { withOrderColumnFallback, recalcProductAggregates } from "@/lib/db/queries"
import { updateTag } from "next/cache"

export async function checkOrderStatus(orderId: string) {
    const session = await auth()
    if (!session?.user) return { success: false, error: 'Unauthorized' }

    // Check ownership
    const order = await withOrderColumnFallback(async () => {
        return await db.query.orders.findFirst({
            where: eq(orders.orderId, orderId),
            columns: { userId: true, username: true, status: true, amount: true, currentPaymentId: true, productId: true, cardKey: true }
        })
    })

    if (!order) return { success: false, error: 'Order not found' }
    if (!isOrderOwner(session.user, order)) {
        return { success: false, error: 'Unauthorized' }
    }
    if (order.status === 'refunded' || order.status === 'failed') return { success: true, status: order.status }

    if (order.status === 'paid' || order.status === 'delivered') {
        if (order.status === 'paid' && !order.cardKey && order.productId !== 'payment_link') {
            await fulfillPaidOrder(orderId)
            scheduleInventoryEvents()
            const refreshed = await db.query.orders.findFirst({ where: eq(orders.orderId, orderId), columns: { status: true } })
            return { success: true, status: refreshed?.status || order.status }
        }
        return { success: true, status: order.status }
    }

    try {
        // Check the latest payment ID first, then fall back to the original order ID if they differ.
        const candidates = order.currentPaymentId && order.currentPaymentId !== orderId
            ? [order.currentPaymentId, orderId]
            : [orderId]

        for (const tradeNoToCheck of candidates) {
            const result = await queryOrderStatus(tradeNoToCheck)

            if (result.success && result.status === 1) { // 1 = Paid
                const tradeNo = result.data?.trade_no || result.data?.transaction_id
                const cents = moneyCents(result.data?.money)
                if (typeof tradeNo !== 'string' || !tradeNo.trim() || cents === null || cents <= 0) {
                    return { success: false, error: 'order.paymentVerificationFailed' }
                }

                await processOrderFulfillment(orderId, cents / 100, tradeNo, tradeNoToCheck)

                revalidatePath(`/order/${orderId}`)
                const refreshed = await db.query.orders.findFirst({ where: eq(orders.orderId, orderId), columns: { status: true } })
                return { success: true, status: refreshed?.status || order.status }
            }
        }

        return { success: false, status: order.status || 'pending' }

    } catch (e) {
        console.error("Check order status failed", e)
        return { success: false, error: getErrorMessage(e) }
    }
}

export async function cancelPendingOrder(orderId: string) {
    const session = await auth()
    if (!session?.user) return { success: false, error: 'common.error' }

    // Check ownership and status
    const order = await withOrderColumnFallback(async () => {
        return await db.query.orders.findFirst({
            where: eq(orders.orderId, orderId),
            columns: { userId: true, status: true, productId: true }
        })
    })

    if (!order) return { success: false, error: 'order.notFound' }
    if (order.userId !== session.user.id) return { success: false, error: 'common.error' }
    if (order.status !== 'pending') return { success: false, error: 'order.cannotCancel' }

    try {
        if (!await cancelInventoryOrder(orderId)) return { success: false, error: 'order.cannotCancel' }

        revalidatePath(`/order/${orderId}`)
        revalidatePath('/orders')
        if (order.productId) {
            try {
                await recalcProductAggregates(order.productId)
            } catch {
                // best effort
            }
        }
        try {
            updateTag('home:products')
        } catch {
            // best effort
        }
        
        return { success: true }
    } catch (e) {
        console.error("Cancel order failed", e)
        return { success: false, error: 'common.error' }
    }
}
