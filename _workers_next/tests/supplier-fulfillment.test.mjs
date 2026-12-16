import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { fixture } from './database-fixture.mjs'

async function setup(t) {
    const f = fixture(t)
    await f.ready
    await f.db.insert(f.schema.products).values({ id: 'product', name: 'Product', price: '1' })
    await f.db.insert(f.schema.loginUsers).values({ userId: 'user', username: 'buyer', points: 10 })
    await f.load('lib/card-api').saveProductCardApiConfig('product', { enabled: true, mode: 'on_demand', url: 'https://supplier.example/cards', token: 'PRIVATE-TOKEN' })
    return { ...f, ...f.load('lib/supplier-fulfillment'), ...f.load('lib/checkout-inventory'), ...f.load('lib/order-processing'), ...f.load('lib/order-transitions') }
}
const input = (id, extra = {}) => ({ orderId: id, productId: 'product', productName: 'Product', price: '1', shared: false, onDemand: true, quantity: 1, amount: 1, points: 0, userId: 'user', username: 'buyer', email: null, purchaseLimit: null, ...extra })
async function paid(f, id = 'order', quantity = 1) {
    assert.equal((await f.commitCheckoutOrder(input(id, { quantity, amount: quantity }))).success, true)
    await f.processOrderFulfillment(id, quantity, `trade-${id}`)
}
function success(requestId, key = `key-${requestId}`) {
    return Response.json({ success: true, requestId, data: { cardKey: key, expiresAt: new Date(Date.now() + 3600000).toISOString() } })
}

test('on-demand checkout succeeds with zero cards and purchases only after payment', async t => {
    const f = await setup(t)
    let fetched = 0
    f.setFetch(async (url, options) => {
        fetched++
        assert.equal(url, 'https://supplier.example/cards')
        assert.equal(options.method, 'POST')
        const body = JSON.parse(options.body)
        assert.equal(options.headers['Idempotency-Key'], body.requestId)
        assert.equal(options.headers.Authorization, 'Bearer PRIVATE-TOKEN')
        assert.equal(body.orderId, 'order')
        assert.equal(body.quantity, 1)
        return success(body.requestId)
    })
    await f.commitCheckoutOrder(input('order'))
    assert.equal((await f.procureOrderCards('order')).done, true)
    assert.equal(fetched, 0)
    assert.equal((await f.db.select().from(f.schema.cards)).length, 0)
    await f.processOrderFulfillment('order', 1, 'trade')
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'paid')
    assert.equal((await f.procureOrderCards('order')).done, true)
    assert.equal(fetched, 1)
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'delivered')
    await f.procureOrderCards('order')
    assert.equal(fetched, 1)
})

test('timeouts and HTTP 202 retain the same request ID across retries and module reloads', async t => {
    const f = await setup(t)
    await paid(f)
    const ids = []
    f.setFetch(async (_, options) => {
        const body = JSON.parse(options.body); ids.push(body.requestId)
        if (ids.length === 1) throw new Error('Simulated timeout')
        if (ids.length === 2) return Response.json({ requestId: body.requestId, status: 'processing' }, { status: 202 })
        return success(body.requestId)
    })
    assert.equal((await f.procureOrderCards('order')).done, false)
    assert.equal((await f.reload('lib/supplier-fulfillment').procureOrderCards('order')).done, false)
    assert.equal((await f.procureOrderCards('order')).done, true)
    assert.equal(new Set(ids).size, 1)
    assert.equal((await f.db.select().from(f.schema.cards)).length, 1)
})

test('a slow supplier request is leased so concurrent recovery cannot purchase twice', async t => {
    const f = await setup(t)
    await paid(f)
    let release, started
    const requested = new Promise(resolve => { started = resolve })
    let calls = 0
    f.setFetch(async (_, options) => {
        calls++; started()
        await new Promise(resolve => { release = resolve })
        return success(JSON.parse(options.body).requestId)
    })
    const first = f.procureOrderCards('order')
    await requested
    assert.equal((await f.procureOrderCards('order')).done, false)
    assert.equal(calls, 1)
    release()
    assert.equal((await first).done, true)
    assert.equal((await f.db.select().from(f.schema.orderDeliveries)).length, 1)
})

test('supplier cards are reserved to their paid order and delivered only when the entire quantity is ready', async t => {
    const f = await setup(t)
    await paid(f, 'first', 2)
    await paid(f, 'second')
    f.setFetch(async (_, options) => success(JSON.parse(options.body).requestId))
    assert.equal((await f.procureOrderCards('first', 1)).done, false)
    const card = (await f.db.select().from(f.schema.cards))[0]
    assert.equal(card.reservedOrderId, 'first')
    assert.equal(card.isUsed, false)
    assert.equal((await f.load('lib/fulfillment').fulfillPaidOrder('second')).delivered, false)
    assert.equal((await f.procureOrderCards('first', 1)).done, true)
    const delivered = (await f.db.select().from(f.schema.orders).where(eq(f.schema.orders.orderId, 'first')))[0]
    assert.equal(delivered.cardKey.split('\n').length, 2)
})

