package io.github.azzamaldulaylan.packageawy.files

import java.nio.file.Path

/** Decides whether a changed path belongs to a `files/watch` registration. */
class WatchMatcher(baseDir: String, glob: String, private val shallow: Boolean = false, private val exact: ExactWatch? = null) {
    val base: Path = Path.of(baseDir).toAbsolutePath().normalize()
    private val pattern = Glob(glob)

    fun matches(event: FileWatchEvent): Boolean {
        if (exact != null) {
            return exact.matches(event) || (event.structural && event.paths.any(exact::isBase))
        }
        return event.paths.any { matches(it, event.structural) }
    }

    fun matches(changedPath: String, structural: Boolean = false): Boolean {
        val path = runCatching { Path.of(changedPath).toAbsolutePath().normalize() }.getOrNull() ?: return false
        if (path == base) return structural
        if (!path.startsWith(base)) return false
        if (shallow && path.parent != base) return false
        return pattern.matches(FileFinder.relative(base, path))
    }
}
