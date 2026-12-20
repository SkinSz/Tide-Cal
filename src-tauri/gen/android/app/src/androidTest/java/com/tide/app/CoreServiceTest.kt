package com.tide.app

import android.app.Activity
import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import app.tauri.plugin.Invoke
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Service-level tests of CoreService through CoreClient and TidePlugin (TD-149 WP 3a).
 * WARNING: setUp wipes the debug app's no_backup folder (database, identity key). Run only on the emulator
 * (ANDROID_SERIAL=emulator-5554), and only while the Tide app itself is not running.
 */
class CoreServiceTest {
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val ctx: Context = inst.targetContext
    private val channels = LinkedBlockingQueue<ParcelFileDescriptor>()
    private var client: CoreClient? = null
    private var nextId = 1L

    private fun shell(cmd: String): String =
        ParcelFileDescriptor.AutoCloseInputStream(inst.uiAutomation.executeShellCommand(cmd)).bufferedReader().readText()

    /** Node starts since setUp: every start of the service in a new :core process logs one line. */
    private fun starts(): Int = Regex("core service created").findAll(shell("logcat -d -s TideCore:I")).count()

    private fun corePids(): List<Int> =
        (ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).runningAppProcesses
            .filter { it.processName == ctx.packageName + ":core" }.map { it.pid }

    private fun awaitNoCore(seconds: Long = 20) {
        val end = System.currentTimeMillis() + seconds * 1000
        while (corePids().isNotEmpty() && System.currentTimeMillis() < end) Thread.sleep(200)
        assertTrue("a :core process is still running (is the app open?)", corePids().isEmpty())
    }

    private fun wipe() = ctx.noBackupFilesDir.listFiles()?.filter { it.name != "bundle" }?.forEach { it.deleteRecursively() }

    @Before fun setUp() {
        awaitNoCore()
        wipe()
        File(ctx.cacheDir, CoreService.EXIT_FILE).delete()
        shell("logcat -c")
        client = CoreClient(ctx) { channels.add(it) }
    }

    @After fun tearDown() {
        client?.stop()
        channels.forEach { try { it.close() } catch (_: Exception) {} }
        awaitNoCore()
        wipe()
    }

    /** One NDJSON conversation over a channel descriptor. */
    private inner class Conv(pfd: ParcelFileDescriptor) {
        private val out = ParcelFileDescriptor.AutoCloseOutputStream(pfd)
        private val lines = LinkedBlockingQueue<String>()
        init {
            val r = ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader(Charsets.UTF_8)
            Thread { try { r.forEachLine { lines.add(it) } } catch (_: Exception) {} }.apply { isDaemon = true }.start()
        }
        fun send(op: String, args: String = "{}"): Long {
            val id = nextId++
            out.write("""{"id":$id,"op":"$op","args":$args}""".toByteArray()); out.write(10); out.flush()
            return id
        }
        private fun next(seconds: Long, what: String, pick: (JSONObject) -> Boolean): JSONObject {
            val end = System.currentTimeMillis() + seconds * 1000
            while (true) {
                val l = lines.poll(maxOf(1, end - System.currentTimeMillis()), TimeUnit.MILLISECONDS) ?: throw AssertionError("no $what")
                val j = JSONObject(l)
                if (pick(j)) return j
            }
        }
        fun answer(id: Long, seconds: Long = 60): JSONObject = next(seconds, "answer to $id") { it.optLong("id", -1) == id }
        fun notice(name: String, seconds: Long = 60): JSONObject = next(seconds, "notice $name") { it.optString("notice") == name }
        fun call(op: String, args: String = "{}"): JSONObject = answer(send(op, args)).also { assertTrue(it.toString().take(300), it.getBoolean("ok")) }
    }

    private fun nextChannel(seconds: Long = 60) = Conv(channels.poll(seconds, TimeUnit.SECONDS) ?: throw AssertionError("no channel was delivered"))

