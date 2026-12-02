package com.readest.native_bridge

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import java.io.File
import java.util.UUID

/**
 * 别的应用（微信、QQ、Telegram、邮件等）通过“用其他应用打开”或分享发来的文件。
 *
 * 这些应用用自己的 FileProvider 提供文件，授权是临时的，有的还不返回 DISPLAY_NAME，
 * 或者返回的名字没有扩展名。收到时立刻在后台拷进缓存，并补全一个 Readest 能识别的
 * 扩展名，之后交给前端的只是普通文件路径。系统共享存储的 URI 之后仍能读，保持原样。
 */
object IncomingFiles {
    private const val TAG = "IncomingFiles"
    private const val STAGING_DIR = "open-with"
    private const val STAGING_MAX_AGE_MS = 24L * 60 * 60 * 1000
    const val SNIFF_BYTES = 64 * 1024
    private const val MAX_NAME_LENGTH = 150

    private val SHARED_STORAGE_AUTHORITIES = setOf(
        "com.android.externalstorage.documents",
        "media",
        "com.android.providers.media.documents",
        "com.android.providers.downloads.documents",
    )

    /** 与前端 SUPPORTED_BOOK_EXTS 保持一致。 */
    val SUPPORTED_EXTS = setOf(
        "epub", "mobi", "azw", "azw3", "fb2", "zip", "cbz", "pdf", "txt", "md",
        "html", "htm", "mhtml", "mht", "rbooks", "docx", "doc", "rtf",
        "xlsx", "xls", "pptx", "ppt",
    )

    private val EXT_ALIASES = mapOf(
        "markdown" to "md",
        "mdown" to "md",
        "mkd" to "md",
        "mkdn" to "md",
        "xhtml" to "html",
    )

    private val MIME_EXTS = mapOf(
        "application/epub+zip" to "epub",
        "application/pdf" to "pdf",
        "text/markdown" to "md",
        "text/x-markdown" to "md",
        "text/plain" to "txt",
        "text/html" to "html",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" to "docx",
        "application/msword" to "doc",
        "application/rtf" to "rtf",
        "text/rtf" to "rtf",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" to "xlsx",
        "application/vnd.ms-excel" to "xls",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" to "pptx",
        "application/vnd.ms-powerpoint" to "ppt",
        "application/x-mobipocket-ebook" to "mobi",
        "application/vnd.amazon.ebook" to "azw",
        "application/vnd.amazon.mobi8-ebook" to "azw3",
        "application/x-fictionbook+xml" to "fb2",
        "application/x-fb2" to "fb2",
        "application/fb2" to "fb2",
        "application/vnd.comicbook+zip" to "cbz",
        "application/x-cbz" to "cbz",
    )

    /** 应用私有 provider 的 content:// 需要立刻拷贝；共享存储和 file:// 不需要。 */
    fun needsStaging(scheme: String?, authority: String?): Boolean =
        scheme == "content" && authority !in SHARED_STORAGE_AUTHORITIES

    /** 小写扩展名（已做别名归一），没有扩展名时为 null。 */
    fun extensionOf(name: String): String? {
        val dot = name.lastIndexOf('.')
        if (dot <= 0 || dot == name.length - 1) return null
        val ext = name.substring(dot + 1).lowercase()
        if (!ext.all { it.isLetterOrDigit() }) return null
        return EXT_ALIASES[ext] ?: ext
    }

