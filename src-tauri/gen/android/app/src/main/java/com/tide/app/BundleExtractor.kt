package com.tide.app

import android.content.Context
import android.content.pm.PackageManager
import android.system.Os
import android.system.OsConstants
import java.io.File
import java.io.FileOutputStream

/** Copies the bundle assets (core/ and the loader) once per installed app version into the no-backup folder. */
object BundleExtractor {
    /** Returns the folder holding `android_loader.mjs` and `core/`. */
    fun ensure(ctx: Context): File {
        val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
        // lastUpdateTime changes with every install, so a rebuilt debug APK with the same version code is re-extracted too.
        val key = "${info.longVersionCode}-${info.lastUpdateTime}"
        val root = File(ctx.noBackupFilesDir, "bundle")
        val target = File(root, key)
        if (target.isDirectory) return target
        root.deleteRecursively()
        val tmp = File(root, "$key.tmp").apply { mkdirs() }
        copy(ctx, "core", File(tmp, "core"))
        copy(ctx, "android_loader.mjs", File(tmp, "android_loader.mjs"))
        fsyncDir(tmp)
        // Renaming last makes "folder exists" mean "extraction finished"; every file and folder is on disk before that.
        check(tmp.renameTo(target)) { "cannot publish the bundle folder" }
        fsyncDir(root)
        return target
    }

    private fun copy(ctx: Context, name: String, dst: File) {
        val kids = ctx.assets.list(name)
        if (kids.isNullOrEmpty()) {
            dst.parentFile?.mkdirs()
            ctx.assets.open(name).use { i -> FileOutputStream(dst).use { o -> i.copyTo(o); o.fd.sync() } }
        } else {
            dst.mkdirs()
            for (k in kids) copy(ctx, "$name/$k", File(dst, k))
            fsyncDir(dst)
        }
    }

    private fun fsyncDir(d: File) {
        val fd = Os.open(d.path, OsConstants.O_RDONLY, 0)
        try { Os.fsync(fd) } finally { Os.close(fd) }
    }
}
