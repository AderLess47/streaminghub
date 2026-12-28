package de.streaminghub.app.billing

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Der Restore läuft über paginierte Store-Antworten. Diese Grenzen sind ohne
 * Fire TV prüfbar: wann weitergeblättert wird, wann Schluss ist und welcher
 * Beleg gewinnt.
 */
class ReceiptCollectorTest {

    private fun receipt(id: String, sku: String = DEFAULT_PREMIUM_SKU) = StoreReceipt(id, sku)

    @Test
    fun `a matching receipt on the first page ends the walk`() {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        val more = collector.acceptMore(hasMore = true, page = listOf(receipt("r-1")))

        assertFalse(more)
        assertEquals("r-1", collector.receipt?.receiptId)
        assertEquals(1, collector.pages)
    }

    @Test
    fun `a page without the sku continues while the store reports more`() {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        val more = collector.acceptMore(
            hasMore = true,
            page = listOf(receipt("other", sku = "premium_other")),
        )

        assertTrue(more)
        assertNull(collector.receipt)
    }

    @Test
    fun `the receipt is found on a later page`() {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        collector.accept(listOf(receipt("other", sku = "premium_other")))
        val more = collector.acceptMore(hasMore = true, page = listOf(receipt("r-3")))

        assertFalse(more)
        assertEquals("r-3", collector.receipt?.receiptId)
        assertEquals(2, collector.pages)
    }

    @Test
    fun `without more pages the walk stops even without a match`() {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        val more = collector.acceptMore(hasMore = false, page = listOf(receipt("other", "premium_other")))

        assertFalse(more)
        assertNull(collector.receipt)
    }

    @Test
    fun `an empty page counts as a page and keeps the walk inside the budget`() {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU, maxPages = 2)

        assertTrue(collector.acceptMore(hasMore = true, page = emptyList()))
        assertFalse(collector.acceptMore(hasMore = true, page = emptyList()))

