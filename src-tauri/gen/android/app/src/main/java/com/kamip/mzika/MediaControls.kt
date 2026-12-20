package com.kamip.mzika

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Base64

/**
 * Music controls outside the app: the media notification, the lock screen and
 * headphone / Bluetooth buttons. The web page tells us what is playing
 * (update / setCover) and we send the button presses back to it (onAction).
 */
object MediaControls {
  var onAction: ((action: String, value: Double) -> Unit)? = null

  var session: MediaSession? = null
  var title = ""
  var artist = ""
  var playing = false
  var cover: Bitmap? = null
  private var duration = 0.0
  private var position = 0.0
  private var speed = 1f
  private var pendingCover: Pair<String, Bitmap?>? = null // cover that arrived before its song
  private val main = Handler(Looper.getMainLooper())

  private fun ensureSession(ctx: Context): MediaSession =
    session ?: MediaSession(ctx.applicationContext, "Mzika").also { s ->
      s.setCallback(object : MediaSession.Callback() {
        override fun onPlay() = send("play")
        override fun onPause() = send("pause")
        override fun onStop() = send("pause")
        override fun onSkipToNext() = send("next")
        override fun onSkipToPrevious() = send("prev")
        override fun onSeekTo(pos: Long) = send("seek", pos / 1000.0)
      })
      session = s
    }

  fun send(action: String, value: Double = 0.0) {
    main.post { onAction?.invoke(action, value) }
  }

  /** Called by the page whenever the song, play/pause, position or speed changes. */
  fun update(ctx: Context, title: String, artist: String, playing: Boolean, duration: Double, position: Double, speed: Double) {
    main.post {
      val songChanged = title != this.title
      this.title = title; this.artist = artist; this.playing = playing
      this.duration = duration; this.position = position; this.speed = speed.toFloat()
      if (songChanged) {
        cover = pendingCover?.takeIf { it.first == title }?.second
        pendingCover = null
      }
      if (title.isEmpty()) return@post close(ctx)
      val s = ensureSession(ctx)
      s.isActive = true
      pushMetadata(s)
      s.setPlaybackState(
        PlaybackState.Builder()
          .setActions(
            PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
              PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS or
              PlaybackState.ACTION_SEEK_TO or PlaybackState.ACTION_STOP
          )
          .setState(
            if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
            (position * 1000).toLong(), if (playing) this.speed else 0f, SystemClock.elapsedRealtime()
          )
          .build()
      )
      MediaService.refresh(ctx)
    }
  }

  /** Cover art as base64 (empty = no cover). */
  fun setCover(ctx: Context, forTitle: String, base64: String) {
    val bmp = if (base64.isEmpty()) null else try {
      val bytes = Base64.decode(base64, Base64.DEFAULT)
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { scale(it, 512) }
    } catch (_: Exception) { null }
    main.post {
      if (forTitle != title) { pendingCover = forTitle to bmp; return@post } // its song isn't known yet
      cover = bmp
      session?.let { pushMetadata(it) }
      MediaService.refresh(ctx)
    }
  }

  private fun pushMetadata(s: MediaSession) {
    s.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, (duration * 1000).toLong())
        .apply { cover?.let { putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) } }
        .build()
    )
  }

  private fun scale(b: Bitmap, max: Int): Bitmap {
    val big = maxOf(b.width, b.height)
    if (big <= max) return b
    val f = max.toFloat() / big
    return Bitmap.createScaledBitmap(b, (b.width * f).toInt().coerceAtLeast(1), (b.height * f).toInt().coerceAtLeast(1), true)
  }

  /** Close button / app closed: pause, hide the notification. */
  fun close(ctx: Context) {
    if (playing) send("pause")
    playing = false
    session?.isActive = false
    ctx.stopService(Intent(ctx, MediaService::class.java))
  }

  fun release(ctx: Context) {
    close(ctx)
    session?.release()
    session = null
  }
}

/** Keeps the app alive while music plays in the background and shows the media notification. */
class MediaService : Service() {
  companion object {
    private const val CHANNEL = "playback"
    private const val NOTIFICATION_ID = 1
    const val ACTION_PREV = "com.kamip.mzika.PREV"
    const val ACTION_TOGGLE = "com.kamip.mzika.TOGGLE"
    const val ACTION_NEXT = "com.kamip.mzika.NEXT"
    const val ACTION_CLOSE = "com.kamip.mzika.CLOSE"

    private var instance: MediaService? = null

    fun refresh(ctx: Context) {
      instance?.let { it.show(); return }
      // Not running (first song, or closed): start it only once music actually plays.
      if (!MediaControls.playing) return
      try {
        val i = Intent(ctx, MediaService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i) else ctx.startService(i)
      } catch (_: Exception) { }
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val ch = NotificationChannel(CHANNEL, "Now playing", NotificationManager.IMPORTANCE_LOW)
      ch.setShowBadge(false)
      getSystemService(NotificationManager::class.java).createNotificationChannel(ch)
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    show() // must go to the foreground right away
    when (intent?.action) {
      ACTION_PREV -> MediaControls.send("prev")
      ACTION_NEXT -> MediaControls.send("next")
      ACTION_TOGGLE -> MediaControls.send(if (MediaControls.playing) "pause" else "play")
      ACTION_CLOSE -> MediaControls.close(this)
    }
    return START_NOT_STICKY
  }

  fun show() {
    val n = build()
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
        startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
      else
        startForeground(NOTIFICATION_ID, n)
    } catch (_: Exception) {
      getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, n)
    }
  }

  private fun action(icon: Int, label: String, act: String): Notification.Action {
    val i = Intent(this, MediaService::class.java).setAction(act)
    val pi = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
      PendingIntent.getForegroundService(this, act.hashCode(), i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    else
      PendingIntent.getService(this, act.hashCode(), i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    return Notification.Action.Builder(Icon.createWithResource(this, icon), label, pi).build()
  }

  @Suppress("DEPRECATION")
  private fun build(): Notification {
    val open = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
    val b = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
    val style = Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2)
    MediaControls.session?.let { style.setMediaSession(it.sessionToken) }
    return b
      .setSmallIcon(R.drawable.ic_stat_music)
      .setContentTitle(MediaControls.title.ifEmpty { "Mzika" })
      .setContentText(MediaControls.artist)
      .setLargeIcon(MediaControls.cover)
      .setContentIntent(open)
      .setDeleteIntent(
        PendingIntent.getService(this, 99, Intent(this, MediaService::class.java).setAction(ACTION_CLOSE), PendingIntent.FLAG_IMMUTABLE)
      )
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setOngoing(MediaControls.playing)
      .addAction(action(android.R.drawable.ic_media_previous, "Previous", ACTION_PREV))
      .addAction(
        if (MediaControls.playing) action(android.R.drawable.ic_media_pause, "Pause", ACTION_TOGGLE)
        else action(android.R.drawable.ic_media_play, "Play", ACTION_TOGGLE)
      )
      .addAction(action(android.R.drawable.ic_media_next, "Next", ACTION_NEXT))
      .addAction(action(android.R.drawable.ic_menu_close_clear_cancel, "Close", ACTION_CLOSE))
      .setStyle(style)
      .build()
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    MediaControls.close(this) // app swiped away from recents
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    instance = null
    super.onDestroy()
  }
}
