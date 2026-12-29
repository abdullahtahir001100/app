import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import '../services/api_client.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';

class NotificationsScreen extends StatefulWidget {
  final String? selectedDeviceId;
  const NotificationsScreen({super.key, required this.selectedDeviceId});

  @override
  State<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends State<NotificationsScreen> {
  List<Map<String, dynamic>> _items = [];
  bool _loading = true;
  bool _unreadOnly = false;
  final TextEditingController _searchController = TextEditingController();
  StreamSubscription<Map<String, dynamic>>? _wsSub;

  static const _pageBg = Colors.white;
  static const _surface = Colors.white;
  static const _text = Color(0xFF25283A);
  static const _subtle = Color(0xFF85899A);
  static const _line = Color(0xFFE9EAF0);
  static const _blue = Color(0xFF465BCB);
  static const _bluePale = Color(0xFFE9EDFF);

  @override
  void initState() {
    super.initState();
    _wsSub = ZenvoraWsClient.instance.events.listen(_onWsEvent);
    _refresh();
  }

  @override
  void dispose() {
    _wsSub?.cancel();
    _searchController.dispose();
    super.dispose();
  }

  void _onWsEvent(Map<String, dynamic> ev) {
    final type = (ev['type'] ?? '').toString();
    if (type == 'notification_telemetry' && ev['notification'] is Map) {
      final n = Map<String, dynamic>.from(ev['notification'] as Map);
      final dev = (n['deviceId'] ?? ev['deviceId'] ?? '').toString();
      if (dev.isNotEmpty &&
          widget.selectedDeviceId != null &&
          dev != widget.selectedDeviceId) {
        return;
      }
      if (mounted) {
        setState(() {
          _items = [n, ..._items];
        });
        NotificationStatus.refresh();
      }
    }
  }

  Future<void> _refresh() async {
    if (mounted) setState(() => _loading = true);
    try {
      final list =
          await ApiClient.listNotifications(deviceId: widget.selectedDeviceId);
      if (mounted) {
        setState(() => _items = list);
        NotificationStatus.refresh();
      }
    } catch (_) {
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  DateTime? _parseTs(dynamic raw) {
    if (raw == null) return null;
    return DateTime.tryParse(raw.toString())?.toLocal();
  }

  String _groupLabel(DateTime? dt) {
    if (dt == null) return 'Earlier';
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final day = DateTime(dt.year, dt.month, dt.day);
    final diff = today.difference(day).inDays;
    if (diff == 0) return 'Today';
    if (diff == 1) return 'Yesterday';
    return 'Earlier';
  }

  String _timeLabel(DateTime? dt) {
    if (dt == null) return '';
    final diff = DateTime.now().difference(dt);
    if (diff.inMinutes < 1) return 'Just now';
    if (diff.inMinutes < 60) return '${diff.inMinutes}m ago';
    final h = dt.hour % 12 == 0 ? 12 : dt.hour % 12;
    final m = dt.minute.toString().padLeft(2, '0');
    final ampm = dt.hour >= 12 ? 'PM' : 'AM';
    return '$h:$m $ampm';
  }

  Future<void> _markAllRead() async {
    setState(() {
      _items = _items.map((e) => {...e, 'isRead': true}).toList();
    });
    NotificationStatus.refresh();
    try {
      await ApiClient.markAllNotificationsRead(
          deviceId: widget.selectedDeviceId);
    } catch (_) {}
  }

  Future<void> _clearAll() async {
    setState(() => _items = []);
    NotificationStatus.refresh();
    try {
      await ApiClient.clearAllNotifications(deviceId: widget.selectedDeviceId);
    } catch (_) {}
  }

  Future<void> _deleteOne(int index) async {
    final item = _items[index];
    final id = item['id'] ?? item['_id'];
    setState(() => _items.removeAt(index));
    NotificationStatus.refresh();
    if (id != null) {
      try {
        await ApiClient.deleteNotification(id);
      } catch (_) {}
    }
  }

  void _showOptionsSheet() {
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
      ),
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const SizedBox(height: 8),
            ListTile(
              onTap: () {
                Navigator.pop(ctx);
                _clearAll();
              },
              title: const Text(
                'Clear All',
                textAlign: TextAlign.center,
                style: TextStyle(
                    color: ZenvoraTheme.rose,
                    fontSize: 15.5,
                    fontWeight: FontWeight.w600),
              ),
            ),
            Divider(
                height: 1, color: ZenvoraTheme.border.withValues(alpha: 0.6)),
            ListTile(
              onTap: () {
                Navigator.pop(ctx);
                _markAllRead();
              },
              title: const Text(
                'Mark all as read',
                textAlign: TextAlign.center,
                style: TextStyle(
                    color: ZenvoraTheme.fg,
                    fontSize: 15.5,
                    fontWeight: FontWeight.w500),
              ),
            ),
            Divider(
                height: 1, color: ZenvoraTheme.border.withValues(alpha: 0.6)),
            ListTile(
              onTap: () => Navigator.pop(ctx),
              title: const Text(
                'Cancel',
                textAlign: TextAlign.center,
                style: TextStyle(
                    color: ZenvoraTheme.fg,
                    fontSize: 16,
                    fontWeight: FontWeight.w700),
              ),
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final query = _searchController.text.trim().toLowerCase();
    final unreadCount = _items.where((item) => item['isRead'] != true).length;
    final filteredItems = <(int, Map<String, dynamic>)>[];
    for (var i = 0; i < _items.length; i++) {
      final item = _items[i];
      if (_unreadOnly && item['isRead'] == true) continue;
      final searchable = [
        item['title'],
        item['body'],
        item['message'],
        item['appName'],
        item['packageName'],
      ].whereType<Object>().join(' ').toLowerCase();
      if (query.isNotEmpty && !searchable.contains(query)) continue;
      filteredItems.add((i, item));
    }

    // Group filtered notifications into Today, Yesterday, Earlier.
    final grouped = <String, List<(int, Map<String, dynamic>)>>{};
    for (final entry in filteredItems) {
      final item = entry.$2;
      final dt = _parseTs(item['recordedAt'] ?? item['timestamp']);
      final g = _groupLabel(dt);
      grouped.putIfAbsent(g, () => []).add(entry);
    }
    const order = ['Today', 'Yesterday', 'Earlier'];

    return Scaffold(
      backgroundColor: _pageBg,
      appBar: AppBar(
        backgroundColor: _surface,
        elevation: 0,
        centerTitle: true,
        leading: IconButton(
          onPressed: () => Navigator.of(context).pop(),
          icon: const Icon(Icons.chevron_left_rounded, size: 28, color: _text),
        ),
        title: const Text(
          'Notifications',
          style: TextStyle(
              fontSize: 17, fontWeight: FontWeight.w600, color: _text),
        ),
        actions: [
          IconButton(
            onPressed: _showOptionsSheet,
            icon: const Icon(Icons.more_vert_rounded, size: 21, color: _text),
          ),
        ],
      ),
      body: _loading
          ? const Center(
              child: CircularProgressIndicator(color: _blue, strokeWidth: 2.4),
            )
          : RefreshIndicator(
              color: _blue,
              onRefresh: _refresh,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                children: [
                  Container(
                    color: _surface,
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 15),
                    child: Column(
                      children: [
                        Container(
                          height: 42,
                          decoration: BoxDecoration(
                            color: const Color(0xFFF0F1F5),
                            borderRadius: BorderRadius.circular(24),
                          ),
                          child: TextField(
                            controller: _searchController,
                            onChanged: (_) => setState(() {}),
                            style: const TextStyle(fontSize: 14, color: _text),
                            decoration: const InputDecoration(
                              hintText: 'Search notifications',
                              hintStyle:
                                  TextStyle(color: _subtle, fontSize: 13),
                              prefixIcon: Icon(Icons.search_rounded,
                                  color: _text, size: 20),
                              filled: false,
                              border: InputBorder.none,
                              enabledBorder: InputBorder.none,
                              focusedBorder: InputBorder.none,
                              contentPadding:
                                  EdgeInsets.symmetric(vertical: 11),
                            ),
                          ),
                        ),
                        const SizedBox(height: 12),
                        Row(
                          children: [
                            _filterChip('All', _items.length, !_unreadOnly, () {
                              setState(() => _unreadOnly = false);
                            }),
                            const SizedBox(width: 7),
                            _filterChip('Unread', unreadCount, _unreadOnly, () {
                              setState(() => _unreadOnly = true);
                            }),
                            const Spacer(),
                            TextButton(
                              onPressed: unreadCount == 0 ? null : _markAllRead,
                              style: TextButton.styleFrom(
                                padding:
                                    const EdgeInsets.symmetric(horizontal: 2),
                                minimumSize: const Size(0, 32),
                                foregroundColor: _blue,
                              ),
                              child: const Text('Mark all as read',
                                  style: TextStyle(
                                      fontSize: 11,
                                      fontWeight: FontWeight.w500)),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (filteredItems.isEmpty)
                    _buildEmptyState()
                  else
                    for (final section in order)
                      if (grouped[section]?.isNotEmpty ?? false) ...[
                        Padding(
                          padding: const EdgeInsets.fromLTRB(18, 16, 18, 4),
                          child: Text(section,
                              style: const TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w600,
                                  color: _text)),
                        ),
                        for (final entry in grouped[section]!) ...[
                          _buildDismissibleRow(entry.$1, entry.$2),
                          Padding(
                            padding: const EdgeInsets.only(left: 72),
                            child: Container(height: 1, color: _line),
                          ),
                        ],
                      ],
                  const SizedBox(height: 24),
                ],
              ),
            ),
    );
  }

  Widget _filterChip(
      String label, int count, bool selected, VoidCallback onTap) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(20),
      child: Container(
        height: 30,
        padding: const EdgeInsets.only(left: 9, right: 4),
        decoration: BoxDecoration(
          color: selected ? _bluePale : const Color(0xFFF2F3F7),
          borderRadius: BorderRadius.circular(20),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(label,
                style: TextStyle(
                    fontSize: 10,
                    color: selected ? _blue : _subtle,
                    fontWeight: FontWeight.w500)),
            const SizedBox(width: 6),
            Container(
              constraints: const BoxConstraints(minWidth: 22),
              height: 21,
              padding: const EdgeInsets.symmetric(horizontal: 6),
              alignment: Alignment.center,
              decoration: BoxDecoration(
                  color: selected ? _blue : const Color(0xFFD7DBEC),
                  borderRadius: BorderRadius.circular(12)),
              child: Text('$count',
                  style: TextStyle(
                      fontSize: 10,
                      fontWeight: FontWeight.w600,
                      color: selected ? Colors.white : _blue)),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildEmptyState() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 36, vertical: 72),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ClipRRect(
              borderRadius: BorderRadius.circular(18),
              child: Image.asset(
                'assets/icons/notif_empty.png',
                width: 176,
                height: 176,
                fit: BoxFit.contain,
                color: _pageBg,
                colorBlendMode: BlendMode.multiply,
              ),
            ),
            const SizedBox(height: 16),
            const Text(
              'Looks like there’s nothing here',
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w500,
                color: _subtle,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildDismissibleRow(int idx, Map<String, dynamic> n) {
    final id = (n['id'] ?? n['_id'] ?? idx).toString();
    final app =
        (n['appName'] ?? n['packageName'] ?? 'System').toString().trim();
    final title = (n['title'] ?? '').toString().trim();
    final body = (n['body'] ?? n['message'] ?? '').toString().trim();
    final imageUrl =
        (n['imageUrl'] ?? n['image'] ?? n['icon'] ?? '').toString().trim();
    final isRead = n['isRead'] == true;
    final dt = _parseTs(n['recordedAt'] ?? n['timestamp']);

    return Dismissible(
      key: ValueKey('notif-$id-$idx'),
      direction: DismissDirection.endToStart,
      onDismissed: (_) => _deleteOne(idx),
      background: Container(
        color: const Color(0xFFEF4444),
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.only(right: 22),
        child: const Icon(Icons.delete_outline_rounded,
            color: Colors.white, size: 24),
      ),
      child: InkWell(
        onTap: () async {
          if (!isRead) {
            setState(() => _items[idx] = {...n, 'isRead': true});
            NotificationStatus.refresh();
            final nid = n['id'] ?? n['_id'];
            if (nid != null) {
              try {
                await ApiClient.markNotificationRead(nid);
              } catch (_) {}
            }
          }
        },
        child: Container(
            color: _surface,
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 12),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                _NotifAvatar(appName: app, imageUrl: imageUrl),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        title.isNotEmpty
                            ? title
                            : (app.isNotEmpty ? app : 'Notification'),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w500,
                            color: _text),
                      ),
                      Text(
                        body.isNotEmpty
                            ? body
                            : (title.isEmpty ? 'Notification received' : app),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 10.5, color: _subtle),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 8),
                Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    if (!isRead)
                      Container(
                        width: 7,
                        height: 7,
                        decoration: const BoxDecoration(
                          color: _blue,
                          shape: BoxShape.circle,
                        ),
                      ),
                    const SizedBox(height: 8),
                    Text(_timeLabel(dt),
                        style: const TextStyle(fontSize: 9, color: _subtle)),
                  ],
                ),
              ],
            ),
          ),
      ),
    );
  }
}

class _NotifAvatar extends StatelessWidget {
  final String appName;
  final String imageUrl;
  const _NotifAvatar({required this.appName, required this.imageUrl});

