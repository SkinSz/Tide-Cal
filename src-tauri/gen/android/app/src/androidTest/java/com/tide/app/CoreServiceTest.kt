package com.tide.app

import android.app.Activity
import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Uri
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

    private var extraConn: ServiceConnection? = null

    @After fun tearDown() {
        extraConn?.let { try { ctx.unbindService(it) } catch (_: Exception) {} }
        client?.stop()
        channels.forEach { try { it.close() } catch (_: Exception) {} }
        awaitNoCore()
        wipe()
    }

    /** One NDJSON conversation over a channel descriptor. */
    private inner class Conv(private val pfd: ParcelFileDescriptor) {
        /** The shell goes away: shutdown wakes the blocked reader, close ends the descriptor. */
        fun hangUp() { try { android.system.Os.shutdown(pfd.fileDescriptor, android.system.OsConstants.SHUT_RDWR) } catch (_: Exception) {}; try { pfd.close() } catch (_: Exception) {} }
        private val out = ParcelFileDescriptor.AutoCloseOutputStream(pfd)
        private val lines = LinkedBlockingQueue<String>()
        /** Every id this channel ever received, recorded before any test call can discard a line. */
        val allIds = java.util.concurrent.CopyOnWriteArrayList<Long>()
        init {
            val r = ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader(Charsets.UTF_8)
            Thread { try { r.forEachLine { allIds.add(try { JSONObject(it).optLong("id", -1) } catch (_: Exception) { -1L }); lines.add(it) } } catch (_: Exception) {} }.apply { isDaemon = true }.start()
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
        /** Ids of every line that arrives within `ms` of silence. */
        fun drainIds(ms: Long): List<Long> {
            val out = ArrayList<Long>()
            while (true) { val l = lines.poll(ms, TimeUnit.MILLISECONDS) ?: return out; out.add(JSONObject(l).optLong("id", -1)) }
        }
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

    // --- headlessSync and the lifetime rules (WP 3b) ---------------------------------------------------

    /** A second binding like the worker's: returns the proxy once connected. */
    private fun bindLikeAJob(): Pair<ICore, ServiceConnection> {
        val got = LinkedBlockingQueue<ICore>()
        val conn = object : ServiceConnection {
            override fun onServiceConnected(n: ComponentName, b: IBinder) { got.add(ICore.Stub.asInterface(b)) }
            override fun onServiceDisconnected(n: ComponentName) {}
        }
        assertTrue(ctx.bindService(Intent(ctx, CoreService::class.java), conn, Context.BIND_AUTO_CREATE))
        extraConn = conn
        return Pair(got.poll(30, TimeUnit.SECONDS) ?: throw AssertionError("job binding not connected"), conn)
    }

    private fun log() = shell("logcat -d -s TideCore:I TideHeadless:I")

    @Test fun headlessSyncReturnsWithinBudgetAndTheCoreStaysAliveUnderAnOpenChannel() {
        assertTrue(client!!.start())
        val c = nextChannel(); c.call("ping")
        val pid = client!!.service!!.corePid()
        val t0 = System.currentTimeMillis()
        client!!.service!!.headlessSync(2) // no paired device: ping, list, done
        val took = System.currentTimeMillis() - t0
        assertTrue("took $took ms for a 2 s budget", took < 4000)
        assertTrue("the job ran: ${log()}", log().contains("headless sync: peers=0"))
        assertEquals("same core", pid, client!!.service!!.corePid())
        c.call("ping") // the open channel still works and got none of the job's lines
        assertEquals(1, starts())
    }

    @Test fun aJobThatFinishesOnlyUnbindsAndDoesNotEndTheCoreUnderTheUi() {
        assertTrue(client!!.start())
        val c = nextChannel(); c.call("ping")
        val pid = client!!.service!!.corePid()
        val (job, conn) = bindLikeAJob()
        job.headlessSync(2)
        ctx.unbindService(conn)
        Thread.sleep(CoreService.STOP_GRACE_MS + 2500) // longer than the service's kill grace
        assertEquals("core pid unchanged", pid, client!!.service!!.corePid())
        c.call("ping")
        assertFalse(log(), log().contains("stopping the core"))
        assertEquals(1, starts())
    }

    @Test fun shellEofDuringAJobDoesNotEndTheCoreUntilTheJobIsDone() {
        File(ctx.noBackupFilesDir, "debug_job_hold").writeText("9000") // debug builds only: the job lingers 9 s
        assertTrue(client!!.start())
        val c = nextChannel(); c.call("ping")
        val pid = client!!.service!!.corePid()
        val (job, conn) = bindLikeAJob()
        val done = java.util.concurrent.atomic.AtomicLong(0)
        Thread { job.headlessSync(10); done.set(System.currentTimeMillis()) }.start()
        Thread.sleep(800)
        c.hangUp() // the shell goes away while the job holds the core
        Thread.sleep(STOP_WAIT)
        assertEquals("job still running", 0L, done.get())
        assertTrue(log(), log().contains("shell EOF while a job runs"))
        assertFalse("core must not be stopped under the job: ${log()}", log().contains("stopping the core"))
        assertEquals("core alive", pid, job.corePid())
        val end = System.currentTimeMillis() + 15_000
        while (!log().contains("shell EOF, last job done") && System.currentTimeMillis() < end) Thread.sleep(200)
        assertTrue("the deferred stop did not run: ${log()}", log().contains("stopping the core (shell EOF, last job done)"))
        assertTrue("job finished before the stop", done.get() > 0)
        try { ctx.unbindService(conn) } catch (_: Exception) {}
    }

    private val STOP_WAIT = CoreService.STOP_GRACE_MS + 1500 // past the 3 s grace: a stop that started would have killed the core

    @Test fun theCoreEndsOnlyWhenNoChannelAndNoJobRemain() {
        // The UI binding leaves while a job is bound: the core lives; when the job unbinds too, onDestroy ends it.
        assertTrue(client!!.start())
        nextChannel().call("ping")
        val (_, conn) = bindLikeAJob()
        client!!.stop()
        Thread.sleep(STOP_WAIT)
        assertEquals("a job binding keeps the core", 1, corePids().size)
        ctx.unbindService(conn)
        awaitNoCore()
        assertTrue(log(), log().contains("service onDestroy: last client gone"))
    }

    @Test fun theWorkerBindsRunsHeadlessSyncAndUnbinds() {
        val worker = androidx.work.testing.TestWorkerBuilder<PeriodicSyncWorker>(ctx, java.util.concurrent.Executors.newSingleThreadExecutor()).build()
        assertEquals(androidx.work.ListenableWorker.Result.success(), worker.doWork())
        assertTrue(log(), log().contains("headless sync: peers=0"))
        awaitNoCore() // nobody is left bound: the service and the core end
    }

    // --- TD-153 ----------------------------------------------------------------------------------

    @Test fun a_exitNoticeThatWaitedForTheChannelReachesTheShellBeforeTheProcessEnds() {
        File(ctx.noBackupFilesDir, "debug_exit").writeText("77")
        val (job, conn) = bindLikeAJob() // starts the core; nobody opens a channel yet
        val end = System.currentTimeMillis() + 30_000
        while (!log().contains("core_exit forwarded") && System.currentTimeMillis() < end) Thread.sleep(50)
        assertTrue(log(), log().contains("core_exit forwarded"))
        val c = Conv(job.openChannel())
        Thread.sleep(600) // the shell is still reading; the process must not be ended under it
        assertEquals("the :core process ended before the shell took the notice", 1, corePids().size)
        assertEquals(77, c.notice("core_exit", 5).getInt("code"))
        c.hangUp()
        awaitNoCore(10)
        try { ctx.unbindService(conn) } catch (_: Exception) {}
    }

    @Test fun b_theLastStderrLinesOfTheCoreAreInTheLogWhenTheProcessEnds() {
        File(ctx.noBackupFilesDir, "debug_exit").writeText("5") // debug loader: two stderr lines, then core_exit
        assertTrue(client!!.start())
        assertEquals(5, nextChannel().notice("core_exit").getInt("code"))
        nextChannel() // the restarted core; the first one is gone
        val f = File(ctx.noBackupFilesDir, "logs/core-stderr.log")
        assertTrue("no stderr log", f.exists())
        assertTrue(f.readText(), f.readText().contains("debug-exit stderr last line"))
    }

    // --- TidePlugin commands -------------------------------------------------------------------

    // An Activity needs a Looper thread to be constructed.
    private val started = LinkedBlockingQueue<Intent>()
    private fun fakeActivity(): Activity {
        var a: Activity? = null
        inst.runOnMainSync {
            a = object : Activity() {
                override fun getApplicationContext(): Context = ctx
                override fun getNoBackupFilesDir(): File = ctx.noBackupFilesDir
                override fun startActivity(i: Intent) { started.add(i) } // an unattached Activity cannot start one
            }
        }
        return a!!
    }

    private fun run(plugin: TidePlugin, command: String, args: String = "{}"): String {
        val got = LinkedBlockingQueue<String>()
        val inv = Invoke(1, command, 11, 12, { cb, data -> got.add("$cb:$data") }, args, com.fasterxml.jackson.databind.ObjectMapper())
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

    // --- the other plugin commands (WP 3b) ---------------------------------------------------------

    private val pkg get() = ctx.packageName
    private fun grantNotifications() = inst.uiAutomation.grantRuntimePermission(pkg, "android.permission.POST_NOTIFICATIONS")
    private fun nm() = ctx.getSystemService(android.app.NotificationManager::class.java)
    private fun active(id: Int) = nm().activeNotifications.firstOrNull { it.id == id }
    private fun awaitActive(id: Int, seconds: Long): android.service.notification.StatusBarNotification? {
        val end = System.currentTimeMillis() + seconds * 1000
        while (System.currentTimeMillis() < end) { active(id)?.let { return it }; Thread.sleep(200) }
        return null
    }
    private fun clearAlarmState() {
        nm().cancelAll()
        ReminderAlarm.cancel(ctx)
        ReminderAlarm.firesFile(ctx).delete()
        File(ctx.noBackupFilesDir, ReminderAlarm.DELIVERED_DIR).deleteRecursively()
    }
    private fun writeFires(vararg fires: Triple<Long, String, String>) {
        val a = org.json.JSONArray()
        fires.forEach { (at, key, sum) -> a.put(JSONObject().put("at_ms", at).put("schedule_key", key).put("event_id", "e-$key")
            .put("ends_at_ms", at + 3_600_000).put("summary", sum).put("body", "body $sum").put("missed", false)) }
        ReminderAlarm.firesFile(ctx).writeText(JSONObject().put("fires", a).toString())
    }
    private fun idOf(key: String) = ReminderAlarm.hash(key).take(7).toInt(16)

    @Test fun wifiStateReportsOnlyTheWifiTransportAndItsIpv4() {
        val p = TidePlugin(fakeActivity())
        fun state(): JSONObject = JSONObject(run(p, "wifiState").substring(3))
        fun await(wifi: Boolean): JSONObject {
            val end = System.currentTimeMillis() + 40_000
            while (System.currentTimeMillis() < end) { val j = state(); if (j.getBoolean("connected") == wifi) return j; Thread.sleep(500) }
            throw AssertionError("wifi=$wifi not reached: ${state()}")
        }
        shell("svc wifi disable"); val off = await(false)
        assertTrue("no ipv4 without wifi: $off", off.isNull("ipv4")) // the emulator's mobile network stays up and must not count
        shell("svc wifi enable"); Thread.sleep(3000); shell("cmd wifi connect-network AndroidWifi open")
        val on = await(true)
        assertTrue("$on", Regex("""\d+\.\d+\.\d+\.\d+""").matches(on.getString("ipv4")))
    }

    @Test fun multicastLockIsHeldWhileOnAndReleasedWhenOff() {
        val p = TidePlugin(fakeActivity())
        run(p, "multicastLock", """{"on":true}""")
        val on = shell("dumpsys wifi")
        run(p, "multicastLock", """{"on":false}""")
        val off = shell("dumpsys wifi")
        assertTrue("lock tagged tide visible while on", on.contains("tide") && Regex("(?i)multicast").containsMatchIn(on))
        assertTrue("held() differs on/off", on != off)
    }

    @Test fun postNotificationPostsOnBothChannelsAndRefusesAnUnknownOne() {
        grantNotifications(); nm().cancelAll()
        val p = TidePlugin(fakeActivity())
        assertEquals("11:{\"posted\":true}", run(p, "postNotification", """{"channel":"reminders","title":"T1","body":"B1","id":4101}"""))
        assertEquals("11:{\"posted\":true}", run(p, "postNotification", """{"channel":"attention","title":"T2","body":"B2","id":4102}"""))
        assertEquals("11:{\"posted\":false}", run(p, "postNotification", """{"channel":"nope","title":"T3","body":"B3","id":4103}"""))
        assertEquals("reminders", active(4101)!!.notification.channelId)
        assertEquals("attention", active(4102)!!.notification.channelId)
        assertEquals("T1", active(4101)!!.notification.extras.getString(android.app.Notification.EXTRA_TITLE))
        assertNull(active(4103))
        nm().cancelAll()
    }

    @Test fun bothNotificationChannelsExistWithTheirImportance() {
        Notifications.ensureChannels(ctx)
        assertEquals(android.app.NotificationManager.IMPORTANCE_HIGH, nm().getNotificationChannel("reminders").importance)
        // WP 7 step 6. A channel created by an older build keeps its old importance (the system forbids changing it).
        val imp = nm().getNotificationChannel("attention").importance
        assertTrue("attention importance $imp", imp == android.app.NotificationManager.IMPORTANCE_LOW || imp == android.app.NotificationManager.IMPORTANCE_DEFAULT)
    }

    @Test fun anExactAlarmFiresWithNoCoreAndPostsOnTheRemindersChannel() {
        grantNotifications(); clearAlarmState()
        val at = System.currentTimeMillis() + 3000
        writeFires(Triple(at, "k-fire", "Dentist"))
        assertEquals(0, corePids().size) // no core exists
        assertEquals("11:null", run(TidePlugin(fakeActivity()), "armReminderAlarm", """{"atEpochMs":$at,"token":"t1"}"""))
        assertNull("not before its time", active(idOf("k-fire")))
        val n = awaitActive(idOf("k-fire"), 20) ?: throw AssertionError("alarm did not post")
        assertEquals("reminders", n.notification.channelId)
        assertEquals("Dentist", n.notification.extras.getString(android.app.Notification.EXTRA_TITLE))
        assertTrue("a delivered marker was written for the core", File(ctx.noBackupFilesDir, "delivered/" + ReminderAlarm.hash("k-fire") + ".json").exists())
        assertEquals("no core was started by the receiver", 0, corePids().size)
        clearAlarmState()
    }

    @Test fun anAlarmWithNoFireListFilePostsNothing() {
        grantNotifications(); clearAlarmState()
        val at = System.currentTimeMillis() + 2000
        run(TidePlugin(fakeActivity()), "armReminderAlarm", """{"atEpochMs":$at,"token":"t2"}""")
        Thread.sleep(6000)
        assertEquals(0, nm().activeNotifications.size)
        assertTrue(shell("logcat -d -s TideReminders:I"), shell("logcat -d -s TideReminders:I").contains("posted=0"))
    }

    /** WP 4: the core runs with the host env (TIDE_REMINDER_DELIVERY=host, TIDE_PLATFORM=android) and takes network_state. */
    @Test fun theCoreTakesNetworkStateAndNeverDeliversReminders() {
        assertTrue(client!!.start())
        val c = nextChannel()
        c.call("ping")
        val r = c.call("network_state", """{"wifi":true,"ipv4":"10.0.2.15"}""")
        assertTrue(r.toString(), r.getJSONObject("result").length() == 0)
        val bad = c.answer(c.send("network_state", """{"wifi":"yes"}"""))
        assertFalse(bad.toString(), bad.getBoolean("ok"))
        val errLog = File(ctx.noBackupFilesDir, "logs/core-stderr.log")
        fun err() = if (errLog.exists()) errLog.readText() else ""
        val t0 = System.currentTimeMillis()
        while (!err().contains("network_state wifi=true ipv4=10.0.2.15") && System.currentTimeMillis() - t0 < 10_000) Thread.sleep(200)
        assertTrue(err(), err().contains("network_state wifi=true ipv4=10.0.2.15"))
        // a reminder due in a few seconds: nothing is delivered by the core (the alarm is the only deliverer)
        val start = System.currentTimeMillis() + 5 * 60_000 + 4_000
        val e = c.call("create_event", """{"input":{"title":"HostMode","description":"","startMs":$start,"endMs":${start + 600_000},"allDay":false}}""")
        c.call("set_reminder", """{"event_id":"${e.getJSONObject("result").getString("id")}","minutes_before":5,"enabled":true}""")
        Thread.sleep(40_000) // longer than one 30 s check
        assertFalse(err(), err().contains("reminder dispatch"))
        assertEquals("one Node start", 1, starts())
    }

    /** WP 4 end to end: a reminder set in the running core makes the fire list the alarm receiver arms from; delivered markers are imported. */
    @Test fun aReminderMakesTheFireListTheAlarmArmsFromAndAMarkerIsImported() {
        clearAlarmState()
        assertTrue(client!!.start())
        val c = nextChannel()
        c.call("ping")
        val start = System.currentTimeMillis() + 10 * 60_000
        val e = c.call("create_event", """{"input":{"title":"Dentist","description":"","startMs":$start,"endMs":${start + 1_800_000},"allDay":false}}""")
        val id = e.getJSONObject("result").getString("id")
        c.call("set_reminder", """{"event_id":"$id","minutes_before":8,"enabled":true}""")
        val f = ReminderAlarm.firesFile(ctx)
        val t0 = System.currentTimeMillis()
        while (!f.exists() && System.currentTimeMillis() - t0 < 20_000) Thread.sleep(100)
        val text = f.readText()
        android.util.Log.i("TideWp4", "reminder_fires.json = $text")
        val fires = ReminderAlarm.readFires(ctx)
        assertEquals(text, 1, fires.size)
        assertEquals(start - 8 * 60_000, fires[0].atMs); assertEquals(id, fires[0].eventId); assertTrue(fires[0].body, fires[0].body.isNotEmpty())
        // TD-156: nobody calls rearm here; the service re-arms when the core announces the new fire list.
        val armed = "alarm armed at ${fires[0].atMs} token=core-updated"
        val t1 = System.currentTimeMillis()
        while (!shell("logcat -d -s TideReminders:I").contains(armed) && System.currentTimeMillis() - t1 < 10_000) Thread.sleep(100)
        assertTrue(shell("logcat -d -s TideReminders:I"), shell("logcat -d -s TideReminders:I").contains(armed))
        // the receiver's marker (with posted:false, as it writes it when notifications are off) is imported and the key leaves the list
        val key = fires[0].key
        val dir = File(ctx.noBackupFilesDir, ReminderAlarm.DELIVERED_DIR).apply { mkdirs() }
        File(dir, ReminderAlarm.hash(key) + ".json").writeText(JSONObject().put("schedule_key", key).put("event_id", id)
            .put("ends_at_ms", start + 1_800_000).put("delivered_at_ms", System.currentTimeMillis()).put("posted", false).toString())
        val up = c.call("reminders_upcoming", """{"now_ms":${System.currentTimeMillis()},"limit":64}""").getJSONObject("result")
        assertEquals(up.toString(), 0, up.getJSONArray("fires").length())
        assertEquals("marker file deleted after the import", 0, dir.listFiles()!!.size)
        assertTrue(ReminderAlarm.readFires(ctx).isEmpty())
        ReminderAlarm.cancel(ctx); clearAlarmState()
        assertEquals("one Node start", 1, starts())
    }

    @Test fun cancelReminderAlarmStopsTheAlarm() {
        grantNotifications(); clearAlarmState()
        val at = System.currentTimeMillis() + 3000
        writeFires(Triple(at, "k-cancel", "Never"))
        val p = TidePlugin(fakeActivity())
        run(p, "armReminderAlarm", """{"atEpochMs":$at,"token":"t3"}""")
        assertEquals("11:null", run(p, "cancelReminderAlarm"))
        Thread.sleep(7000)
        assertNull(active(idOf("k-cancel")))
        clearAlarmState()
    }

    @Test fun theRearmReceiverArmsFromTheFileAloneAfterAnyOfItsBroadcasts() {
        grantNotifications(); clearAlarmState()
        writeFires(Triple(System.currentTimeMillis() + 3000, "k-rearm", "After boot"))
        ctx.sendBroadcast(Intent(ctx, RearmReceiver::class.java).setAction("test.rearm")) // what boot, update, time and zone changes do
        assertNotNull("rearmed alarm did not fire", awaitActive(idOf("k-rearm"), 20))
        clearAlarmState()
    }

    @Test fun theManifestRegistersTheRearmReceiverForBootUpdateTimeAndZoneChanges() {
        for (a in listOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIMEZONE_CHANGED, Intent.ACTION_TIME_CHANGED)) {
            val r = ctx.packageManager.queryBroadcastReceivers(Intent(a).setPackage(pkg), 0)
            assertTrue("$a", r.any { it.activityInfo.name == "com.tide.app.RearmReceiver" })
        }
    }

    @Test fun theManifestAcceptsCalendarFilesFromViewAndShare() {
        fun targets(i: Intent) = ctx.packageManager.queryIntentActivities(i, 0).map { it.activityInfo.name }
        assertTrue(targets(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("content://x/e.ics"), "text/calendar")).contains("com.tide.app.MainActivity"))
        assertTrue(targets(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("content://provider.example/some/e.ics"), "application/octet-stream")).contains("com.tide.app.MainActivity"))
        assertTrue(targets(Intent(Intent.ACTION_SEND).setType("text/calendar")).contains("com.tide.app.MainActivity"))
        assertFalse(targets(Intent(Intent.ACTION_SEND).setType("image/png")).contains("com.tide.app.MainActivity"))
    }

    @Test fun theManifestDeclaresThePermissionsOfWp3b() {
        val info = ctx.packageManager.getPackageInfo(pkg, android.content.pm.PackageManager.GET_PERMISSIONS)
        val req = info.requestedPermissions!!.toList()
        for (p in listOf("INTERNET", "CHANGE_WIFI_MULTICAST_STATE", "ACCESS_NETWORK_STATE", "POST_NOTIFICATIONS", "USE_EXACT_ALARM", "RECEIVE_BOOT_COMPLETED"))
            assertTrue(p, req.contains("android.permission.$p"))
        assertFalse("CAMERA waits for WP 13", req.contains("android.permission.CAMERA"))
        // SCHEDULE_EXACT_ALARM has maxSdkVersion 32: the emulator runs a newer Android, so it must not be requested here.
        assertFalse(req.contains("android.permission.SCHEDULE_EXACT_ALARM"))
        val dump = shell("dumpsys package $pkg")
        assertTrue("USE_EXACT_ALARM granted", Regex("android.permission.USE_EXACT_ALARM: granted=true").containsMatchIn(dump))
    }

    @Test fun multicastLockIsHeldWhileTheActivityIsResumedAndDroppedWhenItPauses() {
        val p = TidePlugin(fakeActivity())
        p.paused()
        assertFalse(p.multicastHeld())
        p.resumed()
        assertTrue(p.multicastHeld())
        assertTrue(shell("dumpsys wifi").contains("Multicaster{tide uid="))
        p.paused()
        assertFalse(p.multicastHeld())
        assertFalse(shell("dumpsys wifi").contains("Multicaster{tide uid="))
    }

    @Test fun aPauseBeforeThePluginLoadsDoesNotLeaveTheLockHeld() {
        val p = TidePlugin(fakeActivity())
        try {
            TidePlugin.foreground = false // Home pressed during a cold start, before load()
            p.lockFollowsForeground()
            assertFalse(p.multicastHeld())
            TidePlugin.foreground = true
            p.lockFollowsForeground()
            assertTrue(p.multicastHeld())
        } finally { TidePlugin.foreground = false; p.paused() }
    }

    @Test fun schedulePeriodicSyncEnqueuesUniqueWorkWithTheFifteenMinuteFloorAndCancelRemovesIt() {
        val p = TidePlugin(fakeActivity())
        val wm = androidx.work.WorkManager.getInstance(ctx)
        wm.cancelUniqueWork(PeriodicSyncWorker.NAME).result.get()
        assertEquals("11:null", run(p, "schedulePeriodicSync", """{"minutes":5}"""))
        val w = wm.getWorkInfosForUniqueWork(PeriodicSyncWorker.NAME).get().single()
        assertEquals(15L * 60_000, w.periodicityInfo!!.repeatIntervalMillis)
        assertEquals(androidx.work.NetworkType.UNMETERED, w.constraints.requiredNetworkType)
        assertFalse(w.state.isFinished)
        run(p, "schedulePeriodicSync", """{"minutes":60}""")
        assertEquals("one unique job", 1, wm.getWorkInfosForUniqueWork(PeriodicSyncWorker.NAME).get().filter { !it.state.isFinished }.size)
        assertEquals("11:null", run(p, "cancelPeriodicSync"))
        assertTrue(wm.getWorkInfosForUniqueWork(PeriodicSyncWorker.NAME).get().all { it.state == androidx.work.WorkInfo.State.CANCELLED })
    }

    /** A real content:// address (MediaStore Downloads entry of this app), the kind the system file picker hands out. */
    private fun contentUri(bytes: ByteArray): Uri {
        val v = android.content.ContentValues().apply {
            put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, "tide-test-${System.nanoTime()}.ics")
            put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "application/octet-stream")
            put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, "Download/TideTest")
        }
        val u = ctx.contentResolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, v)!!
        ctx.contentResolver.openOutputStream(u, "wt")!!.use { it.write(bytes) }
        return u
    }

    @Test fun readUriReturnsUtf8TextAndEnforcesTheEightMebibyteBound() {
        val p = TidePlugin(fakeActivity())
        val text = "BEGIN:VCALENDAR\nSUMMARY:Gr\u00fc\u00dfe \u65e5\u672c\nEND:VCALENDAR\n"
        val r = run(p, "readUri", """{"uri":"${contentUri(text.toByteArray())}"}""")
        assertEquals("11:" + JSONObject.quote(text).replace("\\/", "/"), r)
        val limit = 8 * 1024 * 1024
        val atLimit = run(p, "readUri", """{"uri":"${contentUri(ByteArray(limit) { 'a'.code.toByte() })}"}""")
        assertTrue("exactly 8 MiB passes", atLimit.startsWith("11:") && atLimit.length > limit)
        val over = run(p, "readUri", """{"uri":"${contentUri(ByteArray(limit + 1) { 'a'.code.toByte() })}"}""")
        assertTrue(over.take(200), over.startsWith("12:") && over.contains("8 MiB"))
        val bad = run(p, "readUri", """{"uri":"${contentUri(byteArrayOf(0x41, 0xC3.toByte(), 0x28))}"}""")
        assertTrue(bad.take(200), bad.startsWith("12:") && bad.contains("UTF-8"))
    }

    @Test fun writeUriWritesUtf8AndReturnsTheByteCount() {
        val u = contentUri("old content that is longer than the new one".toByteArray())
        val text = "Gr\u00fc\u00dfe"
        val r = run(TidePlugin(fakeActivity()), "writeUri", """{"uri":"$u","text":"$text"}""")
        assertEquals("11:${text.toByteArray().size}", r)
        assertEquals(text, ctx.contentResolver.openInputStream(u)!!.use { String(it.readBytes()) }) // truncated, not appended
    }

    @Test fun readUriAndWriteUriRefuseFileAddressesAndTheAppsOwnFileProvider() {
        val p = TidePlugin(fakeActivity())
        val key = File(ctx.noBackupFilesDir, "device_identity.key").apply { writeText("secret-key-bytes") }
        val own = File(ctx.cacheDir, "share").apply { mkdirs() }.let { File(it, "x.ics").apply { writeText("mine") } }
        val ownUri = androidx.core.content.FileProvider.getUriForFile(ctx, "$pkg.fileprovider", own)
        for (bad in listOf(Uri.fromFile(key).toString(), "file:///data/local/tmp/x.ics", ownUri.toString(),
            ownUri.toString().replace("content://", "content://0@"), ownUri.toString().replace("content://", "content://u@x@"), "http://example.com/x.ics", "no scheme")) {
            val r = run(p, "readUri", """{"uri":"$bad"}""")
            assertTrue("read $bad: $r", r.startsWith("12:"))
            val w = run(p, "writeUri", """{"uri":"$bad","text":"overwritten"}""")
            assertTrue("write $bad: $w", w.startsWith("12:"))
        }
        assertEquals("the key file is untouched", "secret-key-bytes", key.readText())
        assertEquals("mine", own.readText())
        val msg = run(p, "readUri", """{"uri":"${Uri.fromFile(key)}"}""")
        assertFalse("plain words for the user: $msg", Regex("(?i)sidecar|contract|DC-").containsMatchIn(msg))
        key.delete()
    }

    @Test fun theManifestTakesViewOnlyFromContentAddressesAndNotFromBrowsers() {
        fun targets(i: Intent) = ctx.packageManager.queryIntentActivities(i, 0).map { it.activityInfo.name }
        assertFalse("file scheme", targets(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("file:///sdcard/x.ics"), "text/calendar")).contains("com.tide.app.MainActivity"))
        assertFalse("file scheme by name", targets(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("file:///sdcard/x.ics"), "application/octet-stream")).contains("com.tide.app.MainActivity"))
        assertFalse("BROWSABLE", targets(Intent(Intent.ACTION_VIEW).addCategory(Intent.CATEGORY_BROWSABLE).setDataAndType(Uri.parse("content://x/e.ics"), "text/calendar")).contains("com.tide.app.MainActivity"))
    }

    @Test fun shareInForwardsOnlyContentAddresses() {
        assertNotNull(TidePlugin.shareOf(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("content://x/a.ics"), "text/calendar")))
        assertNull(TidePlugin.shareOf(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("file:///data/user/0/x/no_backup/device_identity.key"), "text/calendar")))
        assertNull(TidePlugin.shareOf(Intent(Intent.ACTION_SEND).setType("text/calendar").putExtra(Intent.EXTRA_STREAM, Uri.parse("file:///x/y.ics"))))
    }

    @Test fun aFailedMarkerWriteDoesNotStopTheNextAlarm() {
        grantNotifications(); clearAlarmState()
        // A plain file where the marker folder should be: every marker write fails.
        File(ctx.noBackupFilesDir, ReminderAlarm.DELIVERED_DIR).writeText("not a folder")
        val now = System.currentTimeMillis()
        writeFires(Triple(now + 3000, "k-m1", "First"), Triple(now + 8000, "k-m2", "Second"))
        ctx.sendBroadcast(Intent(ctx, RearmReceiver::class.java).setAction("test.rearm"))
        assertNotNull("first", awaitActive(idOf("k-m1"), 20))
        assertNotNull("the second alarm was armed although the first marker failed", awaitActive(idOf("k-m2"), 20))
        File(ctx.noBackupFilesDir, ReminderAlarm.DELIVERED_DIR).delete()
        clearAlarmState()
    }

    @Test fun anInternalIdNeverReachesTheUiChannelWhileAJobRuns() {
        File(ctx.noBackupFilesDir, "debug_job_hold").writeText("1500")
        assertTrue(client!!.start())
        val c = nextChannel(); c.call("ping")
        val (job, _) = bindLikeAJob()
        job.headlessSync(5)
        Thread.sleep(1000) // late lines would arrive now
        val seen = c.allIds.toList()
        assertTrue("the job really ran and was answered: ${log()}", log().contains("headless sync: peers=0 ok=0 timedOut=false aborted=null"))
        assertTrue("UI channel got internal ids $seen", seen.none { it >= CoreService.INTERNAL_ID_MIN })
    }

    @Test fun shareFileOffersATextCalendarFileThroughTheChooserAndStaysInsideTheShareFolder() {
        val p = TidePlugin(fakeActivity())
        started.clear()
        assertEquals("11:null", run(p, "shareFile", """{"name":"../../evil/Termin.ics","text":"BEGIN:VCALENDAR","mime":"text/calendar"}"""))
        val chooser = started.poll(5, TimeUnit.SECONDS)!!
        assertEquals(Intent.ACTION_CHOOSER, chooser.action)
        @Suppress("DEPRECATION") val send = chooser.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)!!
        assertEquals(Intent.ACTION_SEND, send.action); assertEquals("text/calendar", send.type)
        assertTrue(send.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        @Suppress("DEPRECATION") val uri = send.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)!!
        assertEquals("BEGIN:VCALENDAR", ctx.contentResolver.openInputStream(uri)!!.use { String(it.readBytes()) })
        assertTrue(File(ctx.cacheDir, "share/Termin.ics").exists())
        assertFalse(File(ctx.cacheDir, "evil").exists())
        val bad = run(p, "shareFile", """{"name":"a.ics","text":"x","mime":"text/plain"}""")
        assertTrue(bad, bad.startsWith("12:"))
    }

    @Test fun openBatterySettingsStartsOnlyTheSettingsListIntent() {
        started.clear()
        assertEquals("11:null", run(TidePlugin(fakeActivity()), "openBatterySettings"))
        assertEquals(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS, started.poll(5, TimeUnit.SECONDS)!!.action)
        assertNull(started.poll())
    }

    @Test fun shareInEventPayloadForViewAndSendIntents() {
        val v = TidePlugin.shareOf(Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("content://x/a.ics"), "text/calendar"))!!
        assertEquals("content://x/a.ics", v.getString("uri")); assertEquals("text/calendar", v.getString("mime"))
        val s = TidePlugin.shareOf(Intent(Intent.ACTION_SEND).setType("text/calendar").putExtra(Intent.EXTRA_STREAM, Uri.parse("content://y/b.ics")))!!
        assertEquals("content://y/b.ics", s.getString("uri"))
        assertNull(TidePlugin.shareOf(Intent(Intent.ACTION_MAIN)))
    }

    @Test fun aRefusedNotificationIsMarkedUnpostedAndTheNextAlarmIsStillArmed() {
        grantNotifications(); clearAlarmState()
        val old = ReminderAlarm.poster
        ReminderAlarm.poster = { _, _, _, _, _ -> false } // as when the user has not allowed notifications
        try {
            val now = System.currentTimeMillis()
            writeFires(Triple(now + 3000, "k-n1", "One"), Triple(now + 7000, "k-n2", "Two"))
            ctx.sendBroadcast(Intent(ctx, RearmReceiver::class.java).setAction("test.rearm"))
            fun marker(k: String) = File(ctx.noBackupFilesDir, "delivered/" + ReminderAlarm.hash(k) + ".json")
            val end = System.currentTimeMillis() + 25_000
            while (!(marker("k-n1").exists() && marker("k-n2").exists()) && System.currentTimeMillis() < end) Thread.sleep(200)
            assertTrue("both markers (the second alarm was armed)", marker("k-n1").exists() && marker("k-n2").exists())
            assertFalse(JSONObject(marker("k-n1").readText()).getBoolean("posted"))
            assertNull("nothing was posted", active(idOf("k-n1")))
            // Marked keys are not armed again: no loop.
            assertTrue(ReminderAlarm.readFires(ctx).isEmpty())
        } finally { ReminderAlarm.poster = old; clearAlarmState() }
    }

    @Test fun aReminderPostedMoreThan30SecondsLateIsWordedAsMissed() {
        val on = ReminderAlarm.Fire(1_000_000, "k", "e", 0, "Dentist in 5 min", "Starts 10:00", false, "Missed reminder: Dentist", "Was due 10:00")
        assertEquals("Dentist in 5 min" to "Starts 10:00", ReminderAlarm.wording(on, 1_000_000 + 30_000))
        assertEquals("Missed reminder: Dentist" to "Was due 10:00", ReminderAlarm.wording(on, 1_000_000 + 30_001))
        assertEquals("a list that says missed stays missed", "Missed reminder: Dentist" to "Was due 10:00", ReminderAlarm.wording(ReminderAlarm.Fire(1_000_000, "k", "e", 0, "a", "b", true, "Missed reminder: Dentist", "Was due 10:00"), 1_000_000))
        assertEquals("an old list without the missed wording posts what it has", "a" to "b", ReminderAlarm.wording(ReminderAlarm.Fire(1, "k", "e", 0, "a", "b"), 99_999_999))
    }

    @Test fun aListedAsOnTimeReminderThatIsLateWhenPostedSaysMissed() {
        grantNotifications(); clearAlarmState()
        val at = System.currentTimeMillis() - 120_000 // the phone was off: the list was built before, saying "on time"
        val a = org.json.JSONArray().put(JSONObject().put("at_ms", at).put("schedule_key", "k-late").put("event_id", "e").put("ends_at_ms", at + 3_600_000)
            .put("summary", "Dentist in 5 min").put("body", "Starts 10:00").put("missed", false)
            .put("missed_summary", "Missed reminder: Dentist").put("missed_body", "Was due 10:00"))
        ReminderAlarm.firesFile(ctx).writeText(JSONObject().put("fires", a).toString())
        ctx.sendBroadcast(Intent(ctx, RearmReceiver::class.java).setAction("test.rearm"))
        val n = awaitActive(idOf("k-late"), 20) ?: throw AssertionError("not posted")
        assertEquals("Missed reminder: Dentist", n.notification.extras.getString(android.app.Notification.EXTRA_TITLE))
        clearAlarmState()
    }

    @Test fun theNotificationAndAlarmStatesAreAnsweredForThePage() {
        val p = TidePlugin(fakeActivity())
        val n = JSONObject(run(p, "notificationPermissionState").substringAfter(":"))
        assertTrue(n.has("enabled") && n.has("needs_request") && n.has("can_ask"))
        val x = JSONObject(run(p, "exactAlarmState").substringAfter(":"))
        assertTrue(x.has("allowed") && x.has("fallback_in_use"))
        started.clear()
        run(p, "openNotificationSettings"); assertEquals(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS, started.poll(5, TimeUnit.SECONDS)?.action)
        started.clear()
        run(p, "openAlarmSettings") // the screen exists on Android 12/12L only
        if (android.os.Build.VERSION.SDK_INT < 33) assertEquals(android.provider.Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, started.poll(5, TimeUnit.SECONDS)?.action)
        else assertNull(started.poll(1, TimeUnit.SECONDS))
    }

    @Test fun aReminderWhoseEventHasEndedIsDiscardedNotPosted() {
        grantNotifications(); clearAlarmState()
        val at = System.currentTimeMillis() - 8 * 3_600_000 // the phone was off overnight: the event ended hours ago
        val zero = System.currentTimeMillis() - 60_000 // zero-length event, reminder at its start: over as soon as it is due (desktop: end <= now)
        fun fire(key: String, at: Long, ends: Long) = JSONObject().put("at_ms", at).put("schedule_key", key).put("event_id", "e").put("ends_at_ms", ends)
            .put("summary", "Dentist in 5 min").put("body", "Starts 10:00").put("missed", false)
            .put("missed_summary", "Missed reminder: Dentist").put("missed_body", "Was due 10:00")
        val a = org.json.JSONArray().put(fire("k-ended", at, at + 3_600_000)).put(fire("k-zero", zero, zero))
        ReminderAlarm.firesFile(ctx).writeText(JSONObject().put("fires", a).toString())
        assertEquals(0, ReminderAlarm.fireDue(ctx))
        for (k in listOf("k-ended", "k-zero")) {
            assertNull(k, active(idOf(k)))
            val m = JSONObject(File(File(ctx.noBackupFilesDir, ReminderAlarm.DELIVERED_DIR), ReminderAlarm.hash(k) + ".json").readText())
            assertTrue(m.toString(), m.optBoolean("discarded") && !m.has("posted"))
        }
        assertTrue(ReminderAlarm.readFires(ctx).isEmpty())
        clearAlarmState()
    }

    @Test fun anOverdueUndeliveredReminderGoesOffAtOnceWhenTheCoreAnnouncesTheList() {
        grantNotifications(); clearAlarmState()
        val at = System.currentTimeMillis() - 120_000 // due two minutes ago, no marker: the app was force-stopped or the inexact alarm had not come yet
        val a = org.json.JSONArray().put(JSONObject().put("at_ms", at).put("schedule_key", "k-overdue").put("event_id", "e").put("ends_at_ms", at + 3_600_000)
            .put("summary", "Dentist in 5 min").put("body", "Starts 10:00").put("missed", false)
            .put("missed_summary", "Missed reminder: Dentist").put("missed_body", "Was due 10:00"))
        ReminderAlarm.firesFile(ctx).writeText(JSONObject().put("fires", a).toString())
        ReminderAlarm.rearmFromCore(ctx)
        val n = awaitActive(idOf("k-overdue"), 20) ?: throw AssertionError("not posted")
        assertEquals("Missed reminder: Dentist", n.notification.extras.getString(android.app.Notification.EXTRA_TITLE))
        Thread.sleep(2_000) // still one entry; a repost would reuse the id, so the receiver log line count in check_reminders.sh is the real no-repeat check
        assertEquals(1, nm().activeNotifications.count { it.id == idOf("k-overdue") })
        clearAlarmState()
    }

    @Test fun aPostedReminderIsMarkedPosted() {
        grantNotifications(); clearAlarmState()
        writeFires(Triple(System.currentTimeMillis() + 2500, "k-p1", "Posted"))
        ctx.sendBroadcast(Intent(ctx, RearmReceiver::class.java).setAction("test.rearm"))
        assertNotNull(awaitActive(idOf("k-p1"), 20))
        assertTrue(JSONObject(File(ctx.noBackupFilesDir, "delivered/" + ReminderAlarm.hash("k-p1") + ".json").readText()).getBoolean("posted"))
        clearAlarmState()
    }

    @Test fun theMulticastLockIsReleasedWhenDiscoveryCannotStart() {
        val d = NsdDiscovery(ctx) { _, _ -> throw IllegalStateException("no discovery") }
        try { d.start { _, _, _, _ -> }; fail("start must throw") } catch (e: IllegalStateException) {}
        assertFalse("lock still held after a failed start", d.lockHeld)
    }
}
