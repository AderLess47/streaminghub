package de.streaminghub.app.billing

import android.content.Context
import com.amazon.device.iap.PurchasingListener
import com.amazon.device.iap.PurchasingService
import com.amazon.device.iap.model.FulfillmentResult
import com.amazon.device.iap.model.ProductDataResponse
import com.amazon.device.iap.model.PurchaseResponse
import com.amazon.device.iap.model.PurchaseUpdatesResponse
import com.amazon.device.iap.model.UserDataResponse
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Amazon Appstore SDK bridge. The SDK is callback based, so every call parks a
 * [CompletableDeferred] that the listener completes. The purchase is reported to
 * the store as fulfilled only after the server accepted the receipt
 * (see [PremiumPurchaseController]).
 */
class AmazonPremiumBilling(context: Context) : PremiumBilling {

    private val appContext = context.applicationContext

    private var productDataRequest: CompletableDeferred<ProductDataResponse>? = null
    private var purchaseRequest: CompletableDeferred<PurchaseResponse>? = null
    private var updatesRequest: CompletableDeferred<PurchaseUpdatesResponse>? = null

    private val listener = object : PurchasingListener {
        override fun onUserDataResponse(response: UserDataResponse) = Unit

        override fun onProductDataResponse(response: ProductDataResponse) {
            productDataRequest?.complete(response)
        }

        override fun onPurchaseResponse(response: PurchaseResponse) {
            purchaseRequest?.complete(response)
        }

        override fun onPurchaseUpdatesResponse(response: PurchaseUpdatesResponse) {
            updatesRequest?.complete(response)
        }
    }

    init {
        PurchasingService.registerListener(appContext, listener)
    }

    override suspend fun offer(sku: String): PremiumOffer {
        val response = requestProductData(setOf(sku))
            ?: return PremiumOffer(sku, displayPrice = null, available = false)
        if (response.requestStatus?.name != STATUS_SUCCESSFUL) {
            return PremiumOffer(sku, displayPrice = null, available = false)
        }
        val product = response.productData?.get(sku)
            ?: return PremiumOffer(sku, displayPrice = null, available = false)
        return PremiumOffer(sku, displayPrice = product.price, available = true)
    }

    override suspend fun purchase(sku: String): BillingOutcome {
        val deferred = CompletableDeferred<PurchaseResponse>()
        purchaseRequest = deferred
        return try {
            PurchasingService.purchase(sku)
            val response = withTimeoutOrNull(TIMEOUT_MS) { deferred.await() }
                ?: return BillingOutcome.Failed("Amazon hat nicht geantwortet. Bitte versuche es erneut.")
            outcomeOf(response)
        } finally {
            purchaseRequest = null
        }
    }

    override suspend fun restore(sku: String): BillingOutcome {
        // Die erste Anfrage setzt `reset = true` und liefert die vollständige
        // Kaufhistorie; jede Folgeseite setzt `reset = false`. Amazon liefert die
        // Historie seitenweise; [ReceiptCollector] bricht nach einer festen
        // Seitengrenze ab, statt den Nutzer warten zu lassen.
        val collector = ReceiptCollector(sku)
        val answered = collector.collect { reset ->
            val response = requestPurchaseUpdates(reset) ?: return@collect null
            ReceiptPage(
                successful = response.requestStatus?.name == STATUS_SUCCESSFUL,
                hasMore = response.hasMore(),
                appUserId = response.userData?.userId.orEmpty(),
                receipts = pageOf(response),
            )
        }
        if (!answered) return BillingOutcome.Failed(NO_ANSWER)

        val receipt = collector.receipt ?: return BillingOutcome.Unavailable
        if (collector.appUserId.isBlank()) {
            return BillingOutcome.Failed("Amazon hat keine Kundennummer geliefert.")
        }

        return BillingOutcome.Purchased(
            BillingReceipt(
                receiptId = receipt.receiptId,
                appUserId = collector.appUserId,
                productId = receipt.productId,
            ),
        )
    }

    override suspend fun acknowledge(receiptId: String) {
        runCatching {
            PurchasingService.notifyFulfillment(receiptId, FulfillmentResult.FULFILLED)
        }
    }

    /** Eine Seite der Kaufhistorie; `reset` nur beim ersten Aufruf `true`. */
    private suspend fun requestPurchaseUpdates(reset: Boolean): PurchaseUpdatesResponse? {
        val deferred = CompletableDeferred<PurchaseUpdatesResponse>()
        updatesRequest = deferred
        return try {
            PurchasingService.getPurchaseUpdates(reset)
            withTimeoutOrNull(TIMEOUT_MS) { deferred.await() }
        } finally {
            updatesRequest = null
        }
    }

    private fun pageOf(response: PurchaseUpdatesResponse): List<StoreReceipt> =
        response.receipts.orEmpty().map { receipt ->
            StoreReceipt(receiptId = receipt.receiptId, productId = receipt.sku)
        }

    private suspend fun requestProductData(skus: Set<String>): ProductDataResponse? {
        val deferred = CompletableDeferred<ProductDataResponse>()
        productDataRequest = deferred
        return try {
            PurchasingService.getProductData(skus)
            withTimeoutOrNull(TIMEOUT_MS) { deferred.await() }
        } finally {
            productDataRequest = null
        }
    }

    private fun outcomeOf(response: PurchaseResponse): BillingOutcome {
        return when (response.requestStatus?.name) {
            STATUS_SUCCESSFUL -> {
                val receipt = response.receipt
                    ?: return BillingOutcome.Failed("Amazon hat keinen Kaufbeleg geliefert.")
                val appUserId = response.userData?.userId.orEmpty()
                if (appUserId.isBlank()) {
                    return BillingOutcome.Failed("Amazon hat keine Kundennummer geliefert.")
                }
                BillingOutcome.Purchased(
                    BillingReceipt(
                        receiptId = receipt.receiptId,
                        appUserId = appUserId,
                        productId = receipt.sku,
                    ),
                )
            }
            "ALREADY_PURCHASED" -> BillingOutcome.AlreadyOwned
            "PENDING" -> BillingOutcome.Pending
            "INVALID_SKU" -> BillingOutcome.Failed("Dieses Abo ist im Amazon Appstore nicht verfügbar.")
            "NOT_SUPPORTED" -> BillingOutcome.Unavailable
            else -> BillingOutcome.Failed("Der Kauf wurde nicht abgeschlossen.")
        }
    }

    private companion object {
        const val TIMEOUT_MS = 60_000L
        const val STATUS_SUCCESSFUL = "SUCCESSFUL"
        const val NO_ANSWER = "Amazon hat nicht geantwortet. Bitte versuche es erneut."
    }
}