  @override
  Widget build(BuildContext context) {
    if (imageUrl.startsWith('data:image')) {
      final comma = imageUrl.indexOf(',');
      if (comma != -1) {
        try {
          final bytes = base64Decode(imageUrl.substring(comma + 1));
          return CircleAvatar(
            radius: 22,
            backgroundImage: MemoryImage(bytes),
            backgroundColor: ZenvoraTheme.surface,
          );
        } catch (_) {}
      }
    }
    if (imageUrl.startsWith('http://') || imageUrl.startsWith('https://')) {
      return Container(
        width: 44,
        height: 44,
        decoration: const BoxDecoration(
            shape: BoxShape.circle, color: ZenvoraTheme.surface),
        clipBehavior: Clip.antiAlias,
        child: Image.network(
          imageUrl,
          fit: BoxFit.cover,
          errorBuilder: (_, __, ___) => _appFallback(),
        ),
      );
    }
    return _appFallback();
  }

  Widget _appFallback() {
    final s = appName.toLowerCase();
    if (s.contains('whatsapp')) {
      return const _WhatsAppLogoBadge(size: 44);
    }
    if (s.contains('zenvora')) {
      return ClipOval(
        child: Image.asset(
          'assets/icons/zenvora_logo.jpg',
          width: 44,
          height: 44,
          fit: BoxFit.cover,
        ),
      );
    }
    final (Color bg, Color fg, IconData icon, String? domain) = _matchApp(s);
    if (domain != null) {
      return Container(
        width: 44,
        height: 44,
        decoration: BoxDecoration(
          color: bg,
          shape: BoxShape.circle,
        ),
        clipBehavior: Clip.antiAlias,
        child: Padding(
          padding: const EdgeInsets.all(9),
          child: Image.network(
            'https://www.google.com/s2/favicons?domain=$domain&sz=64',
            fit: BoxFit.contain,
            errorBuilder: (_, __, ___) => Icon(icon, size: 20, color: fg),
          ),
        ),
      );
    }
    return Container(
      width: 44,
      height: 44,
      decoration: BoxDecoration(
        color: bg,
        shape: BoxShape.circle,
      ),
      child: Icon(icon, size: 20, color: fg),
    );
  }

