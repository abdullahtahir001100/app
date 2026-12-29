import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/mic_equalizer.dart';
import '../widgets/notification_bell.dart';
import 'login_screen.dart';

class DashboardScreen extends StatefulWidget {
  final String? selectedDeviceId;
  final void Function(String deviceId, int tabIndex) onOpenTool;
  final VoidCallback onOpenLogs;
  final ValueChanged<String>? onSelectDevice;

  const DashboardScreen({
    super.key,
    this.selectedDeviceId,
    required this.onOpenTool,
    required this.onOpenLogs,
    this.onSelectDevice,
  });

  @override
  State<DashboardScreen> createState() => _DashboardScreenState();
}

class _DashboardScreenState extends State<DashboardScreen>
    with TickerProviderStateMixin {
  List<Map<String, dynamic>> _devices = [];
  List<Map<String, dynamic>> _activityRows = [];
  Map<String, String> _user = {};
  bool _loading = true;
  String? _syncError;
  bool _searchOpen = false;
  String _searchQuery = '';
  String? _lastActivityDeviceId;
  int _selectedWaveIdx = 5;
  String? _listeningDeviceId;
  String? _talkingDeviceId;
  double _liveAudioLevel = 0.0;
  List<double> _rxBands = List<double>.filled(11, 0.0);
  double _txAudioLevel = 0.0;
  List<double> _txBands = List<double>.filled(11, 0.0);
  final _searchCtrl = TextEditingController();
  StreamSubscription<Map<String, dynamic>>? _wsSub;
  StreamSubscription<Map<String, dynamic>>? _audioLevelSub;
  Timer? _syncTimer;
  Timer? _topToastTimer;
  OverlayEntry? _topToastEntry;

  double _deckPos = 0.0;
  bool _syncedInitialDeck = false;
  late final AnimationController _snapCtrl;
  late final AnimationController _micWaveCtrl;
  late final AnimationController _cardMicCtrl;
  Animation<double>? _snapAnim;

  @override
  void initState() {
    super.initState();
    _snapCtrl = AnimationController(
        vsync: this, duration: const Duration(milliseconds: 320))
      ..addListener(() {
        if (_snapAnim != null && mounted) {
          setState(() => _deckPos = _snapAnim!.value);
        }
      });
    _micWaveCtrl = AnimationController(
        vsync: this, duration: const Duration(milliseconds: 1100));
    _cardMicCtrl = AnimationController(
        vsync: this, duration: const Duration(milliseconds: 900));
    if (ZenvoraWsClient.instance.talkingDeviceNotifier.value != null) {
      _cardMicCtrl.repeat();
    }

    if (ServerConfig.memoryDevices != null &&
        ServerConfig.memoryDevices!.isNotEmpty) {
      _devices = ServerConfig.memoryDevices!;
      _syncDeckToSelected(_devices);
      _loading = false;
      _loadDeviceActivity(_activeDeviceId(_devices));
    } else {
      ServerConfig.getCachedDevices().then((cached) {
        if (mounted && cached.isNotEmpty && _devices.isEmpty) {
          final offlineCached = cached
              .map((d) => <String, dynamic>{...d, 'status': 'offline'})
              .toList();
          setState(() {
            _devices = offlineCached;
            _syncDeckToSelected(offlineCached);
            _loading = false;
          });
          _loadDeviceActivity(_activeDeviceId(offlineCached));
        }
      });
    }

    ServerConfig.getUserMeta().then((u) {
      if (mounted) setState(() => _user = u);
    });
    ApiClient.fetchMe().then((_) async {
      final u = await ServerConfig.getUserMeta();
      if (mounted) setState(() => _user = u);
    }).catchError((_) {});

    _fetchDevices(initial: _devices.isEmpty);

    _wsSub = ZenvoraWsClient.instance.events.listen((event) {
      if (!mounted) return;
      final type = (event['type'] ?? '').toString();
      if (type == 'device_status_update') {
        final devId = (event['deviceId'] ?? '').toString();
        final status = (event['status'] ?? '').toString();
        if (devId.isNotEmpty && status.isNotEmpty) {
          setState(() {
            _devices = _devices
                .map((d) => (d['deviceId'] ?? '').toString() == devId
                    ? <String, dynamic>{...d, 'status': status}
                    : d)
                .toList();
          });
        }
        _fetchDevices();
        _stopAudioIfDeviceOffline();
      } else if (type == 'device_online' ||
          type == 'device_offline' ||
          type == 'device_update' ||
          type == 'agent_connected' ||
          type == 'agent_disconnected' ||
          type == 'telemetry' ||
          type == 'devices') {
        _fetchDevices();
      } else if (type == 'notification' ||
          type == 'activity' ||
          type == 'log') {
        _loadDeviceActivity(_activeDeviceId(_devices), force: true);
      }
    });

    _syncTimer = Timer.periodic(const Duration(seconds: 6), (_) {
      if (mounted) _fetchDevices();
    });

    _audioLevelSub = ZenvoraWsClient.instance.audioMetrics.listen((m) {
      if (!mounted) return;
      final dir = (m['dir'] ?? 'rx').toString();
      final lvl = (m['level'] as num?)?.toDouble() ?? 0.0;
      final rawBands =
          (m['bands'] as List?)?.cast<double>() ?? const <double>[];
      if (dir == 'rx' && _listeningDeviceId != null) {
        setState(() {
          _liveAudioLevel = _liveAudioLevel * 0.35 + lvl * 0.65;
          if (rawBands.isNotEmpty) {
            for (int i = 0; i < _rxBands.length && i < rawBands.length; i++) {
              _rxBands[i] = _rxBands[i] * 0.30 + rawBands[i] * 0.70;
            }
          }
        });
      } else if (dir == 'tx' && _talkingDeviceId != null) {
        setState(() {
          _txAudioLevel = _txAudioLevel * 0.30 + lvl * 0.70;
          if (rawBands.isNotEmpty) {
            for (int i = 0; i < _txBands.length && i < rawBands.length; i++) {
              _txBands[i] = _txBands[i] * 0.25 + rawBands[i] * 0.75;
            }
          }
        });
      }
    });
  }

  void _syncDeckToSelected(List<Map<String, dynamic>> list) {
    if (_syncedInitialDeck || list.isEmpty) return;
    final target = (widget.selectedDeviceId ?? '').trim();
    if (target.isEmpty) return;
    final idx = list.indexWhere((d) => (d['deviceId'] ?? '').toString() == target);
    if (idx >= 0) {
      _deckPos = idx.toDouble();
      _syncedInitialDeck = true;
    }
  }

  String? _activeDeviceId(List<Map<String, dynamic>> list) {
    if (list.isEmpty) return null;
    final n = list.length;
    final idx = ((_deckPos.round() % n) + n) % n;
    return (list[idx]['deviceId'] ?? '').toString();
  }

  Future<void> _fetchDevices({bool initial = false}) async {
    try {
      final res = await ApiClient.listDevicesRaw();
      if (!mounted) return;
      if (res['_status'] == 401) {
        await ServerConfig.clearSession();
        if (!mounted) return;
        Navigator.of(context).pushAndRemoveUntil(
          MaterialPageRoute(builder: (_) => const LoginScreen()),
          (_) => false,
        );
        return;
      }
      final raw = res['devices'];
      if (raw is List) {
        final list = raw
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        await ServerConfig.saveCachedDevices(list);
        if (!mounted) return;
        final prevActiveId = _activeDeviceId(_devices) ?? widget.selectedDeviceId;
        setState(() {
          _devices = list;
          _syncError = null;
          _loading = false;
          if (!_syncedInitialDeck) {
            _syncDeckToSelected(list);
          } else if (prevActiveId != null && prevActiveId.isNotEmpty) {
            final keepIdx = list.indexWhere((d) => (d['deviceId'] ?? '').toString() == prevActiveId);
            if (keepIdx >= 0) _deckPos = keepIdx.toDouble();
          }
          if (list.isNotEmpty && _deckPos > list.length - 1) {
            _deckPos = (list.length - 1).toDouble();
          }
        });
        final aid = _activeDeviceId(list);
        if (aid != null && aid.isNotEmpty) {
          widget.onSelectDevice?.call(aid);
        }
        _stopAudioIfDeviceOffline();
        _loadDeviceActivity(aid);
      } else {
        setState(() {
          _syncError =
              (res['message'] ?? res['error'] ?? 'Unable to load devices')
                  .toString();
          if (initial) _loading = false;
        });
      }
    } catch (e) {
      debugPrint('[Dashboard] _fetchDevices error: $e');
      if (mounted) {
        setState(() {
          if (_devices.isNotEmpty) {
            _devices = _devices
                .map((d) => <String, dynamic>{...d, 'status': 'offline'})
                .toList();
          } else {
            _syncError = 'Reconnecting to server...';
          }
          if (initial) _loading = false;
        });
        _stopAudioIfDeviceOffline();
      }
    }
  }

  Future<void> _loadDeviceActivity(String? deviceId,
      {bool force = false}) async {
    if (deviceId == null || deviceId.isEmpty) return;
    if (!force && _lastActivityDeviceId == deviceId && _activityRows.isNotEmpty)
      return;
    _lastActivityDeviceId = deviceId;

    try {
      final results = await Future.wait([
        ApiClient.listNotifications(deviceId: deviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listBrowserHistory(deviceId: deviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listAppHistory(deviceId: deviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
        ApiClient.listActivityLogs(deviceId: deviceId)
            .catchError((_) => <Map<String, dynamic>>[]),
      ]);
      if (!mounted) return;

      final notifs = results[0].map((n) {
        final title =
            (n['title'] ?? n['appName'] ?? n['packageName'] ?? 'Notification')
                .toString();
        final body = (n['text'] ?? n['body'] ?? n['message'] ?? '').toString();
        final ts = n['timestamp'] ?? n['createdAt'] ?? n['time'];
        return <String, dynamic>{
          'kind': 'notification',
          'title': body.isNotEmpty ? '$title · $body' : title,
          'time': ts,
        };
      });

      final browsers = results[1].map((b) {
        final title = (b['title'] ?? b['domain'] ?? b['url'] ?? 'Browser Visit')
            .toString();
        final ts =
            b['visitedAt'] ?? b['timestamp'] ?? b['createdAt'] ?? b['time'];
        return <String, dynamic>{
          'kind': 'browser',
          'title': title,
          'time': ts,
        };
      });

      final apps = results[2].map((a) {
        final title =
            (a['appName'] ?? a['packageName'] ?? a['title'] ?? 'App Activity')
                .toString();
        final ts =
            a['timestamp'] ?? a['lastUsed'] ?? a['createdAt'] ?? a['time'];
        return <String, dynamic>{
          'kind': 'app',
          'title': title,
          'time': ts,
        };
      });

      final logs = results[3].map((l) {
        final action = (l['action'] ??
                l['eventType'] ??
                l['type'] ??
                l['event'] ??
                'Activity')
            .toString();
        final detail = (l['detail'] ??
                l['appName'] ??
                l['url'] ??
                l['title'] ??
                l['message'] ??
                '')
            .toString();
        final ts = l['timestamp'] ?? l['createdAt'] ?? l['time'];
        return <String, dynamic>{
          'kind': 'activity',
          'title': detail.isNotEmpty ? detail : action,
          'time': ts,
        };
      });

      final combined = <Map<String, dynamic>>[
        ...notifs,
        ...browsers,
        ...apps,
        ...logs
      ];
      combined.sort((a, b) {
        final da =
            DateTime.tryParse((a['time'] ?? '').toString()) ?? DateTime(2000);
        final db =
            DateTime.tryParse((b['time'] ?? '').toString()) ?? DateTime(2000);
        return db.compareTo(da);
      });

      setState(() {
        _activityRows = combined.take(10).toList();
      });
    } catch (_) {}
  }

  void _animateToIndex(
      double target, int count, List<Map<String, dynamic>> filtered) {
    final endTarget = count <= 1 ? 0.0 : target;
    _snapAnim = Tween<double>(begin: _deckPos, end: endTarget).animate(
      CurvedAnimation(parent: _snapCtrl, curve: Curves.easeOutCubic),
    );
    _snapCtrl.forward(from: 0.0).whenComplete(() {
      if (mounted && filtered.isNotEmpty) {
        final n = filtered.length;
        final idx = ((endTarget.round() % n) + n) % n;
        final aid = (filtered[idx]['deviceId'] ?? '').toString();
        if (aid.isNotEmpty) widget.onSelectDevice?.call(aid);
        _loadDeviceActivity(aid, force: true);
      }
    });
  }

  @override
  void dispose() {
    _wsSub?.cancel();
    _audioLevelSub?.cancel();
    _syncTimer?.cancel();
    _topToastTimer?.cancel();
    _topToastEntry?.remove();
    _topToastEntry = null;
    _snapCtrl.dispose();
    _micWaveCtrl.dispose();
    _cardMicCtrl.dispose();
    _searchCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final userName = (_user['name']?.trim().isNotEmpty == true)
        ? _user['name']!.trim()
        : 'Zenvora Operator';

    final q = _searchQuery.trim().toLowerCase();
    final filteredDevices = q.isEmpty
        ? _devices
        : _devices.where((d) {
            final hay =
                '${d['deviceId']} ${d['label']} ${d['hostname']} ${d['platform']} ${d['model']}'
                    .toLowerCase();
            return hay.contains(q);
          }).toList();

    final activeIdx = filteredDevices.isEmpty
        ? 0
        : ((_deckPos.round() % filteredDevices.length) +
                filteredDevices.length) %
            filteredDevices.length;
    final activeDeviceId = filteredDevices.isEmpty
        ? ''
        : (filteredDevices[activeIdx]['deviceId'] ?? '').toString();

    return SafeArea(
      bottom: false,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 24),
        children: [
          _buildBorderlessHeader(context, userName),
          if (_searchOpen) ...[
            const SizedBox(height: 10),
            TextField(
              controller: _searchCtrl,
              autofocus: true,
              onChanged: (v) => setState(() {
                _searchQuery = v;
                _deckPos = 0.0;
              }),
              decoration: InputDecoration(
                hintText: 'Search devices by name, ID, or OS...',
                prefixIcon: const Icon(Icons.search_rounded,
                    size: 19, color: ZenvoraTheme.muted),
                suffixIcon: _searchQuery.isNotEmpty
                    ? IconButton(
                        icon: const Icon(Icons.close_rounded,
                            size: 18, color: ZenvoraTheme.muted),
                        onPressed: () {
                          _searchCtrl.clear();
                          setState(() {
                            _searchQuery = '';
                            _deckPos = 0.0;
                          });
                        },
                      )
                    : null,
                contentPadding:
                    const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
              ),
            ),
          ],
          const SizedBox(height: 12),
          if (_loading || (_devices.isEmpty && _syncError != null))
            SizedBox(
              height: MediaQuery.of(context).size.height * 0.55,
              child: Center(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const SizedBox(
                      width: 24,
                      height: 24,
                      child: CircularProgressIndicator(
                          strokeWidth: 2.3, color: Color(0xFF0EA5E9)),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      _syncError ?? 'Loading devices...',
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                          fontSize: 13.5, color: ZenvoraTheme.muted),
                    ),
                  ],
                ),
              ),
            )
          else if (filteredDevices.isEmpty)
            SizedBox(
              height: MediaQuery.of(context).size.height * 0.45,
              child: Center(
                child: Text(
                  q.isNotEmpty
                      ? 'No devices matching "$_searchQuery".'
                      : 'No devices paired yet.',
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                      fontSize: 13.5, color: ZenvoraTheme.muted),
                ),
              ),
            )
          else ...[
            // Top-aligned 3D Vertical Swipeable Card Stack
            _buildVerticalCardStack(filteredDevices),

            // Horizontal dots below the card stack
            if (filteredDevices.length > 1)
              Padding(
                padding: const EdgeInsets.only(top: 22, bottom: 16),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children:
                      List.generate(math.min(filteredDevices.length, 4), (i) {
                    final active = activeIdx == i || (i == 3 && activeIdx >= 3);
                    return AnimatedContainer(
                      duration: const Duration(milliseconds: 200),
                      margin: const EdgeInsets.symmetric(horizontal: 3),
                      width: active ? 16 : 6,
                      height: 5,
                      decoration: BoxDecoration(
                        color: active
                            ? const Color(0xFF0EA5E9)
                            : ZenvoraTheme.border,
                        borderRadius: BorderRadius.circular(99),
                      ),
                    );
                  }),
                ),
              )
            else
              const SizedBox(height: 24),

            // 3 Circular White Action Buttons (Camera, Files, Screen) synced to active card
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceEvenly,
              children: [
                _circleQuickAction(
                  icon: Icons.camera_alt_outlined,
                  label: 'Camera',
                  onTap: () => widget.onOpenTool(activeDeviceId, 2),
                ),
                _circleQuickAction(
                  icon: Icons.description_outlined,
                  label: 'Files',
                  onTap: () => widget.onOpenTool(activeDeviceId, 3),
                ),
                _circleQuickAction(
                  icon: Icons.monitor_outlined,
                  label: 'Screen',
                  onTap: () => widget.onOpenTool(activeDeviceId, 1),
                ),
              ],
            ),
            const SizedBox(height: 20),

            // Multi-Wave Activity Chart replacing table
            _buildMultiWaveChart(activeIdx, filteredDevices),
            const SizedBox(height: 16),

            // Animated Microphone Equalizer + On/Off Listening Toggle
            _buildMicrophoneSection(activeDeviceId),
          ],
        ],
      ),
    );
  }

  Widget _circleQuickAction({
    required IconData icon,
    required String label,
    required VoidCallback onTap,
  }) {
    return GestureDetector(
      onTap: onTap,
      child: Column(
        children: [
          Container(
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: Colors.white,
              shape: BoxShape.circle,
              border:
                  Border.all(color: ZenvoraTheme.border.withValues(alpha: 0.7)),
              boxShadow: [
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.05),
                  blurRadius: 12,
                  offset: const Offset(0, 4),
                ),
              ],
            ),
            child: Icon(icon, size: 22, color: ZenvoraTheme.fg),
          ),
          const SizedBox(height: 7),
          Text(
            label,
            style: const TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w500,
                color: ZenvoraTheme.fg),
          ),
        ],
      ),
    );
  }

  bool _isDeviceOnline(String deviceId) {
    if (deviceId.isEmpty) return false;
    for (final d in _devices) {
      if ((d['deviceId'] ?? '').toString() == deviceId) {
        return d['status'] == 'online';
      }
    }
    return false;
  }

  void _stopAudioIfDeviceOffline() {
    final talkId = _talkingDeviceId;
    if (talkId != null && !_isDeviceOnline(talkId)) {
      if (mounted) {
        setState(() => _talkingDeviceId = null);
      } else {
        _talkingDeviceId = null;
      }
      _cardMicCtrl.stop();
      ZenvoraWsClient.instance.stopTalkToDevice(talkId);
    }
    final listenId = _listeningDeviceId;
    if (listenId != null && !_isDeviceOnline(listenId)) {
      if (mounted) {
        setState(() {
          _listeningDeviceId = null;
          _liveAudioLevel = 0.0;
        });
      } else {
        _listeningDeviceId = null;
        _liveAudioLevel = 0.0;
      }
      _micWaveCtrl.stop();
      ZenvoraWsClient.instance.stopListenDeviceMic(listenId);
    }
  }

  void _showZenvoraStatusPopup({
    required String title,
    required String message,
    IconData icon = Icons.wifi_off_rounded,
    Color accent = const Color(0xFFEF4444),
  }) {
    if (!mounted) return;
    _topToastTimer?.cancel();
    _topToastEntry?.remove();
    _topToastEntry = null;

    final overlay = Overlay.maybeOf(context);
    if (overlay == null) return;
    final topPad = MediaQuery.of(context).padding.top + 8;

    late OverlayEntry entry;
    entry = OverlayEntry(
      builder: (_) => Positioned(
        top: topPad,
        left: 20,
        right: 20,
        child: IgnorePointer(
          child: Center(
            child: Material(
              color: Colors.transparent,
              child: TweenAnimationBuilder<double>(
                tween: Tween(begin: 0.0, end: 1.0),
                duration: const Duration(milliseconds: 180),
                curve: Curves.easeOut,
                builder: (_, v, child) => Opacity(
                  opacity: v,
                  child: Transform.translate(
                    offset: Offset(0, -10 * (1 - v)),
                    child: child,
                  ),
                ),
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.86),
                    borderRadius: BorderRadius.circular(999),
                    border: Border.all(
                      color: accent.withValues(alpha: 0.24),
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
                      Icon(icon,
                          size: 15, color: accent.withValues(alpha: 0.9)),
                      const SizedBox(width: 7),
                      Flexible(
                        child: Text(
                          '$title · $message',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                            color:
                                const Color(0xFF0F172A).withValues(alpha: 0.88),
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
    );

    _topToastEntry = entry;
    overlay.insert(entry);
    _topToastTimer = Timer(const Duration(milliseconds: 2200), () {
      if (_topToastEntry == entry) {
        entry.remove();
        _topToastEntry = null;
      }
    });
  }

  Future<void> _toggleCardMic(String deviceId) async {
    final ws = ZenvoraWsClient.instance;
    final prev = ws.talkingDeviceNotifier.value;
    if (prev == deviceId) {
      _cardMicCtrl.stop();
      await ws.stopTalkToDevice(deviceId);
      if (mounted) setState(() {});
      return;
    }
    if (!_isDeviceOnline(deviceId)) {
      _showZenvoraStatusPopup(
        title: 'Device Offline',
        message: 'Connect the device to use Speak to PC.',
        icon: Icons.mic_off_rounded,
      );
      return;
    }
    final ok = await ws.startTalkToDevice(deviceId);
    if (!mounted) return;
    if (ok) {
      _cardMicCtrl.repeat();
      setState(() {});
    } else {
      _cardMicCtrl.stop();
      _showZenvoraStatusPopup(
        title: 'Mic Unavailable',
        message:
            'Could not start microphone. Allow mic permission and try again.',
        icon: Icons.mic_none_rounded,
        accent: const Color(0xFF0EA5E9),
      );
    }
  }

  Future<void> _toggleMic(String deviceId) async {
    final ws = ZenvoraWsClient.instance;
    final prev = ws.listeningDeviceNotifier.value;
    if (prev == deviceId) {
      _micWaveCtrl.stop();
      await ws.stopListenDeviceMic(deviceId);
      if (mounted) setState(() {});
      return;
    }
    if (!_isDeviceOnline(deviceId)) {
      _showZenvoraStatusPopup(
        title: 'Device Offline',
        message: 'Live mic listening is unavailable.',
        icon: Icons.hearing_disabled_rounded,
      );
      return;
    }
    _micWaveCtrl.repeat();
    await ws.startListenDeviceMic(deviceId);
    if (mounted) setState(() {});
  }

  Widget _buildMicrophoneSection(String activeDeviceId) {
    final ws = ZenvoraWsClient.instance;
    return ValueListenableBuilder<String?>(
      valueListenable: ws.listeningDeviceNotifier,
      builder: (_, listeningId, __) {
        final listening =
            activeDeviceId.isNotEmpty && listeningId == activeDeviceId;
        return Column(
          children: [
            ZenvoraMicEqualizer(
              deviceId: activeDeviceId,
              height: 62,
              width: 240,
            ),
            const SizedBox(height: 10),
            GestureDetector(
              onTap: () => _toggleMic(activeDeviceId),
              child: AnimatedContainer(
                duration: const Duration(milliseconds: 220),
                padding:
                    const EdgeInsets.symmetric(horizontal: 16, vertical: 9),
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(
                    color: listening
                        ? const Color(0xFF0EA5E9).withValues(alpha: 0.45)
                        : ZenvoraTheme.border,
                  ),
                  boxShadow: [
                    BoxShadow(
                      color:
                          (listening ? const Color(0xFF0EA5E9) : Colors.black)
                              .withValues(alpha: 0.07),
                      blurRadius: 12,
                      offset: const Offset(0, 4),
                    ),
                  ],
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 8,
                      height: 8,
                      decoration: BoxDecoration(
                        color: listening
                            ? const Color(0xFF2563EB)
                            : const Color(0xFF94A3B8),
                        shape: BoxShape.circle,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      listening ? 'Listening...' : 'Mic Off',
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: listening
                            ? const Color(0xFF1D4ED8)
                            : ZenvoraTheme.muted,
                      ),
                    ),
                    const SizedBox(width: 10),
                    Icon(
                      listening ? Icons.mic_rounded : Icons.mic_off_rounded,
                      size: 17,
                      color: listening
                          ? const Color(0xFF2563EB)
                          : ZenvoraTheme.muted,
                    ),
                  ],
                ),
              ),
            ),
          ],
        );
      },
    );
  }

  Widget _buildMultiWaveChart(
      int activeIdx, List<Map<String, dynamic>> devices) {
    final activeDev =
        devices.isNotEmpty ? devices[activeIdx] : <String, dynamic>{};
    final online = activeDev['status'] == 'online';
    final bat =
        activeDev['battery'] != null ? '${activeDev['battery']}%' : '--';
    final sto =
        activeDev['storage'] != null ? '${activeDev['storage']}%' : '--';
    final logCount = _activityRows.length;

    final labels = ['Alerts', 'Apps', 'Web', 'Files', 'Shell', 'Live', 'Total'];
    final badges = [
      '${_activityRows.where((r) => r['kind'] == 'notification').length} Alerts',
      '${_activityRows.where((r) => r['kind'] == 'app').length} Apps',
      '${_activityRows.where((r) => r['kind'] == 'browser').length} Web',
      'Sto $sto',
      'Bat $bat',
      online ? 'Online' : 'Offline',
      '$logCount Logs',
    ];
    final idx = _selectedWaveIdx.clamp(0, labels.length - 1);

    return LayoutBuilder(
      builder: (ctx, constraints) {
        void pickAt(double dx) {
          final frac = (dx / constraints.maxWidth).clamp(0.0, 0.999);
          final next =
              (frac * labels.length).floor().clamp(0, labels.length - 1);
          if (next != _selectedWaveIdx) {
            setState(() => _selectedWaveIdx = next);
          }
        }

        return GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapDown: (d) => pickAt(d.localPosition.dx),
          onHorizontalDragUpdate: (d) => pickAt(d.localPosition.dx),
          child: SizedBox(
            height: 178,
            width: double.infinity,
            child: CustomPaint(
              painter: _MultiWaveChartPainter(
                labels: labels,
                selectedIndex: idx,
                badgeText: badges[idx],
                seed: activeIdx + logCount,
              ),
            ),
          ),
        );
      },
    );
  }

  double _circularDiff(int idx, double pos, int count) {
    if (count <= 1) return 0.0;
    double d = (idx - pos) % count;
    if (d > count / 2.0) d -= count;
    if (d < -count / 2.0) d += count;
    return d;
  }

  Widget _buildVerticalCardStack(List<Map<String, dynamic>> devices) {
    final count = devices.length;
    final currentPos = count <= 1 ? 0.0 : _deckPos;

    final order = List<int>.generate(count, (i) => i)
      ..sort((a, b) => _circularDiff(b, currentPos, count)
          .abs()
          .compareTo(_circularDiff(a, currentPos, count).abs()));

    const cardH = 218.0;
    final stackH = count > 1 ? 286.0 : 224.0;

    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onVerticalDragStart: (_) => _snapCtrl.stop(),
      onVerticalDragUpdate: (details) {
        if (count <= 1) return;
        setState(() {
          // Infinite continuous vertical loop
          _deckPos = _deckPos - details.delta.dy / 145.0;
        });
      },
      onVerticalDragEnd: (details) {
        if (count <= 1) {
          _animateToIndex(0, count, devices);
          return;
        }
        final v = details.primaryVelocity ?? 0.0;
        double target = _deckPos.roundToDouble();
        if (v < -300) {
          target = (_deckPos.floor() + 1).toDouble();
        } else if (v > 300) {
          target = (_deckPos.ceil() - 1).toDouble();
        }
        _animateToIndex(target, count, devices);
      },
      child: SizedBox(
        height: stackH,
        child: Stack(
          alignment: Alignment.center,
          clipBehavior: Clip.none,
          children: [
            for (final idx in order)
              _buildStackedCardItem(
                  devices[idx], idx, currentPos, cardH, count, devices),
          ],
        ),
      ),
    );
  }

  Widget _buildStackedCardItem(
    Map<String, dynamic> d,
    int idx,
    double currentPos,
    double cardH,
    int count,
    List<Map<String, dynamic>> devices,
  ) {
    final diff = _circularDiff(idx, currentPos, count);
    final absDiff = diff.abs();
    if (absDiff > 3.2) return const SizedBox.shrink();

    final scale = (1.0 - absDiff * 0.08).clamp(0.72, 1.0);
    final dy = diff * 30.0 + (diff > 0 ? 8.0 : (diff < 0 ? -8.0 : 0.0));
    final opacity = (1.0 - absDiff * 0.18).clamp(0.24, 1.0);
    final isFront = absDiff < 0.45;

    return Transform.translate(
      offset: Offset(0, dy),
      child: Transform.scale(
        scale: scale,
        child: Opacity(
          opacity: opacity,
          child: SizedBox(
            height: cardH,
            width: double.infinity,
            child: _bluishPearlDeviceCard(d, isFront, idx, count, devices),
          ),
        ),
      ),
    );
  }

  Widget _bluishPearlDeviceCard(
    Map<String, dynamic> d,
    bool isFront,
    int idx,
    int count,
    List<Map<String, dynamic>> devices,
  ) {
    final id = (d['deviceId'] ?? '').toString();
    final online = d['status'] == 'online';
    final platformRaw = (d['platform'] ?? 'agent').toString();
    final platformTitle = platformRaw.toUpperCase();
    final displayTitle =
        (d['label'] ?? d['hostname'] ?? d['deviceName'] ?? d['model'] ?? id)
            .toString();
    final isAndroid = platformRaw.toLowerCase().contains('android');

    final shortId = id.length > 4
        ? id.substring(id.length - 4).toUpperCase()
        : id.toUpperCase();
    final num? batNum = d['battery'] is num
        ? d['battery'] as num
        : num.tryParse(d['battery']?.toString() ?? '');
    final double batFrac =
        batNum != null ? (batNum.toDouble() / 100.0).clamp(0.0, 1.0) : 0.0;
    final batText = batNum != null ? '${batNum.round()}%' : '--';

    final num? stoNum = d['storage'] is num
        ? d['storage'] as num
        : num.tryParse(d['storage']?.toString() ?? '');
    final double stoFrac =
        stoNum != null ? (stoNum.toDouble() / 100.0).clamp(0.0, 1.0) : 0.0;
    final stoText = stoNum != null ? '${stoNum.round()}%' : '--';

    return GestureDetector(
      onTap: () {
        if (isFront) {
          _showGoogleDeviceMenu(d);
        } else {
          _animateToIndex(idx.toDouble(), count, devices);
        }
      },
      child: Container(
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(24),
          border: Border.all(
            color: Colors.white.withValues(alpha: 0.92),
            width: 1.4,
          ),
          boxShadow: [
            BoxShadow(
              color: const Color(0xFF0EA5E9)
                  .withValues(alpha: isFront ? 0.14 : 0.06),
              blurRadius: isFront ? 24 : 14,
              offset: Offset(0, isFront ? 12 : 6),
            ),
          ],
        ),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(23),
          child: AnimatedBuilder(
            animation: Listenable.merge([
              _cardMicCtrl,
              ZenvoraWsClient.instance.talkingDeviceNotifier,
              ZenvoraWsClient.instance.txLevelNotifier,
              ZenvoraWsClient.instance.txBandsNotifier,
            ]),
            builder: (_, __) {
              final ws = ZenvoraWsClient.instance;
              final micOn =
                  id.isNotEmpty && ws.talkingDeviceNotifier.value == id;
              final blink = micOn
                  ? (0.5 + 0.5 * math.sin(_cardMicCtrl.value * math.pi * 2))
                  : 0.0;
              return Stack(
                fit: StackFit.expand,
                children: [
                  CustomPaint(
                    painter: _BluishPearlCardPainter(
                      variant: idx,
                      online: online,
                      micActive: micOn,
                      blink: blink,
                      txLevel: micOn ? ws.txLevelNotifier.value : 0.0,
                      txBands: micOn ? ws.txBandsNotifier.value : const [],
                    ),
                  ),
                  // Clickable Mic icon centered inside the concentric rings below & left of 3-dot button
                  LayoutBuilder(
                    builder: (_, c) {
                      final rx = c.maxWidth - 56.0;
                      const ry = 110.0;
                      return Stack(
                        children: [
                          Positioned(
                            left: rx - 20,
                            top: ry - 20,
                            child: GestureDetector(
                              onTap: () => _toggleCardMic(id),
                              behavior: HitTestBehavior.opaque,
                              child: SizedBox(
                                width: 40,
                                height: 40,
                                child: Center(
                                  child: Icon(
                                    micOn
                                        ? Icons.mic_rounded
                                        : Icons.mic_none_rounded,
                                    size: 20,
                                    color: micOn
                                        ? const Color(0xFF2563EB).withValues(
                                            alpha: 0.25 + 0.75 * blink)
                                        : const Color(0xFF475569)
                                            .withValues(alpha: 0.72),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ],
                      );
                    },
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 18, 16, 18),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        // Top Row: Device icon (with Green/Red selection ring) + Device Name + bare 3-dot icon
                        Row(
                          children: [
                            Container(
                              width: 34,
                              height: 34,
                              decoration: BoxDecoration(
                                color: Colors.white.withValues(alpha: 0.85),
                                shape: BoxShape.circle,
                                border: isFront
                                    ? Border.all(
                                        color: online
                                            ? const Color(0xFF22C55E)
                                            : const Color(0xFFEF4444),
                                        width: 2.3,
                                      )
                                    : Border.all(
                                        color: Colors.white.withValues(alpha: 0.6),
                                        width: 1.0,
                                      ),
                                boxShadow: isFront
                                    ? [
                                        BoxShadow(
                                          color: (online
                                                  ? const Color(0xFF22C55E)
                                                  : const Color(0xFFEF4444))
                                              .withValues(alpha: 0.28),
                                          blurRadius: 8,
                                          spreadRadius: 0.5,
                                        ),
                                      ]
                                    : null,
                              ),
                              child: Icon(
                                isAndroid
                                    ? Icons.smartphone_rounded
                                    : Icons.laptop_mac_rounded,
                                size: 17,
                                color: const Color(0xFF0F172A),
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Text(
                                displayTitle,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 16.5,
                                  fontWeight: FontWeight.w700,
                                  letterSpacing: -0.3,
                                  color: Color(0xFF0F172A),
                                ),
                              ),
                            ),
                            IconButton(
                              onPressed: () => _showGoogleDeviceMenu(d),
                              padding: EdgeInsets.zero,
                              constraints: const BoxConstraints(
                                  minWidth: 32, minHeight: 32),
                              icon: const Icon(Icons.more_vert_rounded,
                                  size: 20, color: Color(0xFF1E293B)),
                            ),
                          ],
                        ),

                        Row(
                          children: [
                            _ringStat(
                              label: 'Battery',
                              fraction: batFrac,
                              text: batText,
                              icon: Icons.bolt_rounded,
                              ringColor: batFrac > 0.30
                                  ? const Color(0xFF10B981)
                                  : const Color(0xFFF59E0B),
                            ),
                            const SizedBox(width: 18),
                            _ringStat(
                              label: 'Storage',
                              fraction: stoFrac,
                              text: stoText,
                              icon: Icons.sd_storage_rounded,
                              ringColor: const Color(0xFF0EA5E9),
                            ),
                          ],
                        ),

                        // Bottom Row: Plain Platform (no "Node") + •••• XXXX + ONLINE/OFFLINE
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          crossAxisAlignment: CrossAxisAlignment.end,
                          children: [
                            Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  platformTitle,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontWeight: FontWeight.w600,
                                    color: const Color(0xFF334155)
                                        .withValues(alpha: 0.8),
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  '••••  $shortId',
                                  style: const TextStyle(
                                    fontSize: 16.5,
                                    fontWeight: FontWeight.w700,
                                    letterSpacing: 1.2,
                                    fontFamily: 'monospace',
                                    color: Color(0xFF0F172A),
                                  ),
                                ),
                              ],
                            ),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                  horizontal: 10, vertical: 4),
                              decoration: BoxDecoration(
                                color: (online
                                        ? const Color(0xFF10B981)
                                        : const Color(0xFF64748B))
                                    .withValues(alpha: 0.14),
                                borderRadius: BorderRadius.circular(999),
                              ),
                              child: Text(
                                online ? 'ONLINE' : 'OFFLINE',
                                style: TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.w800,
                                  letterSpacing: 0.8,
                                  color: online
                                      ? const Color(0xFF047857)
                                      : const Color(0xFF475569),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }

  Widget _ringStat({
    required String label,
    required double fraction,
    required String text,
    required IconData icon,
    required Color ringColor,
  }) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        SizedBox(
          width: 30,
          height: 30,
          child: Stack(
            alignment: Alignment.center,
            children: [
              CircularProgressIndicator(
                value: fraction,
                strokeWidth: 3.0,
                backgroundColor:
                    const Color(0xFFCBD5E1).withValues(alpha: 0.55),
                valueColor: AlwaysStoppedAnimation<Color>(ringColor),
              ),
              Icon(icon, size: 13, color: const Color(0xFF0F172A)),
            ],
          ),
        ),
        const SizedBox(width: 8),
        Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              label,
              style: const TextStyle(
                  fontSize: 10.5,
                  fontWeight: FontWeight.w500,
                  color: Color(0xFF475569)),
            ),
            Text(
              text,
              style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w700,
                fontFamily: 'monospace',
                color: Color(0xFF0F172A),
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _buildBorderlessHeader(BuildContext context, String userName) {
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
              const Text(
                'Welcome back,',
                style: TextStyle(fontSize: 12, color: ZenvoraTheme.muted),
              ),
              Text(
                userName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: ZenvoraTheme.fg,
                ),
              ),
            ],
          ),
        ),
        NotificationBell(
          selectedDeviceId: _activeDeviceId(_devices),
          onPressed: widget.onOpenLogs,
        ),
        IconButton(
          onPressed: () {
            setState(() {
              _searchOpen = !_searchOpen;
              if (!_searchOpen) {
                _searchCtrl.clear();
                _searchQuery = '';
                _deckPos = 0.0;
              }
            });
          },
          icon: Icon(
            _searchOpen ? Icons.close_rounded : Icons.search_rounded,
            size: 23,
            color: ZenvoraTheme.fg,
          ),
        ),
      ],
    );
  }

  void _showGoogleDeviceMenu(Map<String, dynamic> d) {
    final id = (d['deviceId'] ?? '').toString();
    final title =
        (d['label'] ?? d['hostname'] ?? d['deviceName'] ?? id).toString();
    final platRaw = (d['platform'] ?? 'agent').toString().toLowerCase();
    final isAndroid = platRaw.contains('android');
    final isOnline = _isDeviceOnline(id);
    final network = (d['network'] ?? 'LAN').toString().toUpperCase();
    final lastSeen =
        _formatShortTime((d['lastSeen'] ?? d['updatedAt'] ?? '').toString());

    final canUpdate = !isAndroid && isOnline;
    final canPassword = !isAndroid && isOnline;

    showModalBottomSheet<void>(
      context: context,
      backgroundColor: ZenvoraTheme.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 12, 18, 24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 38,
                height: 4,
                margin: const EdgeInsets.only(bottom: 16),
                decoration: BoxDecoration(
                  color: ZenvoraTheme.border,
                  borderRadius: BorderRadius.circular(99),
                ),
              ),
              Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w700,
                    color: ZenvoraTheme.fg),
              ),
              const SizedBox(height: 3),
              Text(
                '${platRaw.toUpperCase()} • $network • $lastSeen',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style:
                    const TextStyle(fontSize: 11.5, color: ZenvoraTheme.muted),
              ),
              const SizedBox(height: 22),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: [
                  _modalCircleAction(
                    icon: Icons.info_outline_rounded,
                    label: 'Details',
                    enabled: true,
                    onTap: () {
                      Navigator.pop(ctx);
                      _showDeviceDetailsSheet(d);
                    },
                  ),
                  _modalCircleAction(
                    icon: Icons.location_on_outlined,
                    label: 'Location',
                    enabled: true,
                    onTap: () {
                      Navigator.pop(ctx);
                      _openDeviceLocation(d);
                    },
                  ),
                  _modalCircleAction(
                    icon: Icons.system_update_alt_rounded,
                    label: 'Update',
                    enabled: canUpdate,
                    onTap: () {
                      Navigator.pop(ctx);
                      if (!canUpdate) {
                        _showNotice(isAndroid
                            ? 'Agent update is only supported on desktop devices.'
                            : 'Device must be online to update.');
                        return;
                      }
                      ZenvoraWsClient.instance.dispatch(id, 'UPDATE_AGENT', {});
                      _showNotice('Update command dispatched to $title.');
                    },
                  ),
                  _modalCircleAction(
                    icon: Icons.lock_reset_rounded,
                    label: 'Password',
                    enabled: canPassword,
                    onTap: () {
                      Navigator.pop(ctx);
                      if (!canPassword) {
                        _showNotice(isAndroid
                            ? 'Password change is not supported on Android.'
                            : 'Device must be online to change password.');
                        return;
                      }
                      _showChangePasswordDialog(id, title);
                    },
                  ),
                  _modalCircleAction(
                    icon: Icons.delete_outline_rounded,
                    label: 'Delete',
                    enabled: true,
                    iconColor: const Color(0xFFEF4444),
                    onTap: () {
                      Navigator.pop(ctx);
                      _showNotice(
                          'You do not have permission to delete this device.');
                    },
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _modalCircleAction({
    required IconData icon,
    required String label,
    required bool enabled,
    required VoidCallback onTap,
    Color? iconColor,
  }) {
    final fg = iconColor ?? ZenvoraTheme.fg;
    return GestureDetector(
      onTap: onTap,
      child: Opacity(
        opacity: enabled ? 1.0 : 0.36,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 52,
              height: 52,
              decoration: BoxDecoration(
                color: ZenvoraTheme.bg,
                shape: BoxShape.circle,
                border: Border.all(
                    color: ZenvoraTheme.border.withValues(alpha: 0.7)),
                boxShadow: [
                  BoxShadow(
                    color: Colors.black.withValues(alpha: 0.04),
                    blurRadius: 10,
                    offset: const Offset(0, 4),
                  ),
                ],
              ),
              child: Icon(icon, size: 22, color: fg),
            ),
            const SizedBox(height: 7),
            Text(
              label,
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w500,
                color: iconColor ?? ZenvoraTheme.fg,
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _showNotice(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(msg),
        behavior: SnackBarBehavior.floating,
        duration: const Duration(seconds: 2),
      ),
    );
  }

  Future<void> _openDeviceLocation(Map<String, dynamic> d) async {
    dynamic lat = d['latitude'] ?? d['lat'];
    dynamic lng = d['longitude'] ?? d['lng'] ?? d['lon'];
    if (lat == null || lng == null) {
      final geo = d['geolocation'] ?? d['location'];
      if (geo is Map) {
        lat = geo['latitude'] ?? geo['lat'];
        lng = geo['longitude'] ?? geo['lng'] ?? geo['lon'];
      }
    }
    final latNum = double.tryParse((lat ?? '').toString());
    final lngNum = double.tryParse((lng ?? '').toString());
    if (latNum == null || lngNum == null || (latNum == 0 && lngNum == 0)) {
      _showNotice('Location coordinates not available for this device.');
      return;
    }
    final url =
        'https://www.google.com/maps/search/?api=1&query=$latNum,$lngNum';
    try {
      await const MethodChannel('com.zenvora.app/browser')
          .invokeMethod('openUrl', {'url': url});
    } catch (_) {
      _showNotice('Could not open Google Maps.');
    }
  }

  void _showDeviceDetailsSheet(Map<String, dynamic> d) {
    final specs = d['specs'] is Map
        ? Map<String, dynamic>.from(d['specs'] as Map)
        : <String, dynamic>{};
    final rows = <(String, String)>[
      ('Device ID', (d['deviceId'] ?? '-').toString()),
      ('Hostname', (d['hostname'] ?? d['deviceName'] ?? '-').toString()),
      ('Platform', (d['platform'] ?? '-').toString()),
      (
        'OS / Arch',
        '${d['osVersion'] ?? specs['os'] ?? '-'} (${d['arch'] ?? specs['arch'] ?? '-'})'
      ),
      ('IP Address', (d['ipAddress'] ?? d['ip'] ?? '-').toString()),
      ('CPU', (d['cpuModel'] ?? specs['cpu'] ?? '-').toString()),
      ('RAM', '${d['ramGb'] ?? specs['ramGb'] ?? '-'} GB'),
      (
        'Battery',
        '${d['batteryPercent'] ?? d['battery'] ?? specs['battery'] ?? '-'}%'
      ),
      (
        'Storage',
        (d['storageText'] ?? d['storage'] ?? specs['storage'] ?? '-').toString()
      ),
      ('Agent Version', (d['agentVersion'] ?? d['version'] ?? '-').toString()),
      (
        'Last Seen',
        _formatShortTime((d['lastSeen'] ?? d['updatedAt'] ?? '').toString())
      ),
    ];

    showModalBottomSheet<void>(
      context: context,
      backgroundColor: ZenvoraTheme.card,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(24)),
      ),
      builder: (ctx) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 12, 20, 22),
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
              const Text(
                'Device Details',
                style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w700,
                    color: ZenvoraTheme.fg),
              ),
              const SizedBox(height: 12),
              ...rows.map(
                (r) => Padding(
                  padding: const EdgeInsets.symmetric(vertical: 6),
                  child: Row(
                    children: [
                      SizedBox(
                        width: 112,
                        child: Text(r.$1,
                            style: const TextStyle(
                                fontSize: 12.5, color: ZenvoraTheme.muted)),
                      ),
                      Expanded(
                        child: Text(
                          r.$2,
                          textAlign: TextAlign.right,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                              color: ZenvoraTheme.fg),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _showChangePasswordDialog(String deviceId, String title) {
    final ctrl = TextEditingController();
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: ZenvoraTheme.card,
        title: Text('Change Password ($title)',
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
        content: TextField(
          controller: ctrl,
          obscureText: true,
          autofocus: true,
          decoration: const InputDecoration(
            hintText: 'Enter new password (min 4 chars)',
            border: OutlineInputBorder(),
            isDense: true,
          ),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          ElevatedButton(
            onPressed: () {
              final pass = ctrl.text.trim();
              if (pass.length < 4) {
                _showNotice('Password must be at least 4 characters.');
                return;
              }
              Navigator.pop(ctx);
              ZenvoraWsClient.instance.dispatch(deviceId, 'SET_DEVICE_PIN', {
                'type': 'password',
                'value': pass,
                'credentialType': 'password',
                'password': pass,
              });
              _showNotice('Password update sent to $title.');
            },
            child: const Text('Update'),
          ),
        ],
      ),
    );
  }

  Widget _googleAppItem(
      IconData icon, String label, Color accent, VoidCallback onTap) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(16),
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Container(
            width: 52,
            height: 52,
            decoration: BoxDecoration(
              color: accent.withValues(alpha: 0.12),
              shape: BoxShape.circle,
            ),
            child: Icon(icon, size: 24, color: accent),
          ),
          const SizedBox(height: 8),
          Text(
            label,
            style: const TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w600,
                color: ZenvoraTheme.fg),
          ),
        ],
      ),
    );
  }

  String _formatShortTime(dynamic raw) {
    if (raw == null) return '--';
    final dt = DateTime.tryParse(raw.toString())?.toLocal();
    if (dt == null) return '--';
    String two(int v) => v.toString().padLeft(2, '0');
    return '${two(dt.hour)}:${two(dt.minute)}';
  }
}

class _MicEqualizerPainter extends CustomPainter {
  final double phase;
  final bool active;
  final double level;
  final List<double> bands;
  _MicEqualizerPainter({
    required this.phase,
    required this.active,
    this.level = 0.0,
    this.bands = const [],
  });

  @override
  void paint(Canvas canvas, Size size) {
    const count = 21;
    final step = size.width / count;
    final midY = size.height / 2;

    for (int i = 0; i < count; i++) {
      final norm = (i - (count - 1) / 2.0) / ((count - 1) / 2.0); // -1..1
      final envelope = math.exp(-norm * norm * 1.6);
      double energy = 0.14;
      if (active) {
        if (bands.isNotEmpty) {
          // Symmetric frequency mapping: center = bass/voice, edges = higher frequencies
          final bandIdx = ((norm.abs() * (bands.length - 1)).round())
              .clamp(0, bands.length - 1);
          final bandVal = bands[bandIdx];
          energy = (0.14 + bandVal * 0.86 + level * 0.25).clamp(0.14, 1.0);
        } else {
          energy = (0.14 + level * 0.86).clamp(0.14, 1.0);
        }
      }
      final barH = (size.height * 0.92 * envelope * energy)
          .clamp(4.0, size.height * 0.94);
      final x = i * step + step * 0.5;
      final alpha = (1.0 - norm.abs() * 0.55).clamp(0.28, 1.0);
      final color = active
          ? const Color(0xFF2563EB).withValues(alpha: alpha)
          : const Color(0xFF94A3B8).withValues(alpha: alpha * 0.7);

      canvas.drawLine(
        Offset(x, midY - barH / 2),
        Offset(x, midY + barH / 2),
        Paint()
          ..color = color
          ..strokeWidth = 4.2
          ..strokeCap = StrokeCap.round,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _MicEqualizerPainter old) => true;
}

class _MultiWaveChartPainter extends CustomPainter {
  final List<String> labels;
  final int selectedIndex;
  final String badgeText;
  final int seed;

  _MultiWaveChartPainter({
    required this.labels,
    required this.selectedIndex,
    required this.badgeText,
    required this.seed,
  });

  @override
  void paint(Canvas canvas, Size size) {
    final topPad = 40.0;
    final bottomPad = 26.0;
    final chartH = size.height - topPad - bottomPad;
    final midY = topPad + chartH * 0.52;

    void drawWave({
      required double freq,
      required double phase,
      required double amp,
      required Color color,
      required double strokeWidth,
    }) {
      final path = Path();
      const steps = 90;
      for (int i = 0; i <= steps; i++) {
        final t = i / steps;
        final x = t * size.width;
        final y = midY +
            math.sin(t * math.pi * freq + phase + seed * 0.35) *
                (chartH * amp) +
            math.cos(t * math.pi * (freq * 0.55) - phase) *
                (chartH * amp * 0.25);
        if (i == 0) {
          path.moveTo(x, y);
        } else {
          path.lineTo(x, y);
        }
      }
      canvas.drawPath(
        path,
        Paint()
          ..color = color
          ..style = PaintingStyle.stroke
          ..strokeWidth = strokeWidth
          ..strokeCap = StrokeCap.round,
      );
    }

    // 3 intertwined smooth curves matching reference
    drawWave(
        freq: 3.1,
        phase: 1.4,
        amp: 0.34,
        color: const Color(0xFF94A3B8).withValues(alpha: 0.55),
        strokeWidth: 1.2);
    drawWave(
        freq: 2.8,
        phase: 3.2,
        amp: 0.32,
        color: const Color(0xFF475569).withValues(alpha: 0.78),
        strokeWidth: 1.6);
    drawWave(
        freq: 3.4,
        phase: 0.3,
        amp: 0.30,
        color: const Color(0xFF111113),
        strokeWidth: 2.2);

    // Selected vertical pin + top dot + dark pill tooltip
    final selX = ((selectedIndex + 0.5) / labels.length) * size.width;
    final pinTopY = topPad - 8;
    final pinBottomY = size.height - bottomPad - 2;

    canvas.drawLine(
      Offset(selX, pinTopY),
      Offset(selX, pinBottomY),
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [
            const Color(0xFF111113),
            const Color(0xFF111113).withValues(alpha: 0.10),
          ],
        ).createShader(Rect.fromLTRB(selX - 1, pinTopY, selX + 1, pinBottomY))
        ..strokeWidth = 1.8,
    );

    // Top dot
    canvas.drawCircle(
        Offset(selX, pinTopY), 4.5, Paint()..color = const Color(0xFF111113));

    // Pill tooltip next to top dot
    final badgeTp = TextPainter(
      text: TextSpan(
        text: badgeText,
        style: const TextStyle(
          fontSize: 11.5,
          fontWeight: FontWeight.w600,
          color: Colors.white,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();

    final pillW = badgeTp.width + 20;
    const pillH = 26.0;
    final pillX = (selX - pillW - 10).clamp(4.0, size.width - pillW - 4.0);
    final pillY = pinTopY - pillH / 2;
    final pillRect = RRect.fromRectAndRadius(
      Rect.fromLTWH(pillX, pillY, pillW, pillH),
      const Radius.circular(999),
    );
    canvas.drawRRect(pillRect, Paint()..color = const Color(0xFF111113));
    badgeTp.paint(
        canvas, Offset(pillX + 10, pillY + (pillH - badgeTp.height) / 2));

    // Bottom labels
    for (int i = 0; i < labels.length; i++) {
      final lx = ((i + 0.5) / labels.length) * size.width;
      final isSel = i == selectedIndex;
      final tp = TextPainter(
        text: TextSpan(
          text: labels[i],
          style: TextStyle(
            fontSize: 11.5,
            fontWeight: isSel ? FontWeight.w700 : FontWeight.w500,
            color: isSel ? const Color(0xFF111113) : ZenvoraTheme.muted,
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(canvas, Offset(lx - tp.width / 2, size.height - tp.height - 2));
    }
  }

  @override
  bool shouldRepaint(covariant _MultiWaveChartPainter old) =>
      old.selectedIndex != selectedIndex ||
      old.badgeText != badgeText ||
      old.seed != seed;
}

class _BluishPearlCardPainter extends CustomPainter {
  final int variant;
  final bool online;
  final bool micActive;
  final double blink;
  final double txLevel;
  final List<double> txBands;

  _BluishPearlCardPainter({
    required this.variant,
    required this.online,
    this.micActive = false,
    this.blink = 0.0,
    this.txLevel = 0.0,
    this.txBands = const [],
  });

  @override
  void paint(Canvas canvas, Size size) {
    // Pure bright white center with soft bluish corners
    final basePaint = Paint()
      ..shader = const RadialGradient(
        center: Alignment.center,
        radius: 0.92,
        stops: [0.0, 0.52, 1.0],
        colors: [
          Color(0xFFFFFFFF),
          Color(0xFFF6FAFF),
          Color(0xFFD6ECFD),
        ],
      ).createShader(Offset.zero & size);
    canvas.drawRect(Offset.zero & size, basePaint);

    final skyGlow =
        variant.isEven ? const Color(0xFF38BDF8) : const Color(0xFF0EA5E9);

    // Top-left status sheen: emerald greenish when online, warm amber/reddish when offline
    final statusGlowMain =
        online ? const Color(0xFF10B981) : const Color(0xFFF59E0B);
    final statusGlowSoft =
        online ? const Color(0xFFA7F3D0) : const Color(0xFFFCA5A5);
    canvas.drawRect(
      Offset.zero & size,
      Paint()
        ..shader = RadialGradient(
          center: const Alignment(-0.92, -0.88),
          radius: 0.72,
          colors: [
            statusGlowMain.withValues(alpha: 0.34),
            statusGlowSoft.withValues(alpha: 0.18),
            Colors.transparent,
          ],
        ).createShader(Offset.zero & size),
    );

    // Top-right & bottom-right bluest corner glow
    canvas.drawRect(
      Offset.zero & size,
      Paint()
        ..shader = RadialGradient(
          center: const Alignment(0.95, -0.82),
          radius: 0.75,
          colors: [
            const Color(0xFF0EA5E9).withValues(alpha: 0.32),
            const Color(0xFFBAE6FD).withValues(alpha: 0.14),
            Colors.transparent,
          ],
        ).createShader(Offset.zero & size),
    );

    canvas.drawRect(
      Offset.zero & size,
      Paint()
        ..shader = RadialGradient(
          center: const Alignment(0.86, 0.86),
          radius: 0.74,
          colors: [
            skyGlow.withValues(alpha: 0.36),
            const Color(0xFFBAE6FD).withValues(alpha: 0.18),
            Colors.transparent,
          ],
        ).createShader(Offset.zero & size),
    );

    // Soft curved silk highlight keeping center crisp white
    final path = Path()
      ..moveTo(size.width * 0.44, size.height)
      ..quadraticBezierTo(
          size.width * 0.66, size.height * 0.56, size.width, size.height * 0.64)
      ..lineTo(size.width, size.height)
      ..close();
    canvas.drawPath(
      path,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            Colors.white.withValues(alpha: 0.35),
            const Color(0xFF7DD3FC).withValues(alpha: 0.30),
          ],
        ).createShader(Offset.zero & size),
    );

    // Concentric Zenvora rings aligned below & left of 3-dot button — reactive to live voice frequency
    final ringCenter = Offset(size.width - 56.0, 110.0);
    const radii = [22.0, 32.0, 42.0, 52.0];
    for (int i = 0; i < radii.length; i++) {
      double alpha = 0.10;
      double stroke = 1.4;
      if (micActive) {
        final bandEnergy = txBands.isNotEmpty
            ? txBands[(i * 2 + 1).clamp(0, txBands.length - 1)]
            : txLevel;
        final combined = (txLevel * 0.55 + bandEnergy * 0.75).clamp(0.0, 1.0);
        final threshold =
            i * 0.20; // higher frequency/volume lights up more outer rings
        final activeRing = ((combined - threshold) / 0.35).clamp(0.0, 1.0);
        alpha = 0.10 + activeRing * (0.35 + 0.50 * blink);
        stroke = 1.4 + activeRing * 1.3;
      }
      canvas.drawCircle(
        ringCenter,
        radii[i],
        Paint()
          ..color =
              (micActive ? const Color(0xFF2563EB) : const Color(0xFF0EA5E9))
                  .withValues(alpha: alpha)
          ..style = PaintingStyle.stroke
          ..strokeWidth = stroke,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _BluishPearlCardPainter old) =>
      old.variant != variant ||
      old.online != online ||
      old.micActive != micActive ||
      old.blink != blink ||
      old.txLevel != txLevel;
}
