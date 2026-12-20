package com.tide.app

/** JNI of the ":core" process only (libtidecore.so, cpp/tidecore.cpp). */
object NativeCore {
    init { System.loadLibrary("tidecore") }
    @JvmStatic external fun pipe(): IntArray?
    /** Blocks until Node's event loop ends. A second call in one process returns -100. */
    @JvmStatic external fun startNode(libnodePath: String, args: Array<String>): Int
}
