import 'dart:async';

import 'package:flutter/material.dart';

import '../services/api_client.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';

/// Shared unread indicator for the currently selected device.
class NotificationStatus {
  NotificationStatus._();

  static final ValueNotifier<int> changes = ValueNotifier<int>(0);

  static void refresh() => changes.value++;
}

class NotificationBell extends StatefulWidget {
  final String? selectedDeviceId;
  final VoidCallback? onPressed;

  const NotificationBell({
    super.key,
    required this.selectedDeviceId,
    this.onPressed,
  });

  @override
  State<NotificationBell> createState() => _NotificationBellState();
}

class _NotificationBellState extends State<NotificationBell> {
  bool _hasUnread = false;
  StreamSubscription<Map<String, dynamic>>? _wsSub;

  @override
  void initState() {
    super.initState();
    NotificationStatus.changes.addListener(_refresh);
    _wsSub = ZenvoraWsClient.instance.events.listen(_onWsEvent);
    _refresh();
  }

  @override
  void didUpdateWidget(covariant NotificationBell oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId) _refresh();
  }

  @override
  void dispose() {
    NotificationStatus.changes.removeListener(_refresh);
    _wsSub?.cancel();
    super.dispose();
  }

  void _onWsEvent(Map<String, dynamic> event) {
    final type = (event['type'] ?? '').toString();
    if (type != 'notification_telemetry' && type != 'notification') return;
    final notification = event['notification'];
    final deviceId = notification is Map
        ? (notification['deviceId'] ?? event['deviceId'] ?? '').toString()
        : (event['deviceId'] ?? '').toString();
    if (widget.selectedDeviceId != null &&
        deviceId.isNotEmpty &&
        deviceId != widget.selectedDeviceId) {
      return;
    }
    _refresh();
  }

  Future<void> _refresh() async {
    final deviceId = widget.selectedDeviceId;
    if (deviceId == null || deviceId.isEmpty) {
      if (mounted) setState(() => _hasUnread = false);
      return;
    }
    try {
      final notifications =
          await ApiClient.listNotifications(deviceId: deviceId);
      final hasUnread = notifications.any((item) => item['isRead'] != true);
      if (mounted && widget.selectedDeviceId == deviceId) {
        setState(() => _hasUnread = hasUnread);
      }
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    return Stack(
      clipBehavior: Clip.none,
      children: [
        IconButton(
          onPressed: widget.onPressed,
          icon: const Icon(Icons.notifications_none_rounded,
              size: 23, color: ZenvoraTheme.fg),
        ),
        if (_hasUnread)
          Positioned(
            right: 8,
            top: 8,
            child: Container(
              width: 9,
              height: 9,
              decoration: BoxDecoration(
                color: const Color(0xFF0EA5E9),
                shape: BoxShape.circle,
                border: Border.all(color: ZenvoraTheme.bg, width: 1.5),
              ),
            ),
          ),
      ],
    );
  }
}
