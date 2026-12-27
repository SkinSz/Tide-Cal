package com.tide.app

import android.app.Service
import android.content.Intent
import android.os.*
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import android.util.Log
import java.io.*
import java.util.TimeZone
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Runs in the private ":core" process; the only owner of Node and the database (TD-149 section 3.4).
 * Node reads one pipe and writes two others (output, stderr). The one external channel (the shell) is a socket pair
 * handed out by openChannel(); this class pumps lines between it and the pipes and routes responses by id.
 */
class CoreService : Service() {
    companion object {
        const val TAG = "TideCore"
        /** Response ids from this value up belong to the service's internal client (WP 3b). */
        const val INTERNAL_ID_MIN = 1_000_000_000_000L
        /** Written by this process before a core_exit line is forwarded; the client reads it to decide on unbinding. */
        const val EXIT_FILE = "core_exit"
        const val STOP_GRACE_MS = 3000L
        /** Notices that arrive while no channel is open (before openChannel, between a restart and the next channel). */
        const val PENDING_MAX = 256
        const val STDERR_LOG_MAX_BYTES = 256 * 1024L
        private val started = AtomicBoolean(false) // Node can start once per process
    }

    private class Channel(val svc: ParcelFileDescriptor) {
        val out = FileOutputStream(svc.fileDescriptor)
        val input = FileInputStream(svc.fileDescriptor)
    }

    private val state = AtomicInteger(0)
    private val chan = AtomicReference<Channel?>(null)
    private val toCoreQ = LinkedBlockingQueue<ByteArray>() // lines for the core; its own thread writes them (a full pipe must not block the shell reader)
    private val pending = ArrayDeque<ByteArray>() // guarded by toShellLock
    private val toShellLock = Any()
    // The output stream must outlive the PFD's finalizer: an unreferenced ParcelFileDescriptor closes its descriptor
    // when collected, Node sees end of input and exits 0 (seen on the phone about 20 s after start, WP 0).
    private var err: ErrPump? = null
    private var inPfd: ParcelFileDescriptor? = null
    private var toCore: FileOutputStream? = null
    private val stderrTail = ArrayDeque<String>()
    private val stopping = AtomicBoolean(false)
    private val headless by lazy { HeadlessSync({ toCoreQ.add(it) }, NsdDiscovery(this), { Wifi.state(this) }) }
    /** Jobs inside headlessSync and the shell-EOF stop that waits for them; both under lifeLock. */
    private val lifeLock = Any()
    private var jobs = 0
    private var stopAfterJobs = false
    /** Set when the shell's end of the channel closed; the late-exit wait in routeFromCore ends on it. */
    @Volatile private var shellEof = false