    /** 按文件头判断格式。只认 Readest 能打开（或能转换）的格式。 */
    fun sniffExtension(head: ByteArray): String? {
        fun startsWith(vararg bytes: Int, offset: Int = 0): Boolean =
            head.size >= offset + bytes.size &&
                bytes.indices.all { head[offset + it] == bytes[it].toByte() }

        if (startsWith(0x25, 0x50, 0x44, 0x46)) return "pdf" // %PDF
        if (startsWith(0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1)) return oleExtension(head)
        if (startsWith(0x7B, 0x5C, 0x72, 0x74, 0x66)) return "rtf" // {\rtf
        if (startsWith(0x50, 0x4B, 0x03, 0x04)) {
            val text = String(head, Charsets.ISO_8859_1)
            return when {
                text.startsWith("mimetypeapplication/epub+zip", 30) -> "epub"
                text.contains("word/document.xml") || text.contains("word/_rels") -> "docx"
                text.contains("xl/workbook.xml") || text.contains("xl/worksheets/") ||
                    text.contains("xl/_rels") -> "xlsx"
                text.contains("ppt/presentation.xml") || text.contains("ppt/slides/") ||
                    text.contains("ppt/_rels") -> "pptx"
                else -> "zip"
            }
        }
        if (head.size >= 68 && String(head, 60, 8, Charsets.ISO_8859_1) == "BOOKMOBI") return "mobi"

        val text = decodeTextOrNull(head) ?: return null
        val trimmed = text.trimStart('\uFEFF', ' ', '\t', '\r', '\n')
        return when {
            trimmed.startsWith("<?xml") && trimmed.contains("<FictionBook") -> "fb2"
            trimmed.startsWith("<!DOCTYPE html", ignoreCase = true) ||
                trimmed.startsWith("<html", ignoreCase = true) -> "html"
            else -> "txt"
        }
    }

    /**
     * .doc、.xls、.ppt 都是 OLE 容器，区别只在目录里的流名：WordDocument、Workbook、
     * PowerPoint Document。流名以 UTF-16LE 存放；认不出时按 .doc 处理。
     */
    private fun oleExtension(head: ByteArray): String {
        val names = String(head, Charsets.UTF_16LE)
        return when {
            names.contains("PowerPoint Document") -> "ppt"
            names.contains("Workbook") -> "xls"
            else -> "doc"
        }
    }

    /**
     * 读出 OLE 文件头和第一个目录扇区。目录常常不在文件开头的 64 KB 里（大文件里它
     * 在流数据之后），所以按文件头记录的位置去读，再拼成 sniffExtension 能用的字节。
     */
    fun oleSniffBytes(file: File): ByteArray? = try {
        java.io.RandomAccessFile(file, "r").use { raf ->
            if (raf.length() < 512) return null
            val header = ByteArray(512)
            raf.readFully(header)
            val buffer = java.nio.ByteBuffer.wrap(header).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            val sectorShift = buffer.getShort(0x1E).toInt()
            if (sectorShift < 7 || sectorShift > 16) return null
            val sectorSize = 1L shl sectorShift
            val offset = ((buffer.getInt(0x30).toLong() and 0xFFFFFFFFL) + 1) * sectorSize
            if (offset <= 0 || offset >= raf.length()) return null
            // 目录是 128 字节一项；读开头的几个扇区，足够覆盖常见的几十个流
            val directory = ByteArray(minOf(sectorSize * 4, raf.length() - offset).toInt())
            raf.seek(offset)
            raf.readFully(directory)
            header + directory
        }
    } catch (e: Exception) {
        Log.w(TAG, "OLE directory read failed: ${e.message}")
        null
    }

    /** 文件头像文本（没有 NUL，且能按 UTF-8 解码）时返回文本。 */
    private fun decodeTextOrNull(head: ByteArray): String? {
        if (head.isEmpty() || head.any { it == 0.toByte() }) return null
        // 截断处可能切开一个多字节字符（UTF-8 最多 4 字节），末尾最多让掉 3 字节再试。
        for (drop in 0..minOf(3, head.size - 1)) {
            try {
                return Charsets.UTF_8.newDecoder()
                    .decode(java.nio.ByteBuffer.wrap(head, 0, head.size - drop))
                    .toString()
            } catch (e: java.nio.charset.CharacterCodingException) {
                // 继续少读一个字节重试
            }
        }
        return null
    }

