package com.readest.native_bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 微信等应用“用其他应用打开”时的文件名补全与格式识别。 */
class IncomingFilesTest {
    private fun bytes(vararg values: Int) = ByteArray(values.size) { values[it].toByte() }
    private fun ascii(text: String) = text.toByteArray(Charsets.ISO_8859_1)

    @Test fun stagesOnlyAppPrivateContentUris() {
        assertTrue(IncomingFiles.needsStaging("content", "com.tencent.mm.external.fileprovider"))
        assertTrue(IncomingFiles.needsStaging("content", "org.telegram.messenger.provider"))
        assertFalse(IncomingFiles.needsStaging("content", "com.android.externalstorage.documents"))
        assertFalse(IncomingFiles.needsStaging("content", "media"))
        assertFalse(IncomingFiles.needsStaging("file", null))
    }

    @Test fun normalizesExtensionAliases() {
        assertEquals("md", IncomingFiles.extensionOf("笔记.Markdown"))
        assertEquals("pdf", IncomingFiles.extensionOf("report.PDF"))
        assertNull(IncomingFiles.extensionOf("README"))
        assertNull(IncomingFiles.extensionOf(".hidden"))
    }

    @Test fun sniffsCommonDocumentSignatures() {
        assertEquals("pdf", IncomingFiles.sniffExtension(ascii("%PDF-1.7\n")))
        assertEquals("doc", IncomingFiles.sniffExtension(bytes(0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0)))
        assertEquals("rtf", IncomingFiles.sniffExtension(ascii("{\\rtf1\\ansi")))
        val epub = ascii("PK\u0003\u0004" + "\u0000".repeat(26) + "mimetypeapplication/epub+zip")
        assertEquals("epub", IncomingFiles.sniffExtension(epub))
        val docx = ascii("PK\u0003\u0004" + "\u0000".repeat(26) + "[Content_Types].xml...word/document.xml")
        assertEquals("docx", IncomingFiles.sniffExtension(docx))
        assertEquals("zip", IncomingFiles.sniffExtension(ascii("PK\u0003\u0004" + "\u0000".repeat(40))))
        assertEquals("txt", IncomingFiles.sniffExtension("# 标题\n正文".toByteArray()))
        assertNull(IncomingFiles.sniffExtension(bytes(0x89, 0x50, 0x4E, 0x47, 0, 0)))
    }

    @Test fun keepsAMultibyteCharacterCutAtTheSniffBoundary() {
        val text = "中文段落".toByteArray()
        assertEquals("txt", IncomingFiles.sniffExtension(text.copyOf(text.size - 1)))
    }

    @Test fun keepsASupportedDisplayName() {
        val name = IncomingFiles.resolveFileName("周报.docx", "1234", "application/octet-stream", ByteArray(0))
        assertEquals("周报.docx", name)
    }

    @Test fun rewritesMarkdownAliasesToMd() {
        assertEquals("notes.md", IncomingFiles.resolveFileName("notes.markdown", null, null, ByteArray(0)))
    }

    @Test fun addsAnExtensionFromTheFileHeader() {
        val name = IncomingFiles.resolveFileName("合同", null, "application/octet-stream", ascii("%PDF-1.4"))
        assertEquals("合同.pdf", name)
    }

    @Test fun trustsMarkdownMimeForPlainText() {
        val name = IncomingFiles.resolveFileName(null, "attachment_42", "text/markdown", "# Hi".toByteArray())
        assertEquals("attachment_42.md", name)
    }

    @Test fun fallsBackToMimeWhenTheHeaderIsUnknown() {
        val name = IncomingFiles.resolveFileName("x", null, "application/epub+zip; charset=binary", bytes(1, 2, 0))
        assertEquals("x.epub", name)
    }

    @Test fun appendsTheSniffedExtensionToAnUnknownOne() {
        val name = IncomingFiles.resolveFileName("文件.wxfile", null, null, ascii("%PDF-1.4"))
        assertEquals("文件.wxfile.pdf", name)
    }

    @Test fun sanitizesPathSeparatorsAndLongNames() {
        assertEquals("a_b.pdf", IncomingFiles.sanitizeFileName("a/b.pdf"))
        val long = "长".repeat(400) + ".epub"
        val sanitized = IncomingFiles.sanitizeFileName(long)
        assertTrue(sanitized.endsWith(".epub"))
        assertEquals(150, sanitized.length)
        assertEquals("document", IncomingFiles.sanitizeFileName("  ..  "))
    }
}
