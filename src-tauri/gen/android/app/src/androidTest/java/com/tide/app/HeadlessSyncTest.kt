package com.tide.app

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/** HeadlessSync against a scripted fake core (no service, no database): protocol, ids, budget, abort. */
class HeadlessSyncTest {
    private class Fake(val answer: (JSONObject) -> String?) {
        val sent = CopyOnWriteArrayList<JSONObject>()
        lateinit var hs: HeadlessSync
        fun make(discovery: PeerDiscovery? = null, network: (() -> Wifi.State)? = null): HeadlessSync {
            hs = HeadlessSync({ b ->
                val j = JSONObject(String(b)); sent.add(j)
                if (j.has("op")) answer(j)?.let { hs.deliver(it.toByteArray()) }
            }, discovery, network)
            return hs
        }
    }

    private fun ok(id: Long, result: String) = """{"id":$id,"ok":true,"result":$result}"""
    private val oneDevice = """{"devices":[{"device_id":"dev-a","paired":true}]}"""

    @Test fun pingListThenSyncNowPerPairedDeviceWithIdsFromTenToTheTwelfth() {
        val f = Fake { r -> ok(r.getLong("id"), when (r.getString("op")) { "list_paired_devices" -> oneDevice; else -> "{}" }) }
        val r = f.make().run(5)
        assertEquals(listOf("ping", "list_paired_devices", "sync_now"), f.sent.map { it.getString("op") })
        assertEquals("dev-a", f.sent[2].getJSONObject("args").getString("device_id"))
        assertTrue(f.sent.all { it.getLong("id") >= CoreService.INTERNAL_ID_MIN })
        assertEquals(1, r.peers); assertEquals(1, r.synced); assertFalse(r.timedOut)
        assertEquals("ids are unique", f.sent.size, f.sent.map { it.getLong("id") }.toSet().size)
    }

    @Test fun aSilentCoreEndsTheJobAtTheBudget() {
        val f = Fake { r -> if (r.getString("op") == "sync_now") null else ok(r.getLong("id"), if (r.getString("op") == "ping") "{}" else oneDevice) }
        val t0 = System.currentTimeMillis()
        val r = f.make().run(2)
        val took = System.currentTimeMillis() - t0
        assertTrue("took $took ms", took in 1900..3500)
        assertTrue(r.timedOut); assertEquals(0, r.synced)
    }

    @Test fun noPairedDeviceMeansNoSyncNow() {
        val f = Fake { r -> ok(r.getLong("id"), if (r.getString("op") == "ping") "{}" else """{"devices":[]}""") }
        val r = f.make().run(5)
        assertEquals(listOf("ping", "list_paired_devices"), f.sent.map { it.getString("op") })
        assertEquals(0, r.peers)
    }

    @Test fun coreExitAbortsAWaitingJobAtOnce() {
        val f = Fake { r -> if (r.getString("op") == "ping") null else "{}" } // ping never answered
        val h = f.make()
        Thread { Thread.sleep(300); h.abort("core_exit") }.start()
        val t0 = System.currentTimeMillis()
        val r = h.run(30)
        assertTrue("took ${System.currentTimeMillis() - t0} ms", System.currentTimeMillis() - t0 < 3000)
        assertEquals("core_exit", r.aborted); assertFalse(r.timedOut)
    }

    @Test fun discoveredPeersGoToTheCoreAsMdnsEventNotificationsInTheShellFormat() {
        val f = Fake { r -> ok(r.getLong("id"), if (r.getString("op") == "list_paired_devices") oneDevice else "{}") }
        val d = object : PeerDiscovery {
            var stopped = false
            override fun start(onEvent: (String, String, List<String>, Int) -> Unit) { onEvent("added", "ab12cd34-ef56", listOf("10.0.2.9"), 4242) }
            override fun stop() { stopped = true }
        }
        f.make(d).run(5)
        val n = f.sent.first { it.has("notification") }
        assertEquals("mdns_event", n.getString("notification")); assertTrue(n.isNull("id"))
        val a = n.getJSONObject("args")
        assertEquals("added", a.getString("kind")); assertEquals("ab12cd34-ef56", a.getString("instance_name"))
        assertEquals("10.0.2.9", a.getJSONArray("hosts").getString(0)); assertEquals(4242, a.getInt("port"))
        assertEquals("", a.getString("interface")); assertTrue(a.getLong("observed_at") > 0); assertTrue(a.getLong("ttl_ms") > 0)
        val order = f.sent.map { if (it.has("op")) it.getString("op") else "notice" }
        assertTrue("notice before sync_now: $order", order.indexOf("notice") < order.indexOf("sync_now"))
        assertTrue("discovery stopped", d.stopped)
    }

    @Test fun aDiscoveryThatCannotStartStillGivesSyncNowAndIsStopped() {
        val f = Fake { r -> ok(r.getLong("id"), if (r.getString("op") == "list_paired_devices") oneDevice else "{}") }
        val d = object : PeerDiscovery {
            var stopped = false
            override fun start(onEvent: (String, String, List<String>, Int) -> Unit) { throw IllegalStateException("boom") }
            override fun stop() { stopped = true }
        }
        val r = f.make(d).run(5)
        assertTrue("sync_now still sent: ${f.sent.map { it.optString("op") }}", f.sent.any { it.optString("op") == "sync_now" })
        assertEquals(1, r.synced)
        assertTrue("stop() must run so the multicast lock is released", d.stopped)
    }

    @Test fun networkStateGoesToTheCoreAfterPingAndBeforeAnythingThatCouldDial() {
        val f = Fake { r -> ok(r.getLong("id"), if (r.getString("op") == "list_paired_devices") oneDevice else "{}") }
        f.make(network = { Wifi.State(true, "192.168.1.20") }).run(5)
        assertEquals(listOf("ping", "network_state", "list_paired_devices", "sync_now"), f.sent.map { it.getString("op") })
        val a = f.sent[1].getJSONObject("args")
        assertTrue(a.getBoolean("wifi")); assertEquals("192.168.1.20", a.getString("ipv4"))
    }

    @Test fun noWifiIsReportedAsFalseWithNullAddress() {
        val f = Fake { r -> ok(r.getLong("id"), if (r.getString("op") == "list_paired_devices") """{"devices":[]}""" else "{}") }
        f.make(network = { Wifi.State(false, null) }).run(5)
        val a = f.sent[1].getJSONObject("args")
        assertFalse(a.getBoolean("wifi")); assertTrue(a.isNull("ipv4"))
    }
}
