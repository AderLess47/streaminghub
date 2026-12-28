package de.streaminghub.app.billing

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred

/**
 * Hält höchstens eine laufende SDK-Anfrage und ordnet Antworten über die
 * Request-ID zu. Eine verspätete Antwort einer früheren Anfrage wird verworfen
 * und kann keine neuere Anfrage abschließen. Ein überlappender neuer Aufruf
 * beendet die alte offene Anfrage sichtbar, statt unkontrolliert zu werfen.
 */
internal class SdkRequestSlot<T : Any> {
    private var pending: CompletableDeferred<T>? = null
    private var pendingRequestId: String? = null

    @Synchronized
    fun start(): CompletableDeferred<T> {
        val previous = pending
        val previousRequestId = pendingRequestId
        pending = null
        pendingRequestId = null
        if (previous != null && !previous.isCompleted) {
            previous.cancel(
                CancellationException("Superseded by a newer SDK request: $previousRequestId"),
            )
        }
        val deferred = CompletableDeferred<T>()
        pending = deferred
        pendingRequestId = null
        return deferred
    }

    @Synchronized
    fun bind(deferred: CompletableDeferred<T>, requestId: String?) {
        if (pending !== deferred) return
        pendingRequestId = requestId?.takeIf { it.isNotBlank() }
    }

    @Synchronized
    fun deliver(requestId: String?, value: T): Boolean {
        val deferred = pending ?: return false
        val expected = pendingRequestId ?: return false
        if (requestId.isNullOrBlank() || requestId != expected) return false
        pending = null
        pendingRequestId = null
        deferred.complete(value)
        return true
    }

    @Synchronized
    fun clear(deferred: CompletableDeferred<T>) {
        if (pending === deferred) {
            pending = null
            pendingRequestId = null
        }
    }
}
