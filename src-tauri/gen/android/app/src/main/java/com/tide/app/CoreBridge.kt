package com.tide.app

/** Hands the core channel to the Rust shell (main process, libapp_lib.so). Rust owns the descriptor from then on. */
object CoreBridge {
    init { System.loadLibrary("app_lib") }
    @JvmStatic external fun nativeAttach(fd: Int)
}
