package com.tide.app

import android.content.Context
import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Driver for scripts/android/check_backup.sh (TD-149 WP 5), not a test: it does nothing unless the script passes
 * `-e probe <start|seed|pair|sync>`. It starts the real core (never wipes anything), speaks the same NDJSON ops the
 * shell would, and writes one JSON result to cache/probe_out.json (read by the script with run-as).
 * Args: n (seed count), qr (pair), peer_id + instance + host + port (sync). Emulator only, app not running.
 */
class BackupProbe {
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val ctx: Context = inst.targetContext
    private val args = InstrumentationRegistry.getArguments()
    private val channels = LinkedBlockingQueue<ParcelFileDescriptor>()
    private var nextId = 1L

    @Test fun probe() {
        val mode = args.getString("probe")
        assumeTrue("not driven by check_backup.sh", mode != null)
        val outFile = File(ctx.cacheDir, "probe_out.json").apply { delete() }
        val client = CoreClient(ctx) { channels.add(it) }
        val out = JSONObject()
        try {
            if (!client.start()) throw AssertionError("core did not start")
            val pfd = channels.poll(60, TimeUnit.SECONDS) ?: throw AssertionError("no channel")
            val w = ParcelFileDescriptor.AutoCloseOutputStream(pfd)
            val lines = LinkedBlockingQueue<String>()
            val r = ParcelFileDescriptor.AutoCloseInputStream(pfd).bufferedReader(Charsets.UTF_8)
            Thread { try { r.forEachLine { lines.add(it) } } catch (_: Exception) {} }.apply { isDaemon = true }.start()
            fun call(op: String, a: String = "{}"): JSONObject {
                val id = nextId++
                w.write("""{"id":$id,"op":"$op","args":$a}""".toByteArray()); w.write(10); w.flush()
                val end = System.currentTimeMillis() + 90_000
                while (true) {
                    val l = lines.poll(maxOf(1, end - System.currentTimeMillis()), TimeUnit.MILLISECONDS) ?: throw AssertionError("no answer to $op")
                    val j = JSONObject(l)
                    if (j.optLong("id", -1) == id) return j
                }
            }
            when (mode) {
                "seed" -> repeat(args.getString("n")!!.toInt()) { i ->
                    val a = call("create_event", """{"input":{"title":"probe-$i","description":"","startMs":${1_800_000_000_000L + i * 3_600_000L},"endMs":${1_800_003_600_000L + i * 3_600_000L},"allDay":false}}""")
                    if (!a.getBoolean("ok")) out.put("seed_error", a.optString("error"))
                }
                "pair" -> {
                    call("network_state", """{"wifi":true,"ipv4":"10.0.2.15"}""") // no dial without Wi-Fi
                    out.put("pair", call("pairing_accept", JSONObject().put("qr_text", args.getString("qr")).toString()))
                }
                "sync" -> {
                    val peer = args.getString("peer_id")!!
                    call("network_state", """{"wifi":true,"ipv4":"10.0.2.15"}""")
                    call("mdns_event", JSONObject().put("kind", "added").put("instance_name", args.getString("instance"))
                        .put("hosts", org.json.JSONArray().put(args.getString("host"))).put("port", args.getString("port")!!.toInt())
                        .put("interface", "").put("observed_at", System.currentTimeMillis()).put("ttl_ms", 120_000).toString())
                    out.put("sync_now", call("sync_now", JSONObject().put("device_id", peer).toString()))
                    // The warning is raised by the session; give a session started by the discovery event time to finish.
                    val end = System.currentTimeMillis() + 20_000
                    while (System.currentTimeMillis() < end && call("device_info").getJSONObject("result").isNull("restore_warning")) Thread.sleep(500)
                }
                "start" -> {}
                else -> throw AssertionError("unknown probe $mode")
            }
            out.put("device_info", call("device_info"))
        } finally {
            client.stop()
            val end = System.currentTimeMillis() + 20_000
            while (System.currentTimeMillis() < end && coreRunning()) Thread.sleep(200)
            outFile.writeText(out.toString())
        }
    }

    private fun coreRunning(): Boolean =
        (ctx.getSystemService(Context.ACTIVITY_SERVICE) as android.app.ActivityManager).runningAppProcesses
            .any { it.processName == ctx.packageName + ":core" }
}
