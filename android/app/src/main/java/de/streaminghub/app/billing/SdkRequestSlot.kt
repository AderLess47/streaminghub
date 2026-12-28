package de.streaminghub.app.billing

import kotlinx.coroutines.CompletableDeferred

/**
 * Hält höchstens eine laufende SDK-Anfrage und ordnet Antworten über die
 * Request-ID zu. Eine verspätete Antwort einer früheren Anfrage wird
 * verworfen und kann keine neuere Anfrage abschließen.
 */
internal class SdkRequestSlot<T : Any> {
    private var pending: CompletableDeferred<T>? = null
    private var pendingRequestId: String? = null

    @Synchronized
    fun start(): CompletableDeferred<T> {
        check(pending == null) { "An SDK request is already pending." }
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