    /** 去掉路径分隔符和控制字符，过长时保留扩展名截断。 */
    fun sanitizeFileName(name: String): String {
        val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001F]"), "_").trim().trim('.')
        if (cleaned.isEmpty()) return "document"
        if (cleaned.length <= MAX_NAME_LENGTH) return cleaned
        val dot = cleaned.lastIndexOf('.')
        val ext = if (dot > 0 && cleaned.length - dot <= 10) cleaned.substring(dot) else ""
        return cleaned.substring(0, MAX_NAME_LENGTH - ext.length) + ext
    }

    /**
     * 给拷贝出来的文件起名：优先 DISPLAY_NAME，其次 URI 最后一段。名字里的扩展名
     * Readest 认识就用它（别名会归一，比如 .markdown → .md）；否则按文件头、再按
     * MIME 类型补一个扩展名。都判断不出来就保留原名，让前端给出“无法打开”的提示。
     */
    fun resolveFileName(
        displayName: String?,
        lastPathSegment: String?,
        mimeType: String?,
        head: ByteArray,
    ): String {
        val raw = displayName?.takeIf { it.isNotBlank() }
            ?: lastPathSegment?.takeIf { it.isNotBlank() }
            ?: "document"
        val base = sanitizeFileName(raw)
        val ext = extensionOf(base)
        if (ext != null && ext in SUPPORTED_EXTS) {
            val dot = base.lastIndexOf('.')
            return base.substring(0, dot + 1) + ext
        }
        val mime = mimeType?.substringBefore(';')?.trim()?.lowercase()
        val guessed = sniffExtension(head)?.let { sniffed ->
            // 纯文本只能猜成 txt；MIME 说是 Markdown/HTML 时信 MIME。
            if (sniffed == "txt") MIME_EXTS[mime]?.takeIf { it in setOf("md", "html") } ?: sniffed
            else sniffed
        } ?: MIME_EXTS[mime]
        return if (guessed != null) sanitizeFileName("$base.$guessed") else base
    }

    /**
     * 把 content:// 拷进缓存目录，返回拷贝后的文件。在 IO 线程调用。
     * 每个文件放在独立的子目录里，同名文件互不覆盖。
     */
    fun stage(context: Context, uri: Uri, mimeType: String?): File {
        val root = File(context.cacheDir, STAGING_DIR)
        cleanupOldStaging(root)
        val dir = File(root, UUID.randomUUID().toString())
        if (!dir.mkdirs()) throw IllegalStateException("cannot create ${dir.absolutePath}")

        val resolver = context.contentResolver
        val tmp = File(dir, "incoming.tmp")
        val input = resolver.openInputStream(uri)
            ?: throw IllegalStateException("no input stream for $uri")
        input.use { src -> tmp.outputStream().use { dst -> src.copyTo(dst, 256 * 1024) } }

        var head = ByteArray(minOf(SNIFF_BYTES.toLong(), tmp.length()).toInt())
        tmp.inputStream().use { stream ->
            var read = 0
            while (read < head.size) {
                val n = stream.read(head, read, head.size - read)
                if (n < 0) break
                read += n
            }
        }
        // OLE 文件靠目录里的流名区分 doc / xls / ppt，目录不一定在开头
        if (sniffExtension(head) == "doc") {
            oleSniffBytes(tmp)?.let { head = it }
        }

        val name = resolveFileName(
            queryDisplayName(context, uri),
            uri.lastPathSegment,
            mimeType ?: resolver.getType(uri),
            head,
        )
        val target = File(dir, name)
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
        Log.d(TAG, "Staged $uri as ${target.absolutePath} (${target.length()} bytes)")
        return target
    }

    private fun queryDisplayName(context: Context, uri: Uri): String? = try {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { cursor ->
                val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (index >= 0 && cursor.moveToFirst()) cursor.getString(index) else null
            }
    } catch (e: Exception) {
        // 有的 provider 不支持 query，退回到 URI 里的文件名。
        Log.w(TAG, "DISPLAY_NAME query failed for $uri: ${e.message}")
        null
    }

    private fun cleanupOldStaging(root: File) {
        val cutoff = System.currentTimeMillis() - STAGING_MAX_AGE_MS
        root.listFiles()?.forEach { dir ->
            if (dir.isDirectory && dir.lastModified() < cutoff) dir.deleteRecursively()
        }
    }
}
