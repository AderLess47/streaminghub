package de.streaminghub.app.billing

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The controller must never unlock premium from the store alone: only the server
 * response decides, and a rejected receipt stays rejected.
 */
class PremiumPurchaseControllerTest {

    private val receipt = BillingReceipt(
        receiptId = "receipt-1",
        appUserId = "amazon-user-1",
        productId = DEFAULT_PREMIUM_SKU,
    )

    private class FakeBilling(
        private val offer: PremiumOffer = PremiumOffer(DEFAULT_PREMIUM_SKU, "2,49 €", true),
        private val purchaseOutcome: BillingOutcome = BillingOutcome.Purchased(
            BillingReceipt("receipt-1", "amazon-user-1", DEFAULT_PREMIUM_SKU),
        ),
        private val restoreOutcome: BillingOutcome = BillingOutcome.Unavailable,
    ) : PremiumBilling {
        var acknowledgedReceipt: String? = null
        var restoreCalls = 0

        override suspend fun offer(sku: String) = offer
        override suspend fun purchase(sku: String) = purchaseOutcome
        override suspend fun restore(sku: String): BillingOutcome {
            restoreCalls += 1
            return restoreOutcome
        }

        override suspend fun acknowledge(receiptId: String) {
            acknowledgedReceipt = receiptId
        }
    }

    private fun controller(
        billing: PremiumBilling,
        submit: suspend (BillingReceipt) -> SubmissionResult = {
            SubmissionResult(premiumActive = true, currentPeriodEnd = "2026-12-12T00:00:00.000Z")
        },
        refresh: suspend () -> SubmissionResult = { SubmissionResult(premiumActive = false) },
    ) = PremiumPurchaseController(billing, submit, refresh)

    @Test
    fun `loading a purchasable offer shows the store price`() = runBlocking {
        val subject = controller(FakeBilling())

        subject.load()

        assertEquals(PremiumBillingState.Ready("2,49 €"), subject.state.value)
    }

    @Test
    fun `without a store offer the card stays unavailable`() = runBlocking {
        val subject = controller(FakeBilling(offer = PremiumOffer(DEFAULT_PREMIUM_SKU, null, false)))

        subject.load()

        assertEquals(PremiumBillingState.Unavailable, subject.state.value)
    }

    @Test
    fun `a confirmed receipt activates premium and is acknowledged`() = runBlocking {
        val billing = FakeBilling()
        var submitted: BillingReceipt? = null
        val subject = controller(
            billing = billing,
            submit = { submitted = it; SubmissionResult(true, "2026-12-12T00:00:00.000Z") },
        )

        subject.purchase()

        assertEquals(receipt.receiptId, submitted?.receiptId)
        assertEquals("amazon-user-1", submitted?.appUserId)
        assertEquals(PremiumBillingState.Active("2026-12-12T00:00:00.000Z"), subject.state.value)
        assertEquals("receipt-1", billing.acknowledgedReceipt)
    }

    @Test
    fun `a receipt the server rejects grants nothing and is not acknowledged`() = runBlocking {
        val billing = FakeBilling()
        val subject = controller(
            billing = billing,
            submit = { SubmissionResult(false, message = "Für dieses Konto ist bereits ein Web-Abo aktiv.") },
        )

        subject.purchase()

        assertTrue(subject.state.value is PremiumBillingState.Error)
        assertEquals(
            "Für dieses Konto ist bereits ein Web-Abo aktiv.",
            (subject.state.value as PremiumBillingState.Error).message,
        )
        assertNull(billing.acknowledgedReceipt)
    }

    @Test
    fun `a failing submission keeps the error message`() = runBlocking {
        val subject = controller(
            billing = FakeBilling(),
            submit = { throw IllegalStateException("Dieses Gerät ist nicht mit einem Konto verbunden.") },
        )

        subject.purchase()

        val state = subject.state.value as PremiumBillingState.Error
        assertEquals("Dieses Gerät ist nicht mit einem Konto verbunden.", state.message)
    }

    @Test
    fun `a pending payment is shown as pending`() = runBlocking {
        val subject = controller(FakeBilling(purchaseOutcome = BillingOutcome.Pending))

        subject.purchase()

        assertEquals(PremiumBillingState.Pending, subject.state.value)
    }

