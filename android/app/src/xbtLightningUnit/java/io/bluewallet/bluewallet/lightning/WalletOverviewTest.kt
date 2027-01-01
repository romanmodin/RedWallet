package io.bluewallet.bluewallet.lightning

import org.junit.Assert.*
import org.junit.Test

class WalletOverviewTest {
    private val id = "ab".repeat(32)
    private val info = Fields(message {
        writeString(1, "02$id"); writeUInt64(9, 1); writeUInt64(6, 123)
    })
    private fun records(vararg items: ByteArray) = Fields(message { for (item in items) writeByteArray(1, item) })
    private fun rows(kind: String, vararg items: ByteArray) =
        (WalletOverview.page(kind, 0, records(*items), 100)["rows"] as List<*>).map { it as Map<*, *> }

    @Test fun overviewKeepsSpendableAndTotalSeparate() {
        val wallet = Fields(message { writeUInt64(1, 1000); writeUInt64(2, 900); writeUInt64(6, 50) })
        val channels = Fields(message {
            writeByteArray(3, message { writeUInt64(1, 600) }); writeByteArray(4, message { writeUInt64(1, 300) })
            writeByteArray(7, message { writeUInt64(1, 70) }); writeUInt64(1002, 20)
        })
        val open = Fields(message {
            writeByteArray(11, message {
                writeUInt64(1, 1); writeUInt64(6, 500); writeUInt64(18, 1); writeUInt64(8, 20)
                writeUInt64(20, 10); writeByteArray(29, message { writeUInt64(2, 50) })
            })
            writeByteArray(11, message { writeUInt64(6, 100) })
        })
        val o = WalletOverview.overview(info, wallet, channels, open)
        assertEquals("410", o["lightningAvailable"])
        assertEquals("1000", o["fundingTotal"])
        assertEquals("600", o["lightningLocal"])
        assertEquals("300", o["lightningRemote"])
        assertEquals("70", o["channelPending"])
        assertEquals("20", o["splicePending"])
        assertEquals(true, o["synced"])
    }

    @Test fun rejectsUnsafeAmounts() {
        val empty = Fields(byteArrayOf())
        assertThrows(IllegalArgumentException::class.java) {
            WalletOverview.overview(info, Fields(message { writeUInt64(1, Long.MAX_VALUE) }), empty, empty)
        }
        assertThrows(IllegalArgumentException::class.java) {
            rows("funding", message { writeString(1, id); writeInt64(2, Long.MIN_VALUE) })
        }
    }

    @Test fun paymentKeepsFeesAndFailureReasonButNeverSecrets() {
        val row = rows("payments", message {
            writeString(1, id); writeUInt64(7, 123); writeUInt64(10, 3); writeUInt64(11, 4)
            writeUInt64(13, 5_000_000_000); writeUInt64(16, 6); writeString(6, "private test preimage")
        }).single()
        assertEquals("failed", row["state"])
        assertEquals(6.0, row["failureReasonCode"])
        assertEquals(5.0, row["timestamp"])
        assertEquals("4", row["feeSats"])
        assertFalse(row.toString().contains("private"))
    }

    @Test fun invoicesDistinguishPendingExpiredCanceledAndPaid() {
        val items = (0L..4L).map { status -> message {
            writeByteArray(4, ByteArray(32) { status.toByte() }); writeUInt64(7, 60); writeUInt64(11, 40)
            writeUInt64(21, status); writeUInt64(5, 7); writeUInt64(19, 9); writeUInt64(8, 80)
        } }
        val r = rows("invoices", *items.toTypedArray())
        assertEquals(listOf("expired", "settled", "canceled", "pending", "unknown"), r.map { it["state"] })
        assertEquals("9", r[1]["sats"])
        assertEquals(80.0, r[1]["timestamp"])
        assertEquals("7", r[0]["sats"])
    }

    @Test fun fundingIncludesMempoolUsesSignedAmountsAndPaginates() {
        val txs = (0L..100L).map { t -> message {
            writeString(1, id); writeInt64(2, -100); writeInt64(3, t - 1); writeUInt64(6, t)
        } }
        val data = records(*txs.toTypedArray())
        val first = WalletOverview.page("funding", 0, data, 0)
        val last = WalletOverview.page("funding", 100, data, 0)
        assertEquals(true, first["more"])
        assertEquals("100", first["next"])
        assertEquals(false, last["more"])
        val r = rows("funding", txs[0], txs[1])
        assertEquals("pending", r.first()["state"])
        assertEquals("conflicted", r.last()["state"])
        assertEquals("sent", r.first()["direction"])
        assertEquals("100", r.first()["sats"])
    }

    @Test fun nodePaginationUsesTheFirstIndexForReversePages() {
        val req = Fields(WalletOverview.request("invoices", 200))
        assertEquals(200L, req.number(4))
        assertEquals(100L, req.number(5))
        assertEquals(1L, req.number(6))
        val payments = Fields(WalletOverview.request("payments", 120))
        assertEquals(120L, payments.number(2))
        assertEquals(1L, payments.number(1))
        assertEquals(1L, payments.number(4))
        val response = Fields(message { writeUInt64(2, 110); writeUInt64(3, 10) })
        assertEquals("10", WalletOverview.page("invoices", 200, response, 0)["next"])
        assertEquals("110", WalletOverview.page("payments", 200, response, 0)["next"])
        for (invalid in listOf("-1", "+1", "", "1.5", " 2", "9223372036854775808"))
            assertThrows(IllegalArgumentException::class.java) { WalletOverview.cursor(invalid) }
    }

    @Test fun cancellationRequiresAnExactInvoiceHash() {
        assertArrayEquals(ByteArray(32) { 0xab.toByte() }, Fields(WalletOverview.cancelRequest(id)).bytes(1))
        for (bad in listOf("", id + "0", id + "\n", "z".repeat(64)))
            assertThrows(IllegalArgumentException::class.java) { WalletOverview.cancelRequest(bad) }
    }
}
