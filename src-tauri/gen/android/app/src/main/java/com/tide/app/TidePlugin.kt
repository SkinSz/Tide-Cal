package com.tide.app

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/** Host services for the Rust shell (TD-149 WP 3). Registered by src/android_host.rs. */
@TauriPlugin
class TidePlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        // One client per process: the activity (and this plugin object) can be recreated, the binding must not be.
        private var client: CoreClient? = null
        @Synchronized private fun client(a: Activity): CoreClient =
            client ?: CoreClient(a.applicationContext) { pfd -> CoreBridge.nativeAttach(pfd.detachFd()) }.also { client = it }
    }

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
}
