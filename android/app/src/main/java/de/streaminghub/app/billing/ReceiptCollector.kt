package de.streaminghub.app.billing

/**
 * Sammelt Belege aus den paginierten `getPurchaseUpdates`-Antworten.
 *
 * Amazon liefert die Kaufhistorie seitenweise und meldet über `hasMore()`, ob
 * weitere Seiten folgen. Nach [MAX_PAGES] Seiten bricht die Schleife ab: ein
 * Restore soll nicht unbegrenzt Store-Anfragen absetzen, nur weil eine Seite
 * das gesuchte Produkt nicht enthält.
 */
internal data class StoreReceipt(
    val receiptId: String,
    val productId: String,
)

internal data class ReceiptPage(
    val successful: Boolean,
    val hasMore: Boolean,
    val appUserId: String,
    val receipts: List<StoreReceipt>,
)

internal const val BILLING_NO_ANSWER = "Amazon hat nicht geantwortet. Bitte versuche es erneut."

internal class ReceiptCollector(
    private val sku: String,
    private val maxPages: Int = MAX_PAGES,
) {
    var pages: Int = 0
        private set

    var receipt: StoreReceipt? = null
        private set

    var appUserId: String = ""
        private set

    /** Expliziter Fehler, wenn die Amazon-ID fehlt oder innerhalb des Abrufs wechselt. */
    var failure: String? = null
        private set

    /** Nimmt eine Seite auf und sagt, ob noch eine weitere angefordert werden soll. */
    fun accept(page: List<StoreReceipt>): Boolean {
        pages += 1
        if (receipt == null && page.isNotEmpty()) {
            receipt = page.firstOrNull { it.productId == sku }
        }
        return receipt == null && pages < maxPages
    }

    /** Wie [accept], aber zusätzlich an `hasMore()` der Store-Antwort gebunden. */
    fun acceptMore(hasMore: Boolean, page: List<StoreReceipt>): Boolean =
        accept(page) && hasMore

    /**
     * Blättert die Kaufhistorie bis zum Treffer, bis `hasMore` false ist oder bis
     * [maxPages] erreicht ist. Die erste Anfrage setzt `reset = true` (vollständige
     * Historie); jede Folgeseite setzt `reset = false`, sonst startet der Store die
     * Historie erneut auf Seite 1 und die späteren Seiten sind nie erreichbar.
     *
     * Der gesamte Abruf ist an eine nichtleere Amazon-ID gebunden. Fehlt die ID
     * oder ändert sie sich auf einer Seite, bricht der Abruf mit [failure] ab,
     * bevor ein Beleg dieser Seite übernommen wird.
     *
     * @return `false`, wenn der Store auf eine Anfrage gar nicht antwortet.
     */
    suspend fun collect(fetchPage: suspend (reset: Boolean) -> ReceiptPage?): Boolean {
        var reset = true
        while (true) {
            val page = fetchPage(reset) ?: return false
            if (!page.successful) return true
            if (!bindUser(page.appUserId)) return true
            if (!acceptMore(page.hasMore, page.receipts)) return true
            reset = false
        }
    }

    private fun bindUser(userId: String): Boolean {
        if (userId.isBlank()) {
            failure = ERROR_MISSING_APP_USER_ID
            return false
        }
        if (appUserId.isBlank()) {
            appUserId = userId
            return true
        }
        if (appUserId != userId) {
            failure = ERROR_APP_USER_ID_CHANGED
            return false
        }
        return true
    }

    companion object {
        const val MAX_PAGES = 10
        const val ERROR_MISSING_APP_USER_ID = "Amazon hat keine Kundennummer geliefert."
        const val ERROR_APP_USER_ID_CHANGED = "Amazon hat eine andere Kundennummer geliefert."
    }
}

/**
 * Bildet aus einem abgeschlossenen Abruf das Ergebnis für den Controller.
 * Ein fehlendes oder wechselndes Amazon-Konto ergibt einen expliziten Fehler
 * und niemals einen Kaufbeleg.
 */
internal fun ReceiptCollector.restoreOutcome(answered: Boolean): BillingOutcome {
    if (!answered) return BillingOutcome.Failed(BILLING_NO_ANSWER)
    failure?.let { return BillingOutcome.Failed(it) }
    val receipt = receipt ?: return BillingOutcome.Unavailable
    if (appUserId.isBlank()) {
        return BillingOutcome.Failed(ReceiptCollector.ERROR_MISSING_APP_USER_ID)
    }
    return BillingOutcome.Purchased(
        BillingReceipt(
            receiptId = receipt.receiptId,
            appUserId = appUserId,
            productId = receipt.productId,
        ),
    )
}
