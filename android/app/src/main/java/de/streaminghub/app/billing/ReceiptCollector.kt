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
     * @return `false`, wenn der Store auf eine Anfrage gar nicht antwortet.
     */
    suspend fun collect(fetchPage: suspend (reset: Boolean) -> ReceiptPage?): Boolean {
        var reset = true
        while (true) {
            val page = fetchPage(reset) ?: return false
            if (!page.successful) return true
            if (appUserId.isBlank()) appUserId = page.appUserId
            if (!acceptMore(page.hasMore, page.receipts)) return true
            reset = false
        }
    }

    companion object {
        const val MAX_PAGES = 10
    }
}