    @Test fun openChannelAnswersPingAndRefusesASecondChannelWhileBusy() {
        assertTrue(client!!.start())
        val c = nextChannel()
        c.call("ping")
        try { client!!.service!!.openChannel(); fail("second openChannel must be refused") }
        catch (e: IllegalStateException) { assertEquals("BUSY", e.message) }
        c.call("ping") // the first channel is unaffected
        assertEquals("one Node start", 1, starts())
    }

    @Test fun anEightMebibyteRequestPassesTheChannel() {
        assertTrue(client!!.start())
        val c = nextChannel()
        val pad = "x".repeat(8 * 1024 * 1024)
        val r = c.answer(c.send("ping", """{"pad":"$pad"}"""), seconds = 120)
        assertTrue(r.toString().take(300), r.getBoolean("ok"))
        c.call("ping") // the channel still works afterwards
    }

    @Test fun killMinusNineOfTheCoreRebindsCleanlyAndKeepsTheData() {
        assertTrue(client!!.start())
        val c1 = nextChannel()
        c1.call("create_event", """{"input":{"title":"survivor","description":"","startMs":1800000000000,"endMs":1800003600000,"allDay":false}}""")
        val pid1 = client!!.service!!.corePid()
        android.os.Process.killProcess(pid1)
        val c2 = nextChannel() // Android recreated :core, onServiceConnected asked for a new channel
        assertNotEquals(pid1, client!!.service!!.corePid())
        val list = c2.call("list_events", """{"from_ms":null,"to_ms":null}""").toString()
        assertTrue(list, list.contains("survivor"))
        assertEquals("two Node starts in total, never two at once", 2, starts())
    }

    @Test fun aNonFatalExitOfTheCoreWithCodeZeroRebindsCleanly() {
        assertTrue(client!!.start())
        val c1 = nextChannel()
        c1.call("ping")
        client!!.service!!.requestStop() // input EOF: the core ends itself, core_exit 0
        assertEquals(0, c1.notice("core_exit").getInt("code"))
        nextChannel().call("ping")
        assertEquals(2, starts())
    }

    @Test fun aNonFatalExitWithCodeFiveRebindsCleanlyAndLeavesTheClientBound() {
        File(ctx.noBackupFilesDir, "debug_exit").writeText("5") // debug builds only; removed when read
        assertTrue(client!!.start())
        assertEquals(5, nextChannel().notice("core_exit").getInt("code"))
        assertEquals("5", File(ctx.cacheDir, CoreService.EXIT_FILE).readText().trim())
        val c2 = nextChannel() // the second start has no debug file and runs normally
        c2.call("ping")
        assertEquals(2, starts())
    }

    private fun exitWith77(window: Long) {
        File(ctx.noBackupFilesDir, "fresh_start.intent").writeText("{\"broken") // the core refuses to start: exit 77
        assertTrue(client!!.start())
        assertEquals(77, nextChannel().notice("core_exit").getInt("code"))
        val end = System.currentTimeMillis() + window * 1000
        while (System.currentTimeMillis() < end) Thread.sleep(100)
        assertEquals("one start only", 1, starts())
        assertEquals("no :core left", 0, corePids().size)
        assertEquals("no second channel", 0, channels.size)
        assertFalse("no key file and no database after a refused start",
            File(ctx.noBackupFilesDir, "device_identity.key").exists() || File(ctx.noBackupFilesDir, "tide-domain.db").exists())
    }

    @Test fun aCoreExitWith77StartsExactlyOnceAndDoesNotLoop() = exitWith77(30)

    @Test fun tenRepeatedExitsWith77AllGiveOneStartAndTheNotice() {
        repeat(10) { i ->
            exitWith77(6)
            client!!.stop(); channels.clear(); awaitNoCore(); wipe(); File(ctx.cacheDir, CoreService.EXIT_FILE).delete(); shell("logcat -c")
            client = CoreClient(ctx) { channels.add(it) }
            nextId = 1
            android.util.Log.i("TideTest", "77 run ${i + 1} of 10 ok")
        }
    }

    @Test fun headlessSyncFailsLoudlyUntilWp3b() {
        assertTrue(client!!.start())
        nextChannel().call("ping")
        try { client!!.service!!.headlessSync(1); fail("must not succeed silently") } catch (_: UnsupportedOperationException) {}
    }

