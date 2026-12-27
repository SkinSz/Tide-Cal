package com.tide.app

import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/** Finds Tide peers on the local network (production: NsdDiscovery). Events arrive on any thread. */
interface PeerDiscovery {
    /** kind is "added" or "removed". */
    fun start(onEvent: (kind: String, instanceName: String, hosts: List<String>, port: Int) -> Unit)
    fun stop()
}

/**
 * The internal client of the core for background jobs (TD-149 WP 3). Lives in the :core process, shares the one core
 * with the open UI and NEVER closes the core's input (that would end the core under the UI). Request ids start at
 * CoreService.INTERNAL_ID_MIN; the service routes those responses here through [deliver].
 *
 * Steps: ping (the core is up), list_paired_devices, feed discovered peers as mdns_event notifications (the format of
 * sidecar.rs notify_mdns_event; with nothing found the core dials its last-known endpoints), sync_now per peer, all
 * inside the budget.
 * network_state {wifi, ipv4} is sent right after ping, before anything can dial (the core starts as "no Wi-Fi").
 * `network` is null only in tests that do not care.
 */
class HeadlessSync(
    private val send: (ByteArray) -> Unit,
    private val discovery: PeerDiscovery?,
    private val network: (() -> Wifi.State)? = null,
) {
    companion object {
        const val TAG = "TideHeadless"
        const val DISCOVERY_MAX_MS = 4000L
    }

    class Result(val peers: Int, val synced: Int, val timedOut: Boolean, val aborted: String?)

    private val nextId = AtomicLong(CoreService.INTERNAL_ID_MIN)
    private val waiting = ConcurrentHashMap<Long, ArrayBlockingQueue<JSONObject>>()
    @Volatile private var abortedWhy: String? = null

    /** A response line with an internal id. */
    fun deliver(line: ByteArray) {
        val j = try { JSONObject(String(line, Charsets.UTF_8)) } catch (e: Exception) { Log.w(TAG, "unreadable response dropped"); return }
        waiting.remove(j.optLong("id", -1))?.offer(j)
    }

    /** The core is gone (core_exit): every waiting call ends at once. */
    fun abort(why: String) {
        abortedWhy = why
        val dead = JSONObject().put("ok", false).put("aborted", why)
        waiting.values.forEach { it.offer(dead) }
        waiting.clear()
    }

    private fun call(op: String, args: JSONObject, deadline: Long): JSONObject? {
        abortedWhy?.let { return null }
        val id = nextId.getAndIncrement()
        val q = ArrayBlockingQueue<JSONObject>(1)
        waiting[id] = q
        send(JSONObject().put("id", id).put("op", op).put("args", args).toString().toByteArray())
        val r = q.poll(maxOf(0, deadline - SystemClock.elapsedRealtime()), TimeUnit.MILLISECONDS)
        waiting.remove(id)
        return r
    }

    fun run(budgetSeconds: Int): Result = runInner(budgetSeconds).also {
        Log.i(TAG, "headless sync: peers=${it.peers} ok=${it.synced} timedOut=${it.timedOut} aborted=${it.aborted}")
    }

    private fun runInner(budgetSeconds: Int): Result {
        abortedWhy = null
        val deadline = SystemClock.elapsedRealtime() + budgetSeconds * 1000L
        fun aborted() = abortedWhy
        val ping = call("ping", JSONObject(), deadline)
        if (ping?.optBoolean("ok") != true) return Result(0, 0, aborted() == null, aborted())
        network?.let { n ->
            val w = n()
            val r = call("network_state", JSONObject().put("wifi", w.connected).put("ipv4", w.ipv4 ?: JSONObject.NULL), deadline)
            if (r?.optBoolean("ok") != true) return Result(0, 0, r == null && aborted() == null, aborted())
        }
        val list = call("list_paired_devices", JSONObject(), deadline)
        val devices = list?.optJSONObject("result")?.optJSONArray("devices")
        val ids = (0 until (devices?.length() ?: 0)).map { devices!!.getJSONObject(it) }
            .filter { it.optBoolean("paired", true) }.map { it.getString("device_id") }
        if (ids.isEmpty()) return Result(0, 0, list == null && aborted() == null, aborted())

        feedDiscovery(ids.size, minOf(deadline, SystemClock.elapsedRealtime() + DISCOVERY_MAX_MS))
        var synced = 0
        var timedOut = false
        for (id in ids) {
            val r = call("sync_now", JSONObject().put("device_id", id), deadline)
            if (r == null) { timedOut = aborted() == null; break }
            if (r.optBoolean("ok")) synced++
        }
        return Result(ids.size, synced, timedOut, aborted())
    }

    /** Runs discovery until every paired device could be found or the time is up; each event goes to the core. */
    private fun feedDiscovery(wanted: Int, until: Long) {
        val d = discovery ?: return
        val found = java.util.concurrent.atomic.AtomicInteger()
        try {
            try { d.start { kind, name, hosts, port ->
                if (kind == "added") found.incrementAndGet()
                Log.i(TAG, "discovery $kind $name ${hosts.joinToString(",")}:$port")
                val ev = JSONObject().put("kind", kind).put("instance_name", name).put("hosts", org.json.JSONArray(hosts))
                    .put("port", port).put("interface", "").put("observed_at", System.currentTimeMillis()).put("ttl_ms", 120_000)
                send(JSONObject().put("id", JSONObject.NULL).put("notification", "mdns_event").put("args", ev).toString().toByteArray())
            } } catch (e: Exception) { // no discovery: the core still dials the last-known endpoints
                Log.w(TAG, "discovery could not start: ${e.message}"); return
            }
            while (found.get() < wanted && SystemClock.elapsedRealtime() < until && abortedWhy == null) Thread.sleep(100) }
        finally { d.stop() }
    }
}
