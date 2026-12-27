package io.bluewallet.bluewallet.lightning

// Read-only projection of the pinned LND messages. No routes, preimages or payment secrets cross to JS.
internal object WalletOverview {
    private const val pageSize = 100
    private val hash = Regex("[0-9a-fA-F]{64}")
    private fun Fields.amount(key: Int) = number(key).also { require(LightningAmounts.valid(it, true)) }
    private fun Fields.memo(key: Int) = blobs[key]?.firstOrNull()?.toString(Charsets.UTF_8) ?: ""
    private fun Fields.id() = string(1).also { require(hash.matches(it)) }.lowercase()
    private fun Fields.nested(key: Int) = Fields(blobs[key]?.firstOrNull() ?: byteArrayOf())

    fun overview(info: Fields, wallet: Fields, channels: Fields, open: Fields): Map<String, Any> {
        val node = info.string(1)
        require(Regex("0[23][0-9a-fA-F]{64}").matches(node))
        var available = 0L
        for (bytes in open.blobs[11].orEmpty()) {
            val channel = Fields(bytes)
            if (channel.number(1) != 1L) continue
            val limits = channel.nested(29)
            val reserve = if (2 in limits.numbers) limits.amount(2) else channel.amount(20)
            val fee = if (channel.number(18) == 1L) channel.amount(8) else 0L
            available += (channel.amount(6) - reserve - 2 * fee).coerceAtLeast(0L)
            require(LightningAmounts.valid(available, true))
        }
        val local = channels.nested(3).amount(1)
        val pending = channels.nested(7).amount(1)
        val splice = channels.amount(1002)
        require(LightningAmounts.valid(wallet.amount(1) + local + pending + splice, true))
        return mapOf(
            "node" to node, "synced" to (info.number(9) == 1L), "peers" to info.number(5).toString(),
            "height" to info.number(6).toString(), "activeChannels" to info.number(4).toString(),
            "fundingTotal" to wallet.amount(1).toString(), "fundingConfirmed" to wallet.amount(2).toString(),
            "fundingPending" to wallet.amount(3).toString(), "fundingLocked" to wallet.amount(5).toString(),
            "anchorReserve" to wallet.amount(6).toString(), "lightningLocal" to local.toString(),
            "lightningRemote" to channels.nested(4).amount(1).toString(), "channelPending" to pending.toString(),
            "splicePending" to splice.toString(), "lightningAvailable" to available.toString()
        )
    }

    fun cancelRequest(id: String): ByteArray {
        require(hash.matches(id))
        val bytes = ByteArray(32) { id.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
        return message { writeByteArray(1, bytes) }
    }

    fun cursor(value: String) = value.toLong().also { require(it >= 0 && it.toString() == value) }

    fun request(kind: String, offset: Long): ByteArray {
        require(offset >= 0)
        return message {
            when (kind) {
                "payments" -> {
                    writeUInt64(1, 1); writeUInt64(2, offset); writeUInt64(3, pageSize.toLong())
                    writeUInt64(4, 1); writeUInt64(8, 1)
                }
                "invoices" -> { writeUInt64(4, offset); writeUInt64(5, pageSize.toLong()); writeUInt64(6, 1) }
                "funding" -> Unit // Include unconfirmed funding transactions.
                else -> error("Unknown Lightning activity")
            }
        }
    }

    private fun row(kind: String, f: Fields, now: Long): Map<String, Any> {
        val result = mutableMapOf<String, Any>()
        when (kind) {
            "payments" -> {
                result["id"] = f.id()
                result["direction"] = "sent"
                result["sats"] = f.amount(7).toString()
                result["feeSats"] = f.amount(11).toString()
                result["memo"] = ""
                result["timestamp"] = (f.numbers[13]?.div(1_000_000_000L) ?: f.number(3)).toDouble()
                result["state"] = when (f.number(10)) {
                    1L, 4L -> "pending"
                    2L -> "settled"
                    3L -> "failed"
                    else -> "unknown"
                }
                if (f.number(10) == 3L) f.numbers[16]?.let { result["failureReasonCode"] = it.toDouble() }
            }
            "invoices" -> {
                val id = f.bytes(4)
                require(id.size == 32)
                val status = f.number(21)
                val created = f.number(7)
                val expiry = f.numbers[11] ?: 86400L
                require(created >= 0 && expiry >= 0)
                result["id"] = id.joinToString("") { "%02x".format(it) }
                result["direction"] = "received"
                result["sats"] = f.amount(if (status == 1L || status == 3L) 19 else 5).toString()
                result["feeSats"] = "0"
                result["memo"] = f.memo(1)
                result["timestamp"] = (if (status == 1L) f.numbers[8] ?: created else created).toDouble()
                result["state"] = when (status) {
                    0L -> if (now >= created && now - created >= expiry) "expired" else "unpaid"
                    1L -> "settled"
                    2L -> "canceled"
                    3L -> "pending"
                    else -> "unknown"
                }
            }
            "funding" -> {
                val amount = f.number(2)
                require(amount in -LightningAmounts.MAX_SATS..LightningAmounts.MAX_SATS)
                val confirmations = f.number(3)
                result["id"] = f.id()
                result["direction"] = if (amount < 0) "sent" else "received"
                result["sats"] = kotlin.math.abs(amount).toString()
                result["feeSats"] = f.amount(7).toString()
                result["memo"] = f.memo(10)
                result["timestamp"] = f.number(6).toDouble()
                result["confirmations"] = confirmations.toDouble()
                result["state"] = when {
                    confirmations < 0 -> "conflicted"
                    confirmations == 0L -> "pending"
                    else -> "confirmed"
                }
            }
            else -> error("Unknown Lightning activity")
        }
        return result
    }

    fun page(kind: String, offset: Long, reply: Fields, now: Long): Map<String, Any> {
        val records = reply.blobs[1].orEmpty()
        if (kind == "funding") {
            require(offset in 0..Int.MAX_VALUE.toLong())
            val all = records.map(::Fields).sortedByDescending { it.number(6) }
            val rows = all.drop(offset.toInt()).take(pageSize).map { row(kind, it, now) }
            val next = offset + rows.size
            return mapOf("rows" to rows, "next" to next.toString(), "more" to (next < all.size))
        }
        require(kind == "invoices" || kind == "payments")
        require(records.size <= pageSize)
        val next = reply.number(if (kind == "invoices") 3 else 2)
        val more = records.size == pageSize
        require(next >= 0 && (!more || (next > 0 && (offset == 0L || next < offset))))
        return mapOf("rows" to records.map { row(kind, Fields(it), now) }, "next" to next.toString(), "more" to more)
    }
}
