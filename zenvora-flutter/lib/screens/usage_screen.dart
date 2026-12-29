import 'dart:io';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';

class UsageScreen extends StatefulWidget {
  final String? selectedDeviceId;
  final VoidCallback? onOpenNotifications;

  const UsageScreen({
    super.key,
    required this.selectedDeviceId,
    this.onOpenNotifications,
  });

  @override
  State<UsageScreen> createState() => _UsageScreenState();
}

class _UsageScreenState extends State<UsageScreen> {
  Map<String, String> _user = {};
  String _localAvatarPath = '';
  bool _loading = true;
  List<Map<String, dynamic>> _apps = [];
  List<Map<String, dynamic>> _hourly = [];
  int? _selectedBucket;

  static const _bucketLabels = ['12a', '3a', '6a', '9a', '12p', '3p', '6p', '9p'];
  static const _bucketRanges = [
    '12:00 AM – 3:00 AM',
    '3:00 AM – 6:00 AM',
    '6:00 AM – 9:00 AM',
    '9:00 AM – 12:00 PM',
    '12:00 PM – 3:00 PM',
    '3:00 PM – 6:00 PM',
    '6:00 PM – 9:00 PM',
    '9:00 PM – 12:00 AM',
  ];

  @override
  void initState() {
    super.initState();
    ServerConfig.getUserMeta().then((u) {
      if (mounted) setState(() => _user = u);
    });
    ServerConfig.getLocalAvatarPath().then((p) {
      if (mounted) setState(() => _localAvatarPath = p);
    });
    _refresh();
  }

