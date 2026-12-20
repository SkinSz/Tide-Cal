package com.tide.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

/**
 * One exact alarm for the earliest reminder (TD-149 section 6.2). Works with no core running: the receivers read the
 * cached fire list that the core writes after every data change (WP 7 produces it; WP 3b only defines it).
 *
 * Fire-list file: <noBackupFilesDir>/reminder_fires.json, UTF-8 JSON, the `reminders_upcoming` result of WP 4:
 *   {"fires":[{"at_ms":Long,"schedule_key":String,"event_id":String,"ends_at_ms":Long,"summary":String,"body":String,"missed":Boolean}, ...]}
 * ascending by at_ms. A missing or unreadable file means "nothing to fire": nothing is armed, nothing is posted.
 *
 * Delivered marker (WP 4 hand-over): <noBackupFilesDir>/delivered/<sha256 hex of schedule_key>.json with
 * schedule_key, event_id, ends_at_ms, delivered_at_ms and posted (true: the notification was posted; false: it was not,
 * for example because the user has not allowed notifications, so WP 7 can show it as missed and ask for the permission);
 * written under a temp name, fsynced, renamed. The core imports and deletes these files; a fire whose marker exists is
 * never posted or armed again.
 */
object ReminderAlarm {
    const val TAG = "TideReminders"
    const val FIRES_FILE = "reminder_fires.json"
    const val DELIVERED_DIR = "delivered"
    private const val REQUEST_CODE = 7001

    class Fire(val atMs: Long, val key: String, val eventId: String, val endsAtMs: Long, val summary: String, val body: String)

    fun firesFile(ctx: Context) = File(ctx.noBackupFilesDir, FIRES_FILE)

    fun hash(key: String): String =
        MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun delivered(ctx: Context, key: String) = File(File(ctx.noBackupFilesDir, DELIVERED_DIR), hash(key) + ".json")

    /** Undelivered fires from the file, ascending; empty when the file is missing or damaged. */
    fun readFires(ctx: Context): List<Fire> = try {
        val a = JSONObject(firesFile(ctx).readText()).getJSONArray("fires")
        (0 until a.length()).map { a.getJSONObject(it) }.map {
            Fire(it.getLong("at_ms"), it.getString("schedule_key"), it.optString("event_id"), it.optLong("ends_at_ms"),
                it.optString("summary"), it.optString("body"))
        }.filter { !delivered(ctx, it.key).exists() }.sortedBy { it.atMs }
    } catch (e: Exception) {
        if (firesFile(ctx).exists()) Log.w(TAG, "fire list unreadable: ${e.message}")
        emptyList()
    }

    private fun pending(ctx: Context, atMs: Long, token: String): PendingIntent =
        PendingIntent.getBroadcast(
            ctx, REQUEST_CODE,
            Intent(ctx, AlarmReceiver::class.java).putExtra("at_ms", atMs).putExtra("token", token),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    fun arm(ctx: Context, atMs: Long, token: String) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        val pi = pending(ctx, atMs, token)
        // Android 12/12L: the permission may be missing; an inexact alarm (up to an hour late) is the fallback.
        if (Build.VERSION.SDK_INT >= 33 || am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi)
        else { Log.w(TAG, "exact alarms not allowed, inexact fallback"); am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi) }
        Log.i(TAG, "alarm armed at $atMs token=$token")
    }

    fun cancel(ctx: Context) {
        ctx.getSystemService(AlarmManager::class.java).cancel(pending(ctx, 0, ""))
        Log.i(TAG, "alarm cancelled")
    }

    /**
     * Arms the earliest undelivered fire of the file (only one later than `after` when given); cancels the alarm when
     * there is none.
     */
    fun rearm(ctx: Context, token: String, after: Long = Long.MIN_VALUE) {
        val next = readFires(ctx).firstOrNull { it.atMs > after }
        if (next == null) cancel(ctx) else arm(ctx, next.atMs, token)
    }

    /** Test seam: replaced in tests only. */
    internal var poster: (Context, String, String, String, Int) -> Boolean = Notifications::post

    private fun markDelivered(ctx: Context, f: Fire, posted: Boolean) {
        val dir = File(ctx.noBackupFilesDir, DELIVERED_DIR).apply { mkdirs() }
        val tmp = File(dir, hash(f.key) + ".tmp")
        FileOutputStream(tmp).use {
            it.write(JSONObject().put("schedule_key", f.key).put("event_id", f.eventId).put("ends_at_ms", f.endsAtMs)
                .put("delivered_at_ms", System.currentTimeMillis()).put("posted", posted).toString().toByteArray())
            it.fd.sync()
        }
        if (!tmp.renameTo(delivered(ctx, f.key))) throw java.io.IOException("cannot rename the delivered marker")
    }

    /**
     * Posts every due undelivered fire, then arms the next one. Returns how many were posted. Post first, then mark
     * (with the result), so a refused notification is recorded as unposted and not silently lost. Nothing may stop the
     * re-arm: it only looks at fires later than now, so a marker that could not be written cannot make the alarm loop.
     */
    fun fireDue(ctx: Context): Int {
        val now = System.currentTimeMillis()
        var posted = 0
        try {
            for (f in readFires(ctx).filter { it.atMs <= now }) {
                val ok = try { poster(ctx, Notifications.REMINDERS, f.summary, f.body, hash(f.key).take(7).toInt(16)) }
                    catch (e: Exception) { Log.e(TAG, "post failed: ${e.message}"); false }
                try { markDelivered(ctx, f, ok) } catch (e: Exception) { Log.e(TAG, "marker not written for ${f.eventId}: ${e.message}") }
                if (ok) posted++
            }
        } finally {
            try { rearm(ctx, "after-fire", after = now) } catch (e: Exception) { Log.e(TAG, "re-arm failed: ${e.message}") }
        }
        return posted
    }
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, i: Intent) {
        val n = ReminderAlarm.fireDue(ctx)
        Log.i(ReminderAlarm.TAG, "alarm fired scheduled=${i.getLongExtra("at_ms", 0)} token=${i.getStringExtra("token")} posted=$n")
    }
}

/** Boot, app update, clock and time-zone changes drop or shift alarms: arm again from the file. */
class RearmReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, i: Intent) {
        Log.i(ReminderAlarm.TAG, "rearm after ${i.action}")
        ReminderAlarm.rearm(ctx, i.action ?: "rearm")
    }
}
