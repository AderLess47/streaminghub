package de.streaminghub.app.billing

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Zuordnung der SDK-Antworten zur laufenden Anfrage über die Request-ID. */
class SdkRequestSlotTest {

    @Test
    fun `a response with the current request id completes the pending request`() = runBlocking {
        val slot = SdkRequestSlot<String>()
        val deferred = slot.start()
        slot.bind(deferred, "request-1")

        assertTrue(slot.deliver("request-1", "answer"))
        assertEquals("answer", deferred.await())
    }

    @Test
    fun `a late response from an older request does not complete a newer request`() = runBlocking {
        val slot = SdkRequestSlot<String>()
        val first = slot.start()
        slot.bind(first, "request-1")
        slot.clear(first)

        val second = slot.start()
        slot.bind(second, "request-2")

        assertFalse(slot.deliver("request-1", "late answer"))
        assertFalse(second.isCompleted)
        assertTrue(slot.deliver("request-2", "current answer"))
        assertEquals("current answer", second.await())
    }

    @Test
    fun `a missing or mismatched request id is ignored while a request is pending`() = runBlocking {
        val slot = SdkRequestSlot<String>()
        val deferred = slot.start()
        slot.bind(deferred, "request-1")

        assertFalse(slot.deliver(null, "no id"))
        assertFalse(slot.deliver("", "blank id"))
        assertFalse(slot.deliver("request-other", "wrong id"))
        assertFalse(deferred.isCompleted)
    }

    @Test
    fun `clearing an old deferred does not clear a newer pending request`() = runBlocking {
        val slot = SdkRequestSlot<String>()
        val first = slot.start()
        slot.bind(first, "request-1")
        slot.clear(first)

        val second = slot.start()
        slot.bind(second, "request-2")
        slot.clear(first)

        assertTrue(slot.deliver("request-2", "answer"))
        assertEquals("answer", second.await())
    }

    @Test
    fun `an overlapping new request supersedes the old one visibly`() = runBlocking {
        val slot = SdkRequestSlot<String>()
        val first = slot.start()
        slot.bind(first, "request-1")
        val second = slot.start()
        slot.bind(second, "request-2")

        assertTrue(first.isCancelled)
        assertFalse(slot.deliver("request-1", "late answer"))
        assertTrue(slot.deliver("request-2", "current answer"))
        assertEquals("current answer", second.await())
    }
}