  @override
  void didUpdateWidget(covariant UsageScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selectedDeviceId != widget.selectedDeviceId) {
      _selectedBucket = null;
      _refresh();
    }
  }

  Future<void> _refresh() async {
    if (mounted) setState(() => _loading = true);
    try {
      final res = await ApiClient.getUsage(deviceId: widget.selectedDeviceId);
      final rawApps = res['apps'];
      final rawHourly = res['hourly'];
      if (mounted) {
        setState(() {
          _apps = rawApps is List
              ? rawApps.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
              : [];
          _hourly = rawHourly is List
              ? rawHourly.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
              : [];
        });
      }
    } catch (_) {
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  String _fmtDuration(int secs) {
    if (secs < 60) return '${secs}s';
    final mins = secs ~/ 60;
    if (mins < 60) return '${mins}m';
    final hrs = mins ~/ 60;
    final remMins = mins % 60;
    if (hrs < 24) return remMins > 0 ? '${hrs}h ${remMins}m' : '${hrs}h';
    final days = hrs ~/ 24;
    final remHrs = hrs % 24;
    if (days < 30) return remHrs > 0 ? '${days}d ${remHrs}h' : '${days}d';
    final months = days ~/ 30;
    final remDays = days % 30;
    if (months < 12) return remDays > 0 ? '${months}mo ${remDays}d' : '${months}mo';
    final years = months ~/ 12;
    final remMonths = months % 12;
    return remMonths > 0 ? '${years}y ${remMonths}mo' : '${years}y';
  }

  Future<void> _openAppDetail(Map<String, dynamic> app) async {
    final name = (app['appName'] ?? 'App').toString();
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: ZenvoraTheme.card,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => FutureBuilder<Map<String, dynamic>>(
        future: ApiClient.getUsageDetail(name, deviceId: widget.selectedDeviceId),
        builder: (ctx, snap) {
          final data = snap.data ?? {};
          final rawSessions = data['sessions'] ?? data['browserHistory'] ?? [];
          final sessions = rawSessions is List
              ? rawSessions.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
              : <Map<String, dynamic>>[];

          return SafeArea(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(20, 14, 20, 22),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Center(
                    child: Container(
                      width: 38,
                      height: 4,
                      margin: const EdgeInsets.only(bottom: 14),
                      decoration: BoxDecoration(
                        color: ZenvoraTheme.border,
                        borderRadius: BorderRadius.circular(99),
                      ),
                    ),
                  ),
                  Row(
                    children: [
                      _AppLogoBadge(appName: name, size: 38),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(name, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                            Text(
                              'Total: ${_fmtDuration((app['duration'] as num?)?.toInt() ?? 0)} • ${(app['sessions'] ?? 0)} sessions',
                              style: const TextStyle(fontSize: 12.5, color: ZenvoraTheme.muted),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 14),
                  if (snap.connectionState == ConnectionState.waiting)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 24),
                      child: Center(child: CircularProgressIndicator(color: Color(0xFF0EA5E9), strokeWidth: 2.2)),
                    )
                  else if (sessions.isEmpty)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 20),
                      child: Text('No recent detailed sessions.', style: TextStyle(fontSize: 13, color: ZenvoraTheme.muted)),
                    )
                  else
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 280),
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: sessions.length > 20 ? 20 : sessions.length,
                        separatorBuilder: (_, __) => Divider(height: 12, color: ZenvoraTheme.border.withValues(alpha: 0.45)),
                        itemBuilder: (_, i) {
                          final s = sessions[i];
                          final title = (s['title'] ?? s['windowTitle'] ?? s['url'] ?? name).toString();
                          final dur = (s['duration'] as num?)?.toInt() ?? 0;
                          return Row(
                            children: [
                              Expanded(
                                child: Text(
                                  title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 13, color: ZenvoraTheme.fg),
                                ),
                              ),
                              if (dur > 0)
                                Text(
                                  _fmtDuration(dur),
                                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Color(0xFF0EA5E9)),
                                ),
                            ],
                          );
                        },
                      ),
                    ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _buildHeader(String userName) {
    final avatarUrl = (_user['avatarUrl'] ?? '').trim();
    final hasLocalFile = _localAvatarPath.isNotEmpty && File(_localAvatarPath).existsSync();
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
                        child: Text(initials.isEmpty ? 'Z' : initials,
                            style: const TextStyle(color: ZenvoraTheme.bg, fontWeight: FontWeight.w700, fontSize: 15)),
                      ),
                    )
                  : Center(
                      child: Text(initials.isEmpty ? 'Z' : initials,
                          style: const TextStyle(color: ZenvoraTheme.bg, fontWeight: FontWeight.w700, fontSize: 15)),
                    )),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('Welcome back,', style: TextStyle(fontSize: 12, color: ZenvoraTheme.muted)),
              Text(
                userName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg),
              ),
            ],
          ),
        ),
        NotificationBell(
          selectedDeviceId: widget.selectedDeviceId,
          onPressed: widget.onOpenNotifications,
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final userName = (_user['name'] ?? '').trim().isNotEmpty ? _user['name']!.trim() : 'Zenvora User';
    final totalSecs = _apps.fold<int>(0, (sum, a) => sum + ((a['duration'] as num?)?.toInt() ?? 0));
    final totalSessions = _apps.fold<int>(0, (sum, a) => sum + ((a['sessions'] as num?)?.toInt() ?? 0));
    final top3 = _apps.take(3).toList();
    final activeHours = _hourly.where((h) => ((h['duration'] as num?)?.toInt() ?? 0) > 0).length;
    final activePct = ((activeHours / 24.0) * 100).round();

    return Container(
      color: ZenvoraTheme.bg,
      child: SafeArea(
        bottom: false,
        child: RefreshIndicator(
          color: const Color(0xFF0EA5E9),
          onRefresh: _refresh,
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.fromLTRB(18, 10, 18, 110),
            children: [
              _buildHeader(userName),
              const SizedBox(height: 18),

              if (_loading)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 60),
                  child: Center(child: CircularProgressIndicator(color: Color(0xFF0EA5E9), strokeWidth: 2.4)),
                )
              else ...[
                // 1. Borderless Semi-Circular Gauge Section
                _buildGaugeSection(totalSecs, top3),
                Divider(height: 28, thickness: 0.7, color: ZenvoraTheme.border.withValues(alpha: 0.5)),

                // 2. Borderless 3 Metric Highlights Row (with themed accent icons)
                Row(
                  children: [
                    Expanded(
                      child: _miniStatItem(
                        icon: Icons.apps_rounded,
                        bg: const Color(0xFF0EA5E9).withValues(alpha: 0.14),
                        fg: const Color(0xFF0284C7),
                        value: '${_apps.length}',
                        label: 'Active Apps',
                      ),
                    ),
                    Expanded(
                      child: _miniStatItem(
                        icon: Icons.bolt_rounded,
                        bg: const Color(0xFF10B981).withValues(alpha: 0.14),
                        fg: const Color(0xFF059669),
                        value: '$totalSessions',
                        label: 'Sessions',
                      ),
                    ),
                    Expanded(
                      child: _miniStatItem(
                        icon: Icons.star_rounded,
                        bg: const Color(0xFF8B5CF6).withValues(alpha: 0.14),
                        fg: const Color(0xFF7C3AED),
                        value: top3.isNotEmpty ? (top3.first['appName'] ?? '-').toString() : '-',
                        label: 'Top App',
                      ),
                    ),
                  ],
                ),
                Divider(height: 28, thickness: 0.7, color: ZenvoraTheme.border.withValues(alpha: 0.5)),

                // 3. Borderless Interactive Stacked Block Activity Section
                _buildStackedBlocksSection(activePct),
                Divider(height: 28, thickness: 0.7, color: ZenvoraTheme.border.withValues(alpha: 0.5)),

                // 4. Borderless App Breakdown List with Official App Logos
                const Padding(
                  padding: EdgeInsets.only(bottom: 10),
                  child: Text(
                    'App Usage Breakdown',
                    style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg),
                  ),
                ),
                if (_apps.isEmpty)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 20),
                    child: Center(
                      child: Text('No usage recorded for this device yet.', style: TextStyle(fontSize: 13, color: ZenvoraTheme.muted)),
                    ),
                  )
                else
                  ListView.separated(
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    itemCount: _apps.length > 20 ? 20 : _apps.length,
                    separatorBuilder: (_, __) => Divider(height: 12, thickness: 0.6, color: ZenvoraTheme.border.withValues(alpha: 0.45)),
                    itemBuilder: (_, i) {
                      final a = _apps[i];
                      final name = (a['appName'] ?? 'App').toString();
                      final dur = (a['duration'] as num?)?.toInt() ?? 0;
                      final sess = (a['sessions'] as num?)?.toInt() ?? 0;
                      final frac = totalSecs > 0 ? (dur / totalSecs).clamp(0.0, 1.0) : 0.0;
                      return InkWell(
                        onTap: () => _openAppDetail(a),
                        borderRadius: BorderRadius.circular(10),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 6),
                          child: Row(
                            children: [
                              _AppLogoBadge(appName: name, size: 40),
                              const SizedBox(width: 12),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: ZenvoraTheme.fg)),
                                    const SizedBox(height: 5),
                                    ClipRRect(
                                      borderRadius: BorderRadius.circular(99),
                                      child: LinearProgressIndicator(
                                        value: frac,
                                        minHeight: 5,
                                        backgroundColor: ZenvoraTheme.surface,
                                        color: const Color(0xFF0EA5E9),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 12),
                              Column(
                                crossAxisAlignment: CrossAxisAlignment.end,
                                children: [
                                  Text(_fmtDuration(dur), style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
                                  Text('$sess runs', style: const TextStyle(fontSize: 11, color: ZenvoraTheme.muted)),
                                ],
                              ),
                            ],
                          ),
                        ),
                      );
                    },
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildGaugeSection(int totalSecs, List<Map<String, dynamic>> top3) {
    const segColors = [Color(0xFF0EA5E9), Color(0xFF1E293B), Color(0xFF94A3B8)];
    final values = top3.map((e) => ((e['duration'] as num?)?.toDouble() ?? 0.0)).toList();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Row(
          children: [
            Icon(Icons.donut_large_rounded, size: 18, color: Color(0xFF0EA5E9)),
            SizedBox(width: 8),
            Text('Screen Time Usage', style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
          ],
        ),
        const SizedBox(height: 14),
        Row(
          children: [
            SizedBox(
              width: 170,
              height: 114,
              child: Stack(
                alignment: Alignment.center,
                children: [
                  CustomPaint(
                    size: const Size(170, 114),
                    painter: _SemiGaugePainter(values: values, colors: segColors),
                  ),
                  Positioned(
                    bottom: 14,
                    child: SizedBox(
                      width: 90,
                      child: Column(
                        children: [
                          FittedBox(
                            fit: BoxFit.scaleDown,
                            child: Text(
                              _fmtDuration(totalSecs),
                              style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800, color: ZenvoraTheme.fg),
                            ),
                          ),
                          const SizedBox(height: 2),
                          const Text('Total Usage', style: TextStyle(fontSize: 9.5, color: ZenvoraTheme.muted)),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (var i = 0; i < top3.length; i++)
                    GestureDetector(
                      onTap: () => _openAppDetail(top3[i]),
                      child: Padding(
                        padding: EdgeInsets.only(bottom: i < top3.length - 1 ? 10 : 0),
                        child: Row(
                          children: [
                            Container(
                              width: 3,
                              height: 26,
                              decoration: BoxDecoration(
                                color: segColors[i % segColors.length],
                                borderRadius: BorderRadius.circular(99),
                              ),
                            ),
                            const SizedBox(width: 8),
                            _AppLogoBadge(appName: (top3[i]['appName'] ?? 'App').toString(), size: 26),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    (top3[i]['appName'] ?? 'App').toString(),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(fontSize: 12, color: ZenvoraTheme.muted),
                                  ),
                                  Text(
                                    _fmtDuration((top3[i]['duration'] as num?)?.toInt() ?? 0),
                                    style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  if (top3.isEmpty)
                    const Text('No app data yet', style: TextStyle(fontSize: 12, color: ZenvoraTheme.muted)),
                ],
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _miniStatItem({
    required IconData icon,
    required Color bg,
    required Color fg,
    required String value,
    required String label,
  }) {
    return Column(
      children: [
        Container(
          width: 38,
          height: 38,
          decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
          child: Icon(icon, size: 19, color: fg),
        ),
        const SizedBox(height: 7),
        Text(
          value,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg),
        ),
        const SizedBox(height: 2),
        Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 11, color: ZenvoraTheme.muted)),
      ],
    );
  }

  Widget _buildStackedBlocksSection(int activePct) {
    final bucketsDur = List<int>.filled(8, 0);
    final bucketsSess = List<int>.filled(8, 0);
    for (final h in _hourly) {
      final hr = (h['hour'] as num?)?.toInt() ?? 0;
      final dur = (h['duration'] as num?)?.toInt() ?? 0;
      final sess = (h['sessions'] as num?)?.toInt() ?? 0;
      if (hr >= 0 && hr < 24) {
        bucketsDur[hr ~/ 3] += dur;
        bucketsSess[hr ~/ 3] += sess;
      }
    }
    final maxBucket = bucketsDur.fold<int>(1, (m, v) => v > m ? v : m);
    final sel = _selectedBucket;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Icon(Icons.bar_chart_rounded, size: 18, color: Color(0xFF0EA5E9)),
            const SizedBox(width: 8),
            const Text('Hourly Activity Cohorts', style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: ZenvoraTheme.fg)),
            const Spacer(),
            if (sel != null)
              GestureDetector(
                onTap: () => setState(() => _selectedBucket = null),
                child: const Text('Reset', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Color(0xFF0EA5E9))),
              ),
          ],
        ),
        if (sel != null) ...[
          const SizedBox(height: 8),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: BoxDecoration(
              color: const Color(0xFF0EA5E9).withValues(alpha: 0.10),
              borderRadius: BorderRadius.circular(12),
            ),
            child: Row(
              children: [
                const Icon(Icons.schedule_rounded, size: 15, color: Color(0xFF0284C7)),
                const SizedBox(width: 7),
                Expanded(
                  child: Text(
                    _bucketRanges[sel],
                    style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: ZenvoraTheme.fg),
                  ),
                ),
                Text(
                  '${_fmtDuration(bucketsDur[sel])} • ${bucketsSess[sel]} runs',
                  style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: Color(0xFF0284C7)),
                ),
              ],
            ),
          ),
        ],
        const SizedBox(height: 14),
        Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            SizedBox(
              width: 76,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('$activePct%', style: const TextStyle(fontSize: 28, fontWeight: FontWeight.w800, color: ZenvoraTheme.fg)),
                  const SizedBox(height: 4),
                  const Text('Tap bar\nfor details', style: TextStyle(fontSize: 11, color: ZenvoraTheme.muted, height: 1.3)),
                ],
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: SizedBox(
                height: 136,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: List.generate(8, (col) {
                    final ratio = (bucketsDur[col] / maxBucket).clamp(0.0, 1.0);
                    final blocks = (ratio * 9).round().clamp(1, 9);
                    final isSel = sel == col;
                    final dimmed = sel != null && !isSel;
                    return GestureDetector(
                      onTap: () => setState(() => _selectedBucket = isSel ? null : col),
                      behavior: HitTestBehavior.opaque,
                      child: AnimatedOpacity(
                        duration: const Duration(milliseconds: 160),
                        opacity: dimmed ? 0.35 : 1.0,
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.end,
                          children: [
                            ...List.generate(blocks, (b) {
                              final idxFromBottom = blocks - 1 - b;
                              final color = isSel
                                  ? const Color(0xFF0EA5E9)
                                  : (idxFromBottom >= 5
                                      ? const Color(0xFF0EA5E9)
                                      : (idxFromBottom >= 2 ? const Color(0xFF1E293B) : const Color(0xFF94A3B8)));
                              return Container(
                                width: 17,
                                height: 9,
                                margin: const EdgeInsets.only(top: 3),
                                decoration: BoxDecoration(
                                  color: color,
                                  borderRadius: BorderRadius.circular(3),
                                ),
                              );
                            }),
                            const SizedBox(height: 6),
                            Text(
                              _bucketLabels[col],
                              style: TextStyle(
                                fontSize: 9.5,
                                fontWeight: isSel ? FontWeight.w700 : FontWeight.w500,
                                color: isSel ? const Color(0xFF0EA5E9) : ZenvoraTheme.muted,
                              ),
                            ),
                          ],
                        ),
                      ),
                    );
                  }),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 10),
        const Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            _LegendDot(color: Color(0xFF0EA5E9), label: 'Peak'),
            SizedBox(width: 12),
            _LegendDot(color: Color(0xFF1E293B), label: 'Active'),
            SizedBox(width: 12),
            _LegendDot(color: Color(0xFF94A3B8), label: 'Light'),
          ],
        ),
      ],
    );
  }
}