    @Test
    fun `a failed purchase shows the store message`() = runBlocking {
        val subject = controller(
            FakeBilling(purchaseOutcome = BillingOutcome.Failed("Der Kauf wurde nicht abgeschlossen.")),
        )

        subject.purchase()

        assertEquals(
            PremiumBillingState.Error("Der Kauf wurde nicht abgeschlossen."),
            subject.state.value,
        )
    }

    @Test
    fun `an already owned purchase runs the restore path`() = runBlocking {
        val billing = FakeBilling(
            purchaseOutcome = BillingOutcome.AlreadyOwned,
            restoreOutcome = BillingOutcome.Purchased(receipt),
        )

        controller(billing).purchase()

        assertEquals(1, billing.restoreCalls)
    }

    @Test
    fun `restore without a local purchase falls back to the server state`() = runBlocking {
        val subject = controller(
            billing = FakeBilling(restoreOutcome = BillingOutcome.Unavailable),
            refresh = { SubmissionResult(true, "2027-01-01T00:00:00.000Z") },
        )

        subject.restore()

        assertEquals(PremiumBillingState.Active("2027-01-01T00:00:00.000Z"), subject.state.value)
    }

    @Test
    fun `restore without purchase or subscription reports that nothing was found`() = runBlocking {
        val subject = controller(
            billing = FakeBilling(restoreOutcome = BillingOutcome.Unavailable),
            refresh = { SubmissionResult(false) },
        )

        subject.restore()

        assertTrue(subject.state.value is PremiumBillingState.Error)
    }

    @Test
    fun `a store exception during purchase becomes a visible error`() = runBlocking {
        val subject = controller(ThrowingBilling(message = "Netzwerk nicht erreichbar."))

        subject.purchase()

        assertEquals(
            PremiumBillingState.Error("Netzwerk nicht erreichbar."),
            subject.state.value,
        )
    }

    @Test
    fun `a store exception during restore becomes a visible error`() = runBlocking {
        val subject = controller(ThrowingBilling(message = "Zeitüberschreitung bei Amazon."))

        subject.restore()

        assertEquals(
            PremiumBillingState.Error("Zeitüberschreitung bei Amazon."),
            subject.state.value,
        )
    }

    @Test
    fun `a network failure while refreshing the status keeps the message`() = runBlocking {
        val subject = controller(
            billing = FakeBilling(),
            refresh = { throw IllegalStateException("Server nicht erreichbar.") },
        )

        subject.refresh()

        assertEquals(PremiumBillingState.Error("Server nicht erreichbar."), subject.state.value)
    }

    @Test
    fun `an already owned purchase with a rejected receipt grants nothing`() = runBlocking {
        val billing = FakeBilling(
            purchaseOutcome = BillingOutcome.AlreadyOwned,
            restoreOutcome = BillingOutcome.Purchased(receipt),
        )
        val subject = controller(
            billing = billing,
            submit = { SubmissionResult(false, message = "Beleg ist ungültig.") },
        )

        subject.purchase()

        assertEquals(1, billing.restoreCalls)
        assertEquals(PremiumBillingState.Error("Beleg ist ungültig."), subject.state.value)
        assertNull(billing.acknowledgedReceipt)
    }

    @Test
    fun `a restore with the same Amazon user verifies once and grants premium`() = runBlocking {
        val billing = CollectorBilling(
            listOf(
                ReceiptPage(true, true, "A", emptyList()),
                ReceiptPage(true, false, "A", listOf(StoreReceipt("receipt-A", DEFAULT_PREMIUM_SKU))),
            ),
        )
        var verificationCalls = 0
        var submitted: BillingReceipt? = null
        val subject = controller(
            billing = billing,
            submit = {
                verificationCalls += 1
                submitted = it
                SubmissionResult(true, "2026-12-12T00:00:00.000Z")
            },
        )

        subject.restore()

        assertEquals(1, verificationCalls)
        assertEquals("receipt-A", submitted?.receiptId)
        assertEquals("A", submitted?.appUserId)
        assertEquals(PremiumBillingState.Active("2026-12-12T00:00:00.000Z"), subject.state.value)
        assertEquals("receipt-A", billing.acknowledgedReceipt)
    }