        assertEquals(2, collector.pages)
        assertNull(collector.receipt)
    }

    @Test
    fun `the walk resets the history once and pages with reset false`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)
        val resets = mutableListOf<Boolean>()

        val answered = collector.collect { reset ->
            resets += reset
            when (resets.size) {
                1 -> ReceiptPage(
                    successful = true,
                    hasMore = true,
                    appUserId = "amazon-user-1",
                    receipts = listOf(receipt("other", sku = "premium_other")),
                )
                2 -> ReceiptPage(
                    successful = true,
                    hasMore = true,
                    appUserId = "amazon-user-1",
                    receipts = listOf(receipt("r-late")),
                )
                else -> error("no page after the matching receipt")
            }
        }

        assertTrue(answered)
        assertEquals(listOf(true, false), resets)
        assertEquals("r-late", collector.receipt?.receiptId)
        assertEquals("amazon-user-1", collector.appUserId)
        assertEquals(2, collector.pages)
    }

    @Test
    fun `a silent store stops the walk without a receipt`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        assertFalse(collector.collect { null })

        assertNull(collector.receipt)
        assertEquals(0, collector.pages)
    }

    @Test
    fun `A to A accepts the receipt from the same Amazon user`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)
        val resets = mutableListOf<Boolean>()

        val answered = collector.collect { reset ->
            resets += reset
            when (resets.size) {
                1 -> ReceiptPage(true, true, "A", emptyList())
                2 -> ReceiptPage(true, false, "A", listOf(receipt("receipt-A")))
                else -> error("unexpected extra page")
            }
        }

        assertTrue(answered)
        assertEquals(listOf(true, false), resets)
        assertEquals("receipt-A", collector.receipt?.receiptId)
        assertEquals("A", collector.appUserId)
        assertEquals(2, collector.pages)
        assertNull(collector.failure)
        val outcome = collector.restoreOutcome(answered) as BillingOutcome.Purchased
        assertEquals("receipt-A", outcome.receipt.receiptId)
        assertEquals("A", outcome.receipt.appUserId)
    }

    @Test
    fun `A to B aborts before taking the receipt from another Amazon user`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)
        val resets = mutableListOf<Boolean>()

        val answered = collector.collect { reset ->
            resets += reset
            when (resets.size) {
                1 -> ReceiptPage(true, true, "A", emptyList())
                2 -> ReceiptPage(true, false, "B", listOf(receipt("receipt-B")))
                else -> error("unexpected extra page")
            }
        }

        assertTrue(answered)
        assertEquals(listOf(true, false), resets)
        assertNull(collector.receipt)
        assertEquals("A", collector.appUserId)
        assertEquals(ReceiptCollector.ERROR_APP_USER_ID_CHANGED, collector.failure)
        assertEquals(
            BillingOutcome.Failed(ReceiptCollector.ERROR_APP_USER_ID_CHANGED),
            collector.restoreOutcome(answered),
        )
    }

    @Test
    fun `A to blank aborts before taking the receipt without an Amazon user`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)
        val resets = mutableListOf<Boolean>()

        val answered = collector.collect { reset ->
            resets += reset
            when (resets.size) {
                1 -> ReceiptPage(true, true, "A", emptyList())
                2 -> ReceiptPage(true, false, "", listOf(receipt("receipt-blank")))
                else -> error("unexpected extra page")
            }
        }

        assertTrue(answered)
        assertEquals(listOf(true, false), resets)
        assertNull(collector.receipt)
        assertEquals("A", collector.appUserId)
        assertEquals(ReceiptCollector.ERROR_MISSING_APP_USER_ID, collector.failure)
        assertEquals(
            BillingOutcome.Failed(ReceiptCollector.ERROR_MISSING_APP_USER_ID),
            collector.restoreOutcome(answered),
        )
    }

    @Test
    fun `blank to B aborts on the first page before reading the second page`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)
        val resets = mutableListOf<Boolean>()

        val answered = collector.collect { reset ->
            resets += reset
            when (resets.size) {
                1 -> ReceiptPage(true, true, "", emptyList())
                2 -> ReceiptPage(true, false, "B", listOf(receipt("receipt-B")))
                else -> error("unexpected extra page")
            }
        }

        assertTrue(answered)
        assertEquals(listOf(true), resets)
        assertNull(collector.receipt)
        assertEquals("", collector.appUserId)
        assertEquals(ReceiptCollector.ERROR_MISSING_APP_USER_ID, collector.failure)
        assertEquals(
            BillingOutcome.Failed(ReceiptCollector.ERROR_MISSING_APP_USER_ID),
            collector.restoreOutcome(answered),
        )
    }

    @Test
    fun `an old canceled receipt before a newer valid receipt is skipped`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        val answered = collector.collect {
            ReceiptPage(
                successful = true,
                hasMore = false,
                appUserId = "A",
                receipts = listOf(
                    StoreReceipt("receipt-old", DEFAULT_PREMIUM_SKU, canceled = true, purchaseDate = 100L),
                    StoreReceipt("receipt-new", DEFAULT_PREMIUM_SKU, canceled = false, purchaseDate = 200L),
                ),
            )
        }

        assertTrue(answered)
        assertNull(collector.failure)
        val outcome = collector.restoreOutcome(answered) as BillingOutcome.Purchased
        assertEquals("receipt-new", outcome.receipt.receiptId)
    }

    @Test
    fun `a failed store page is an explicit error and never an empty history`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        val answered = collector.collect {
            ReceiptPage(successful = false, hasMore = false, appUserId = "A", receipts = emptyList())
        }

        assertTrue(answered)
        assertEquals(ReceiptCollector.ERROR_STORE_FAILED, collector.failure)
        assertEquals(
            BillingOutcome.Failed(ReceiptCollector.ERROR_STORE_FAILED),
            collector.restoreOutcome(answered),
        )
    }

    @Test
    fun `reaching the page limit with more pages is an incomplete search error`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU, maxPages = 2)

        val answered = collector.collect {
            ReceiptPage(
                successful = true,
                hasMore = true,
                appUserId = "A",
                receipts = listOf(receipt("other", sku = "premium_other")),
            )
        }

        assertTrue(answered)
        assertEquals(2, collector.pages)
        assertEquals(ReceiptCollector.ERROR_INCOMPLETE_HISTORY, collector.failure)
        assertEquals(
            BillingOutcome.Failed(ReceiptCollector.ERROR_INCOMPLETE_HISTORY),
            collector.restoreOutcome(answered),
        )
    }

    @Test
    fun `a complete empty history falls back to the server refresh`() = runBlocking {
        val collector = ReceiptCollector(DEFAULT_PREMIUM_SKU)

        val answered = collector.collect {
            ReceiptPage(successful = true, hasMore = false, appUserId = "A", receipts = emptyList())
        }

        assertTrue(answered)
        assertNull(collector.failure)
        assertEquals(BillingOutcome.Unavailable, collector.restoreOutcome(answered))
    }
}
