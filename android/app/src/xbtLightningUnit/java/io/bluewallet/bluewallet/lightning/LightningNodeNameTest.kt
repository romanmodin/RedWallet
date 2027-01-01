package io.bluewallet.bluewallet.lightning

import java.io.File
import java.nio.charset.CharacterCodingException
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class LightningNodeNameTest {
    @get:Rule val directory = TemporaryFolder()

    @Test fun preservesUtf8AndEnforcesByteLimit() {
        val name = "🔴".repeat(8)
        assertEquals(name, LightningNodeName.validate(" $name "))
        assertThrows(IllegalArgumentException::class.java) { LightningNodeName.validate(name + "1") }
    }

    @Test fun rejectsControlCharactersMalformedTextAndConfigPunctuation() {
        for (value in listOf(" ", "x\nnolisten", "a\u0000b", "x\u202ey", "x\u2028y", "\uD800") +
            "\"'\\[]#;=".map { "x" + it }) {
            assertThrows(IllegalArgumentException::class.java) { LightningNodeName.validate(value) }
        }
    }

    @Test fun invalidUpdatePreservesSavedNameAndCorruptFileCanBeReplaced() {
        val file = File(directory.root, "test-alias")
        assertEquals("RedWallet", LightningNodeName.load(file))
        LightningNodeName.save(file, "First")
        assertThrows(IllegalArgumentException::class.java) { LightningNodeName.save(file, "[alias]") }
        assertEquals("First", LightningNodeName.load(file))
        file.writeBytes(byteArrayOf(0xff.toByte()))
        assertThrows(CharacterCodingException::class.java) { LightningNodeName.load(file) }
        LightningNodeName.save(file, " Second ")
        assertEquals("Second", LightningNodeName.load(file))
        assertEquals(1, directory.root.list()!!.size)
    }

    @Test fun distinguishesSavedNameFromRunningNode() {
        assertEquals(false, LightningNodeName.state("New", null)["restartRequired"])
        assertEquals(true, LightningNodeName.state("New", "Old")["restartRequired"])
        assertEquals(false, LightningNodeName.state("New", "New")["restartRequired"])
    }
}
