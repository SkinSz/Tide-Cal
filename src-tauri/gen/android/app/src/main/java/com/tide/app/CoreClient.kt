package com.tide.app

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.util.Log
import java.io.File

/**
 * Main-process side of the core (TD-149 section 3.4): binds CoreService, asks for a channel after every
 * onServiceConnected (also after a restart) and gives it to [attach] (production: CoreBridge.nativeAttach).
 * Restart rules: a core that ended with 76 to 79 is never restarted (we unbind); every other death is rebound by
 * Android itself while the binding exists, and arrives here as the next onServiceConnected.
 */
class CoreClient(private val ctx: Context, private val attach: (ParcelFileDescriptor) -> Unit) {
    private val tag = "TideCoreClient"
    @Volatile private var bound = false
    @Volatile var service: ICore? = null; private set
    @Volatile var openFailure: Exception? = null; private set

    private val conn = object : ServiceConnection {
        override fun onServiceConnected(n: ComponentName, b: IBinder) {
            val core = ICore.Stub.asInterface(b)
            service = core
            try { attach(core.openChannel()) } catch (e: Exception) { openFailure = e; Log.e(tag, "openChannel failed", e) }
        }
        override fun onServiceDisconnected(n: ComponentName) {
            service = null
            val code = lastExitCode()
            Log.i(tag, "core process gone, last core_exit code $code")
            // After a fatal code the next start would only repeat it; Android would restart :core in a loop.
            if (code != null && code in 76..79) stop()
        }
        override fun onBindingDied(n: ComponentName) { Log.w(tag, "binding died"); stop(); start() }
        override fun onNullBinding(n: ComponentName) { Log.e(tag, "null binding"); stop() }
    }

    private fun lastExitCode(): Int? = try { File(ctx.cacheDir, CoreService.EXIT_FILE).readText().trim().toInt() } catch (_: Exception) { null }

    @Synchronized fun start(): Boolean {
        if (bound) return true
        bound = ctx.bindService(Intent(ctx, CoreService::class.java), conn, Context.BIND_AUTO_CREATE)
        return bound
    }

    @Synchronized fun stop() {
        if (!bound) return
        bound = false
        ctx.unbindService(conn)
    }
}
