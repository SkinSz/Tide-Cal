package com.tide.app

import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onResume() {
    super.onResume()
    TidePlugin.foreground = true
    TidePlugin.instance?.resumed()
  }

  override fun onPause() {
    TidePlugin.foreground = false
    TidePlugin.instance?.paused()
    super.onPause()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    TidePlugin.instance?.attach(this)
    // Window insets for the page (DC-29 4.2b): system bars and cutout, and the keyboard, in dp.
    ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val d = v.resources.displayMetrics.density.toDouble()
      TidePlugin.instance?.insetsChanged(bars.top / d, bars.bottom / d, bars.left / d, bars.right / d, ime / d)
      ViewCompat.onApplyWindowInsets(v, insets)
    }
    // Back (DC-29 4.19): the page decides (window.__tideBack). It closes a sheet or the drawer and answers true;
    // when nothing is open it answers false and Android does what it always does: leave the app.
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val leave = {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
        val plugin = TidePlugin.instance
        if (plugin == null) leave() else plugin.askPageBack { handled -> if (!handled) leave() }
      }
    })
    // Cold start from "open with": the plugin is loaded by now; the page may not listen yet (WP 6 asks again).
    intent?.let { TidePlugin.instance?.shareIn(it) }
  }
}
