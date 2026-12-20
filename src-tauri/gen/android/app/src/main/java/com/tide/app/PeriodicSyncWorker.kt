package com.tide.app

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.IBinder
import android.util.Log
import androidx.work.*
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** WorkManager job: binds CoreService (no UI needed), runs headlessSync(60), unbinds (TD-149 WP 3, section 6.1). */
class PeriodicSyncWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    companion object {
        const val NAME = "tide-periodic-sync"
        const val BUDGET_SECONDS = 60

        fun schedule(ctx: Context, minutes: Int) {
            val req = PeriodicWorkRequestBuilder<PeriodicSyncWorker>(maxOf(15, minutes).toLong(), TimeUnit.MINUTES)
                // UNMETERED is Wi-Fi in practice; peers are only reachable on the local network.
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.UNMETERED).build()).build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.UPDATE, req)
        }

        fun cancel(ctx: Context) { WorkManager.getInstance(ctx).cancelUniqueWork(NAME) }
    }

    override fun doWork(): Result {
        val got = CountDownLatch(1)
        var core: ICore? = null
        val conn = object : ServiceConnection {
            override fun onServiceConnected(n: ComponentName, b: IBinder) { core = ICore.Stub.asInterface(b); got.countDown() }
            override fun onServiceDisconnected(n: ComponentName) { core = null }
        }
        val bound = applicationContext.bindService(Intent(applicationContext, CoreService::class.java), conn, Context.BIND_AUTO_CREATE)
        try {
            if (!bound) return Result.retry()
            if (!got.await(15, TimeUnit.SECONDS)) return Result.retry()
            core!!.headlessSync(BUDGET_SECONDS)
            return Result.success()
        } catch (e: Exception) {
            Log.w("TideSync", "periodic sync failed: ${e.message}")
            return Result.retry()
        } finally {
            try { applicationContext.unbindService(conn) } catch (e: Exception) { Log.w("TideSync", "unbind failed: ${e.message}") } // also after a failed bind (the system keeps the connection record); the core ends when nobody is left
        }
    }
}
