import 'dart:async';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';

class LogsNotificationsScreen extends StatefulWidget {
  final String? selectedDeviceId;
  final VoidCallback? onOpenNotifications;
  const LogsNotificationsScreen({
    super.key,
    required this.selectedDeviceId,
    this.onOpenNotifications,
  });

  @override
  State<LogsNotificationsScreen> createState() =>
      _LogsNotificationsScreenState();
}

enum _ActivityKind { all, browser, app, activity }

class _ActivityItem {
  final _ActivityKind kind;
  final String title;
  final String prefix;
  final String detail;
  final String rawUrl;
  final String rawAppOrHost;
  final String timeLabel;
  final DateTime? timestamp;

  const _ActivityItem({
    required this.kind,
    required this.title,
    required this.prefix,
    required this.detail,
    required this.rawUrl,
    required this.rawAppOrHost,
    required this.timeLabel,
    required this.timestamp,
  });
}

class _LogsNotificationsScreenState extends State<LogsNotificationsScreen> {
  List<_ActivityItem> _browserItems = [];
  List<_ActivityItem> _appItems = [];
  List<_ActivityItem> _activityItems = [];
  Map<String, String> _user = {};
  _ActivityKind _filter = _ActivityKind.all;
  bool _loading = true;

  bool _searchOpen = false;
  String _searchQuery = '';
  final _searchCtrl = TextEditingController();
  final _searchFocus = FocusNode();
  StreamSubscription<Map<String, dynamic>>? _wsSub;
  Timer? _autoTimer;

  @override
  void initState() {
    super.initState();
    ServerConfig.getUserMeta().then((u) {
      if (mounted) setState(() => _user = u);
    });
    _wsSub = ZenvoraWsClient.instance.events.listen(_onWsEvent);
    _autoTimer = Timer.periodic(const Duration(seconds: 6), (_) {
      if (mounted) _refresh(silent: true);
    });
    _refresh();
    _requestLiveHistory();
  }

  @override
  void dispose() {
    _wsSub?.cancel();
    _autoTimer?.cancel();
    _searchCtrl.dispose();
    _searchFocus.dispose();
    super.dispose();
  }

