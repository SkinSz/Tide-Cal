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

@InvokeArg class MulticastArgs { var on: Boolean = false }
@InvokeArg class NotifyArgs { var channel: String = ""; var title: String = ""; var body: String = ""; var id: Int = 0 }
@InvokeArg class ArmArgs { var atEpochMs: Long = 0; var token: String = "" }
@InvokeArg class MinutesArgs { var minutes: Int = 60 }
@InvokeArg class UriArgs { var uri: String = "" }
@InvokeArg class WriteUriArgs { var uri: String = ""; var text: String = "" }
@InvokeArg class ShareArgs { var name: String = ""; var text: String = ""; var mime: String = "" }

/** Host services for the Rust shell (TD-149 WP 3). Registered by src/android_host.rs. */
@TauriPlugin
class TidePlugin(private var activity: Activity) : Plugin(activity) {
    companion object {
        /** import_ics refuses more than 8 MiB (sidecar_server.ts); the same bound applies to a file read here. */
        const val MAX_URI_BYTES = 8 * 1024 * 1024
        // One client per process: the activity (and this plugin object) can be recreated, the binding must not be.
        private var client: CoreClient? = null
        @Synchronized private fun client(a: Activity): CoreClient =
            client ?: CoreClient(a.applicationContext) { pfd -> CoreBridge.nativeAttach(pfd.detachFd()) }.also { client = it }
        @Volatile var instance: TidePlugin? = null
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

    private val ctx: Context get() = activity.applicationContext
    private val cm: ConnectivityManager get() = ctx.getSystemService(ConnectivityManager::class.java)

    override fun load(webView: WebView) {
        instance = this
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
        val n = cm.activeNetwork
        val caps = n?.let { cm.getNetworkCapabilities(it) }
        val connected = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        val ip = if (connected) cm.getLinkProperties(n)?.linkAddresses?.map { it.address }
            ?.firstOrNull { it is java.net.Inet4Address }?.hostAddress else null
        return JSObject().put("connected", connected).put("ipv4", ip ?: JSONObject.NULL)
    }

    override fun onNewIntent(intent: Intent) { shareIn(intent) }

    /** The current Activity (the plugin object outlives an Activity that Android recreates). */
    fun attach(a: Activity) { activity = a }
    /** Called by MainActivity.onResume (the plugin hook of the same name did not fire on the emulator). */
    fun resumed() { emit("android-resume", JSObject()) }
    fun back() { emit("android-back", JSObject()) }

    /** A calendar file opened with or shared to Tide: event tide://share-in { uri, mime }. */
    fun shareIn(intent: Intent) { shareOf(intent)?.let { emit("share-in", it) } }

    /** Binds the core service; the channel follows from onServiceConnected through nativeAttach. */
    @Command
    fun startCore(invoke: Invoke) {
        val ok = client(activity).start()
        invoke.resolve(JSObject().put("ok", ok))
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
        if (a.on) {
            if (multicast == null) multicast = ctx.getSystemService(WifiManager::class.java).createMulticastLock("tide").apply { setReferenceCounted(false) }
            multicast!!.acquire()
        } else multicast?.let { if (it.isHeld) it.release() }
        invoke.resolve()
    }

    @Command
    fun postNotification(invoke: Invoke) {
        val a = invoke.parseArgs(NotifyArgs::class.java)
        invoke.resolve(JSObject().put("posted", Notifications.post(ctx, a.channel, a.title, a.body, a.id)))
    }

    @Command
    fun armReminderAlarm(invoke: Invoke) {
        val a = invoke.parseArgs(ArmArgs::class.java)
        ReminderAlarm.arm(ctx, a.atEpochMs, a.token)
        invoke.resolve()
    }

    @Command
    fun cancelReminderAlarm(invoke: Invoke) { ReminderAlarm.cancel(ctx); invoke.resolve() }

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
