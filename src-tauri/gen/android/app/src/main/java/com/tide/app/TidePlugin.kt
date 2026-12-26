package com.tide.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.net.wifi.WifiManager
import android.provider.Settings
import android.webkit.WebView
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

@InvokeArg class ThemeArgs { var theme: String = "dark" }
@InvokeArg class MulticastArgs { var on: Boolean = false }
@InvokeArg class NotifyArgs { var channel: String = ""; var title: String = ""; var body: String = ""; var id: Int = 0 }
@InvokeArg class ArmArgs { var atEpochMs: Long = 0; var token: String = "" }
@InvokeArg class MinutesArgs { var minutes: Int = 60 }
@InvokeArg class UriArgs { var uri: String = "" }
@InvokeArg class WriteUriArgs { var uri: String = ""; var text: String = "" }
@InvokeArg class ShareArgs { var name: String = ""; var text: String = ""; var mime: String = "" }

/** Host services for the Rust shell (TD-149 WP 3). Registered by src/android_host.rs. */
@TauriPlugin(permissions = [Permission(strings = [android.Manifest.permission.POST_NOTIFICATIONS], alias = "postNotifications")])
class TidePlugin(private var activity: Activity) : Plugin(activity) {
    companion object {
        /** import_ics refuses more than 8 MiB (sidecar_server.ts); the same bound applies to a file read here. */
        const val MAX_URI_BYTES = 8 * 1024 * 1024
        // One client per process: the activity (and this plugin object) can be recreated, the binding must not be.
        private var client: CoreClient? = null
        @Synchronized private fun client(a: Activity): CoreClient =
            client ?: CoreClient(a.applicationContext) { pfd -> CoreBridge.nativeAttach(pfd.detachFd()) }.also { client = it }
        @Volatile var instance: TidePlugin? = null
        /** True between MainActivity.onResume and onPause, also while the plugin object does not exist yet (cold start). */
        @Volatile var foreground = false
        private var multicast: WifiManager.MulticastLock? = null
        // Tauri creates one plugin object per process (Rust setup runs once) and calls load() once; the guard keeps it that way.
        private val netCallbackRegistered = java.util.concurrent.atomic.AtomicBoolean(false)

        /**
         * Only addresses the system file picker (or another app) handed out. file:// would open Tide's own private files
         * (key, database) with Tide's rights; the app's own file provider would do the same for the share folder.
         */
        fun checkUri(ctx: Context, s: String): Uri {
            val u = Uri.parse(s)
            if (u.scheme != "content") throw IllegalArgumentException("Only a file chosen through the system file picker can be used.")
            // A "<userId>@" prefix is stripped by Android before it picks the provider, so it could hide our own authority.
            if (u.authority?.contains('@') == true || u.authority.equals("${ctx.packageName}.fileprovider", ignoreCase = true)) throw IllegalArgumentException("Tide's own files cannot be used here.")
            return u
        }

        /** { uri, mime } of a VIEW or SEND intent that carries a file, else null. */
        fun shareOf(intent: Intent): JSObject? {
            val uri: Uri? = when (intent.action) {
                Intent.ACTION_VIEW -> intent.data
                Intent.ACTION_SEND -> @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
                else -> null
            }
            if (uri != null && uri.scheme != "content") { android.util.Log.w("TidePlugin", "share-in dropped: not a content address"); return null }
            return uri?.let { JSObject().put("uri", it.toString()).put("mime", intent.type ?: "text/calendar") }
        }

        /** Reads at most MAX_URI_BYTES of strict UTF-8 text; more, or bytes that are not UTF-8, is an error. */
        fun readBounded(s: InputStream): String {
            val out = ByteArrayOutputStream()
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = s.read(buf)
                if (n < 0) break
                if (out.size() + n > MAX_URI_BYTES) throw IllegalArgumentException("file is larger than 8 MiB")
                out.write(buf, 0, n)
            }
            return try {
                Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(out.toByteArray())).toString()
            } catch (e: java.nio.charset.CharacterCodingException) { throw IllegalArgumentException("file is not UTF-8 text") }
        }
    }

    @Volatile private var page: WebView? = null
    private val ctx: Context get() = activity.applicationContext
    private val cm: ConnectivityManager get() = ctx.getSystemService(ConnectivityManager::class.java)

    override fun load(webView: WebView) {
        instance = this
        page = webView
        lockFollowsForeground() // the first onResume of a cold start came before this plugin existed; a pause before this must not leave the lock held
        Notifications.ensureChannels(ctx)
        if (!netCallbackRegistered.compareAndSet(false, true)) return
        // Every network change: the shell is told (event "network-state"). WP 4 turns that into the core's network_state op.
        cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(n: Network) = changed()
            override fun onLost(n: Network) = changed()
            override fun onCapabilitiesChanged(n: Network, c: NetworkCapabilities) = changed()
            override fun onLinkPropertiesChanged(n: Network, l: android.net.LinkProperties) = changed()
        })
    }

    private fun changed() { emit("network-state", wifi()) }

    private fun emit(event: String, payload: JSObject) {
        android.util.Log.i("TidePlugin", "event $event listeners=${hasListener(event)}")
        trigger(event, payload)
    }

    private fun wifi(): JSObject {
        val w = Wifi.state(ctx)
        return JSObject().put("connected", w.connected).put("ipv4", w.ipv4 ?: JSONObject.NULL)
    }

    override fun onNewIntent(intent: Intent) { shareIn(intent) }

    /** The current Activity (the plugin object outlives an Activity that Android recreates). */
    fun attach(a: Activity) { activity = a }
    /** Called by MainActivity.onResume (the plugin hook of the same name did not fire on the emulator). */
    fun resumed() { holdMulticast(true); emit("android-resume", JSObject()) }
    /**
     * Called by MainActivity.onPause. The shell's mDNS (browse and announce) only matters while the calendar is on screen;
     * in the background the lock is dropped (WP 8, section 6.3: it costs battery). The headless job holds its own.
     */
    fun paused() { holdMulticast(false) }
    /** What load() does: the lock matches the activity, whatever happened before this object existed. */
    fun lockFollowsForeground() { holdMulticast(foreground) }
    /** System bar and keyboard sizes in dp (DC-29 4.2b), as the page wants them. */
    @Volatile private var lastInsets = JSObject().put("top", 0).put("bottom", 0).put("left", 0).put("right", 0).put("ime", 0)

    /** Called by MainActivity when the window insets change: remembered, and pushed as event tide://android-insets. */
    fun insetsChanged(top: Double, bottom: Double, left: Double, right: Double, ime: Double) {
        lastInsets = JSObject().put("top", top).put("bottom", bottom).put("left", left).put("right", right).put("ime", ime)
        emit("android-insets", lastInsets)
    }

    @Command
    fun insets(invoke: Invoke) { invoke.resolve(lastInsets) }

    /** Icon colour of the status and navigation bar follows the page theme (DC-29 4.2d): light theme = dark icons. */
    @Command
    fun setSystemBars(invoke: Invoke) {
        val light = invoke.parseArgs(ThemeArgs::class.java).theme == "light"
        activity.runOnUiThread {
            val c = androidx.core.view.WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            c.isAppearanceLightStatusBars = light
            c.isAppearanceLightNavigationBars = light
        }
        invoke.resolve()
    }

    /**
     * Back button (DC-29 4.19): the page decides. It answers true when it closed something (a sheet, the drawer);
     * anything else, also a page that is not ready, means "nothing open": [done] gets false and the activity leaves.
     */
    fun askPageBack(done: (Boolean) -> Unit) {
        val v = page ?: return done(false)
        v.post {
            v.evaluateJavascript("(function(){try{return window.__tideBack?window.__tideBack():false}catch(e){return false}})()") { r -> done(r == "true") }
        }
    }

    /** A calendar file opened with or shared to Tide: event tide://share-in { uri, mime }. */
    fun shareIn(intent: Intent) { shareOf(intent)?.let { emit("share-in", it) } }

    /** Binds the core service; the channel follows from onServiceConnected through nativeAttach. */
    @Command
    fun startCore(invoke: Invoke) {
        val ok = client(activity).start()
        invoke.resolve(JSObject().put("ok", ok))
    }

    /** After a fatal core exit, the owner's "Use a new identity": rebinds once the old binding is gone. */
    @Command
    fun restartAfterFatal(invoke: Invoke) {
        val c = client(activity)
        // Worker thread: the disconnect callback it waits for arrives on the main thread.
        Thread { invoke.resolve(JSObject().put("ok", c.restartAfterFatal(10_000))) }.start()
    }

    /** Unbinds without rebinding (restart budget used up, or the shell refuses this core). */
    @Command
    fun stopCore(invoke: Invoke) {
        client?.stop()
        invoke.resolve()
    }

    @Command
    fun dataDir(invoke: Invoke) {
        invoke.resolveObject(activity.noBackupFilesDir.path)
    }

    @Command
    fun wifiState(invoke: Invoke) { invoke.resolve(wifi()) }

    /** Held only while discovering or announcing (section 6.3). */
    @Command
    @Synchronized
    fun multicastLock(invoke: Invoke) {
        val a = invoke.parseArgs(MulticastArgs::class.java)
        holdMulticast(a.on)
        invoke.resolve()
    }

    @Synchronized private fun holdMulticast(on: Boolean) {
        if (on) {
            if (multicast == null) multicast = ctx.getSystemService(WifiManager::class.java).createMulticastLock("tide").apply { setReferenceCounted(false) }
            multicast!!.acquire()
        } else multicast?.let { if (it.isHeld) it.release() }
    }

    /** True while the multicast lock is held (tests). */
    @Synchronized fun multicastHeld(): Boolean = multicast?.isHeld == true

    @Command
    fun postNotification(invoke: Invoke) {
        val a = invoke.parseArgs(NotifyArgs::class.java)
        invoke.resolve(JSObject().put("posted", Notifications.post(ctx, a.channel, a.title, a.body, a.id)))
    }

    /**
     * Page-facing state of notifications (TD-149 WP 7 step 6): `enabled` is what decides whether a reminder is shown (app
     * switch on and the Reminders channel not blocked). `needs_request`: Android 13+ and the permission is missing.
     * `can_ask`: the system dialog can still appear; false after the user refused for good (asked before and the system no
     * longer offers a rationale), then the page offers openNotificationSettings instead.
     */
    private fun notificationState(): JSObject {
        val enabled = Notifications.deliverable(ctx, Notifications.REMINDERS)
        val runtime = android.os.Build.VERSION.SDK_INT >= 33
        val perm = android.Manifest.permission.POST_NOTIFICATIONS
        val granted = !runtime || ctx.checkSelfPermission(perm) == android.content.pm.PackageManager.PERMISSION_GRANTED
        val asked = ctx.getSharedPreferences("tide_host", Context.MODE_PRIVATE).getBoolean("asked_notifications", false)
        val canAsk = runtime && !granted && !(asked && !activity.shouldShowRequestPermissionRationale(perm))
        return JSObject().put("enabled", enabled).put("needs_request", runtime && !granted).put("can_ask", canAsk)
    }

    @Command
    fun notificationPermissionState(invoke: Invoke) { invoke.resolve(notificationState()) }

    /** Shows the system dialog (Android 13+, only while the permission is open); answers with the state afterwards. */
    @Command
    fun requestNotificationPermission(invoke: Invoke) {
        if (!notificationState().getBoolean("can_ask")) return invoke.resolve(notificationState())
        ctx.getSharedPreferences("tide_host", Context.MODE_PRIVATE).edit().putBoolean("asked_notifications", true).apply()
        requestPermissionForAlias("postNotifications", invoke, "notificationPermissionResult")
    }

    @PermissionCallback
    fun notificationPermissionResult(invoke: Invoke) { invoke.resolve(notificationState()) }

    @Command
    fun openNotificationSettings(invoke: Invoke) {
        activity.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        invoke.resolve()
    }

    /** `allowed`: exact alarms work. `fallback_in_use`: the last arm had to be inexact, so a reminder may be up to an hour late. */
    @Command
    fun exactAlarmState(invoke: Invoke) {
        invoke.resolve(JSObject().put("allowed", ReminderAlarm.canExact(ctx))
            .put("fallback_in_use", File(ctx.noBackupFilesDir, ReminderAlarm.INEXACT_FILE).exists()))
    }

    /** The "Alarms & reminders" screen of this app (Android 12 and 12L; newer systems grant the permission themselves). */
    @Command
    fun openAlarmSettings(invoke: Invoke) {
        if (android.os.Build.VERSION.SDK_INT >= 33) return invoke.resolve() // the screen is for Android 12/12L only
        activity.startActivity(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        invoke.resolve()
    }

    @Command
    fun armReminderAlarm(invoke: Invoke) {
        val a = invoke.parseArgs(ArmArgs::class.java)
        ReminderAlarm.locked(ctx) { ReminderAlarm.arm(ctx, a.atEpochMs, a.token) }
        invoke.resolve()
    }

    @Command
    fun cancelReminderAlarm(invoke: Invoke) { ReminderAlarm.locked(ctx) { ReminderAlarm.cancel(ctx) }; invoke.resolve() }

    @Command
    fun schedulePeriodicSync(invoke: Invoke) {
        PeriodicSyncWorker.schedule(ctx, invoke.parseArgs(MinutesArgs::class.java).minutes)
        invoke.resolve()
    }

    @Command
    fun cancelPeriodicSync(invoke: Invoke) { PeriodicSyncWorker.cancel(ctx); invoke.resolve() }

    @Command
    fun readUri(invoke: Invoke) {
        try {
            val a = invoke.parseArgs(UriArgs::class.java)
            val s = ctx.contentResolver.openInputStream(checkUri(ctx, a.uri)) ?: return invoke.reject("cannot open the file")
            invoke.resolveObject(s.use { readBounded(it) })
        } catch (e: Exception) { invoke.reject(e.message ?: "cannot read the file") }
    }

    @Command
    fun writeUri(invoke: Invoke) {
        try {
            val a = invoke.parseArgs(WriteUriArgs::class.java)
            val bytes = a.text.toByteArray(Charsets.UTF_8)
            (ctx.contentResolver.openOutputStream(checkUri(ctx, a.uri), "wt") ?: return invoke.reject("cannot open the file")).use { it.write(bytes) }
            invoke.resolveObject(bytes.size.toLong())
        } catch (e: Exception) { invoke.reject(e.message ?: "cannot write the file") }
    }

    @Command
    fun shareFile(invoke: Invoke) {
        try {
            val a = invoke.parseArgs(ShareArgs::class.java)
            if (a.mime != "text/calendar") return invoke.reject("only text/calendar can be shared")
            val name = File(a.name).name.ifEmpty { return invoke.reject("file name is empty") }
            val f = File(File(ctx.cacheDir, "share").apply { mkdirs() }, name).apply { writeText(a.text) }
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", f)
            val send = Intent(Intent.ACTION_SEND).setType(a.mime).putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            activity.startActivity(Intent.createChooser(send, name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            invoke.resolve()
        } catch (e: Exception) { invoke.reject(e.message ?: "cannot share the file") }
    }

    /** The system list of battery-optimisation settings only; the direct exemption prompt is not used (section 6.1). */
    @Command
    fun openBatterySettings(invoke: Invoke) {
        activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        invoke.resolve()
    }
}