    @Test
    fun `a restore with a changed Amazon user never reaches server verification`() = runBlocking {
        val billing = CollectorBilling(
            listOf(
                ReceiptPage(true, true, "A", emptyList()),
                ReceiptPage(true, false, "B", listOf(StoreReceipt("receipt-B", DEFAULT_PREMIUM_SKU))),
            ),
        )
        var verificationCalls = 0
        val subject = controller(
            billing = billing,
            submit = {
                verificationCalls += 1
                SubmissionResult(true, "2026-12-12T00:00:00.000Z")
            },
        )

        subject.restore()

        assertEquals(0, verificationCalls)
        assertEquals(
            PremiumBillingState.Error(ReceiptCollector.ERROR_APP_USER_ID_CHANGED),
            subject.state.value,
        )
        assertNull(billing.acknowledgedReceipt)
    }

    @Test
    fun `a restore with a blank Amazon user never reaches server verification`() = runBlocking {
        val billing = CollectorBilling(
            listOf(
                ReceiptPage(true, true, "A", emptyList()),
                ReceiptPage(true, false, "", listOf(StoreReceipt("receipt-blank", DEFAULT_PREMIUM_SKU))),
            ),
        )
        var verificationCalls = 0
        val subject = controller(
            billing = billing,
            submit = {
                verificationCalls += 1
                SubmissionResult(true, "2026-12-12T00:00:00.000Z")
            },
        )

        subject.restore()

        assertEquals(0, verificationCalls)
        assertEquals(
            PremiumBillingState.Error(ReceiptCollector.ERROR_MISSING_APP_USER_ID),
            subject.state.value,
        )
        assertNull(billing.acknowledgedReceipt)
    }

    /** Store-Fake, der die echte Collector-/Outcome-Logik mit synthetischen Seiten nutzt. */
    private class CollectorBilling(private val pages: List<ReceiptPage>) : PremiumBilling {
        var acknowledgedReceipt: String? = null

        override suspend fun offer(sku: String) = PremiumOffer(sku, null, available = false)
        override suspend fun purchase(sku: String) = BillingOutcome.Unavailable

        override suspend fun restore(sku: String): BillingOutcome {
            val collector = ReceiptCollector(sku)
            var index = 0
            val answered = collector.collect {
                pages.getOrNull(index++) ?: return@collect null
            }
            return collector.restoreOutcome(answered)
        }

        override suspend fun acknowledge(receiptId: String) {
            acknowledgedReceipt = receiptId
        }
    }

    /** Store, der wie ein abgebrochener SDK-Aufruf eine Exception wirft. */
    private class ThrowingBilling(private val message: String) : PremiumBilling {
        override suspend fun offer(sku: String): PremiumOffer = throw IllegalStateException(message)
        override suspend fun purchase(sku: String): BillingOutcome = throw IllegalStateException(message)
        override suspend fun restore(sku: String): BillingOutcome = throw IllegalStateException(message)
        override suspend fun acknowledge(receiptId: String) = Unit
    }

    @Test
    fun `general account premium without receipt confirmation grants nothing`() = runBlocking {
        val billing = FakeBilling()
        var submitCalls = 0
        val subject = controller(
            billing = billing,
            submit = {
                submitCalls += 1
                SubmissionResult(
                    premiumActive = true,
                    currentPeriodEnd = "2027-01-01T00:00:00.000Z",
                    message = "Der Kaufbeleg wurde vom Server nicht bestätigt.",
                    receiptConfirmed = false,
                )
            },
        )

        subject.purchase()

        assertEquals(1, submitCalls)
        assertNull(billing.acknowledgedReceipt)
        assertEquals(
            PremiumBillingState.Error("Der Kaufbeleg wurde vom Server nicht bestätigt."),
            subject.state.value,
        )
    }

    @Test
    fun `a confirmed purchase submits and acknowledges exactly once`() = runBlocking {
        val billing = FakeBilling()
        var submitCalls = 0
        var acknowledgeCalls = 0
        val countingBilling = object : PremiumBilling by billing {
            override suspend fun acknowledge(receiptId: String) {
                acknowledgeCalls += 1
                billing.acknowledge(receiptId)
            }
        }
        val subject = controller(
            billing = countingBilling,
            submit = {
                submitCalls += 1
                SubmissionResult(
                    premiumActive = true,
                    currentPeriodEnd = "2027-01-01T00:00:00.000Z",
                    receiptConfirmed = true,
                )
            },
        )

        subject.purchase()

        assertEquals(1, submitCalls)
        assertEquals(1, acknowledgeCalls)
        assertEquals("receipt-1", billing.acknowledgedReceipt)
        assertEquals(
            PremiumBillingState.Active("2027-01-01T00:00:00.000Z"),
            subject.state.value,
        )
    }
}
