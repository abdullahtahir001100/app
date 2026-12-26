package com.zenvora.agent.service

import android.app.Notification
import android.graphics.Bitmap
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Icon
import android.os.Build
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Base64
import com.zenvora.agent.manager.EventQueue
import org.json.JSONObject
import java.io.ByteArrayOutputStream

class ZenvoraNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        super.onListenerConnected()
        SessionPinger.requestFlush(applicationContext)
        KeepAlive.startService(applicationContext)
        ConnectionHealer.heal(applicationContext, "notification_listener")
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        if (sbn.packageName == packageName) return
        val notif = sbn.notification ?: return
        val extras = notif.extras
        val title = extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
            ?: extras?.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString()
            ?: ""
        val fullMessage = extractFullMessage(extras, title)
        val picture = extractPicture(notif)

        // Skip empty group-summary placeholders (e.g. "2 new messages") when child notifications carry the real content
        val isGroupSummary = (notif.flags and Notification.FLAG_GROUP_SUMMARY) != 0
        if (isGroupSummary && fullMessage.isBlank() && picture == null) return

        val item = JSONObject().apply {
            put("app", sbn.packageName)
            put("title", title)
            put("message", fullMessage)
            put("category", notif.category ?: "")
            put("timestamp", sbn.postTime)
            encodeBitmap(picture)?.let { put("image", it) }
            encodeBitmap(extractIcon(notif), maxSide = 96)?.let { put("icon", it) }
        }
        EventQueue.add(applicationContext, "FETCH_SYSTEM_NOTIFICATIONS", item)
        SessionPinger.requestFlushDebounced(applicationContext)
        KeepAlive.startService(applicationContext)
        sink?.invoke(item)
    }

    private fun extractFullMessage(extras: android.os.Bundle?, title: String): String {
        if (extras == null) return ""
        val lines = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 24) {
            try {
                @Suppress("DEPRECATION")
                val msgs = extras.getParcelableArray(Notification.EXTRA_MESSAGES)
                if (msgs != null) {
                    for (m in msgs) {
                        val b = m as? android.os.Bundle ?: continue
                        val txt = b.getCharSequence("text")?.toString()?.trim().orEmpty()
                        val sender = b.getCharSequence("sender")?.toString()?.trim()
                            ?: if (Build.VERSION.SDK_INT >= 28) {
                                @Suppress("DEPRECATION")
                                (b.getParcelable<android.app.Person>("sender_person"))?.name?.toString()?.trim()
                            } else null
                        val hasMedia = @Suppress("DEPRECATION") (b.getParcelable<android.net.Uri>("uri") != null)
                        val body = when {
                            txt.isNotBlank() && hasMedia -> "$txt [Photo]"
                            txt.isNotBlank() -> txt
                            hasMedia -> "[Photo]"
                            else -> ""
                        }
                        if (body.isNotBlank()) {
                            val line = if (!sender.isNullOrBlank() && !sender.equals(title, true)) "$sender: $body" else body
                            lines.add(line)
                        }
                    }
                }
            } catch (_: Exception) {
            }
        }
        if (lines.isNotEmpty()) return lines.joinToString("\n")

        @Suppress("DEPRECATION")
        val textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
        if (textLines != null && textLines.isNotEmpty()) {
            val joined = textLines.mapNotNull { it?.toString()?.trim()?.takeIf { s -> s.isNotBlank() } }.joinToString("\n")
            if (joined.isNotBlank()) return joined
        }

        val big = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
        return if (big.length > text.length) big else text
    }

    private fun extractPicture(notification: Notification?): Bitmap? {
        if (notification == null) return null
        val extras = notification.extras ?: return null
        // 1. BigPictureStyle image
        val picture = extras.get(Notification.EXTRA_PICTURE)
        when (picture) {
            is Bitmap -> return picture
            is Icon -> if (Build.VERSION.SDK_INT >= 23) {
                iconToBitmap(picture)?.let { return it }
            }
        }
        // 2. MessagingStyle media attachments (WhatsApp / Telegram / Messenger sent photos) — check BEFORE largeIcon!
        if (Build.VERSION.SDK_INT >= 24) {
            try {
                @Suppress("DEPRECATION")
                val msgs = extras.getParcelableArray(Notification.EXTRA_MESSAGES)
                if (msgs != null) {
                    for (m in msgs.reversed()) {
                        val b = m as? android.os.Bundle ?: continue
                        @Suppress("DEPRECATION")
                        val uri = b.getParcelable<android.net.Uri>("uri") ?: continue
                        val mime = b.getString("type").orEmpty()
                        if (mime.isEmpty() || mime.startsWith("image/")) {
                            contentResolver.openInputStream(uri)?.use { stream ->
                                val bmp = android.graphics.BitmapFactory.decodeStream(stream)
                                if (bmp != null) return bmp
                            }
                        }
                    }
                }
            } catch (_: Exception) {
            }
        }
        // 3. Fallback to large icon
        val largeIcon = if (Build.VERSION.SDK_INT >= 31) {
            extras.get(Notification.EXTRA_LARGE_ICON_BIG)
                ?: extras.get(Notification.EXTRA_LARGE_ICON)
        } else {
            extras.get(Notification.EXTRA_LARGE_ICON)
        }
        when (largeIcon) {
            is Bitmap -> return largeIcon
            is Icon -> if (Build.VERSION.SDK_INT >= 23) {
                return iconToBitmap(largeIcon)
            }
        }
        return null
    }

    private fun extractIcon(notification: Notification?): Bitmap? {
        if (notification == null) return null
        if (Build.VERSION.SDK_INT >= 23) {
            notification.getLargeIcon()?.let { return iconToBitmap(it) }
        }
        @Suppress("DEPRECATION")
        notification.largeIcon?.let { return it }
        return null
    }

    private fun iconToBitmap(icon: Icon): Bitmap? {
        return try {
            val drawable = icon.loadDrawable(this) ?: return null
            if (drawable is BitmapDrawable && drawable.bitmap != null) {
                drawable.bitmap
            } else {
                val w = drawable.intrinsicWidth.coerceAtLeast(1).coerceAtMost(512)
                val h = drawable.intrinsicHeight.coerceAtLeast(1).coerceAtMost(512)
                val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                val canvas = android.graphics.Canvas(bmp)
                drawable.setBounds(0, 0, w, h)
                drawable.draw(canvas)
                bmp
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun encodeBitmap(bitmap: Bitmap?, maxSide: Int = 720): String? {
        if (bitmap == null || bitmap.isRecycled) return null
        return try {
            val scaled = scaleDown(bitmap, maxSide)
            val out = ByteArrayOutputStream()
            var quality = 72
            scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
            while (out.size() > 180_000 && quality > 35) {
                out.reset()
                quality -= 12
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
            }
            if (scaled !== bitmap) scaled.recycle()
            if (out.size() > 220_000) return null
            "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        } catch (_: Exception) {
            null
        }
    }

    private fun scaleDown(src: Bitmap, maxSide: Int): Bitmap {
        val w = src.width
        val h = src.height
        val longest = maxOf(w, h)
        if (longest <= maxSide) return src
        val scale = maxSide.toFloat() / longest
        return Bitmap.createScaledBitmap(src, (w * scale).toInt().coerceAtLeast(1), (h * scale).toInt().coerceAtLeast(1), true)
    }

    companion object {
        @Volatile
        var sink: ((JSONObject) -> Unit)? = null
    }
}