test('supplier storage failure rolls back the new card and retries the same upstream purchase', async t => {
    const f = await setup(t)
    await paid(f)
    const ids = []
    f.setFetch(async (_, options) => { const id = JSON.parse(options.body).requestId; ids.push(id); return success(id) })
    await f.dbRun(sql.raw("CREATE TRIGGER fail_supplier BEFORE UPDATE ON supplier_requests WHEN NEW.state = 'received' BEGIN SELECT RAISE(ABORT, 'test'); END;"))
    assert.equal((await f.procureOrderCards('order')).done, false)
    assert.equal((await f.db.select().from(f.schema.cards)).length, 0)
    await f.dbRun(sql.raw('DROP TRIGGER fail_supplier'))
    assert.equal((await f.procureOrderCards('order')).done, true)
    assert.equal(new Set(ids).size, 1)
})

test('a refund while the supplier is generating prevents delivery and preserves the purchased card as stock', async t => {
    const f = await setup(t)
    await paid(f)
    let release, started
    const requested = new Promise(resolve => { started = resolve })
    f.setFetch(async (_, options) => { started(); await new Promise(resolve => { release = resolve }); return success(JSON.parse(options.body).requestId) })
    const purchase = f.procureOrderCards('order')
    await requested
    await f.refundOrderInventory('order', true)
    release(); await purchase
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'refunded')
    const card = (await f.db.select().from(f.schema.cards))[0]
    assert.equal(card.isUsed, false)
    assert.equal(card.reservedOrderId, null)
    assert.equal((await f.db.select().from(f.schema.orderDeliveries)).length, 0)
})

test('invalid, expired or duplicate supplier cards never produce a partial delivery', async t => {
    const f = await setup(t)
    await paid(f, 'order', 2)
    f.setFetch(async (_, options) => success(JSON.parse(options.body).requestId, 'duplicate'))
    assert.equal((await f.procureOrderCards('order')).done, false)
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'paid')
    assert.equal((await f.db.select().from(f.schema.cards)).length, 1)
    const row = (await f.db.select().from(f.schema.supplierRequests)).find(r => r.state === 'pending')
    assert.equal(row.error, 'supplier_duplicate_card')
    f.setFetch(async (_, options) => Response.json({ success: true, requestId: JSON.parse(options.body).requestId, data: { cardKey: 'expired', expiresAt: new Date(0).toISOString() } }))
    assert.equal((await f.procureOrderCards('order')).done, false)
    assert.equal((await f.db.select().from(f.schema.cards)).length, 1)
})

test('changing the supplier endpoint cannot send an existing purchase ID to another supplier', async t => {
    const f = await setup(t)
    await paid(f)
    let calls = 0
    f.setFetch(async () => { calls++; return new Response(null, { status: 503 }) })
    await f.procureOrderCards('order')
    await f.load('lib/card-api').saveProductCardApiConfig('product', { enabled: true, mode: 'on_demand', url: 'https://another.example/cards', token: '' })
    assert.equal((await f.procureOrderCards('order')).error, 'supplier_endpoint_changed')
    assert.equal(calls, 1)
})

test('ordinary products still require stock; points and order writes roll back on failure', async t => {
    const f = await setup(t)
    assert.equal((await f.commitCheckoutOrder(input('no-stock', { onDemand: false }))).success, false)
    await f.db.insert(f.schema.cards).values({ productId: 'product', cardKey: 'key' })
    await f.dbRun(sql.raw("CREATE TRIGGER fail_claim BEFORE UPDATE ON cards WHEN NEW.reserved_order_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'test'); END;"))
    await assert.rejects(f.commitCheckoutOrder(input('failure', { onDemand: false, amount: 0, points: 1 })))
    assert.equal((await f.db.select().from(f.schema.loginUsers))[0].points, 10)
    assert.equal((await f.db.select().from(f.schema.orders)).length, 0)
})

