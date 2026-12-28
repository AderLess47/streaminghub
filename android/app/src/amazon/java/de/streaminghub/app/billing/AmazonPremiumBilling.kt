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
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Amazon Appstore SDK bridge. The SDK is callback based, so every call parks a
 * [CompletableDeferred] that the listener completes. Responses are matched to
 * the pending request by their request ID, so a late answer to an earlier
 * request cannot complete a newer one. The purchase is reported to the store
 * as fulfilled only after the server accepted the receipt
 * (see [PremiumPurchaseController]).
 */
class AmazonPremiumBilling(context: Context) : PremiumBilling {

    private val appContext = context.applicationContext

    private val productDataSlot = SdkRequestSlot<ProductDataResponse>()
    private val purchaseSlot = SdkRequestSlot<PurchaseResponse>()
    private val updatesSlot = SdkRequestSlot<PurchaseUpdatesResponse>()
    private val requestLock = Mutex()

    private val listener = object : PurchasingListener {
        override fun onUserDataResponse(response: UserDataResponse) = Unit

        override fun onProductDataResponse(response: ProductDataResponse) {
            productDataSlot.deliver(idOf(response.requestId), response)
        }

        override fun onPurchaseResponse(response: PurchaseResponse) {
            purchaseSlot.deliver(idOf(response.requestId), response)
        }

        override fun onPurchaseUpdatesResponse(response: PurchaseUpdatesResponse) {
            updatesSlot.deliver(idOf(response.requestId), response)
        }
    }

    init {
        PurchasingService.registerListener(appContext, listener)
    }

    override suspend fun offer(sku: String): PremiumOffer = requestLock.withLock {
        val response = requestProductData(setOf(sku))
            ?: return@withLock PremiumOffer(sku, displayPrice = null, available = false)
        if (response.requestStatus?.name != STATUS_SUCCESSFUL) {
            return@withLock PremiumOffer(sku, displayPrice = null, available = false)
        }
        val product = response.productData?.get(sku)
            ?: return@withLock PremiumOffer(sku, displayPrice = null, available = false)
        PremiumOffer(sku, displayPrice = product.price, available = true)
    }

    override suspend fun purchase(sku: String): BillingOutcome = requestLock.withLock {
        val deferred = purchaseSlot.start()
        try {
            val requestId = idOf(PurchasingService.purchase(sku))
                ?: return@withLock BillingOutcome.Failed(BILLING_NO_ANSWER)
            purchaseSlot.bind(deferred, requestId)
            val response = withTimeoutOrNull(TIMEOUT_MS) { deferred.await() }
                ?: return@withLock BillingOutcome.Failed(BILLING_NO_ANSWER)
            outcomeOf(response)
        } finally {
            purchaseSlot.clear(deferred)
        }
    }

    override suspend fun restore(sku: String): BillingOutcome = requestLock.withLock {
        // Die erste Anfrage setzt `reset = true` und liefert die vollständige
        // Kaufhistorie; jede Folgeseite setzt `reset = false`. Amazon liefert die
        // Historie seitenweise; [ReceiptCollector] bricht nach einer festen
        // Seitengrenze ab und bindet alle Seiten an dieselbe nichtleere
        // Amazon-Kundennummer.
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
        collector.restoreOutcome(answered)
    }

    override suspend fun acknowledge(receiptId: String) {
        runCatching {
            PurchasingService.notifyFulfillment(receiptId, FulfillmentResult.FULFILLED)
        }
    }

    /** Eine Seite der Kaufhistorie; `reset` nur beim ersten Aufruf `true`. */
    private suspend fun requestPurchaseUpdates(reset: Boolean): PurchaseUpdatesResponse? {
        val deferred = updatesSlot.start()
        return try {
            val requestId = idOf(PurchasingService.getPurchaseUpdates(reset))
                ?: return null
            updatesSlot.bind(deferred, requestId)
            withTimeoutOrNull(TIMEOUT_MS) { deferred.await() }
        } finally {
            updatesSlot.clear(deferred)
        }
    }

    private fun pageOf(response: PurchaseUpdatesResponse): List<StoreReceipt> =
        response.receipts.orEmpty().map { receipt ->
            val cancelDate = receipt.cancelDate
            val canceled = cancelDate != null && cancelDate.time <= System.currentTimeMillis()
            StoreReceipt(
                receiptId = receipt.receiptId,
                productId = receipt.sku,
                canceled = canceled,
                purchaseDate = receipt.purchaseDate?.time,
            )
        }

    private suspend fun requestProductData(skus: Set<String>): ProductDataResponse? {
        val deferred = productDataSlot.start()
        return try {
            val requestId = idOf(PurchasingService.getProductData(skus))
                ?: return null
            productDataSlot.bind(deferred, requestId)
            withTimeoutOrNull(TIMEOUT_MS) { deferred.await() }
        } finally {
            productDataSlot.clear(deferred)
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

    private fun idOf(requestId: Any?): String? =
        requestId?.toString()?.takeIf { it.isNotBlank() }

    private companion object {
        const val TIMEOUT_MS = 60_000L
        const val STATUS_SUCCESSFUL = "SUCCESSFUL"
    }
}
