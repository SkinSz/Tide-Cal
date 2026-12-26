package com.tide.app

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Driver for scripts/android/check_sync.sh (TD-149 WP 8), not a test: it does nothing unless the script passes
 * `-e advertise <instance name>`. It announces "_tide-sync._tcp" on this device's own address with the given port for
 * `seconds` seconds, as a desktop peer that moved to a new address would. The script maps the port to the real host
 * peer (adb reverse), so the headless job's NsdManager discovery finds an address that the stored one does not give.
 */
class AdvertiseProbe {
    @Test fun advertise() {
        val args = InstrumentationRegistry.getArguments()
        val name = args.getString("advertise")
        assumeTrue("not driven by check_sync.sh", name != null)
        val ctx: Context = InstrumentationRegistry.getInstrumentation().targetContext
        val nsd = ctx.getSystemService(NsdManager::class.java)
        val registered = CountDownLatch(1)
        val info = NsdServiceInfo().apply { serviceName = name; serviceType = "_tide-sync._tcp"; port = args.getString("port")!!.toInt() }
        val l = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(i: NsdServiceInfo) { registered.countDown() }
            override fun onRegistrationFailed(i: NsdServiceInfo, e: Int) { throw AssertionError("registration failed $e") }
            override fun onServiceUnregistered(i: NsdServiceInfo) {}
            override fun onUnregistrationFailed(i: NsdServiceInfo, e: Int) {}
        }
        nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, l)
        if (!registered.await(20, TimeUnit.SECONDS)) throw AssertionError("not registered in 20 s")
        Thread.sleep(args.getString("seconds", "90").toLong() * 1000)
        nsd.unregisterService(l)
        Thread.sleep(1000)
    }
}