test('HTTP 202 blocked status reports supplier_blocked and keeps the same request ID until cleared', async t => {
    const f = await setup(t)
    await paid(f)
    const ids = []
    let step = 0
    f.setFetch(async (_, options) => {
        const body = JSON.parse(options.body)
        ids.push(body.requestId)
        step++
        if (step === 1) return Response.json({ success: true, requestId: body.requestId, status: 'blocked', detail: 'SECRET-UPSTREAM-NOTE' }, { status: 202 })
        if (step === 2) return new Response('not-json', { status: 202 })
        if (step === 3) return new Response('x'.repeat(9000), { status: 202 })
        return success(body.requestId)
    })
    const blocked = await f.procureOrderCards('order')
    assert.equal(blocked.done, false)
    assert.equal(blocked.error, 'supplier_blocked')
    assert.equal((await f.db.select().from(f.schema.supplierRequests))[0].error, 'supplier_blocked')
    const invalid202 = await f.procureOrderCards('order')
    assert.equal(invalid202.done, false)
    assert.equal(invalid202.error, 'supplier_processing')
    const oversized202 = await f.procureOrderCards('order')
    assert.equal(oversized202.done, false)
    assert.equal(oversized202.error, 'supplier_processing')
    assert.equal((await f.procureOrderCards('order')).done, true)
    assert.equal(new Set(ids).size, 1)
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'delivered')
})

test('legacy orders exceeding 100 items refuse on-demand requests while still delivering if stocked manually', async t => {
    const f = await setup(t)
    await f.db.insert(f.schema.orders).values({ orderId: 'large-legacy', productId: 'product', productName: 'Product', quantity: 101, amount: '101', status: 'paid', userId: 'user' })
    let calls = 0
    f.setFetch(async () => { calls++; throw new Error('must not call supplier for >100 items') })
    const refused = await f.procureOrderCards('large-legacy')
    assert.equal(refused.done, false)
    assert.equal(refused.error, 'supplier_quantity_exceeds_limit')
    assert.equal(calls, 0)
    await f.dbBatchRaw(Array.from({ length: 101 }, (_, i) => ({
        sql: 'INSERT INTO cards (product_id, card_key) VALUES (?, ?)',
        params: ['product', `MANUAL-${i}`],
    })))
    assert.equal((await f.procureOrderCards('large-legacy')).done, true)
    assert.equal(calls, 0)
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'delivered')
})

test('expired procured cards report supplier_cards_expired without repurchasing until stock is added', async t => {
    const f = await setup(t)
    await paid(f, 'expiring', 2)
    let calls = 0
    f.setFetch(async (_, options) => { calls++; return success(JSON.parse(options.body).requestId, `CARD-${calls}`) })
    assert.equal((await f.procureOrderCards('expiring', 1)).done, false)
    assert.equal(calls, 1)
    await f.db.update(f.schema.cards).set({ expiresAt: new Date(Date.now() - 1000) })
    const expiredFirst = await f.procureOrderCards('expiring', 1)
    assert.equal(expiredFirst.done, false)
    assert.equal(expiredFirst.error, 'supplier_cards_expired')
    assert.equal(calls, 2)
    const expiredSecond = await f.procureOrderCards('expiring', 1)
    assert.equal(expiredSecond.done, false)
    assert.equal(expiredSecond.error, 'supplier_cards_expired')
    assert.equal(calls, 2)
    await f.db.insert(f.schema.cards).values({ productId: 'product', cardKey: 'REPLACEMENT-CARD' })
    assert.equal((await f.procureOrderCards('expiring', 1)).done, true)
    assert.equal(calls, 2)
    assert.equal((await f.db.select().from(f.schema.orders))[0].status, 'delivered')
})

test('supplier HTTP 202 processing uses short initial retry backoff while errors keep exponential backoff', async t => {
    const f = await setup(t)
    const events = f.load('lib/inventory-events')
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_processing', 1), 5_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_processing', 2), 10_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_processing', 3), 15_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_processing', 4), 30_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_processing', 5), 60_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_processing', 10), 1_800_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_waiting_for_cards', 1), 5_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_request_in_progress', 3), 5_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_blocked', 1), 60_000)
    assert.equal(events.nextInventoryEventDelayMs('supplier', 'supplier_http_503', 1), 60_000)
    assert.equal(events.nextInventoryEventDelayMs('payment', 'payment_notification_failed', 1), 60_000)

    await paid(f, 'fast-retry')
    f.setFetch(async (_, options) => {
        const body = JSON.parse(options.body)
        return Response.json({ success: true, requestId: body.requestId, status: 'processing' }, { status: 202 })
    })
    const before = Date.now()
    await events.processInventoryEvents(10)
    const row = (await f.db.select().from(f.schema.inventoryEvents)).find(item => item.eventId === 'supplier:fast-retry')
    assert.equal(row.error, 'supplier_processing')
    const delayMs = new Date(row.nextAttemptAt).getTime() - before
    assert.ok(delayMs >= 4_000 && delayMs <= 10_000, `expected ~5s backoff after first 202, got ${delayMs}ms`)
})