    // --- TidePlugin commands -------------------------------------------------------------------

    // An Activity needs a Looper thread to be constructed.
    private fun fakeActivity(): Activity {
        var a: Activity? = null
        inst.runOnMainSync {
            a = object : Activity() {
                override fun getApplicationContext(): Context = ctx
                override fun getNoBackupFilesDir(): File = ctx.noBackupFilesDir
            }
        }
        return a!!
    }

    private fun run(plugin: TidePlugin, command: String): String {
        val got = LinkedBlockingQueue<String>()
        val inv = Invoke(1, command, 11, 12, { cb, data -> got.add("$cb:$data") }, "{}", com.fasterxml.jackson.databind.ObjectMapper())
        plugin.javaClass.getMethod(command, Invoke::class.java).invoke(plugin, inv)
        return got.poll(10, TimeUnit.SECONDS) ?: throw AssertionError("$command did not answer")
    }

    @Test fun dataDirReturnsTheNoBackupFolder() {
        val r = run(TidePlugin(fakeActivity()), "dataDir")
        assertEquals("11:" + JSONObject.quote(ctx.noBackupFilesDir.path).replace("\\/", "/"), r)
    }

    @Test fun startCoreStartsOneCoreAndHandsAChannelToRustThenStopCoreEndsIt() {
        val plugin = TidePlugin(fakeActivity())
        val r = run(plugin, "startCore")
        assertTrue(r, r.startsWith("11:") && r.contains("\"ok\":true"))
        // The client's onServiceConnected opened the channel and gave it to CoreBridge.nativeAttach (Rust owns it now).
        val end = System.currentTimeMillis() + 30_000
        while (!shell("logcat -d -s TideCore:I").contains("channel opened") && System.currentTimeMillis() < end) Thread.sleep(200)
        assertTrue("no channel was opened", shell("logcat -d -s TideCore:I").contains("channel opened"))
        Thread.sleep(3000) // a descriptor that nobody owns would be closed by the finalizer: the core would stop
        assertFalse("the channel was closed again", shell("logcat -d -s TideCore:I").contains("shell channel closed"))
        // A second bind now finds the service busy: the one channel is held (by Rust's slot in this test).
        val probe = LinkedBlockingQueue<Any>()
        val conn = object : ServiceConnection {
            override fun onServiceConnected(n: ComponentName, b: IBinder) {
                try { ICore.Stub.asInterface(b).openChannel(); probe.add("opened a second channel") }
                catch (e: IllegalStateException) { probe.add(e.message ?: "") }
            }
            override fun onServiceDisconnected(n: ComponentName) {}
        }
        assertTrue(ctx.bindService(Intent(ctx, CoreService::class.java), conn, Context.BIND_AUTO_CREATE))
        try { assertEquals("BUSY", probe.poll(20, TimeUnit.SECONDS)) } finally { ctx.unbindService(conn) }
        assertEquals("one Node start", 1, starts())
        val stop = run(plugin, "stopCore")
        assertEquals("11:null", stop)
        awaitNoCore() // unbound: the service ends and does not come back
        Thread.sleep(8000)
        assertEquals("no restart after stopCore", 0, corePids().size)
        assertEquals(1, starts())
    }

    @Test fun nativeAttachTakesOwnershipOfTheDescriptor() {
        // Rust keeps one pending descriptor; a second one replaces and closes the first (core_backend.rs).
        val a = ParcelFileDescriptor.createSocketPair()
        val b = ParcelFileDescriptor.createSocketPair()
        CoreBridge.nativeAttach(a[0].detachFd())
        val peerOfA = ParcelFileDescriptor.AutoCloseInputStream(a[1])
        CoreBridge.nativeAttach(b[0].detachFd())
        val done = CountDownLatch(1)
        var n = 0
        Thread { n = peerOfA.read(); done.countDown() }.apply { isDaemon = true }.start()
        assertTrue("the replaced descriptor was not closed by Rust", done.await(10, TimeUnit.SECONDS))
        assertEquals("EOF on the peer of the closed descriptor", -1, n)
        b[1].close()
    }
}
