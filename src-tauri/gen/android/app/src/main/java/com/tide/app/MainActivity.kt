package com.tide.app

import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onResume() {
    super.onResume()
    TidePlugin.instance?.resumed()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    TidePlugin.instance?.attach(this)
    // Back: tell the page (tide://android-back), then do what Android does. WP 6 decides when the page consumes it.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        TidePlugin.instance?.back()
        isEnabled = false
        onBackPressedDispatcher.onBackPressed()
        isEnabled = true
      }
    })
    // Cold start from "open with": the plugin is loaded by now; the page may not listen yet (WP 6 asks again).
    intent?.let { TidePlugin.instance?.shareIn(it) }
  }
}
