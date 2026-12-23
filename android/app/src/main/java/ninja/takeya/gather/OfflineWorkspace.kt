package ninja.takeya.gather

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.security.MessageDigest
import java.text.Normalizer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

/** The server snapshot and outbox are committed together, including any in-flight request. */
@Serializable
internal data class OfflineWorkspace(
    val base: Workspace? = null,
    val outbox: List<OfflineAction> = emptyList(),
    val capabilities: Set<String> = emptySet(),
    val syncNotice: String? = null,
) {
    fun projected(username: String): Workspace {
        var workspace = base ?: Workspace()
        val aliases = mutableMapOf<String, String>()
        for (action in outbox) {
            val remapped = action.remap(aliases)
            when (val next = remapped.rebase(workspace)) {
                is ActionPlan.Write -> workspace = workspace.applyOffline(remapped, next.data, username)
                is ActionPlan.Done -> aliases.putAll(next.resolvedIds)
            }
        }
        return workspace
    }
}

@Serializable
internal data class OfflineAction(
    val id: String,
    val type: String,
    val data: JsonObject,
    val createdAt: String,
    val move: MoveIntent? = null,
    val submitted: JsonObject? = null,
    val reorderBucket: ReorderBucket? = null,
)

@Serializable
internal data class MoveIntent(val before: String?, val after: String?)

@Serializable
internal data class ReorderBucket(val sectionId: String?, val checked: Boolean?)

internal class OfflineWorkspaceStore(context: Context) {
    private val directory = File(context.noBackupFilesDir, "workspaces")
    private val json = Json { ignoreUnknownKeys = true }

    private fun accountKey(accountId: String) = workspaceHash(BuildConfig.SERVER_URL.trimEnd('/') + "\n" + accountId)

    private fun file(accountId: String) = AtomicFile(File(directory, "${accountKey(accountId)}.json"))

    private fun coverDirectory(accountId: String, listId: String) =
        File(File(directory, accountKey(accountId)), workspaceHash(listId))

    fun readCover(accountId: String, listId: String, digest: String): ByteArray? =
        try {
            AtomicFile(File(coverDirectory(accountId, listId), workspaceHash(digest))).readFully()
        } catch (_: FileNotFoundException) {
            null
        }

    fun writeCover(accountId: String, listId: String, digest: String, bytes: ByteArray) {
        val folder = coverDirectory(accountId, listId)
        val name = workspaceHash(digest)
        writeAtomic(AtomicFile(File(folder, name)), bytes)
        folder.listFiles()?.filter { it.name != name && !it.name.endsWith(".new") }?.forEach { it.delete() }
    }

    fun read(accountId: String): OfflineWorkspace =
        try {
            json.decodeFromString<OfflineWorkspace>(file(accountId).readFully().toString(Charsets.UTF_8))
        } catch (_: FileNotFoundException) {
            OfflineWorkspace()
        }

    fun write(accountId: String, value: OfflineWorkspace) {
        writeAtomic(file(accountId), json.encodeToString(value).toByteArray(Charsets.UTF_8))
    }

    private fun writeAtomic(target: AtomicFile, bytes: ByteArray) {
        val stream = target.startWrite()
        try {
            stream.write(bytes)
            target.finishWrite(stream)
        } catch (failure: Exception) {
            target.failWrite(stream)
            throw failure
        }
    }
}

internal fun workspaceHash(value: String): String =
    workspaceHash(value.toByteArray(Charsets.UTF_8))

internal fun workspaceHash(value: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(value)
        .joinToString("") { "%02x".format(it) }

internal fun Workspace.withoutReceipt() = copy(
    createdItemId = null,
    createdListId = null,
    createdSubitemId = null,
    joinedListId = null,
    resolvedIds = emptyMap(),
    resolvedImages = emptyMap(),
    resolvedCoverId = null,
)

private val searchMarks = Regex("\\p{M}+")
private val searchSeparators = Regex("[^\\p{L}\\p{N}]+")

// Match the server's width and accent folding without changing stored or displayed text.
internal fun String.foldSearchText(): String =
    if (all { it.code < 128 }) this else Normalizer.normalize(this, Normalizer.Form.NFKD).replace(searchMarks, "")

internal fun localWorkspaceSearch(workspace: Workspace, scope: String, categoryId: String?, query: String): SearchResponse {
    val folded = query.trim().foldSearchText()
    if (folded.isEmpty()) return SearchResponse(provider = "local")
    val words = folded.split(searchSeparators).filter(String::isNotEmpty).ifEmpty { listOf(folded) }
    val categories = workspace.categories.associate { it.id to it.name }
    fun find(text: String?, field: String, itemId: String? = null, sectionId: String? = null): SearchMatch? {
        if (text.isNullOrBlank()) return null
        val content = text.foldSearchText()
        if (!words.all { content.contains(it, ignoreCase = true) }) return null
        val offset = if (text.length <= 180) 0 else
            (content.indexOf(words.first(), ignoreCase = true) - 40).coerceIn(0, text.length - 180)
        return SearchMatch(text.substring(offset, minOf(text.length, offset + 180)), field, itemId, sectionId)
    }
    val matches = visibleLists(workspace, scope, categoryId).asSequence().mapNotNull { list ->
        val match = find(list.title, "title") ?: find(list.description, "description")
            ?: find(categories[list.categoryId], "category")
            ?: list.sections.firstNotNullOfOrNull { find(it.title, "section", sectionId = it.id) }
            ?: list.items.firstNotNullOfOrNull { item ->
                find(item.text, "item", item.id, item.sectionId)
                    ?: find(item.note, "note", item.id, item.sectionId)
                    ?: find(item.quantity, "quantity", item.id, item.sectionId)
                    ?: (if (item.description.isNotEmpty()) find(item.descriptionText, "description", item.id, item.sectionId) else null)
                    ?: item.subitems.firstNotNullOfOrNull { find(it.text, "subitem", item.id, item.sectionId) }
            }
        match?.let { SearchResult(list.id, match = it) }
    }
    return SearchResponse(results = matches.take(60).toList(), provider = "local")
}