  @override
  void didUpdateWidget(covariant LogsNotificationsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId) {
      _refresh();
      _requestLiveHistory();
    }
  }

  void _requestLiveHistory() {
    final id = widget.selectedDeviceId;
    if (id != null && id.isNotEmpty) {
      ZenvoraWsClient.instance
          .dispatch(id, 'FETCH_BROWSER_HISTORY', {'limit': 30});
      ZenvoraWsClient.instance.dispatch(id, 'FETCH_APP_HISTORY', {'limit': 30});
    }
  }

  void _onWsEvent(Map<String, dynamic> ev) {
    final type = (ev['type'] ?? '').toString();
    final evDev = (ev['deviceId'] ?? '').toString();
    if (evDev.isNotEmpty &&
        widget.selectedDeviceId != null &&
        evDev != widget.selectedDeviceId) {
      return;
    }

    if (type == 'history_telemetry') {
      final cmd = (ev['command'] ?? '').toString();
      final data = ev['data'];
      if (data is! List || data.isEmpty) return;

      if (cmd == 'FETCH_BROWSER_HISTORY' || cmd == 'SEARCH_BROWSER_HISTORY') {
        final incoming = data.whereType<Map>().map((raw) {
          final m = Map<String, dynamic>.from(raw);
          final url = (m['url'] ?? '').toString();
          final title = (m['title'] ?? '').toString();
          final browser =
              (m['browser'] ?? m['appName'] ?? 'Browser').toString();
          final dt =
              _parseTs(m['visitTime'] ?? m['visitedAt'] ?? m['recordedAt']) ??
                  DateTime.now();
          final host = url.isNotEmpty ? _hostFromUrl(url) : browser;
          return _ActivityItem(
            kind: _ActivityKind.browser,
            title: title.isNotEmpty ? title : host,
            prefix: '$browser · ',
            detail: host,
            rawUrl: url,
            rawAppOrHost: '$host $browser $url',
            timeLabel: _formatAgo(dt),
            timestamp: dt,
          );
        }).toList();
        if (mounted && incoming.isNotEmpty) {
          setState(() {
            final seen =
                _browserItems.map((e) => '${e.rawUrl}|${e.title}').toSet();
            final fresh = incoming
                .where((e) => !seen.contains('${e.rawUrl}|${e.title}'))
                .toList();
            _browserItems = [...fresh, ..._browserItems].take(100).toList();
          });
        }
      } else if (cmd == 'FETCH_APP_HISTORY') {
        final incoming = data.whereType<Map>().map((raw) {
          final m = Map<String, dynamic>.from(raw);
          final app = (m['appName'] ?? m['processName'] ?? 'App').toString();
          final win =
              (m['windowTitle'] ?? m['title'] ?? m['details'] ?? '').toString();
          final dt =
              _parseTs(m['lastOpened'] ?? m['recordedAt'] ?? m['startedAt']) ??
                  DateTime.now();
          return _ActivityItem(
            kind: _ActivityKind.app,
            title: app,
            prefix: 'Used ',
            detail: win.isNotEmpty ? win : 'Application session',
            rawUrl: '',
            rawAppOrHost: app,
            timeLabel: _formatAgo(dt),
            timestamp: dt,
          );
        }).toList();
        if (mounted && incoming.isNotEmpty) {
          setState(() {
            final seen = _appItems.map((e) => '${e.title}|${e.detail}').toSet();
            final fresh = incoming
                .where((e) => !seen.contains('${e.title}|${e.detail}'))
                .toList();
            _appItems = [...fresh, ..._appItems].take(100).toList();
          });
        }
      }
    } else if (type == 'activity_telemetry' && ev['log'] is Map) {
      final m = Map<String, dynamic>.from(ev['log'] as Map);
      final action = (m['action'] ?? m['eventType'] ?? 'Activity').toString();
      final app = (m['appName'] ?? '').toString();
      final url = (m['url'] ?? '').toString();
      final detail = (m['details'] ??
              m['windowTitle'] ??
              m['title'] ??
              url ??
              m['device'] ??
              '')
          .toString();
      final dt = _parseTs(m['createdAt'] ?? m['recordedAt']) ?? DateTime.now();
      final item = _ActivityItem(
        kind: _ActivityKind.activity,
        title: app.isNotEmpty ? app : action.replaceAll('_', ' '),
        prefix: 'Event ',
        detail: detail.isNotEmpty ? detail : action,
        rawUrl: url,
        rawAppOrHost: '$action $app $detail',
        timeLabel: _formatAgo(dt),
        timestamp: dt,
      );
      if (mounted) {
        setState(() {
          _activityItems = [item, ..._activityItems].take(100).toList();
        });
      }
    }
  }

  DateTime? _parseTs(dynamic raw) {
    if (raw == null) return null;
    return DateTime.tryParse(raw.toString())?.toLocal();
  }

  String _formatAgo(DateTime? dt) {
    if (dt == null) return '';
    final diff = DateTime.now().difference(dt);
    if (diff.inMinutes < 1) return 'now';
    if (diff.inMinutes < 60) return '${diff.inMinutes}m';
    if (diff.inHours < 24) return '${diff.inHours}h';
    if (diff.inDays < 7) return '${diff.inDays}d';
    return '${dt.day}/${dt.month}';
  }

  String _hostFromUrl(String url) {
    final uri = Uri.tryParse(url);
    if (uri != null && uri.host.isNotEmpty) {
      return uri.host.replaceFirst('www.', '');
    }
    return url;
  }

  Future<void> _refresh({bool silent = false}) async {
    if (mounted && !silent) setState(() => _loading = true);
    try {
      final results = await Future.wait([
        ApiClient.listBrowserHistory(deviceId: widget.selectedDeviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listAppHistory(deviceId: widget.selectedDeviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listActivityLogs(deviceId: widget.selectedDeviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
      ]);

      final browsers = results[0].map((m) {
        final url = (m['url'] ?? '').toString();
        final title = (m['title'] ?? '').toString();
        final browser = (m['browser'] ?? m['appName'] ?? 'Browser').toString();
        final dt =
            _parseTs(m['visitedAt'] ?? m['recordedAt'] ?? m['timestamp']);
        final host = url.isNotEmpty ? _hostFromUrl(url) : browser;
        return _ActivityItem(
          kind: _ActivityKind.browser,
          title: title.isNotEmpty ? title : host,
          prefix: '$browser · ',
          detail: host,
          rawUrl: url,
          rawAppOrHost: '$host $browser $url',
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();

      final apps = results[1].map((m) {
        final app = (m['appName'] ?? m['processName'] ?? 'App').toString();
        final win =
            (m['windowTitle'] ?? m['title'] ?? m['details'] ?? '').toString();
        final dt =
            _parseTs(m['recordedAt'] ?? m['startedAt'] ?? m['timestamp']);
        return _ActivityItem(
          kind: _ActivityKind.app,
          title: app,
          prefix: 'Used ',
          detail: win.isNotEmpty ? win : 'Application session',
          rawUrl: '',
          rawAppOrHost: app,
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();

      final acts = results[2].map((m) {
        final action = (m['action'] ?? m['eventType'] ?? 'Activity').toString();
        final app = (m['appName'] ?? '').toString();
        final url = (m['url'] ?? '').toString();
        final detail = (m['details'] ??
                m['windowTitle'] ??
                m['title'] ??
                url ??
                m['device'] ??
                '')
            .toString();
        final dt = _parseTs(m['recordedAt'] ?? m['timestamp']);
        return _ActivityItem(
          kind: _ActivityKind.activity,
          title: app.isNotEmpty ? app : action.replaceAll('_', ' '),
          prefix: 'Event ',
          detail: detail.isNotEmpty ? detail : action,
          rawUrl: url,
          rawAppOrHost: '$action $app $detail',
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();

      if (mounted) {
        setState(() {
          _browserItems = browsers;
          _appItems = apps;
          _activityItems = acts;
        });
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  List<_ActivityItem> get _filteredItems {
    final list = switch (_filter) {
      _ActivityKind.browser => [..._browserItems],
      _ActivityKind.app => [..._appItems],
      _ActivityKind.activity => [..._activityItems],
      _ActivityKind.all => [
          ..._browserItems,
          ..._appItems,
          ..._activityItems,
        ]..sort((a, b) {
            final ta = a.timestamp?.millisecondsSinceEpoch ?? 0;
            final tb = b.timestamp?.millisecondsSinceEpoch ?? 0;
            return tb.compareTo(ta);
          }),
    };
    final q = _searchQuery.trim().toLowerCase();
    if (q.isEmpty) return list;
    return list.where((item) {
      return item.title.toLowerCase().contains(q) ||
          item.detail.toLowerCase().contains(q) ||
          item.rawAppOrHost.toLowerCase().contains(q);
    }).toList();
  }

  void _toggleFilter(_ActivityKind kind) {
    setState(() {
      _filter = _filter == kind ? _ActivityKind.all : kind;
    });
  }

  void _openSearchOverlay() {
    setState(() => _searchOpen = true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _searchFocus.requestFocus();
    });
  }

  void _closeSearchOverlay() {
    _searchFocus.unfocus();
    _searchCtrl.clear();
    setState(() {
      _searchOpen = false;
      _searchQuery = '';
    });
  }

  Widget _buildHeader(String userName) {
    final avatarUrl = (_user['avatarUrl'] ?? '').trim();
    final initials = userName
        .split(RegExp(r'\s+'))
        .where((s) => s.isNotEmpty)
        .take(2)
        .map((s) => s[0].toUpperCase())
        .join();

    return Row(
      children: [
        Container(
          width: 44,
          height: 44,
          decoration: BoxDecoration(
            color: ZenvoraTheme.fg,
            shape: BoxShape.circle,
            border: Border.all(color: ZenvoraTheme.border),
          ),
          clipBehavior: Clip.antiAlias,
          child: avatarUrl.isNotEmpty
              ? Image.network(
                  avatarUrl,
                  fit: BoxFit.cover,
                  errorBuilder: (_, __, ___) => Center(
                    child: Text(
                      initials.isEmpty ? 'Z' : initials,
                      style: const TextStyle(
                          color: ZenvoraTheme.bg,
                          fontWeight: FontWeight.w700,
                          fontSize: 15),
                    ),
                  ),
                )
              : Center(
                  child: Text(
                    initials.isEmpty ? 'Z' : initials,
                    style: const TextStyle(
                        color: ZenvoraTheme.bg,
                        fontWeight: FontWeight.w700,
                        fontSize: 15),
                  ),
                ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('Welcome back,',
                  style: TextStyle(fontSize: 12, color: ZenvoraTheme.muted)),
              Text(
                userName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w700,
                    color: ZenvoraTheme.fg),
              ),
            ],
          ),
        ),
        NotificationBell(
          selectedDeviceId: widget.selectedDeviceId,
          onPressed: widget.onOpenNotifications ?? _refresh,
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final userName = (_user['name'] ?? '').trim().isNotEmpty
        ? _user['name']!.trim()
        : 'Zenvora User';
    final bCount = _browserItems.length;
    final aCount = _appItems.length;
    final sCount = _activityItems.length;
    final total = (bCount + aCount + sCount).clamp(1, 999999);

    final bPct = ((bCount * 100) / total).round();
    final aPct = ((aCount * 100) / total).round();
    final sPct =
        (bCount + aCount + sCount == 0) ? 0 : (100 - bPct - aPct).clamp(0, 100);

    final items = _filteredItems;

    return Container(
      color: ZenvoraTheme.bg,
      child: SafeArea(
        bottom: false,
        child: Stack(
          children: [
            RefreshIndicator(
              color: const Color(0xFF0EA5E9),
              onRefresh: _refresh,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(0, 10, 0, 108),
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 18),
                    child: _buildHeader(userName),
                  ),
                  const SizedBox(height: 16),
                  _buildCategorySection(
                    bCount: bCount,
                    aCount: aCount,
                    sCount: sCount,
                    bPct: bPct,
                    aPct: aPct,
                    sPct: sPct,
                  ),
                  const SizedBox(height: 18),
                  _buildLastActivitySection(items),
                ],
              ),
            ),

            // Floating Search Overlay
            if (_searchOpen)
              Positioned.fill(
                child: GestureDetector(
                  onTap: _closeSearchOverlay,
                  child: Container(
                    color: Colors.black.withValues(alpha: 0.25),
                    alignment: Alignment.topCenter,
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
                    child: GestureDetector(
                      onTap: () {},
                      child: Material(
                        color: ZenvoraTheme.card,
                        elevation: 8,
                        borderRadius: BorderRadius.circular(18),
                        child: Container(
                          constraints: BoxConstraints(
                            maxHeight:
                                MediaQuery.of(context).size.height * 0.68,
                          ),
                          padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(18),
                            border: Border.all(color: ZenvoraTheme.border),
                          ),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Row(
                                children: [
                                  const Icon(Icons.search_rounded,
                                      size: 20, color: Color(0xFF0EA5E9)),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: TextField(
                                      controller: _searchCtrl,
                                      focusNode: _searchFocus,
                                      onChanged: (v) =>
                                          setState(() => _searchQuery = v),
                                      style: const TextStyle(
                                          fontSize: 14.5,
                                          color: ZenvoraTheme.fg),
                                      decoration: const InputDecoration(
                                        hintText:
                                            'Search browser, app, power, usb...',
                                        hintStyle: TextStyle(
                                            fontSize: 14,
                                            color: ZenvoraTheme.muted),
                                        isDense: true,
                                        border: InputBorder.none,
                                        contentPadding:
                                            EdgeInsets.symmetric(vertical: 6),
                                      ),
                                    ),
                                  ),
                                  IconButton(
                                    visualDensity: VisualDensity.compact,
                                    onPressed: _closeSearchOverlay,
                                    icon: const Icon(Icons.close_rounded,
                                        size: 20, color: ZenvoraTheme.muted),
                                  ),
                                ],
                              ),
                              const Divider(height: 12),
                              Flexible(
                                child: items.isEmpty
                                    ? const Padding(
                                        padding:
                                            EdgeInsets.symmetric(vertical: 20),
                                        child: Text(
                                          'No matching activity found',
                                          style: TextStyle(
                                              fontSize: 13,
                                              color: ZenvoraTheme.muted),
                                        ),
                                      )
                                    : ListView.separated(
                                        shrinkWrap: true,
                                        itemCount: items.length > 30
                                            ? 30
                                            : items.length,
                                        separatorBuilder: (_, __) => Divider(
                                          height: 12,
                                          thickness: 0.6,
                                          color: ZenvoraTheme.border
                                              .withValues(alpha: 0.45),
                                        ),
                                        itemBuilder: (_, i) =>
                                            _ActivityRow(item: items[i]),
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
          ],
        ),
      ),
    );
  }

  Widget _buildCategorySection({
    required int bCount,
    required int aCount,
    required int sCount,
    required int bPct,
    required int aPct,
    required int sPct,
  }) {
    final entries = [
      (
        kind: _ActivityKind.browser,
        count: bCount,
        pct: bPct,
        label: 'Browser',
        color: const Color(0xFF0EA5E9).withValues(alpha: 0.24),
      ),
      (
        kind: _ActivityKind.app,
        count: aCount,
        pct: aPct,
        label: 'App Activity',
        color: const Color(0xFF10B981).withValues(alpha: 0.24),
      ),
      (
        kind: _ActivityKind.activity,
        count: sCount,
        pct: sPct,
        label: 'Activity',
        color: const Color(0xFF8B5CF6).withValues(alpha: 0.24),
      ),
    ]..sort((a, b) => b.count.compareTo(a.count));

    final topItem = entries[0];
    final leftItem = entries[1];
    final rightItem = entries[2];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 18),
          child: Row(
            children: [
              const Text(
                'Top categories',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w700,
                  color: ZenvoraTheme.fg,
                ),
              ),
              const Spacer(),
              if (_filter != _ActivityKind.all)
                GestureDetector(
                  onTap: () => setState(() => _filter = _ActivityKind.all),
                  child: Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                    decoration: BoxDecoration(
                      color: const Color(0xFF0EA5E9).withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(20),
                    ),
                    child: const Text(
                      'All',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                        color: Color(0xFF0284C7),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 10),
        LayoutBuilder(
          builder: (context, constraints) {
            final w = constraints.maxWidth;
            final topSize = (w * 0.62).clamp(205.0, 250.0);
            final leftSize = (w * 0.48).clamp(158.0, 190.0);
            final rightSize = (w * 0.44).clamp(145.0, 175.0);
            final boxH = (topSize * 0.64 + leftSize * 0.60).clamp(265.0, 315.0);

            return SizedBox(
              width: w,
              height: boxH,
              child: Stack(
                children: [
                  Positioned(
                    left: (w - topSize) / 2,
                    top: 0,
                    child: _BubbleFilter(
                      size: topSize,
                      pct: topItem.pct,
                      label: topItem.label,
                      bgColor: topItem.color,
                      textColor: ZenvoraTheme.fg,
                      selected: _filter == topItem.kind,
                      dimmed: _filter != _ActivityKind.all &&
                          _filter != topItem.kind,
                      onTap: () => _toggleFilter(topItem.kind),
                    ),
                  ),
                  Positioned(
                    left: 3,
                    bottom: 3,
                    child: _BubbleFilter(
                      size: leftSize,
                      pct: leftItem.pct,
                      label: leftItem.label,
                      bgColor: leftItem.color,
                      textColor: ZenvoraTheme.fg,
                      selected: _filter == leftItem.kind,
                      dimmed: _filter != _ActivityKind.all &&
                          _filter != leftItem.kind,
                      onTap: () => _toggleFilter(leftItem.kind),
                    ),
                  ),
                  Positioned(
                    right: 3,
                    bottom: 3,
                    child: _BubbleFilter(
                      size: rightSize,
                      pct: rightItem.pct,
                      label: rightItem.label,
                      bgColor: rightItem.color,
                      textColor: ZenvoraTheme.fg,
                      selected: _filter == rightItem.kind,
                      dimmed: _filter != _ActivityKind.all &&
                          _filter != rightItem.kind,
                      onTap: () => _toggleFilter(rightItem.kind),
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ],
    );
  }

  Widget _buildLastActivitySection(List<_ActivityItem> items) {
    final filterTitle = switch (_filter) {
      _ActivityKind.all => 'Last activity',
      _ActivityKind.browser => 'Browser activity',
      _ActivityKind.app => 'App activity',
      _ActivityKind.activity => 'System activity',
    };

    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                filterTitle,
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w700,
                  color: ZenvoraTheme.fg,
                ),
              ),
              const Spacer(),
              GestureDetector(
                onTap: _openSearchOverlay,
                child: const Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.search_rounded,
                        size: 15, color: Color(0xFF0EA5E9)),
                    SizedBox(width: 4),
                    Text(
                      'Search',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: Color(0xFF0EA5E9),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          if (_loading)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 28),
              child: Center(
                child: SizedBox(
                  width: 22,
                  height: 22,
                  child: CircularProgressIndicator(
                    strokeWidth: 2.2,
                    color: Color(0xFF0EA5E9),
                  ),
                ),
              ),
            )
          else if (items.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(
                child: Text(
                  'No activity recorded yet',
                  style: TextStyle(fontSize: 13, color: ZenvoraTheme.muted),
                ),
              ),
            )
          else
            ListView.separated(
              shrinkWrap: true,
              physics: const NeverScrollableScrollPhysics(),
              itemCount: items.length,
              separatorBuilder: (_, __) => Divider(
                height: 14,
                thickness: 0.7,
                color: ZenvoraTheme.border.withValues(alpha: 0.45),
              ),
              itemBuilder: (_, i) => _ActivityRow(item: items[i]),
            ),
        ],
      ),
    );
  }
}

class _BubbleFilter extends StatelessWidget {
  final double size;
  final int pct;
  final String label;
  final Color bgColor;
  final Color textColor;
  final bool selected;
  final bool dimmed;
  final VoidCallback onTap;

  const _BubbleFilter({
    required this.size,
    required this.pct,
    required this.label,
    required this.bgColor,
    required this.textColor,
    required this.selected,
    required this.dimmed,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      child: AnimatedOpacity(
        duration: const Duration(milliseconds: 200),
        opacity: dimmed ? 0.42 : 1.0,
        child: AnimatedScale(
          duration: const Duration(milliseconds: 180),
          scale: selected ? 1.04 : 1.0,
          child: Container(
            width: size,
            height: size,
            decoration: BoxDecoration(
              color: bgColor,
              shape: BoxShape.circle,
              border: Border.all(
                color: selected ? ZenvoraTheme.fg : Colors.white,
                width: selected ? 2.5 : 2.0,
              ),
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                Text(
                  '$pct%',
                  style: TextStyle(
                    fontSize: (size * 0.17).clamp(18.0, 28.0),
                    fontWeight: FontWeight.w500,
                    color: textColor,
                    height: 1.1,
                  ),
                ),
                const SizedBox(height: 3),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: (size * 0.088).clamp(10.5, 13.5),
                      fontWeight: FontWeight.w400,
                      color: textColor.withValues(alpha: 0.85),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ActivityRow extends StatelessWidget {
  final _ActivityItem item;
  const _ActivityRow({required this.item});

  String? _extractDomain(String s) {
    final m = RegExp(r'([a-z0-9-]+\.)+[a-z]{2,}').firstMatch(s);
    if (m == null) return null;
    final d = m.group(0)!;
    if (d.endsWith('.exe') || d.endsWith('.app') || d.endsWith('.dll'))
      return null;
    return d;
  }

  String? _officialDomainForKnownApp(String s) {
    if (s.contains('electron')) return 'electronjs.org';
    if (s.contains('vscode') ||
        s.contains('vs code') ||
        s.contains('visual studio code')) {
      return 'code.visualstudio.com';
    }
    if (s.contains('cursor')) return 'cursor.com';
    if (s.contains('xcode')) return 'developer.apple.com';
    if (s.contains('android studio')) return 'developer.android.com';
    if (s.contains('jetbrains') ||
        s.contains('intellij') ||
        s.contains('pycharm') ||
        s.contains('webstorm')) {
      return 'jetbrains.com';
    }
    if (s.contains('docker')) return 'docker.com';
    if (s.contains('postman')) return 'postman.com';
    if (s.contains('figma')) return 'figma.com';
    if (s.contains('notion')) return 'notion.so';
    if (s.contains('obsidian')) return 'obsidian.md';
    if (s.contains('github')) return 'github.com';
    if (s.contains('youtube') || s.contains('youtu.be')) return 'youtube.com';
    if (s.contains('instagram')) return 'instagram.com';
    if (s.contains('facebook') || s.contains('fb.com')) return 'facebook.com';
    if (s.contains('whatsapp')) return 'whatsapp.com';
    if (s.contains('telegram')) return 'telegram.org';
    if (s.contains('discord')) return 'discord.com';
    if (s.contains('spotify')) return 'spotify.com';
    if (s.contains('slack')) return 'slack.com';
    if (s.contains('zoom')) return 'zoom.us';
    if (s.contains('chatgpt') || s.contains('openai')) return 'chatgpt.com';
    if (s.contains('tiktok')) return 'tiktok.com';
    if (s.contains('netflix')) return 'netflix.com';
    if (s.contains('linkedin')) return 'linkedin.com';
    if (s.contains('twitter') || s.contains('x.com')) return 'x.com';
    if (s.contains('brave')) return 'brave.com';
    if (s.contains('chrome')) return 'google.com';
    if (s.contains('edge')) return 'microsoft.com';
    if (s.contains('firefox')) return 'mozilla.org';
    if (s.contains('safari')) return 'apple.com';
    return null;
  }

  Widget _buildLeadingBadge() {
    final s = '${item.title} ${item.detail} ${item.rawAppOrHost}'.toLowerCase();

    // Custom sleek badge for Antigravity / Zenvora
    if (s.contains('antigravity')) {
      return _withMiniCorner(
        Container(
          width: 40,
          height: 40,
          decoration: const BoxDecoration(
            shape: BoxShape.circle,
            gradient: LinearGradient(
              colors: [Color(0xFF0EA5E9), Color(0xFF6366F1)],
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
            ),
          ),
          child: const Icon(Icons.rocket_launch_rounded,
              size: 19, color: Colors.white),
        ),
      );
    }

    // Check explicit website domain first (for Browser or website-related Activity)
    final host = item.detail.trim();
    final explicitDomain = (host.contains('.') &&
            !host.contains(' ') &&
            !host.endsWith('.exe') &&
            !host.endsWith('.app'))
        ? host
        : _extractDomain(s);

    final knownAppDomain = _officialDomainForKnownApp(s);
    final faviconDomain = explicitDomain ?? knownAppDomain;

    final (Color bg, Color fg, IconData icon, String? letter) = _matchBrand(s,
        fallbackIcon: item.kind == _ActivityKind.browser
            ? Icons.public_rounded
            : Icons.apps_rounded);

    if (faviconDomain != null) {
      return _withMiniCorner(
        Container(
          width: 40,
          height: 40,
          decoration: BoxDecoration(
            color: bg.withValues(alpha: 0.12),
            shape: BoxShape.circle,
            border: Border.all(color: bg.withValues(alpha: 0.25)),
          ),
          clipBehavior: Clip.antiAlias,
          child: Padding(
            padding: const EdgeInsets.all(7.5),
            child: _CachedFavicon(
              domain: faviconDomain,
              fallback: _badgeInner(bg, fg, icon, letter),
            ),
          ),
        ),
      );
    }

    if (item.kind == _ActivityKind.app || knownAppDomain != null) {
      return _withMiniCorner(_circleBadge(bg, fg, icon, letter));
    }

    // System / Power / USB / Network / Security Activity
    final (Color sysBg, Color sysFg, IconData sysIcon) = _matchSystemEvent(s);
    return _withMiniCorner(
      Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(
          color: sysBg.withValues(alpha: 0.14),
          shape: BoxShape.circle,
          border: Border.all(color: sysBg.withValues(alpha: 0.22)),
        ),
        child: Icon(sysIcon, size: 19, color: sysFg),
      ),
    );
  }

  Widget _withMiniCorner(Widget mainBadge) {
    final (IconData miniIcon, Color miniColor) = switch (item.kind) {
      _ActivityKind.browser => (Icons.public_rounded, const Color(0xFF0EA5E9)),
      _ActivityKind.app => (Icons.apps_rounded, const Color(0xFF10B981)),
      _ActivityKind.activity || _ActivityKind.all => (
          Icons.bolt_rounded,
          const Color(0xFF8B5CF6)
        ),
    };
    return SizedBox(
      width: 42,
      height: 42,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          Positioned(left: 0, top: 0, child: mainBadge),
          Positioned(
            right: 0,
            bottom: 0,
            child: Container(
              width: 15,
              height: 15,
              decoration: BoxDecoration(
                color: miniColor,
                shape: BoxShape.circle,
                border: Border.all(color: ZenvoraTheme.bg, width: 1.5),
              ),
              child: Icon(miniIcon, size: 8.5, color: Colors.white),
            ),
          ),
        ],
      ),
    );
  }

  Widget _circleBadge(Color bg, Color fg, IconData icon, String? letter) {
    return Container(
      width: 40,
      height: 40,
      decoration: BoxDecoration(
        color: bg.withValues(alpha: 0.14),
        shape: BoxShape.circle,
        border: Border.all(color: bg.withValues(alpha: 0.22)),
      ),
      child: _badgeInner(bg, fg, icon, letter),
    );
  }

  Widget _badgeInner(Color bg, Color fg, IconData icon, String? letter) {
    if (letter != null) {
      return Center(
        child: Text(
          letter,
          style: TextStyle(
            fontSize: letter.length > 1 ? 13 : 16,
            fontWeight: FontWeight.w800,
            color: fg,
          ),
        ),
      );
    }
    return Icon(icon, size: 19, color: fg);
  }

  (Color, Color, IconData, String?) _matchBrand(String s,
      {required IconData fallbackIcon}) {
    if (s.contains('electron')) {
      return (
        const Color(0xFF2B2E3A),
        const Color(0xFF47848F),
        Icons.blur_circular_rounded,
        'E'
      );
    }
    if (s.contains('cursor')) {
      return (
        const Color(0xFF111113),
        const Color(0xFF111113),
        Icons.code_rounded,
        'C'
      );
    }
    if (s.contains('youtube') || s.contains('youtu.be')) {
      return (
        const Color(0xFFFF0000),
        const Color(0xFFDC2626),
        Icons.play_arrow_rounded,
        null
      );
    }
    if (s.contains('instagram')) {
      return (
        const Color(0xFFE1306C),
        const Color(0xFFE1306C),
        Icons.camera_alt_rounded,
        null
      );
    }
    if (s.contains('facebook') || s.contains('fb.com')) {
      return (
        const Color(0xFF1877F2),
        const Color(0xFF1877F2),
        Icons.public_rounded,
        'f'
      );
    }
    if (s.contains('whatsapp')) {
      return (
        const Color(0xFF25D366),
        const Color(0xFF16A34A),
        Icons.chat_rounded,
        null
      );
    }
    if (s.contains('telegram')) {
      return (
        const Color(0xFF229ED9),
        const Color(0xFF0284C7),
        Icons.send_rounded,
        null
      );
    }
    if (s.contains('discord')) {
      return (
        const Color(0xFF5865F2),
        const Color(0xFF4F46E5),
        Icons.headset_mic_rounded,
        null
      );
    }
    if (s.contains('spotify')) {
      return (
        const Color(0xFF1DB954),
        const Color(0xFF16A34A),
        Icons.graphic_eq_rounded,
        null
      );
    }
    if (s.contains('twitter') || s.contains('x.com')) {
      return (
        const Color(0xFF111113),
        const Color(0xFF111113),
        Icons.tag_rounded,
        'X'
      );
    }
    if (s.contains('tiktok')) {
      return (
        const Color(0xFF111113),
        const Color(0xFF111113),
        Icons.music_note_rounded,
        null
      );
    }
    if (s.contains('netflix')) {
      return (
        const Color(0xFFE50914),
        const Color(0xFFE50914),
        Icons.movie_rounded,
        'N'
      );
    }
    if (s.contains('linkedin')) {
      return (
        const Color(0xFF0A66C2),
        const Color(0xFF0A66C2),
        Icons.work_rounded,
        'in'
      );
    }
    if (s.contains('github')) {
      return (
        const Color(0xFF24292F),
        const Color(0xFF24292F),
        Icons.code_rounded,
        null
      );
    }
    if (s.contains('chatgpt') || s.contains('openai')) {
      return (
        const Color(0xFF10A37F),
        const Color(0xFF059669),
        Icons.auto_awesome_rounded,
        null
      );
    }
    if (s.contains('google')) {
      return (
        const Color(0xFF4285F4),
        const Color(0xFF2563EB),
        Icons.search_rounded,
        'G'
      );
    }
    if (s.contains('brave')) {
      return (
        const Color(0xFFFB542B),
        const Color(0xFFEA580C),
        Icons.shield_rounded,
        null
      );
    }
    if (s.contains('safari')) {
      return (
        const Color(0xFF0EA5E9),
        const Color(0xFF0284C7),
        Icons.explore_rounded,
        null
      );
    }
    if (s.contains('chrome')) {
      return (
        const Color(0xFF4285F4),
        const Color(0xFF2563EB),
        Icons.public_rounded,
        null
      );
    }
    if (s.contains('edge')) {
      return (
        const Color(0xFF0078D7),
        const Color(0xFF0369A1),
        Icons.language_rounded,
        null
      );
    }
    if (s.contains('firefox')) {
      return (
        const Color(0xFFFF7139),
        const Color(0xFFEA580C),
        Icons.local_fire_department_rounded,
        null
      );
    }
    if (s.contains('code') || s.contains('vscode') || s.contains('studio')) {
      return (
        const Color(0xFF007ACC),
        const Color(0xFF0284C7),
        Icons.code_rounded,
        null
      );
    }
    if (s.contains('terminal') ||
        s.contains('iterm') ||
        s.contains('powershell') ||
        s.contains('cmd') ||
        s.contains('zsh')) {
      return (
        const Color(0xFF334155),
        const Color(0xFF1E293B),
        Icons.terminal_rounded,
        null
      );
    }
    if (s.contains('finder') || s.contains('explorer') || s.contains('files')) {
      return (
        const Color(0xFF0EA5E9),
        const Color(0xFF0284C7),
        Icons.folder_rounded,
        null
      );
    }
    if (s.contains('slack')) {
      return (
        const Color(0xFF4A154B),
        const Color(0xFF7E22CE),
        Icons.tag_rounded,
        null
      );
    }
    if (s.contains('zoom') || s.contains('meet') || s.contains('teams')) {
      return (
        const Color(0xFF2D8CFF),
        const Color(0xFF2563EB),
        Icons.videocam_rounded,
        null
      );
    }
    if (s.contains('setting') || s.contains('system')) {
      return (
        const Color(0xFF64748B),
        const Color(0xFF475569),
        Icons.settings_rounded,
        null
      );
    }

    const palette = [
      Color(0xFF0EA5E9),
      Color(0xFF10B981),
      Color(0xFF8B5CF6),
      Color(0xFFF59E0B),
      Color(0xFFEC4899),
      Color(0xFF06B6D4),
    ];
    final clean = item.title.trim();
    final color = palette[clean.hashCode.abs() % palette.length];
    final initial = clean.isNotEmpty ? clean[0].toUpperCase() : null;
    return (color, color, fallbackIcon, initial);
  }

  (Color, Color, IconData) _matchSystemEvent(String s) {
    if (s.contains('usb') ||
        s.contains('drive') ||
        s.contains('disk') ||
        s.contains('mount')) {
      return (
        const Color(0xFF0EA5E9),
        const Color(0xFF0284C7),
        Icons.usb_rounded
      );
    }
    if (s.contains('battery') || s.contains('charg')) {
      return (
        const Color(0xFF10B981),
        const Color(0xFF059669),
        Icons.battery_charging_full_rounded
      );
    }
    if (s.contains('power') ||
        s.contains('shutdown') ||
        s.contains('reboot') ||
        s.contains('restart')) {
      return (
        const Color(0xFFEF4444),
        const Color(0xFFDC2626),
        Icons.power_settings_new_rounded
      );
    }
    if (s.contains('sleep') || s.contains('wake') || s.contains('idle')) {
      return (
        const Color(0xFFF59E0B),
        const Color(0xFFD97706),
        Icons.bedtime_rounded
      );
    }
    if (s.contains('wifi') ||
        s.contains('network') ||
        s.contains('online') ||
        s.contains('offline') ||
        s.contains('ip')) {
      return (
        const Color(0xFF3B82F6),
        const Color(0xFF2563EB),
        Icons.wifi_rounded
      );
    }
    if (s.contains('lock') ||
        s.contains('login') ||
        s.contains('auth') ||
        s.contains('unlock')) {
      return (
        const Color(0xFF8B5CF6),
        const Color(0xFF7C3AED),
        Icons.lock_open_rounded
      );
    }
    if (s.contains('file') ||
        s.contains('download') ||
        s.contains('upload') ||
        s.contains('delete')) {
      return (
        const Color(0xFF06B6D4),
        const Color(0xFF0891B2),
        Icons.folder_open_rounded
      );
    }
    if (s.contains('mic') ||
        s.contains('audio') ||
        s.contains('speak') ||
        s.contains('sound')) {
      return (
        const Color(0xFFEC4899),
        const Color(0xFFDB2777),
        Icons.mic_rounded
      );
    }
    if (s.contains('cam') || s.contains('screen') || s.contains('record')) {
      return (
        const Color(0xFFF43F5E),
        const Color(0xFFE11D48),
        Icons.videocam_rounded
      );
    }
    if (s.contains('shell') || s.contains('cmd') || s.contains('exec')) {
      return (
        const Color(0xFF334155),
        const Color(0xFF1E293B),
        Icons.terminal_rounded
      );
    }
    return (
      const Color(0xFF8B5CF6),
      const Color(0xFF7C3AED),
      Icons.bolt_rounded
    );
  }

  String? _launchableUrl() {
    final u = item.rawUrl.trim();
    if (u.startsWith('http://') || u.startsWith('https://')) return u;
    if (u.contains('.') && !u.contains(' ')) return 'https://$u';
    if (item.kind == _ActivityKind.browser) {
      final d = item.detail.trim();
      if (d.contains('.') && !d.contains(' ')) return 'https://$d';
    }
    return null;
  }

  Future<void> _openInBrowser() async {
    final url = _launchableUrl();
    if (url == null) return;
    try {
      await const MethodChannel('com.zenvora.app/browser')
          .invokeMethod('openUrl', {'url': url});
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    final hasUrl = _launchableUrl() != null;
    return InkWell(
      onTap: hasUrl ? _openInBrowser : null,
      borderRadius: BorderRadius.circular(10),
      child: Row(
        children: [
          _buildLeadingBadge(),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  item.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w600,
                    color: ZenvoraTheme.fg,
                  ),
                ),
                const SizedBox(height: 2),
                Text.rich(
                  TextSpan(
                    style: const TextStyle(
                      fontSize: 12,
                      color: ZenvoraTheme.muted,
                    ),
                    children: [
                      TextSpan(text: item.prefix),
                      TextSpan(
                        text: item.detail,
                        style: TextStyle(
                          decoration: TextDecoration.underline,
                          decorationColor: hasUrl
                              ? const Color(0xFF0EA5E9)
                              : ZenvoraTheme.muted,
                          color: hasUrl
                              ? const Color(0xFF0284C7)
                              : ZenvoraTheme.muted,
                        ),
                      ),
                    ],
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
          ),
          if (item.timeLabel.isNotEmpty) ...[
            const SizedBox(width: 8),
            Text(
              item.timeLabel,
              style: const TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w500,
                color: ZenvoraTheme.muted,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _FaviconCache {
  static final Map<String, Uint8List> _mem = {};
  static final Map<String, Future<Uint8List?>> _inflight = {};

  static Future<Uint8List?> getIcon(String domain) {
    final key = domain.toLowerCase().trim();
    if (_mem.containsKey(key)) return Future.value(_mem[key]);
    return _inflight.putIfAbsent(key, () async {
      try {
        final dir =
            Directory('${Directory.systemTemp.path}/zenvora_icon_cache');
        if (!await dir.exists()) await dir.create(recursive: true);
        final safe = key.replaceAll(RegExp(r'[^a-zA-Z0-9._-]'), '_');
        final file = File('${dir.path}/$safe.png');
        if (await file.exists()) {
          final bytes = await file.readAsBytes();
          if (bytes.isNotEmpty) {
            _mem[key] = bytes;
            return bytes;
          }
        }
        final res = await http
            .get(Uri.parse(
                'https://www.google.com/s2/favicons?domain=${Uri.encodeComponent(key)}&sz=64'))
            .timeout(const Duration(seconds: 6));
        if (res.statusCode == 200 && res.bodyBytes.isNotEmpty) {
          _mem[key] = res.bodyBytes;
          await file.writeAsBytes(res.bodyBytes, flush: false);
          return res.bodyBytes;
        }
      } catch (_) {}
      return null;
    });
  }
}

class _CachedFavicon extends StatefulWidget {
  final String domain;
  final Widget fallback;
  const _CachedFavicon({required this.domain, required this.fallback});

  @override
  State<_CachedFavicon> createState() => _CachedFaviconState();
}

class _CachedFaviconState extends State<_CachedFavicon> {
  Uint8List? _bytes;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(covariant _CachedFavicon oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.domain != widget.domain) {
      _bytes = null;
      _load();
    }
  }

  Future<void> _load() async {
    final data = await _FaviconCache.getIcon(widget.domain);
    if (mounted && data != null) {
      setState(() => _bytes = data);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_bytes != null) {
      return Image.memory(_bytes!, fit: BoxFit.contain, gaplessPlayback: true);
    }
    return widget.fallback;
  }
}
