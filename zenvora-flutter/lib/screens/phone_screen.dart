import 'dart:async';
import 'dart:io';
import 'package:flutter/material.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';

class PhoneScreen extends StatefulWidget {
  final String? selectedDeviceId;
  final VoidCallback? onOpenLogs;

  const PhoneScreen({
    super.key,
    required this.selectedDeviceId,
    this.onOpenLogs,
  });

  @override
  State<PhoneScreen> createState() => _PhoneScreenState();
}

enum _PhoneKind { all, calls, contacts, messages }

class _PhoneItem {
  final _PhoneKind kind;
  final String title;
  final String prefix;
  final String detail;
  final String callType;
  final String timeLabel;
  final DateTime? timestamp;

  const _PhoneItem({
    required this.kind,
    required this.title,
    required this.prefix,
    required this.detail,
    required this.callType,
    required this.timeLabel,
    required this.timestamp,
  });
}

class _PhoneScreenState extends State<PhoneScreen> {
  List<_PhoneItem> _callItems = [];
  List<_PhoneItem> _contactItems = [];
  List<_PhoneItem> _messageItems = [];
  Map<String, String> _user = {};
  String _localAvatarPath = '';
  _PhoneKind _filter = _PhoneKind.all;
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
    ServerConfig.getLocalAvatarPath().then((p) {
      if (mounted) setState(() => _localAvatarPath = p);
    });
    _wsSub = ZenvoraWsClient.instance.events.listen(_onWsEvent);
    _autoTimer = Timer.periodic(const Duration(seconds: 6), (_) {
      if (mounted) _refresh(silent: true);
    });
    _refresh();
    _requestLivePhoneData();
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
  void didUpdateWidget(covariant PhoneScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId) {
      _refresh();
      _requestLivePhoneData();
    }
  }

  void _requestLivePhoneData() {
    final id = widget.selectedDeviceId;
    if (id != null && id.isNotEmpty) {
      ZenvoraWsClient.instance.dispatch(id, 'FETCH_CALL_LOGS', {'limit': 40});
      ZenvoraWsClient.instance
          .dispatch(id, 'FETCH_SMS_MESSAGES', {'limit': 40});
      ZenvoraWsClient.instance.dispatch(id, 'FETCH_CONTACTS', {'limit': 80});
    }
  }

  void _onWsEvent(Map<String, dynamic> ev) {
    if ((ev['type'] ?? '').toString() != 'history_telemetry') return;
    final evDev = (ev['deviceId'] ?? '').toString();
    if (evDev.isNotEmpty &&
        widget.selectedDeviceId != null &&
        evDev != widget.selectedDeviceId) {
      return;
    }
    final cmd = (ev['command'] ?? '').toString();
    final data = ev['data'];
    if (data is! List || data.isEmpty) return;

    if (cmd == 'FETCH_CALL_LOGS') {
      final incoming = data.whereType<Map>().map((raw) {
        final m = Map<String, dynamic>.from(raw);
        final name = (m['contactName'] ?? m['name'] ?? '').toString().trim();
        final number =
            (m['number'] ?? m['phoneNumber'] ?? 'Unknown').toString();
        final type =
            (m['callType'] ?? m['type'] ?? 'call').toString().toLowerCase();
        final dur = m['duration'];
        final dt = _parseTs(m['timestamp'] ?? m['date'] ?? m['recordedAt']) ??
            DateTime.now();
        final durText = (dur is int && dur > 0) ? ' • ${dur}s' : '';
        return _PhoneItem(
          kind: _PhoneKind.calls,
          title: name.isNotEmpty ? name : number,
          prefix:
              '${type.isNotEmpty ? type[0].toUpperCase() : 'C'}${type.length > 1 ? type.substring(1) : ''} · ',
          detail: '$number$durText',
          callType: type,
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();
      if (mounted && incoming.isNotEmpty) {
        setState(() => _callItems = incoming);
      }
    } else if (cmd == 'FETCH_CONTACTS') {
      final incoming = data.whereType<Map>().map((raw) {
        final m = Map<String, dynamic>.from(raw);
        final name = (m['name'] ?? m['displayName'] ?? 'Contact').toString();
        final phone =
            (m['phone'] ?? m['number'] ?? m['phoneNumber'] ?? '').toString();
        final dt = _parseTs(m['updatedAt'] ?? m['recordedAt']);
        return _PhoneItem(
          kind: _PhoneKind.contacts,
          title: name,
          prefix: 'Number ',
          detail: phone.isNotEmpty ? phone : 'Saved contact',
          callType: '',
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();
      if (mounted && incoming.isNotEmpty) {
        setState(() => _contactItems = incoming);
      }
    } else if (cmd == 'FETCH_SMS_MESSAGES') {
      final incoming = data.whereType<Map>().map((raw) {
        final m = Map<String, dynamic>.from(raw);
        final sender =
            (m['contactName'] ?? m['sender'] ?? m['address'] ?? 'Message')
                .toString();
        final body = (m['body'] ?? m['message'] ?? '').toString();
        final dt = _parseTs(m['timestamp'] ?? m['date'] ?? m['recordedAt']) ??
            DateTime.now();
        return _PhoneItem(
          kind: _PhoneKind.messages,
          title: sender,
          prefix: 'SMS · ',
          detail: body.isNotEmpty ? body : 'Message',
          callType: (m['type'] ?? '').toString().toLowerCase(),
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();
      if (mounted && incoming.isNotEmpty) {
        setState(() => _messageItems = incoming);
      }
    }
  }

  DateTime? _parseTs(dynamic raw) {
    if (raw == null) return null;
    if (raw is int) {
      return DateTime.fromMillisecondsSinceEpoch(
              raw > 9999999999 ? raw : raw * 1000)
          .toLocal();
    }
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

  Future<void> _refresh({bool silent = false}) async {
    if (mounted && !silent) setState(() => _loading = true);
    try {
      final results = await Future.wait([
        ApiClient.listCallLogs(deviceId: widget.selectedDeviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listContacts(deviceId: widget.selectedDeviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listSmsMessages(deviceId: widget.selectedDeviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
      ]);

      final calls = results[0].map((m) {
        final live = m['payload'] is Map &&
                (m['payload'] as Map)['liveLog'] is Map
            ? Map<String, dynamic>.from((m['payload'] as Map)['liveLog'] as Map)
            : <String, dynamic>{};
        final name = (m['contactName'] ??
                m['name'] ??
                m['title'] ??
                live['contactName'] ??
                '')
            .toString()
            .trim();
        final number = (m['number'] ??
                m['phoneNumber'] ??
                live['number'] ??
                m['details'] ??
                '')
            .toString()
            .trim();
        final type = (m['callType'] ??
                m['type'] ??
                live['callType'] ??
                m['appName'] ??
                'call')
            .toString()
            .toLowerCase();
        final dur = m['duration'] ?? live['duration'];
        final dt = _parseTs(m['timestamp'] ?? m['date'] ?? m['recordedAt']);
        final durText = (dur is int && dur > 0) ? ' • ${dur}s' : '';
        final displayTitle =
            name.isNotEmpty ? name : (number.isNotEmpty ? number : 'Unknown');
        final displayDetail =
            number.isNotEmpty ? '$number$durText' : 'Call${durText}';
        return _PhoneItem(
          kind: _PhoneKind.calls,
          title: displayTitle,
          prefix:
              '${type.isNotEmpty ? type[0].toUpperCase() : 'C'}${type.length > 1 ? type.substring(1) : ''} · ',
          detail: displayDetail,
          callType: type,
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();

      final contacts = results[1].map((m) {
        final live = m['payload'] is Map &&
                (m['payload'] as Map)['liveLog'] is Map
            ? Map<String, dynamic>.from((m['payload'] as Map)['liveLog'] as Map)
            : <String, dynamic>{};
        final name = (m['name'] ??
                m['displayName'] ??
                m['title'] ??
                live['name'] ??
                'Contact')
            .toString();
        final phone = (m['phone'] ??
                m['number'] ??
                m['phoneNumber'] ??
                live['phone'] ??
                m['details'] ??
                '')
            .toString();
        final dt = _parseTs(m['updatedAt'] ?? m['recordedAt']);
        return _PhoneItem(
          kind: _PhoneKind.contacts,
          title: name,
          prefix: 'Number ',
          detail: phone.isNotEmpty ? phone : 'Saved contact',
          callType: '',
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();

      final msgs = results[2].map((m) {
        final live = m['payload'] is Map &&
                (m['payload'] as Map)['liveLog'] is Map
            ? Map<String, dynamic>.from((m['payload'] as Map)['liveLog'] as Map)
            : <String, dynamic>{};
        final sender = (m['contactName'] ??
                m['sender'] ??
                m['address'] ??
                m['title'] ??
                live['sender'] ??
                'Message')
            .toString();
        final body =
            (m['body'] ?? m['message'] ?? live['body'] ?? m['details'] ?? '')
                .toString();
        final dt = _parseTs(m['timestamp'] ?? m['date'] ?? m['recordedAt']);
        return _PhoneItem(
          kind: _PhoneKind.messages,
          title: sender,
          prefix: 'SMS · ',
          detail: body.isNotEmpty ? body : 'Message',
          callType: (m['type'] ?? '').toString().toLowerCase(),
          timeLabel: _formatAgo(dt),
          timestamp: dt,
        );
      }).toList();

      if (mounted) {
        setState(() {
          _callItems = calls;
          _contactItems = contacts;
          _messageItems = msgs;
        });
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  List<_PhoneItem> get _filteredItems {
    final list = switch (_filter) {
      _PhoneKind.calls => [..._callItems],
      _PhoneKind.contacts => [..._contactItems],
      _PhoneKind.messages => [..._messageItems],
      _PhoneKind.all => [
          ..._callItems,
          ..._messageItems,
          ..._contactItems,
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
          item.detail.toLowerCase().contains(q);
    }).toList();
  }

  void _toggleFilter(_PhoneKind kind) {
    setState(() {
      _filter = _filter == kind ? _PhoneKind.all : kind;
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
    final hasLocalFile =
        _localAvatarPath.isNotEmpty && File(_localAvatarPath).existsSync();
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
          child: hasLocalFile
              ? Image.file(File(_localAvatarPath), fit: BoxFit.cover)
              : (avatarUrl.isNotEmpty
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
                    )),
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
            onPressed: widget.onOpenLogs ?? _refresh),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final userName = (_user['name'] ?? '').trim().isNotEmpty
        ? _user['name']!.trim()
        : 'Zenvora User';
    final cCount = _callItems.length;
    final kCount = _contactItems.length;
    final mCount = _messageItems.length;
    final total = (cCount + kCount + mCount).clamp(1, 999999);

    final cPct = ((cCount * 100) / total).round();
    final kPct = ((kCount * 100) / total).round();
    final mPct =
        (cCount + kCount + mCount == 0) ? 0 : (100 - cPct - kPct).clamp(0, 100);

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
                    cCount: cCount,
                    kCount: kCount,
                    mCount: mCount,
                    cPct: cPct,
                    kPct: kPct,
                    mPct: mPct,
                  ),
                  const SizedBox(height: 18),
                  _buildLastRecordsSection(items),
                ],
              ),
            ),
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
                                            'Search calls, contacts, messages...',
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
                                          'No matching records found',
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
                                            _PhoneRow(item: items[i]),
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
    required int cCount,
    required int kCount,
    required int mCount,
    required int cPct,
    required int kPct,
    required int mPct,
  }) {
    final entries = [
      (
        kind: _PhoneKind.calls,
        count: cCount,
        pct: cPct,
        label: 'Phone',
        color: const Color(0xFF0EA5E9).withValues(alpha: 0.24),
      ),
      (
        kind: _PhoneKind.contacts,
        count: kCount,
        pct: kPct,
        label: 'Contacts',
        color: const Color(0xFF10B981).withValues(alpha: 0.24),
      ),
      (
        kind: _PhoneKind.messages,
        count: mCount,
        pct: mPct,
        label: 'Messages',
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
                'Phone overview',
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w700,
                  color: ZenvoraTheme.fg,
                ),
              ),
              const Spacer(),
              if (_filter != _PhoneKind.all)
                GestureDetector(
                  onTap: () => setState(() => _filter = _PhoneKind.all),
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
                    child: _PhoneBubbleFilter(
                      size: topSize,
                      pct: topItem.pct,
                      label: topItem.label,
                      bgColor: topItem.color,
                      selected: _filter == topItem.kind,
                      dimmed:
                          _filter != _PhoneKind.all && _filter != topItem.kind,
                      onTap: () => _toggleFilter(topItem.kind),
                    ),
                  ),
                  Positioned(
                    left: 3,
                    bottom: 3,
                    child: _PhoneBubbleFilter(
                      size: leftSize,
                      pct: leftItem.pct,
                      label: leftItem.label,
                      bgColor: leftItem.color,
                      selected: _filter == leftItem.kind,
                      dimmed:
                          _filter != _PhoneKind.all && _filter != leftItem.kind,
                      onTap: () => _toggleFilter(leftItem.kind),
                    ),
                  ),
                  Positioned(
                    right: 3,
                    bottom: 3,
                    child: _PhoneBubbleFilter(
                      size: rightSize,
                      pct: rightItem.pct,
                      label: rightItem.label,
                      bgColor: rightItem.color,
                      selected: _filter == rightItem.kind,
                      dimmed: _filter != _PhoneKind.all &&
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

  Widget _buildLastRecordsSection(List<_PhoneItem> items) {
    final title = switch (_filter) {
      _PhoneKind.all => 'Recent phone activity',
      _PhoneKind.calls => 'Call logs',
      _PhoneKind.contacts => 'Contacts',
      _PhoneKind.messages => 'Messages',
    };

    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                title,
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
                  'No phone records yet',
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
              itemBuilder: (_, i) => _PhoneRow(item: items[i]),
            ),
        ],
      ),
    );
  }
}

class _PhoneBubbleFilter extends StatelessWidget {
  final double size;
  final int pct;
  final String label;
  final Color bgColor;
  final bool selected;
  final bool dimmed;
  final VoidCallback onTap;

  const _PhoneBubbleFilter({
    required this.size,
    required this.pct,
    required this.label,
    required this.bgColor,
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
                    color: ZenvoraTheme.fg,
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
                      color: ZenvoraTheme.fg.withValues(alpha: 0.85),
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

class _PhoneRow extends StatelessWidget {
  final _PhoneItem item;
  const _PhoneRow({required this.item});

  Widget _buildLeading() {
    if (item.kind == _PhoneKind.calls) {
      final (IconData icon, Color c) = switch (item.callType) {
        'missed' => (Icons.call_missed_rounded, const Color(0xFFEF4444)),
        'outgoing' => (Icons.call_made_rounded, const Color(0xFF0EA5E9)),
        _ => (Icons.call_received_rounded, const Color(0xFF10B981)),
      };
      return Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(
          color: c.withValues(alpha: 0.14),
          shape: BoxShape.circle,
        ),
        child: Icon(icon, size: 19, color: c),
      );
    }

    if (item.kind == _PhoneKind.contacts) {
      final initial = item.title.trim().isNotEmpty
          ? item.title.trim()[0].toUpperCase()
          : '?';
      return Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(
          color: const Color(0xFF10B981).withValues(alpha: 0.15),
          shape: BoxShape.circle,
        ),
        child: Center(
          child: Text(
            initial,
            style: const TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w700,
                color: Color(0xFF059669)),
          ),
        ),
      );
    }

    return Container(
      width: 40,
      height: 40,
      decoration: BoxDecoration(
        color: const Color(0xFF8B5CF6).withValues(alpha: 0.15),
        shape: BoxShape.circle,
      ),
      child: const Icon(Icons.sms_rounded, size: 19, color: Color(0xFF7C3AED)),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        _buildLeading(),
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
                  style:
                      const TextStyle(fontSize: 12, color: ZenvoraTheme.muted),
                  children: [
                    TextSpan(text: item.prefix),
                    TextSpan(
                      text: item.detail,
                      style: const TextStyle(
                        decoration: TextDecoration.underline,
                        decorationColor: ZenvoraTheme.muted,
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
                color: ZenvoraTheme.muted),
          ),
        ],
      ],
    );
  }
}
