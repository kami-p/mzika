package com.kamip.mzika

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : TauriActivity() {
  private var webView: WebView? = null

  // System folder picker. The chosen folder is turned into a normal path that Rust can scan
  // (the music permission lets the app read audio files anywhere on the shared storage).
  private val folderPicker = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
    if (uri == null) return@registerForActivityResult // cancelled
    val path = treeUriToPath(uri)
    if (path == null) {
      sendPicked("", "PICK A FOLDER ON THE PHONE OR SD CARD", JSONArray())
      return@registerForActivityResult
    }
    // Android's own music index for that folder: works even where listing the folder directly doesn't.
    Thread {
      val files = JSONArray()
      try { audioFilesUnder(path).forEach { files.put(it) } } catch (_: Exception) { }
      sendPicked(path, "", files)
    }.start()
  }

  private fun sendPicked(path: String, error: String, files: JSONArray) {
    val js = "window.__mzikaFolderPicked && window.__mzikaFolderPicked(" +
      JSONObject.quote(path) + "," + JSONObject.quote(error) + "," + files.toString() + ")"
    runOnUiThread { webView?.evaluateJavascript(js, null) }
  }

  // Every audio file the media index knows under `folder` (subfolders included).
  @Suppress("DEPRECATION") // DATA is still filled in and readable with the music permission
  private fun audioFilesUnder(folder: String): List<String> {
    val prefix = folder.trimEnd('/') + "/"
    val out = mutableListOf<String>()
    contentResolver.query(
      MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
      arrayOf(MediaStore.Audio.Media.DATA), null, null, null
    )?.use { c ->
      val col = c.getColumnIndexOrThrow(MediaStore.Audio.Media.DATA)
      while (c.moveToNext()) {
        val p = c.getString(col) ?: continue
        if (p.startsWith(prefix, ignoreCase = true)) out.add(p)
      }
    }
    return out
  }

  private fun musicPermission() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
    Manifest.permission.READ_MEDIA_AUDIO else Manifest.permission.READ_EXTERNAL_STORAGE

  private fun hasMusicPermission() =
    ContextCompat.checkSelfPermission(this, musicPermission()) == PackageManager.PERMISSION_GRANTED

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    requestMusicPermission()
    // Notification / headphone buttons -> the page
    MediaControls.onAction = { action, value ->
      webView?.evaluateJavascript("window.__mzikaMedia && window.__mzikaMedia('$action', $value)", null)
    }
  }

  override fun onPause() {
    super.onPause() // also pauses the WebView
    // ...but keep it running while music plays, so the next song still starts in the background
    if (MediaControls.playing) webView?.onResume()
  }

  override fun onDestroy() {
    if (isFinishing) MediaControls.release(this)
    super.onDestroy()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView = webView
    // Let the next song start by itself (WebView otherwise needs a tap for every play()).
    webView.settings.mediaPlaybackRequiresUserGesture = false
    // Zoomed out to fit the page's 720 px layout (index.html), with zoom turned off,
    // and the same size text whatever the phone's font size setting is.
    webView.settings.useWideViewPort = true
    webView.settings.loadWithOverviewMode = true
    webView.settings.setSupportZoom(false)
    webView.settings.builtInZoomControls = false
    webView.settings.displayZoomControls = false
    webView.settings.textZoom = 100
    // Small bridge the web side calls: window.MzikaAndroid.pickFolder()
    webView.addJavascriptInterface(Bridge(), "MzikaAndroid")
  }

  inner class Bridge {
    // What is playing, for the notification / lock screen. Empty title = nothing.
    @JavascriptInterface
    fun mediaUpdate(title: String, artist: String, playing: Boolean, duration: Double, position: Double, speed: Double) {
      MediaControls.update(this@MainActivity, title, artist, playing, duration, position, speed)
    }

    @JavascriptInterface
    fun mediaCover(title: String, base64: String) {
      MediaControls.setCover(this@MainActivity, title, base64)
    }

    @JavascriptInterface
    fun pickFolder() {
      runOnUiThread {
        if (!hasMusicPermission()) {
          ActivityCompat.requestPermissions(this@MainActivity, arrayOf(musicPermission()), 1)
          sendPicked("", "ALLOW MUSIC ACCESS, THEN TRY AGAIN", JSONArray())
        } else {
          folderPicker.launch(null)
        }
      }
    }
  }

  // content://com.android.externalstorage.documents/tree/primary%3AMusic%2FRap -> /storage/emulated/0/Music/Rap
  private fun treeUriToPath(uri: Uri): String? {
    val docId = DocumentsContract.getTreeDocumentId(uri) ?: return null // "primary:Music/Rap"
    val storage = Environment.getExternalStorageDirectory().absolutePath
    when (uri.authority) {
      "com.android.externalstorage.documents" -> {
        val volume = docId.substringBefore(':')
        val relative = docId.substringAfter(':', "").trim('/')
        val base = if (volume.equals("primary", ignoreCase = true)) storage
          else "/storage/$volume" // SD card or USB drive, e.g. /storage/1A2B-3C4D
        return if (relative.isEmpty()) base else "$base/$relative"
      }
      // "Downloads" shortcut in the picker
      "com.android.providers.downloads.documents" -> return when {
        docId == "downloads" -> "$storage/${Environment.DIRECTORY_DOWNLOADS}"
        docId.startsWith("raw:") -> docId.removePrefix("raw:").takeIf { it.startsWith("/storage/") }
        else -> null
      }
      else -> return null
    }
  }

  // Ask once for access to the music on the phone. The web side rescans when the app regains focus.
  private fun requestMusicPermission() {
    val wanted = mutableListOf(musicPermission())
    if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q) wanted.add(Manifest.permission.WRITE_EXTERNAL_STORAGE) // saving songs
    val missing = wanted.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
    if (missing.isNotEmpty()) ActivityCompat.requestPermissions(this, missing.toTypedArray(), 1)
  }
}