  (Color, Color, IconData, String?) _matchApp(String s) {
    if (s.contains('whatsapp'))
      return (const Color(0xFFDFF7E8), const Color(0xFF16A34A), Icons.chat_rounded, 'whatsapp.com');
    if (s.contains('telegram'))
      return (const Color(0xFFDDF3FC), const Color(0xFF0284C7), Icons.send_rounded, 'telegram.org');
    if (s.contains('discord'))
      return (const Color(0xFFE6E8FC), const Color(0xFF4F46E5), Icons.headset_mic_rounded, 'discord.com');
    if (s.contains('slack'))
      return (const Color(0xFFF3E8FF), const Color(0xFF7E22CE), Icons.tag_rounded, 'slack.com');
    if (s.contains('chrome'))
      return (const Color(0xFFE0ECFF), const Color(0xFF2563EB), Icons.public_rounded, 'google.com');
    if (s.contains('safari'))
      return (const Color(0xFFD6F1FC), const Color(0xFF0284C7), Icons.explore_rounded, 'apple.com');
    if (s.contains('brave'))
      return (const Color(0xFFFCE4E4), const Color(0xFFEA580C), Icons.shield_rounded, 'brave.com');
    if (s.contains('vscode') || s.contains('code'))
      return (const Color(0xFFD6F1FC), const Color(0xFF007ACC), Icons.code_rounded, 'code.visualstudio.com');
    if (s.contains('gmail') || s.contains('mail'))
      return (const Color(0xFFFCE4E4), const Color(0xFFDC2626), Icons.mail_outline_rounded, 'gmail.com');
    if (s.contains('instagram'))
      return (const Color(0xFFFCE4EC), const Color(0xFFE1306C), Icons.camera_alt_outlined, 'instagram.com');
    if (s.contains('youtube'))
      return (const Color(0xFFFCE4E4), const Color(0xFFDC2626), Icons.play_arrow_rounded, 'youtube.com');
    if (s.contains('message') || s.contains('sms'))
      return (const Color(0xFFD6F1FC), const Color(0xFF0284C7), Icons.menu_book_outlined, null);
    if (s.contains('calendar') || s.contains('remind') || s.contains('event'))
      return (const Color(0xFFE4E6FB), const Color(0xFF465BCB), Icons.calendar_today_outlined, null);
    if (s.contains('btm') || s.contains('system') || s.contains('macos') || s.contains('finder')) {
      return (const Color(0xFFFDF3D0), const Color(0xFFD97706), Icons.notifications_none_rounded, null);
    }
    // Rotate screenshot's 4 soft pastel circles deterministically per app
    const pastels = [
      (Color(0xFFD6F1FC), Color(0xFF0284C7), Icons.menu_book_outlined),
      (Color(0xFFE4E6FB), Color(0xFF465BCB), Icons.calendar_today_outlined),
      (Color(0xFFFDF3D0), Color(0xFFD97706), Icons.notifications_none_rounded),
      (Color(0xFFFCE4E4), Color(0xFFD65A5A), Icons.emoji_events_outlined),
    ];
    final p = pastels[s.hashCode.abs() % pastels.length];
    return (p.$1, p.$2, p.$3, null);
  }
}

class _WhatsAppLogoBadge extends StatelessWidget {
  final double size;
  const _WhatsAppLogoBadge({required this.size});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: const BoxDecoration(
        color: Color(0xFF25D366),
        shape: BoxShape.circle,
      ),
      child: Stack(
        alignment: Alignment.center,
        children: [
          CustomPaint(
            size: Size.square(size),
            painter: _WhatsAppRingPainter(),
          ),
          Icon(
            Icons.call_rounded,
            size: size * 0.36,
            color: Colors.white,
          ),
        ],
      ),
    );
  }
}

class _WhatsAppRingPainter extends CustomPainter {
  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width;
    final h = size.height;
    final cx = w * 0.50;
    final cy = h * 0.49;
    final r = w * 0.31;

    final bubblePaint = Paint()
      ..color = Colors.white
      ..style = PaintingStyle.stroke
      ..strokeWidth = w * 0.068
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;

    final rect = Rect.fromCircle(center: Offset(cx, cy), radius: r);
    canvas.drawArc(rect, -2.15, 5.42, false, bubblePaint);

    final tail = Path()
      ..moveTo(cx - r * 0.60, cy + r * 0.78)
      ..lineTo(cx - r * 1.05, cy + r * 1.02)
      ..lineTo(cx - r * 0.85, cy + r * 0.48);
    canvas.drawPath(tail, bubblePaint);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