class _AppLogoBadge extends StatelessWidget {
  final String appName;
  final double size;
  const _AppLogoBadge({required this.appName, required this.size});

  /// High-res PNG brand icon URLs via Google FaviconV2 (128px PNG) so every app
  /// (App Store, Chrome, FileZilla, Play Store, VS Code, Cursor, etc.) renders crisply
  /// and caches in Flutter's ImageCache.
  static String? _domainFor(String s) {
    // Browsers
    if (s.contains('chrome') || s.contains('com.android.chrome')) return 'chrome.google.com';
    if (s.contains('safari')) return 'apple.com/safari';
    if (s.contains('firefox')) return 'firefox.com';
    if (s.contains('brave')) return 'brave.com';
    if (s.contains('edge') || s.contains('msedge')) return 'microsoft.com/edge';
    if (s.contains('opera')) return 'opera.com';
    if (s.contains('arc')) return 'arc.net';
    if (s.contains('vivaldi')) return 'vivaldi.com';
    if (s.contains('tor')) return 'torproject.org';

    // App Stores
    if (s.contains('app store') || s.contains('appstore')) return 'apps.apple.com';
    if (s.contains('play store') || s.contains('playstore') || s.contains('google play') || s.contains('com.android.vending')) {
      return 'play.google.com';
    }
    if (s.contains('microsoft store')) return 'apps.microsoft.com';

    // FTP / Dev / IDE / Tools
    if (s.contains('filezilla') || s.contains('file zilla')) return 'filezilla-project.org';
    if (s.contains('cyberduck')) return 'cyberduck.io';
    if (s.contains('vscode') || s.contains('vs code') || s.contains('visual studio code') || s == 'code') {
      return 'code.visualstudio.com';
    }
    if (s.contains('cursor')) return 'cursor.com';
    if (s.contains('antigravity') || s.contains('gemini')) return 'gemini.google.com';
    if (s.contains('electron')) return 'electronjs.org';
    if (s.contains('xcode')) return 'developer.apple.com';
    if (s.contains('android studio')) return 'developer.android.com';
    if (s.contains('intellij') || s.contains('pycharm') || s.contains('webstorm') || s.contains('jetbrains')) {
      return 'jetbrains.com';
    }
    if (s.contains('sublime')) return 'sublimetext.com';
    if (s.contains('docker')) return 'docker.com';
    if (s.contains('postman')) return 'postman.com';
    if (s.contains('insomnia')) return 'insomnia.rest';
    if (s.contains('figma')) return 'figma.com';
    if (s.contains('canva')) return 'canva.com';
    if (s.contains('notion')) return 'notion.so';
    if (s.contains('obsidian')) return 'obsidian.md';
    if (s.contains('github')) return 'github.com';
    if (s.contains('gitlab')) return 'gitlab.com';
    if (s.contains('mongodb') || s.contains('compass')) return 'mongodb.com';
    if (s.contains('mysql')) return 'mysql.com';
    if (s.contains('dbeaver')) return 'dbeaver.io';
    if (s.contains('tableplus')) return 'tableplus.com';
    if (s.contains('warp')) return 'warp.dev';
    if (s.contains('iterm')) return 'iterm2.com';
    if (s.contains('flutter')) return 'flutter.dev';

    // Social / Messaging / Media / Productivity
    if (s.contains('telegram')) return 'telegram.org';
    if (s.contains('discord')) return 'discord.com';
    if (s.contains('slack')) return 'slack.com';
    if (s.contains('spotify')) return 'spotify.com';
    if (s.contains('youtube') || s.contains('com.google.android.youtube')) return 'youtube.com';
    if (s.contains('instagram')) return 'instagram.com';
    if (s.contains('facebook') || s.contains('fb')) return 'facebook.com';
    if (s.contains('messenger')) return 'messenger.com';
    if (s.contains('tiktok')) return 'tiktok.com';
    if (s.contains('snapchat')) return 'snapchat.com';
    if (s.contains('reddit')) return 'reddit.com';
    if (s.contains('linkedin')) return 'linkedin.com';
    if (s.contains('twitter') || s == 'x') return 'x.com';
    if (s.contains('pinterest')) return 'pinterest.com';
    if (s.contains('netflix')) return 'netflix.com';
    if (s.contains('twitch')) return 'twitch.tv';
    if (s.contains('vlc')) return 'videolan.org';
    if (s.contains('obs')) return 'obsproject.com';
    if (s.contains('steam')) return 'store.steampowered.com';
    if (s.contains('zoom')) return 'zoom.us';
    if (s.contains('skype')) return 'skype.com';
    if (s.contains('teams')) return 'teams.microsoft.com';
    if (s.contains('meet')) return 'meet.google.com';
    if (s.contains('gmail') || s.contains('com.google.android.gm')) return 'mail.google.com';
    if (s.contains('google maps') || s.contains('com.google.android.apps.maps')) return 'maps.google.com';
    if (s.contains('google drive') || s.contains('drive')) return 'drive.google.com';
    if (s.contains('google photos')) return 'photos.google.com';
    if (s.contains('google docs')) return 'docs.google.com';
    if (s.contains('google sheets')) return 'sheets.google.com';
    if (s.contains('chatgpt') || s.contains('openai')) return 'chatgpt.com';
    if (s.contains('claude')) return 'claude.ai';
    if (s.contains('perplexity')) return 'perplexity.ai';
    if (s.contains('dropbox')) return 'dropbox.com';
    if (s.contains('adobe') || s.contains('photoshop') || s.contains('premiere') || s.contains('illustrator')) {
      return 'adobe.com';
    }
    if (s.contains('excel')) return 'excel.cloud.microsoft';
    if (s.contains('word')) return 'word.cloud.microsoft';
    if (s.contains('powerpoint')) return 'powerpoint.cloud.microsoft';
    if (s.contains('outlook')) return 'outlook.live.com';
    if (s.contains('signal')) return 'signal.org';
    if (s.contains('wechat')) return 'wechat.com';
    if (s.contains('viber')) return 'viber.com';
    if (s.contains('blender')) return 'blender.org';
    if (s.contains('unity')) return 'unity.com';
    if (s.contains('capcut')) return 'capcut.com';
    if (s.contains('anydesk')) return 'anydesk.com';
    if (s.contains('teamviewer')) return 'teamviewer.com';

    // Smart auto-favicon for recognizable brand app names (skip OS generic utilities)
    final cleaned = s
        .replaceAll(RegExp(r'\.(exe|app|dmg|apk)$'), '')
        .replaceAll(RegExp(r'[^a-z0-9]'), '');
    const skipAuto = {
      'finder', 'terminal', 'shell', 'settings', 'systemsettings', 'systempreferences',
      'files', 'explorer', 'calculator', 'clock', 'camera', 'photos', 'gallery',
      'contacts', 'phone', 'dialer', 'messages', 'sms', 'notes', 'calendar', 'mail',
      'preview', 'activitymonitor', 'taskmanager', 'notepad', 'launcher', 'systemui',
      'unknown', 'desktop', 'home', 'lockscreen', 'installer', 'loginwindow',
    };
    if (cleaned.length >= 3 && cleaned.length <= 20 && !skipAuto.contains(cleaned) && !s.contains('com.android.') && !s.contains('com.apple.')) {
      return '$cleaned.com';
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final s = appName.toLowerCase().trim();
    if (s.contains('zenvora')) {
      return ClipOval(
        child: Image.asset('assets/icons/zenvora_logo.jpg', width: size, height: size, fit: BoxFit.cover),
      );
    }
    if (s.contains('whatsapp')) {
      return Container(
        width: size,
        height: size,
        decoration: const BoxDecoration(color: Color(0xFF25D366), shape: BoxShape.circle),
        child: Icon(Icons.call_rounded, size: size * 0.48, color: Colors.white),
      );
    }
    final domain = _domainFor(s);
    if (domain != null) {
      return Container(
        width: size,
        height: size,
        decoration: BoxDecoration(
          color: const Color(0xFFF1F5F9),
          shape: BoxShape.circle,
          border: Border.all(color: const Color(0xFFE2E8F0), width: 0.8),
        ),
        clipBehavior: Clip.antiAlias,
        child: Padding(
          padding: EdgeInsets.all(size * 0.16),
          child: Image.network(
            'https://www.google.com/s2/favicons?domain=$domain&sz=128',
            fit: BoxFit.contain,
            cacheWidth: (size * 3).round(),
            errorBuilder: (_, __, ___) => _fallbackIcon(s),
          ),
        ),
      );
    }
    return _fallbackIcon(s);
  }

  Widget _fallbackIcon(String s) {
    final (Color bg, Color fg, IconData icon) = s.contains('app store') || s.contains('play store')
        ? (const Color(0xFFD6F1FC), const Color(0xFF0284C7), Icons.shopping_bag_rounded)
        : s.contains('setting') || s.contains('preference')
            ? (const Color(0xFFE2E8F0), const Color(0xFF475569), Icons.settings_rounded)
            : s.contains('terminal') || s.contains('iterm') || s.contains('shell') || s.contains('cmd') || s.contains('powershell')
                ? (const Color(0xFFE2E8F0), const Color(0xFF1E293B), Icons.terminal_rounded)
                : s.contains('finder') || s.contains('file') || s.contains('explorer')
                    ? (const Color(0xFFD6F1FC), const Color(0xFF0284C7), Icons.folder_rounded)
                    : s.contains('camera')
                        ? (const Color(0xFFFEF3C7), const Color(0xFFD97706), Icons.camera_alt_rounded)
                        : s.contains('photo') || s.contains('gallery')
                            ? (const Color(0xFFFCE7F3), const Color(0xFFDB2777), Icons.photo_library_rounded)
                            : s.contains('phone') || s.contains('dialer') || s.contains('call')
                                ? (const Color(0xFFDCFCE7), const Color(0xFF16A34A), Icons.call_rounded)
                                : s.contains('message') || s.contains('sms')
                                    ? (const Color(0xFFDCFCE7), const Color(0xFF16A34A), Icons.chat_bubble_rounded)
                                    : s.contains('contact')
                                        ? (const Color(0xFFEDE9FE), const Color(0xFF7C3AED), Icons.contacts_rounded)
                                        : s.contains('mail')
                                            ? (const Color(0xFFDBEAFE), const Color(0xFF2563EB), Icons.mail_rounded)
                                            : s.contains('note')
                                                ? (const Color(0xFFFEF9C3), const Color(0xFFCA8A04), Icons.sticky_note_2_rounded)
                                                : s.contains('calendar')
                                                    ? (const Color(0xFFFEE2E2), const Color(0xFFDC2626), Icons.calendar_today_rounded)
                                                    : s.contains('clock')
                                                        ? (const Color(0xFFE0E7FF), const Color(0xFF4F46E5), Icons.schedule_rounded)
                                                        : s.contains('calc')
                                                            ? (const Color(0xFFFFEDD5), const Color(0xFFEA580C), Icons.calculate_rounded)
                                                            : (const Color(0xFFE0F2FE), const Color(0xFF0284C7), Icons.apps_rounded);
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
      child: Icon(icon, size: size * 0.48, color: fg),
    );
  }
}

