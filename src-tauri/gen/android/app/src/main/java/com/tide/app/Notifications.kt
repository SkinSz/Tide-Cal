package com.tide.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

/** The two notification channels of TD-149 WP 3 and the one place that posts to them. */
object Notifications {
    const val REMINDERS = "reminders"
    const val ATTENTION = "attention"

    fun ensureChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(REMINDERS, "Reminders", NotificationManager.IMPORTANCE_HIGH))
        nm.createNotificationChannel(NotificationChannel(ATTENTION, "Needs attention", NotificationManager.IMPORTANCE_DEFAULT))
    }

    /** False when the channel name is unknown or the user switched notifications off (nothing is posted then). */
    fun post(ctx: Context, channel: String, title: String, body: String, id: Int): Boolean {
        if (channel != REMINDERS && channel != ATTENTION) return false
        ensureChannels(ctx)
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (!nm.areNotificationsEnabled()) return false
        val open = PendingIntent.getActivity(
            ctx, 0, ctx.packageManager.getLaunchIntentForPackage(ctx.packageName) ?: Intent(),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        nm.notify(id, Notification.Builder(ctx, channel).setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title).setContentText(body).setContentIntent(open).setAutoCancel(true).build())
        return true
    }
}
