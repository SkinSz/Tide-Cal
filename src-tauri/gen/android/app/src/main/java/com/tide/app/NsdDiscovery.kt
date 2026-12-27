package com.tide.app

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.util.Log
import java.util.ArrayDeque

/** NsdManager browse of "_tide-sync._tcp" (the type of discovery.rs). Holds the multicast lock while it runs. */
class NsdDiscovery(ctx: Context, private val browse: (NsdManager, NsdManager.DiscoveryListener) -> Unit = { m, l -> m.discoverServices("_tide-sync._tcp", NsdManager.PROTOCOL_DNS_SD, l) }) : PeerDiscovery {
    private val nsd = ctx.getSystemService(NsdManager::class.java)
    private val lock = ctx.applicationContext.getSystemService(WifiManager::class.java).createMulticastLock("tide-headless")
    private var listener: NsdManager.DiscoveryListener? = null
    val lockHeld: Boolean get() = lock.isHeld
    private val resolveQ = ArrayDeque<NsdServiceInfo>()
    private var resolving = false

    @Synchronized override fun start(onEvent: (String, String, List<String>, Int) -> Unit) {
        lock.setReferenceCounted(false); lock.acquire()
        val l = object : NsdManager.DiscoveryListener {
            override fun onServiceFound(s: NsdServiceInfo) { enqueue(s, onEvent) }
            override fun onServiceLost(s: NsdServiceInfo) { onEvent("removed", s.serviceName, emptyList(), 0) }
            override fun onDiscoveryStarted(t: String) {}
            override fun onDiscoveryStopped(t: String) {}
            override fun onStartDiscoveryFailed(t: String, e: Int) { Log.w("TideNsd", "start failed $e") }
            override fun onStopDiscoveryFailed(t: String, e: Int) {}
        }
        listener = l
        try { browse(nsd, l) } catch (e: Exception) { listener = null; lock.release(); throw e }
    }

    // One resolve at a time (a second one answers FAILURE_ALREADY_ACTIVE).
    @Synchronized private fun enqueue(s: NsdServiceInfo, onEvent: (String, String, List<String>, Int) -> Unit) {
        resolveQ.add(s); next(onEvent)
    }

    @Synchronized private fun next(onEvent: (String, String, List<String>, Int) -> Unit) {
        if (resolving || listener == null) return
        val s = resolveQ.poll() ?: return
        resolving = true
        @Suppress("DEPRECATION")
        nsd.resolveService(s, object : NsdManager.ResolveListener {
            override fun onResolveFailed(i: NsdServiceInfo, e: Int) { done(onEvent) }
            override fun onServiceResolved(i: NsdServiceInfo) {
                @Suppress("DEPRECATION") val host = i.host?.hostAddress
                if (host != null) onEvent("added", i.serviceName, listOf(host), i.port)
                done(onEvent)
            }
        })
    }

    @Synchronized private fun done(onEvent: (String, String, List<String>, Int) -> Unit) { resolving = false; next(onEvent) }

    @Synchronized override fun stop() {
        listener?.let { try { nsd.stopServiceDiscovery(it) } catch (_: Exception) {} }
        listener = null; resolveQ.clear()
        if (lock.isHeld) lock.release()
    }
}
