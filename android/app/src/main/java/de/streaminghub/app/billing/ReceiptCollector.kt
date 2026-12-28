package de.streaminghub.app.billing

/**
 * Sammelt Belege aus den paginierten `getPurchaseUpdates`-Antworten.
 *
 * Amazon liefert die Kaufhistorie seitenweise und meldet über `hasMore()`, ob
 * weitere Seiten folgen. Nach [MAX_PAGES] Seiten bricht die Schleife ab: ein
 * Restore soll nicht unbegrenzt Store-Anfragen absetzen, nur weil eine Seite
 * das gesuchte Produkt nicht enthält.
 *
 * WP03-06: Eine erfolglose Seite, ein fehlender Benutzer und ein Abbruch am
 * Seitenlimit mit `hasMore` sind ausdrückliche Fehler, keine leere Historie.
 * Stornierte Altbelege derselben SKU werden übersprungen; bei mehreren gültigen
 * Belegen gewinnt der jüngste Kauf.
 */
internal data class StoreReceipt(
    val receiptId: String,
    val productId: String,
    val canceled: Boolean = false,
    val purchaseDate: Long? = null,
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

    /** Nimmt eine Seite auf und wählt den jüngsten nicht stornierten Beleg der SKU. */
    fun accept(page: List<StoreReceipt>): Boolean {
        pages += 1
        page.asSequence()
            .filter { it.productId == sku && !it.canceled }
            .forEach { candidate ->
                val current = receipt
                if (current == null || isNewer(candidate, current)) {
                    receipt = candidate
                }
            }
        return receipt == null && pages < maxPages
    }

    /**
     * Wie [accept], aber zusätzlich an `hasMore()` der Store-Antwort gebunden.
     * Ein Treffer beendet die Suche. Ohne Treffer und mit `hasMore` am
     * Seitenlimit ist die Historie unvollständig – das wird als Fehler
     * gemeldet und nie als „keine Käufe“ ausgegeben.
     */
    fun acceptMore(hasMore: Boolean, page: List<StoreReceipt>): Boolean {
        accept(page)
        if (receipt != null) return false
        if (!hasMore) return false
        if (pages >= maxPages) {
            if (failure == null) failure = ERROR_INCOMPLETE_HISTORY
            return false
        }
        return true
    }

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
            if (!page.successful) {
                failure = ERROR_STORE_FAILED
                return true
            }
            if (!bindUser(page.appUserId)) return true
            if (!acceptMore(page.hasMore, page.receipts)) return true
            reset = false
        }
    }

    private fun isNewer(candidate: StoreReceipt, current: StoreReceipt): Boolean {
        val candidateDate = candidate.purchaseDate ?: Long.MIN_VALUE
        val currentDate = current.purchaseDate ?: Long.MIN_VALUE
        return candidateDate > currentDate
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
        const val ERROR_STORE_FAILED = "Amazon konnte die Kaufhistorie nicht laden. Bitte versuche es erneut."
        const val ERROR_INCOMPLETE_HISTORY =
            "Amazon hat nicht die gesamte Kaufhistorie geliefert. Bitte versuche es erneut."
    }
}

/**
 * Bildet aus einem abgeschlossenen Abruf das Ergebnis für den Controller.
 * Ein fehlendes oder wechselndes Amazon-Konto, eine fehlgeschlagene Seite oder
 * eine unvollständige Suche ergibt einen expliziten Fehler und niemals einen
 * Kaufbeleg. Nur eine vollständig gelesene Historie ohne Treffer ergibt
 * [BillingOutcome.Unavailable] und damit den Server-Refresh.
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
