package io.github.azzamaldulaylan.packageawy.files

import io.github.azzamaldulaylan.packageawy.rpc.Params
import java.nio.file.Path
import java.util.Locale
import java.util.concurrent.CompletableFuture

/** Mirrors the planner's per-segment naming policies without filesystem IO in callbacks. */
class ExactWatch private constructor(
    val parent: String,
    private val sensitivity: String,
    private val sensitivities: List<String>?,
    files: List<String>,
    structural: List<String>,
) {
    private data class Identities(val files: Set<String>, val structural: Set<String>, val paths: Set<Path>, val revision: Long = 0)
    @Volatile private var identities = Identities(files.map(::key).toSet(), structural.map(::key).toSet(),
        (files + structural + parent).map { Path.of(it).normalize() }.toSet())

    val revision: Long get() = identities.revision
    @Volatile var onReplace: ((() -> Unit) -> CompletableFuture<Unit>)? = null

    val refreshPaths: Set<Path> get() = identities.paths

    /** The installed parent and case policy stay fixed. Readers see an atomic replacement. */
    fun replace(next: ExactWatch): CompletableFuture<Unit> {
        if (parent != next.parent || sensitivity != next.sensitivity || sensitivities != next.sensitivities) {
            Params.invalid("Exact watch parent and policy cannot change")
        }
        val replacement = next.identities
        val apply = { identities = replacement.copy(revision = identities.revision + 1) }
        return onReplace?.invoke(apply) ?: CompletableFuture.completedFuture(apply())
    }

    private fun key(raw: String): String {
        val path = Path.of(raw).toAbsolutePath().normalize()
        val root = path.root.toString().replace(Regex("^[a-zA-Z]:")) { it.value.uppercase(Locale.ROOT) }
        val parts = listOf(root) + path.map { it.toString() }
        return parts.mapIndexed { index, part ->
            val rule = sensitivities?.getOrNull(index) ?: sensitivities?.lastOrNull() ?: sensitivity
            if (rule == "insensitive") part.lowercase(Locale.ROOT) else part
        }.joinToString("\u0000")
    }

    fun isBase(raw: String): Boolean = key(raw) == key(parent)
    private fun isChild(raw: String): Boolean = Path.of(raw).parent?.let { isBase(it.toString()) } == true

    fun matches(event: FileWatchEvent): Boolean {
        val current = identities
        return event.paths.any {
            val identity = key(it)
            identity in current.files || (event.structural && identity in current.structural)
        }
    }

    companion object {
        fun parse(p: Params): ExactWatch {
            p.only("parent", "pattern", "recursive", "caseSensitivity", "caseSensitivityBySegment", "files", "structuralPaths")
            val parent = absolute(p.string("parent"))
            if (p.string("pattern") != "*" || p.raw("recursive")?.toString() != "false") Params.invalid("Exact watches must be shallow")
            val sensitivity = rule(p.string("caseSensitivity"))
            if (p.has("caseSensitivityBySegment") && p.raw("caseSensitivityBySegment") == null) Params.invalid("Invalid segment case policies")
            val sensitivities = p.raw("caseSensitivityBySegment")?.let {
                p.stringList("caseSensitivityBySegment").map(::rule).also { rules ->
                    if (rules.size != Path.of(parent).nameCount + 2) Params.invalid("Invalid segment case policies")
                }
            }
            val files = p.stringList("files").map(::absolute)
            val structural = p.stringList("structuralPaths").map(::absolute)
            val watch = ExactWatch(parent, sensitivity, sensitivities, files, structural)
            if (files.any { !watch.isChild(it) } || structural.any { !watch.isBase(it) && !watch.isChild(it) }) {
                Params.invalid("Exact identities must be the base or immediate children")
            }
            return watch
        }

        private fun rule(value: String): String {
            if (value !in setOf("sensitive", "insensitive")) Params.invalid("Invalid case policy")
            return value
        }

        private fun absolute(raw: String): String {
            val path = runCatching { Path.of(raw) }.getOrNull() ?: Params.invalid("Invalid watch path")
            if (!path.isAbsolute) Params.invalid("Watch path must be absolute")
            return path.normalize().toString()
        }
    }
}
