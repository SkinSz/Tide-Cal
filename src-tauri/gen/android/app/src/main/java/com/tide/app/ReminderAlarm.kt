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
 *   {"fires":[{"at_ms":Long,"schedule_key":String,"event_id":String,"ends_at_ms":Long,"summary":String,"body":String,"missed":Boolean,
 *   "missed_summary":String,"missed_body":String}, ...]}
 * The receiver words a fire as missed when the list says so or when it posts more than ON_TIME_MS after at_ms
 * (DC-22 B.3; the list is built before the phone is off or in Doze, so it cannot know).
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
    /** DC-22 B.3: the check interval of the desktop tick; later than this is "missed". */
    const val ON_TIME_MS = 30_000L
    /** Present while the last arm had to be inexact (Android 12/12L without the permission): the page reads it for its hint. */
    const val INEXACT_FILE = "exact_alarm_missing"

    class Fire(
        val atMs: Long, val key: String, val eventId: String, val endsAtMs: Long, val summary: String, val body: String,
        val missed: Boolean = false, val missedSummary: String = "", val missedBody: String = "",
    )

    /** Title and text to post at [now]: the missed wording when the list says missed or the post is later than ON_TIME_MS. */
    fun wording(f: Fire, now: Long): Pair<String, String> =
        if ((f.missed || now - f.atMs > ON_TIME_MS) && f.missedSummary.isNotEmpty()) f.missedSummary to f.missedBody else f.summary to f.body

    /** False when the system does not allow exact alarms for the app (Android 12/12L: user has not allowed "Alarms & reminders"; also if a newer system did not grant the permission). */
    fun canExact(ctx: Context): Boolean = ctx.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

    fun firesFile(ctx: Context) = File(ctx.noBackupFilesDir, FIRES_FILE)

    fun hash(key: String): String =
        MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun delivered(ctx: Context, key: String) = File(File(ctx.noBackupFilesDir, DELIVERED_DIR), hash(key) + ".json")

    /** Undelivered fires from the file, ascending; empty when the file is missing or damaged. */
    fun readFires(ctx: Context): List<Fire> = try {
        // The marker names are listed BEFORE the list is read: the core writes the new list first and deletes markers after,
        // so a key whose marker is gone is already absent from a list read afterwards (no second post of an imported key).
        val markers = File(ctx.noBackupFilesDir, DELIVERED_DIR).list()?.toSet() ?: emptySet()
        val a = JSONObject(firesFile(ctx).readText()).getJSONArray("fires")
        (0 until a.length()).map { a.getJSONObject(it) }.map {
            Fire(it.getLong("at_ms"), it.getString("schedule_key"), it.optString("event_id"), it.optLong("ends_at_ms"),
                it.optString("summary"), it.optString("body"), it.optBoolean("missed"), it.optString("missed_summary"), it.optString("missed_body"))
        }.filter { (hash(it.key) + ".json") !in markers }.sortedBy { it.atMs }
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
        val flag = File(ctx.noBackupFilesDir, INEXACT_FILE)
        val exact = canExact(ctx) && try { am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi); true }
            catch (e: SecurityException) { Log.w(TAG, "exact alarm refused: ${e.message}"); false }
        if (exact) flag.delete()
        else { Log.w(TAG, "exact alarms not allowed, inexact fallback"); am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, atMs, pi); flag.writeText("1") }
        Log.i(TAG, "alarm armed at $atMs token=$token")
    }

    fun cancel(ctx: Context) {
        ctx.getSystemService(AlarmManager::class.java).cancel(pending(ctx, 0, ""))
        File(ctx.noBackupFilesDir, INEXACT_FILE).delete() // no alarm, so no "may be late" warning
        Log.i(TAG, "alarm cancelled")
    }

    /**
     * Arms the earliest undelivered fire of the file (only one later than `after` when given); cancels the alarm when
     * there is none.
     */
    fun rearm(ctx: Context, token: String, after: Long = Long.MIN_VALUE) = locked(ctx) { rearmLocked(ctx, token, after) }

    /** The core announced a new fire list. No lower bound: an overdue undelivered fire goes off at once (worded missed, DC-22 D1). */
    fun rearmFromCore(ctx: Context) = rearm(ctx, "core-updated")

    private fun rearmLocked(ctx: Context, token: String, after: Long) {
        val next = readFires(ctx).firstOrNull { it.atMs > after }
        if (next == null) cancel(ctx) else arm(ctx, next.atMs, token)
    }

    /**
     * The :core process and the main-process receivers both read the list and set the one alarm; without this lock a
     * stale read can arm an old fire over a newer one (or cancel it). Thread lock inside the process, file lock across.
     */
    private val threadLock = Any()
    fun <T> locked(ctx: Context, body: () -> T): T = synchronized(threadLock) {
        java.io.RandomAccessFile(File(ctx.noBackupFilesDir, "alarm.lock"), "rw").use { raf -> raf.channel.lock().use { body() } }
    }

    /** Debug builds only (T-REM): one line per post attempt, append-only, so a second post of the same id is still counted. */
    private fun debugLog(ctx: Context, line: String) {
        if (!BuildConfig.DEBUG) return
        try { File(ctx.noBackupFilesDir, "reminder_receiver.log").appendText("${System.currentTimeMillis()} $line\n") } catch (_: Exception) {}
    }

    /** Test seam: replaced in tests only. */
    internal var poster: (Context, String, String, String, Int) -> Boolean = Notifications::post

    /** [discarded]: the event had ended, so nothing was shown on purpose (no "posted" field: not a refused notification, TD-158). */
    private fun markDelivered(ctx: Context, f: Fire, posted: Boolean, discarded: Boolean = false) {
        val dir = File(ctx.noBackupFilesDir, DELIVERED_DIR).apply { mkdirs() }
        val tmp = File(dir, hash(f.key) + ".tmp")
        FileOutputStream(tmp).use {
            it.write(JSONObject().put("schedule_key", f.key).put("event_id", f.eventId).put("ends_at_ms", f.endsAtMs)
                .put("delivered_at_ms", System.currentTimeMillis()).apply { if (discarded) put("discarded", true) else put("posted", posted) }.toString().toByteArray())
            it.fd.sync()
        }
        if (!tmp.renameTo(delivered(ctx, f.key))) throw java.io.IOException("cannot rename the delivered marker")
    }

    /**
     * Posts every due undelivered fire, then arms the next one. Returns how many were posted. Post first, then mark
     * (with the result), so a refused notification is recorded as unposted and not silently lost. Nothing may stop the
     * re-arm: it only looks at fires later than now, so a marker that could not be written cannot make the alarm loop.
     */
    fun fireDue(ctx: Context): Int = locked(ctx) { fireDueLocked(ctx) }

    private fun fireDueLocked(ctx: Context): Int {
        val now = System.currentTimeMillis()
        var posted = 0
        try {
            for (f in readFires(ctx).filter { it.atMs <= now }) {
                // DC-22 D1: a reminder whose event has already ended (phone was off) is dropped, as on the desktop.
                if (f.endsAtMs in 1..now) { // same rule as the desktop: shown only while the end is still ahead (a list without ends_at_ms reads 0: never discarded)
                    try { markDelivered(ctx, f, false, discarded = true) } catch (e: Exception) { Log.e(TAG, "marker not written for ${f.eventId}: ${e.message}") }
                    debugLog(ctx, "key=${hash(f.key)} at=${f.atMs} discarded=true")
                    continue
                }
                val (title, text) = wording(f, now)
                val ok = try { poster(ctx, Notifications.REMINDERS, title, text, hash(f.key).take(7).toInt(16)) }
                    catch (e: Exception) { Log.e(TAG, "post failed: ${e.message}"); false }
                try { markDelivered(ctx, f, ok) } catch (e: Exception) { Log.e(TAG, "marker not written for ${f.eventId}: ${e.message}") }
                if (ok) posted++
                debugLog(ctx, "key=${hash(f.key)} at=${f.atMs} posted=$ok missed=${title != f.summary}")
            }
        } finally {
            try { rearmLocked(ctx, "after-fire", now) } catch (e: Exception) { Log.e(TAG, "re-arm failed: ${e.message}") }
        }
        return posted
    }
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, i: Intent) {
        val now = System.currentTimeMillis()
        val n = try { ReminderAlarm.fireDue(ctx) } catch (e: Exception) {
            Log.e(ReminderAlarm.TAG, "fireDue failed: ${e.message}")
            try { ReminderAlarm.rearm(ctx, "after-fire-failed", after = now) } catch (e2: Exception) { Log.e(ReminderAlarm.TAG, "re-arm failed: ${e2.message}") }
            -1
        }
        Log.i(ReminderAlarm.TAG, "alarm fired scheduled=${i.getLongExtra("at_ms", 0)} token=${i.getStringExtra("token")} posted=$n")
    }
}

/** Boot, app update, clock and time-zone changes drop or shift alarms: arm again from the file. */
class RearmReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, i: Intent) {
        Log.i(ReminderAlarm.TAG, "rearm after ${i.action}")
        try { ReminderAlarm.rearm(ctx, i.action ?: "rearm") } catch (e: Exception) { Log.e(ReminderAlarm.TAG, "re-arm failed: ${e.message}") }
    }
}