class _LegendDot extends StatelessWidget {
  final Color color;
  final String label;
  const _LegendDot({required this.color, required this.label});

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(width: 8, height: 8, decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(2))),
        const SizedBox(width: 5),
        Text(label, style: const TextStyle(fontSize: 11, color: ZenvoraTheme.muted)),
      ],
    );
  }
}

class _SemiGaugePainter extends CustomPainter {
  final List<double> values;
  final List<Color> colors;
  _SemiGaugePainter({required this.values, required this.colors});

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width / 2, size.height - 10);
    final radius = math.min(size.width / 2 - 14, size.height - 20);
    final rect = Rect.fromCircle(center: center, radius: radius);

    final bgPaint = Paint()
      ..color = const Color(0xFFE2E8F0)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 15
      ..strokeCap = StrokeCap.butt;
    canvas.drawArc(rect, math.pi, math.pi, false, bgPaint);

    final total = values.fold<double>(0, (s, v) => s + v);
    if (total <= 0) return;

    double start = math.pi;
    const gap = 0.05;
    for (var i = 0; i < values.length; i++) {
      final sweep = ((values[i] / total) * math.pi) - gap;
      if (sweep <= 0.02) continue;
      final p = Paint()
        ..color = colors[i % colors.length]
        ..style = PaintingStyle.stroke
        ..strokeWidth = 15
        ..strokeCap = StrokeCap.butt;
      canvas.drawArc(rect, start, sweep, false, p);
      start += sweep + gap;
    }
  }

  @override
  bool shouldRepaint(covariant _SemiGaugePainter oldDelegate) => true;
}
