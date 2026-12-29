import 'dart:async';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';

Timer? _offlinePopupTimer;
OverlayEntry? _offlinePopupEntry;

bool isDeviceOnline(List<Map<String, dynamic>> devices, String? deviceId) {
  if (deviceId == null || deviceId.isEmpty) return false;
  for (final d in devices) {
    if (d['deviceId'].toString() == deviceId) {
      return d['status'] == 'online';
    }
  }
  return false;
}

String activeDeviceLabel(List<Map<String, dynamic>> devices, String? deviceId) {
  if (deviceId == null || deviceId.isEmpty) return 'Selected device';
  for (final d in devices) {
    if (d['deviceId'].toString() == deviceId) {
      final name = (d['hostname'] ?? d['name'] ?? d['deviceName'] ?? '').toString().trim();
      if (name.isNotEmpty) return name;
    }
  }
  return deviceId;
}

void showZenvoraOfflinePopup(
  BuildContext context, {
  required String title,
  required String message,
  IconData icon = Icons.wifi_off_rounded,
  Color accent = const Color(0xFFEF4444),
}) {
  _offlinePopupTimer?.cancel();
  _offlinePopupEntry?.remove();
  _offlinePopupEntry = null;

  final overlay = Overlay.maybeOf(context);
  if (overlay == null) return;
  final topPad = MediaQuery.of(context).padding.top + 8;

  late OverlayEntry entry;
  entry = OverlayEntry(
    builder: (_) => _FadingOverlayToast(
      topPad: topPad,
      title: title,
      message: message,
      icon: icon,
      accent: accent,
    ),
  );

  overlay.insert(entry);
  _offlinePopupEntry = entry;
  _offlinePopupTimer = Timer(const Duration(seconds: 3), () {
    _offlinePopupEntry?.remove();
    _offlinePopupEntry = null;
  });
}

class _FadingOverlayToast extends StatefulWidget {
  final double topPad;
  final String title;
  final String message;
  final IconData icon;
  final Color accent;

  const _FadingOverlayToast({
    required this.topPad,
    required this.title,
    required this.message,
    required this.icon,
    required this.accent,
  });

  @override
  State<_FadingOverlayToast> createState() => _FadingOverlayToastState();
}

class _FadingOverlayToastState extends State<_FadingOverlayToast> {
  double _opacity = 0.0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) setState(() => _opacity = 1.0);
    });
    Future.delayed(const Duration(milliseconds: 2500), () {
      if (mounted) setState(() => _opacity = 0.0);
    });
  }

  @override
  Widget build(BuildContext context) {
    return Positioned(
      top: widget.topPad,
      left: 20,
      right: 20,
      child: IgnorePointer(
        child: Center(
          child: AnimatedOpacity(
            opacity: _opacity,
            duration: const Duration(milliseconds: 450),
            curve: Curves.easeOut,
            child: Material(
              color: Colors.transparent,
              child: ClipRRect(
                borderRadius: BorderRadius.circular(999),
                child: BackdropFilter(
                  filter: ui.ImageFilter.blur(sigmaX: 10, sigmaY: 10),
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(alpha: 0.72),
                      borderRadius: BorderRadius.circular(999),
                      border: Border.all(
                        color: widget.accent.withValues(alpha: 0.25),
                        width: 1,
                      ),
                      boxShadow: [
                        BoxShadow(
                          color: Colors.black.withValues(alpha: 0.06),
                          blurRadius: 12,
                          offset: const Offset(0, 4),
                        ),
                      ],
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(widget.icon, color: widget.accent, size: 15),
                        const SizedBox(width: 7),
                        Flexible(
                          child: Text(
                            '${widget.title} • ${widget.message}',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                              color: Color(0xFF0F172A),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Single subtle status dot for the top-left of screen/camera viewers.
/// Before Start: Green = online, Red = offline.
/// While Streaming: Purple = fast (>=12 FPS), Orange = slow (<12 FPS), Red = offline.
class ZenvoraSingleStatusDot extends StatelessWidget {
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;
  final bool streaming;
  final int fps;

  const ZenvoraSingleStatusDot({
    super.key,
    required this.devices,
    required this.selectedDeviceId,
    this.streaming = false,
    this.fps = 0,
  });

  @override
  Widget build(BuildContext context) {
    final online = isDeviceOnline(devices, selectedDeviceId);
    final Color color;
    if (!online) {
      color = const Color(0xFFEF4444); // Red: offline
    } else if (!streaming) {
      color = const Color(0xFF10B981); // Green: online (before start)
    } else if (fps >= 12) {
      color = const Color(0xFF8B5CF6); // Purple: very fast
    } else {
      color = const Color(0xFFF59E0B); // Orange: slow
    }

    return AnimatedContainer(
      duration: const Duration(milliseconds: 220),
      width: 10,
      height: 10,
      decoration: BoxDecoration(
        color: color,
        shape: BoxShape.circle,
        border: Border.all(color: Colors.white.withValues(alpha: 0.75), width: 1.5),
        boxShadow: [
          BoxShadow(color: color.withValues(alpha: 0.6), blurRadius: 8),
        ],
      ),
    );
  }
}

class ZenvoraOfflineBanner extends StatelessWidget {
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;

  const ZenvoraOfflineBanner({
    super.key,
    required this.devices,
    required this.selectedDeviceId,
  });

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}
