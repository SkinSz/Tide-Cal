package com.tide.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities

/** What the core needs to know about the network (TD-149 WP 4, op network_state): Wi-Fi only, and its first IPv4 address. */
object Wifi {
    class State(val connected: Boolean, val ipv4: String?)

    fun state(ctx: Context): State {
        val cm = ctx.getSystemService(ConnectivityManager::class.java)
        val n = cm.activeNetwork
        val caps = n?.let { cm.getNetworkCapabilities(it) }
        val connected = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        val ip = if (connected) cm.getLinkProperties(n)?.linkAddresses?.map { it.address }
            ?.firstOrNull { it is java.net.Inet4Address }?.hostAddress else null
        return State(connected, ip)
    }
}
