package com.kamip.mzika

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.DocumentsContract
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var webView: WebView? = null

  // System folder picker. The chosen folder is turned into a normal path that Rust can scan
  // (the music permission lets the app read audio files anywhere on the shared storage).
  private val folderPicker = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
    val path = uri?.let { treeUriToPath(it) }
    val error = when {
      uri == null -> ""                       // cancelled
      path == null -> "PICK A FOLDER ON THE PHONE OR SD CARD"
      else -> ""
    }
    val js = "window.__mzikaFolderPicked && window.__mzikaFolderPicked(" +
      JSONObject.quote(path ?: "") + "," + JSONObject.quote(error) + ")"
    runOnUiThread { webView?.evaluateJavascript(js, null) }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    requestMusicPermission()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    // Let the next song start by itself (WebView otherwise needs a tap for every play()).
    webView.settings.mediaPlaybackRequiresUserGesture = false
    // Small bridge the web side calls: window.MzikaAndroid.pickFolder()
    webView.addJavascriptInterface(Bridge(), "MzikaAndroid")
  }

  inner class Bridge {
    @JavascriptInterface
    fun pickFolder() {
      runOnUiThread { folderPicker.launch(null) }
    }
  }

  // content://com.android.externalstorage.documents/tree/primary%3AMusic%2FRap -> /storage/emulated/0/Music/Rap
  private fun treeUriToPath(uri: Uri): String? {
    if (uri.authority != "com.android.externalstorage.documents") return null
    val docId = DocumentsContract.getTreeDocumentId(uri) ?: return null // "primary:Music/Rap"
    val volume = docId.substringBefore(':')
    val relative = docId.substringAfter(':', "")
    val base = if (volume.equals("primary", ignoreCase = true))
      Environment.getExternalStorageDirectory().absolutePath
    else
      "/storage/$volume" // SD card or USB drive, e.g. /storage/1A2B-3C4D
    return if (relative.isEmpty()) base else "$base/$relative"
  }

  // Ask once for access to the music on the phone. The web side rescans when the app regains focus.
  private fun requestMusicPermission() {
    val permission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
      Manifest.permission.READ_MEDIA_AUDIO
    else
      Manifest.permission.READ_EXTERNAL_STORAGE
    if (ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED) {
      ActivityCompat.requestPermissions(this, arrayOf(permission), 1)
    }
  }
}
