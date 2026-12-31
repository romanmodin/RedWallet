package io.bluewallet.bluewallet.lightning

import java.nio.charset.CharacterCodingException
import okhttp3.CookieJar
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class SeparationTransportTest {
    private val primary = "https://blockstream.info/api/"
    private val anchor = "https://mempool.space/api/"
    private val hash = "ab".repeat(32)
    private val url = primary + "block/$hash/header"
    private val date = "Sun, 06 Nov 1994 08:49:37 GMT"

    @Test fun requiresExplicitDebugRegtestAndMatchingPackageIdentity() {
        val id = "com.romanmodin.redwallet.regtest"
        val ids = listOf(id, "com.romanmodin.redwallet", "com.romanmodin.redwallet.lightning", "", "unknown")
        val flags = listOf(false, true)
        var allowed = 0
        for (debug in flags) for (requested in flags) for (mainnet in flags)
            for (app in ids) for (runtime in ids)
                if (SeparationPolicy.qualified(debug, requested, mainnet, app, runtime)) allowed++
        assertTrue(SeparationPolicy.qualified(true, true, false, id, id))
        assertEquals(1, allowed)
    }

    @Test fun restrictsEvidenceAndAnchorRequestsAndSizes() {
        for (base in listOf(primary, anchor)) {
            for (path in listOf("blocks/tip/height", "block-height/100", "block/$hash")) {
                val r = SeparationPolicy.request(base + path, 16384.0)
                assertEquals("GET", r.method)
                assertEquals("identity", r.header("Accept-Encoding"))
                assertNull(r.header("Cookie"))
            }
        }
        for ((path, limit) in mapOf("block/$hash/header" to 160, "block/$hash/txid/0" to 64,
            "tx/$hash/hex" to 2000000, "tx/$hash/merkle-proof" to 16384, "tx/$hash/outspend/4294967295" to 16384)) {
            assertEquals(primary + path, SeparationPolicy.request(primary + path, limit.toDouble()).url.toString())
            assertThrows(IllegalArgumentException::class.java) { SeparationPolicy.request(primary + path, limit + 1.0) }
            assertThrows(IllegalArgumentException::class.java) { SeparationPolicy.request(anchor + path, 1.0) }
        }
    }

    @Test fun acceptsOnlyCanonicalExplorerAuthorities() {
        for (base in listOf(primary, anchor)) {
            val canonical = base + "blocks/tip/height"
            val expected = base.removePrefix("https://").substringBefore('/')
            assertEquals(expected, SeparationPolicy.request(canonical, 16.0).url.host)
            for (suffix in listOf(".", ".:443", ":443", ".example", "@localhost")) {
                val changed = canonical.replace(expected, expected + suffix)
                assertThrows(IllegalArgumentException::class.java) { SeparationPolicy.request(changed, 16.0) }
            }
        }
    }

    @Test fun rejectsNoncanonicalUrlsAndLimits() {
        for (bad in listOf(url + "\n", url + "?q", url + "#", url.replace("https:", "http:"),
            url.replace("info/", "info.evil/"), primary + "tx/$hash/outspend/4294967296",
            primary + "block-height/00", primary + "../api/blocks/tip/height", primary + "tx/$hash/%68ex")) {
            assertThrows(IllegalArgumentException::class.java) { SeparationPolicy.request(bad, 1.0) }
        }
        for (bad in listOf(0.0, -1.0, Double.NaN, 0.1, 12.5, Double.POSITIVE_INFINITY))
            assertThrows(IllegalArgumentException::class.java) { SeparationPolicy.request(url, bad) }
    }

    @Test fun refusesRedirectsSharedStateAndRetries() {
        val client = SeparationPolicy.client()
        assertFalse(client.followRedirects)
        assertFalse(client.followSslRedirects)
        assertFalse(client.retryOnConnectionFailure)
        assertSame(CookieJar.NO_COOKIES, client.cookieJar)
        assertNull(client.cache)
        assertEquals(8000, client.callTimeoutMillis)
    }

    private fun reply(bytes: ByteArray = "ok".toByteArray()) = Response.Builder()
        .request(SeparationPolicy.request(url, 2.0)).protocol(Protocol.HTTP_1_1)
        .code(200).message("test").header("Date", date).body(bytes.toResponseBody())
    private fun read(r: Response.Builder) = r.build().use { SeparationPolicy.response(url, 2, it) }

    @Test fun requiresExactReplyMetadataAndStrictUtf8() {
        val r = read(reply())
        assertEquals("ok", r["body"])
        assertEquals(784111777.0, r["serverTime"])
        for (bad in listOf(reply().code(302), reply().removeHeader("Date"), reply().addHeader("Date", date),
            reply().header("Date", "invalid"), reply().header("Content-Length", "1"),
            reply().header("Content-Length", "3"), reply(byteArrayOf()), reply(byteArrayOf(1,2,3)),
            reply().request(SeparationPolicy.request(anchor + "blocks/tip/height", 2.0)))) {
            assertThrows(IllegalArgumentException::class.java) { read(bad) }
        }
        assertThrows(CharacterCodingException::class.java) { read(reply(byteArrayOf(0xff.toByte()))) }
    }

    @Test fun inactiveAndClosedTransportRejectWithoutNetwork() {
        val t = SeparationTransport()
        val codes = mutableListOf<String?>()
        fun check(x: String) = t.get("proof-12-1", x, 2.0) { result, code -> assertNull(result); codes.add(code) }
        check(url)
        t.foreground(true)
        check("https://example.invalid/")
        t.foreground(false)
        check(url)
        t.close()
        t.foreground(true)
        check(url)
        assertEquals(listOf("proof_http_inactive","proof_http_invalid_request","proof_http_inactive","proof_http_inactive"), codes)
    }
}
