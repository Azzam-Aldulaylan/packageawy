package io.github.azzamaldulaylan.packageawy.ide

/** One-shot deadlines advance independently of the periodic observation tick. */
internal class ObservationTestClock {
    private data class Task(val due: Long, val action: () -> Unit)
    private val tasks = mutableListOf<Task>()
    var now = 0L
        private set
    val pending get() = tasks.size
    fun deadline(delay: Long, action: () -> Unit): AutoCloseable {
        val task = Task(now + delay, action)
        tasks.add(task)
        return AutoCloseable { tasks.remove(task) }
    }
    fun advanceTo(value: Long) {
        require(value >= now)
        while (true) {
            val next = tasks.filter { it.due <= value }.minByOrNull { it.due } ?: break
            tasks.remove(next)
            now = next.due
            next.action()
        }
        now = value
    }
}