    private val binder = object : ICore.Stub() {
        override fun openChannel(): ParcelFileDescriptor {
            synchronized(this@CoreService) {
                if (chan.get() != null) throw IllegalStateException("BUSY")
                synchronized(lifeLock) { stopAfterJobs = false } // a new shell took over: the deferred stop is void
                shellEof = false
                val pair = ParcelFileDescriptor.createSocketPair()
                val c = Channel(pair[0])
                synchronized(toShellLock) {
                    chan.set(c)
                    // Notices from before this channel, oldest first.
                    while (pending.isNotEmpty()) {
                        try { c.out.write(pending.removeFirst()); c.out.write(10) } catch (e: IOException) { break }
                    }
                }
                Log.i(TAG, "channel opened")
                Thread({ pumpFromShell(c) }, "core-shell-in").start()
                return pair[1]
            }
        }
        override fun state(): Int = state.get()
        override fun corePid(): Int = Process.myPid()
        override fun requestStop() = stopCore("requestStop")
        override fun headlessSync(budgetSeconds: Int) {
            synchronized(lifeLock) { jobs++ }
            try {
                debugHold()
                headless.run(budgetSeconds.coerceIn(1, 300))
            } finally {
                // The job only unbinds afterwards (the caller). The core ends here only for a shell EOF that had to wait.
                synchronized(lifeLock) { jobs--; if (jobs == 0 && stopAfterJobs && chan.get() == null) { stopAfterJobs = false; stopCore("shell EOF, last job done") } }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        if (!started.compareAndSet(false, true)) {
            // A previous service object of this process is shutting down; this process is about to end.
            // Ending it now lets Android start a clean one for the binding that asked.
            Log.w(TAG, "second service object in a process that already ran Node; ending the process")
            Process.killProcess(Process.myPid())
            return
        }
        state.set(1)
        File(cacheDir, EXIT_FILE).delete()
        val t0 = SystemClock.elapsedRealtime()
        val dataDir = noBackupFilesDir.apply { mkdirs() }
        val bundle = BundleExtractor.ensure(this)
        val pIn = NativeCore.pipe()!!; val pOut = NativeCore.pipe()!!; val pErr = NativeCore.pipe()!!
        val lib = applicationInfo.nativeLibraryDir
        val env = mapOf(
            "TIDE_DB_PATH" to File(dataDir, "tide-domain.db").path, "TIDE_DATA_DIR" to dataDir.path,
            "TIDE_SQLITE_BINDING" to "1", "TIDE_NETWORK_INITIAL" to "none", "TIDE_NOTIFY_ATTENTION" to "0",
            "TIDE_REMINDER_DELIVERY" to "host", "TIDE_PLATFORM" to "android",
            "TIDE_FD_IN" to pIn[0].toString(), "TIDE_FD_OUT" to pOut[1].toString(), "TIDE_FD_ERR" to pErr[1].toString(),
            "TIDE_SIDECAR_PATH" to File(bundle, "core/sidecar.mjs").path, "TIDE_SQLITE_LIB" to "$lib/libbetter_sqlite3.so",
            "TIDE_TZ" to TimeZone.getDefault().id, "HOME" to filesDir.path,
            "TIDE_EXIT_FILE" to File(cacheDir, EXIT_FILE).path,
        ) + debugEnv(dataDir)
        env.forEach { (k, v) -> Os.setenv(k, v, true) }
        inPfd = ParcelFileDescriptor.adoptFd(pIn[1])
        toCore = FileOutputStream(inPfd!!.fileDescriptor)
        Thread({
            while (true) {
                val l = toCoreQ.take()
                try { toCore?.write(l); toCore?.write(10) } catch (e: IOException) { Log.e(TAG, "write to core failed", e) }
            }
        }, "core-in").apply { isDaemon = true }.start()
        pumpThread(pOut[0], "out") { routeFromCore(it) }
        err = ErrPump(ParcelFileDescriptor.adoptFd(pErr[0])) { b ->
            val s = String(b, Charsets.UTF_8)
            Log.w(TAG, "core err: $s")
            appendStderrLog(s)
            synchronized(stderrTail) { stderrTail.addLast(s); if (stderrTail.size > 200) stderrTail.removeFirst() }
        }
        Thread({ err!!.run() }, "core-err").start()
        val loader = File(bundle, "android_loader.mjs").path
        Thread(null, {
            val rc = NativeCore.startNode("$lib/libnode.so", arrayOf("node", loader))
            Log.i(TAG, "node::Start returned $rc, ending :core process")
            endProcess()
        }, "node", 8L * 1024 * 1024).start()
        Log.i(TAG, "core service created in ${SystemClock.elapsedRealtime() - t0} ms, pid ${Process.myPid()}")
    }

    // Bound-only service (never startService): Android recreates a dead ":core" only while a binding exists.
    override fun onBind(i: Intent?): IBinder = binder

    override fun onDestroy() {
        Log.i(TAG, "service onDestroy: last client gone")
        stopCore("onDestroy")
        super.onDestroy()
    }

    /** Close Node's input (it closes the database and exits by itself), then end the process if it is still there. */
    private fun stopCore(why: String) {
        if (!stopping.compareAndSet(false, true)) return
        Log.i(TAG, "stopping the core ($why)")
        // The kill is scheduled first: nothing below may delay it.
        Handler(Looper.getMainLooper()).postDelayed({
            Log.w(TAG, "core process still alive after ${STOP_GRACE_MS} ms, killing it")
            endProcess()
        }, STOP_GRACE_MS)
        // The channel stays open so the shell still receives core_exit; the process end (or the kill above) closes it.
        // Close the owner: a FileOutputStream made from a FileDescriptor does not close it, so Node would never see EOF.
        try { inPfd?.close() } catch (_: Exception) {}
    }

    /** TD-153 (b): the core's last stderr lines are in the pipe before the kill; write them to the log first. */
    private fun endProcess() {
        try { err?.drain() } catch (e: Exception) { Log.w(TAG, "stderr drain failed: ${e.message}") }
        Process.killProcess(Process.myPid())
    }

    /**
     * Reads the core's stderr pipe line by line. One lock covers poll, read and handling, so drain() (called before the
     * process is ended) can take what is still in the pipe itself and nothing is left behind.
     */
    private class ErrPump(pfd: ParcelFileDescriptor, private val onLine: (ByteArray) -> Unit) {
        private val stream = ParcelFileDescriptor.AutoCloseInputStream(pfd) // keeps the descriptor referenced (see inPfd)
        private val fd = pfd.fileDescriptor
        private val acc = ByteArrayOutputStream()
        private val buf = ByteArray(64 * 1024)
        private val lock = Any()

        /** Handles at most one read; false at end of input. Caller holds the lock. */
        private fun readOnce(): Boolean {
            val n = stream.read(buf)
            if (n < 0) return false
            var from = 0
            for (i in 0 until n) if (buf[i] == 10.toByte()) {
                acc.write(buf, from, i - from); from = i + 1
                onLine(acc.toByteArray()); acc.reset()
            }
            acc.write(buf, from, n - from)
            return true
        }

        fun run() {
            try {
                while (true) {
                    synchronized(lock) {
                        val p = StructPollfd().apply { this.fd = this@ErrPump.fd; events = OsConstants.POLLIN.toShort() }
                        if (Os.poll(arrayOf(p), 100) > 0 && !readOnce()) return
                    }
                }
            } catch (e: Exception) { Log.w(TAG, "stderr reader ended: $e") }
        }

        fun drain() = synchronized(lock) {
            while (stream.available() > 0 && readOnce()) { /* the bytes are in the pipe already */ }
            if (acc.size() > 0) { onLine(acc.toByteArray()); acc.reset() }
        }
    }

    /** Debug builds only (tests): no_backup/debug_job_hold holds a number of ms that a job waits inside headlessSync. */
    private fun debugHold() {
        if (!BuildConfig.DEBUG) return
        val ms = try { File(noBackupFilesDir, "debug_job_hold").readText().trim().toLong() } catch (_: Exception) { return }
        Thread.sleep(ms)
    }

    private fun closeChannel() {
        val c = chan.getAndSet(null) ?: return
        // shutdown wakes a reader blocked in read(2); close alone would not.
        try { Os.shutdown(c.svc.fileDescriptor, OsConstants.SHUT_RDWR) } catch (_: Exception) {}
        try { c.svc.close() } catch (_: Exception) {}
    }

    /** Shell to core: whole lines go to toCoreQ; the core-in thread writes each line whole, so an internal client (WP 3b) can never split one, and this reader never blocks on a frozen core. */
    private fun pumpFromShell(c: Channel) {
        readLines(c.input) { line -> toCoreQ.add(line) }
        // EOF: the shell closed or stopped its channel (clean quit, or the supervisor ended a frozen core).
        // Close our end at once so the shell's reader sees EOF, then end the core.
        if (chan.get() === c) {
            Log.i(TAG, "shell channel closed")
            closeChannel()
            shellEof = true
            // A background job may be using this core: it ends the core when it is done (or the UI came back).
            // Decision (WP 3b review F3): when Rust closed the channel on purpose (frozen core, supervisor restart) the UI
            // waits for the job (up to its 60 s budget) before the core is replaced; killing the core under a job is worse.
            val deferred = synchronized(lifeLock) { if (jobs > 0) { stopAfterJobs = true; true } else false }
            if (deferred) Log.i(TAG, "shell EOF while a job runs: the core stays until the job is done") else stopCore("shell channel EOF")
        }
    }

    /** Core to shell. Responses start `{"id":N,`; notices start `{"notice":`. Bytes, not strings: lines can be 8 MiB. */
    private fun routeFromCore(line: ByteArray) {
        state.compareAndSet(1, 2)
        val head = String(line, 0, minOf(line.size, 64), Charsets.UTF_8)
        if (head.startsWith("{\"notice\":")) {
            if (head.startsWith("{\"notice\":\"reminders_updated\"")) {
                // TD-156: the core rewrote reminder_fires.json; the alarm follows it here, so no UI or channel is needed.
                // No lower bound: an overdue fire nobody delivered goes off at once, worded missed (DC-22 D1). If a marker write fails it can repeat (TD-164); fireDue's own re-arm only looks past now, so no tight loop.
                try { ReminderAlarm.rearmFromCore(this) } catch (e: Exception) { Log.e(TAG, "re-arm after fire list update failed: ${e.message}") }
                return
            }
            val exit = head.startsWith("{\"notice\":\"core_exit\"")
            val late = chan.get() == null
            toShell(line, notice = true)
            if (exit) {
                state.set(0)
                headless.abort("core_exit")
                Log.i(TAG, "core_exit forwarded; ending the :core process")
                // The loader has written the exit file and now waits; the line must reach the shell first, so with no
                // channel yet give openChannel a moment to flush it. Then end the process.
                val end = SystemClock.elapsedRealtime() + 3000
                while (!stopping.get() && SystemClock.elapsedRealtime() < end && (chan.get() == null || synchronized(toShellLock) { pending.isNotEmpty() })) Thread.sleep(20)
                // TD-153 (a): a notice that waited for the channel leaves with the Binder reply of openChannel, which is
                // still on its way when the flush is done. The shell closes its end once it has read the notice.
                if (late) { val until = SystemClock.elapsedRealtime() + 3000; while (!shellEof && SystemClock.elapsedRealtime() < until) Thread.sleep(20) }
                endProcess()
            }
            return
        }
        val m = Regex("^\\{\"id\":(\\d+|null),").find(head)
        val id = m?.groupValues?.get(1)
        when {
            id == null -> Log.w(TAG, "core line without id or notice dropped: ${head.take(40)}")
            id != "null" && id.toLong() >= INTERNAL_ID_MIN -> headless.deliver(line)
            else -> if (!toShell(line, notice = false) && id == "null") Log.w(TAG, "id:null answer with no channel: ${String(line, Charsets.UTF_8).take(200)}")
        }
    }

    /** True when written to the open channel. Without a channel notices are kept (at most PENDING_MAX, the oldest dropped). */
    private fun toShell(line: ByteArray, notice: Boolean): Boolean {
        synchronized(toShellLock) {
            val c = chan.get()
            if (c == null) {
                if (notice) {
                    if (pending.size >= PENDING_MAX) { pending.removeFirst(); Log.w(TAG, "notice buffer full, oldest dropped") }
                    pending.addLast(line)
                }
                return false
            }
            return try { c.out.write(line); c.out.write(10); true }
            catch (e: IOException) { Log.w(TAG, "write to shell failed: ${e.message}"); false }
        }
    }

    private fun pumpThread(fd: Int, name: String, onLine: (ByteArray) -> Unit) {
        // AutoCloseInputStream keeps the ParcelFileDescriptor referenced (see inPfd).
        val s = ParcelFileDescriptor.AutoCloseInputStream(ParcelFileDescriptor.adoptFd(fd))
        Thread({ readLines(s, onLine) }, "core-$name").start()
    }

    /** The core's stderr also goes to no_backup/logs/core-stderr.log (one archive of STDERR_LOG_MAX_BYTES). */
    private fun appendStderrLog(line: String) {
        try {
            val dir = File(noBackupFilesDir, "logs").apply { mkdirs() }
            val f = File(dir, "core-stderr.log")
            if (f.length() > STDERR_LOG_MAX_BYTES) f.renameTo(File(dir, "core-stderr.1.log"))
            f.appendText(line + "\n")
        } catch (_: Exception) {}
    }

    /**
     * Debug builds only (tests): no_backup/debug_exit holding a number makes the next core start end with that code
     * (the file is removed when read); debug_exit_always does the same for every start.
     */
    private fun debugEnv(dataDir: File): Map<String, String> {
        if (!BuildConfig.DEBUG) return emptyMap()
        val ops = mapOf("TIDE_DEBUG_OPS" to "1") // the core's test-only op debug_dial_count (WP 8)
        for (name in listOf("debug_exit", "debug_exit_always")) {
            val f = File(dataDir, name)
            val code = try { f.readText().trim().toInt() } catch (_: Exception) { continue }
            if (name == "debug_exit") f.delete()
            return ops + mapOf("TIDE_DEBUG_EXIT" to code.toString())
        }
        return ops
    }

    /** Calls onLine for each newline-terminated line (without the newline); returns at EOF or read error. */
    private fun readLines(s: InputStream, onLine: (ByteArray) -> Unit) {
        val buf = ByteArray(64 * 1024)
        val acc = ByteArrayOutputStream()
        try {
            while (true) {
                val n = s.read(buf)
                if (n < 0) break
                var from = 0
                for (i in 0 until n) if (buf[i] == 10.toByte()) {
                    acc.write(buf, from, i - from); from = i + 1
                    onLine(acc.toByteArray()); acc.reset()
                }
                acc.write(buf, from, n - from)
            }
        } catch (_: IOException) {}
    }
}
