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
        nm.createNotificationChannel(NotificationChannel(ATTENTION, "Needs attention", NotificationManager.IMPORTANCE_LOW))
    }

    /** Notifications are on for the app and the user has not blocked this channel (importance NONE) in the system settings. */
    fun deliverable(ctx: Context, channel: String): Boolean {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        ensureChannels(ctx)
        return nm.areNotificationsEnabled() && nm.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    /** False when the channel name is unknown or the user switched notifications off (nothing is posted then). */
    fun post(ctx: Context, channel: String, title: String, body: String, id: Int): Boolean {
        if (channel != REMINDERS && channel != ATTENTION) return false
        ensureChannels(ctx)
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (!deliverable(ctx, channel)) return false
        val open = PendingIntent.getActivity(
            ctx, 0, ctx.packageManager.getLaunchIntentForPackage(ctx.packageName) ?: Intent(),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        nm.notify(id, Notification.Builder(ctx, channel).setSmallIcon(R.drawable.ic_notification)
            .setColor(ctx.getColor(R.color.notification_accent))
            .setContentTitle(title).setContentText(body).setContentIntent(open).setAutoCancel(true).build())
        return true
    }
}
