package io.bluewallet.bluewallet.lightning

import java.io.IOException
import java.io.InterruptedIOException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

// Separate from React Native's cookie session. Restrict the original string before URL parsing.
internal object SeparationPolicy {
    private const val evidence = "https://blockstream.info/api/"
    private const val anchor = "https://mempool.space/api/"
    private const val hash = "[0-9a-f]{64}"
    private val outspend = Regex("tx/$hash/outspend/(0|[1-9][0-9]{0,9})")
    private val common = Regex("blocks/tip/height|block-height/[1-9][0-9]{0,8}|block/$hash")
    private val date = Regex("[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT")

    fun qualified(debug: Boolean, requested: Boolean, mainnet: Boolean, appId: String, installed: String) =
        debug && requested && !mainnet && appId == "com.romanmodin.redwallet.regtest" && installed == appId

    fun request(url: String, limit: Double): Request {
        require(url.length <= 256 && limit.isFinite() && limit >= 1 && limit == limit.toInt().toDouble())
        val primary = url.startsWith(evidence)
        require(primary || url.startsWith(anchor))
        val path = url.removePrefix(if (primary) evidence else anchor)
        val maximum = when {
            common.matches(path) -> 16384
            !primary -> 0
            Regex("block/$hash/header").matches(path) -> 160
            Regex("block/$hash/txid/0").matches(path) -> 64
            Regex("tx/$hash/hex").matches(path) -> 2000000
            Regex("tx/$hash/merkle-proof").matches(path) -> 16384
            outspend.matches(path) && path.substringAfterLast('/').toLong() <= 0xffffffffL -> 16384
            else -> 0
        }
        require(limit <= maximum)
        return Request.Builder().url(url).get().header("Accept-Encoding", "identity")
            .header("User-Agent", "RedWallet").header("Cache-Control", "no-cache, no-store, max-age=0")
            .header("Pragma", "no-cache").build().also { require(it.url.toString() == url) }
    }

    fun response(url: String, limit: Int, response: Response): Map<String, Any> {
        require(response.code == 200 && response.request.url.toString() == url && response.priorResponse == null)
        val time = requireNotNull(response.headers.values("Date").singleOrNull())
        require(date.matches(time))
        val epoch = ZonedDateTime.parse(time, DateTimeFormatter.RFC_1123_DATE_TIME).toEpochSecond()
        require(epoch in 0..0xffffffffL)
        val lengths = response.headers.values("Content-Length")
        require(lengths.size <= 1)
        val length = lengths.singleOrNull()?.let {
            require(it.matches(Regex("[0-9]+")))
            it.toLong().also { n -> require(n in 1..limit.toLong()) }
        }
        val body = requireNotNull(response.body)
        require(body.contentLength() <= limit)
        val source = body.source()
        require(!source.request(limit.toLong() + 1))
        val bytes = source.readByteArray()
        require(bytes.size in 1..limit && (length == null || bytes.size.toLong() == length))
        val text = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
        return mapOf("status" to 200, "url" to url, "serverTime" to epoch.toDouble(), "body" to text)
    }

    fun client(): OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
        .cookieJar(CookieJar.NO_COOKIES).cache(null).callTimeout(8, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS).connectTimeout(8, TimeUnit.SECONDS).build()
}

internal class SeparationTransport {
    private val client = SeparationPolicy.client()
    private val pending = mutableMapOf<String, Call>()
    private var active = false
    private var closed = false

    @Synchronized fun foreground(enabled: Boolean) {
        active = enabled && !closed
        if (!active) pending.values.forEach { it.cancel() }
    }

    @Synchronized fun close() {
        closed = true
        foreground(false)
    }

    @Synchronized fun cancel(id: String) { pending[id]?.cancel() }

    @Synchronized fun get(id: String, url: String, limit: Double, finish: (Map<String, Any>?, String?) -> Unit) {
        if (!active) return finish(null, "proof_http_inactive")
        if (pending.size >= 4 || id in pending) return finish(null, "proof_http_transient")
        val request = try {
            require(id.matches(Regex("proof-[a-z0-9]+-[a-z0-9]+")) && id.length <= 80)
            SeparationPolicy.request(url, limit)
        } catch (_: IllegalArgumentException) {
            return finish(null, "proof_http_invalid_request")
        }
        val task = client.newCall(request)
        pending[id] = task
        fun complete(value: Map<String, Any>?, error: String?) = synchronized(this) {
            if (pending.remove(id) === task) {
                when {
                    !active -> finish(null, "proof_http_inactive")
                    task.isCanceled() && error != "proof_http_timeout" -> finish(null, "proof_http_failed")
                    else -> finish(value, error)
                }
            }
        }
        task.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                complete(null, if (e is InterruptedIOException) "proof_http_timeout" else "proof_http_transient")
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    val value = response.use {
                        if (it.code == 429 || it.code in 500..599) return complete(null, "proof_http_transient")
                        SeparationPolicy.response(url, limit.toInt(), it)
                    }
                    complete(value, null)
                } catch (_: CharacterCodingException) {
                    complete(null, "proof_http_invalid")
                } catch (_: InterruptedIOException) {
                    complete(null, "proof_http_timeout")
                } catch (_: IOException) {
                    complete(null, "proof_http_transient")
                } catch (_: DateTimeParseException) {
                    complete(null, "proof_http_invalid")
                } catch (_: IllegalArgumentException) {
                    complete(null, "proof_http_invalid")
                }
            }
        })
    }
}
