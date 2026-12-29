import 'dart:async';
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/server_config.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';
import '../widgets/mic_equalizer.dart';
import '../widgets/offline_status.dart';

class ScreenMonitorScreen extends StatefulWidget {
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;
  final ValueChanged<String> onSelectDevice;
  final VoidCallback? onOpenLogs;

  const ScreenMonitorScreen({
    super.key,
    required this.devices,
    required this.selectedDeviceId,
    required this.onSelectDevice,
    this.onOpenLogs,
  });

  @override
  State<ScreenMonitorScreen> createState() => _ScreenMonitorScreenState();
}

class _ScreenMonitorScreenState extends State<ScreenMonitorScreen> {
  final ValueNotifier<Uint8List?> _frameNotifier =
      ValueNotifier<Uint8List?>(null);
  final ValueNotifier<int> _fpsNotifier = ValueNotifier<int>(0);
  bool _streaming = false;
  bool _recording = false;
  bool _remoteControl = false;
  bool _muted = false;
  Map<String, String> _user = {};
  int _selectedDisplay = 0;
  int _fpsCounter = 0;
  DateTime _fpsWindowStart = DateTime.now();
  StreamSubscription<Uint8List>? _sub;
  DateTime _lastMoveSent = DateTime.fromMillisecondsSinceEpoch(0);
  DateTime _lastScrollSent = DateTime.fromMillisecondsSinceEpoch(0);
  Timer? _scrollHoldTimer;
  double _cursorX = 960;
  double _cursorY = 540;

  @override
  void initState() {
    super.initState();
    ServerConfig.getUserMeta().then((u) {
      if (mounted) setState(() => _user = u);
    });
    _sub = ZenvoraWsClient.instance.screenFrames.listen((bytes) {
      if (!mounted) return;
      _fpsCounter++;
      final now = DateTime.now();
      final ms = now.difference(_fpsWindowStart).inMilliseconds;
      if (ms >= 1000) {
        _fpsNotifier.value = (_fpsCounter * 1000 / ms).round();
        _fpsCounter = 0;
        _fpsWindowStart = now;
      } else if (_fpsNotifier.value == 0) {
        _fpsNotifier.value = 30;
      }
      _frameNotifier.value = bytes;
    });
  }

  @override
  void dispose() {
    _scrollHoldTimer?.cancel();
    _sub?.cancel();
    _frameNotifier.dispose();
    _fpsNotifier.dispose();
    if (_streaming && widget.selectedDeviceId != null) {
      ZenvoraWsClient.instance
          .dispatch(widget.selectedDeviceId!, 'STOP_SCREEN_STREAM');
    }
    super.dispose();
  }

  Map<String, dynamic> get _activeDevice => widget.devices.firstWhere(
        (d) => d['deviceId'].toString() == widget.selectedDeviceId,
        orElse: () => <String, dynamic>{},
      );

  int get _displayCount {
    final raw = _activeDevice['displays'] ??
        _activeDevice['displayCount'] ??
        _activeDevice['screens'];
    if (raw is List && raw.isNotEmpty) return raw.length;
    if (raw is num && raw.toInt() > 1) return raw.toInt();
    return 1;
  }

  Future<void> _toggleStream() async {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    if (_streaming) {
      ZenvoraWsClient.instance.dispatch(id, 'STOP_SCREEN_STREAM');
      await ZenvoraWsClient.instance.disconnectMedia();
      if (mounted) setState(() => _streaming = false);
      return;
    }
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Connect the device to start screen monitoring.',
        icon: Icons.desktop_access_disabled_rounded,
      );
      return;
    }
    await _startForTarget(id, _selectedDisplay);
  }

  Future<void> _startForTarget(String id, int displayIdx) async {
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Screen monitor is unavailable.',
        icon: Icons.desktop_access_disabled_rounded,
      );
      return;
    }
    setState(() => _selectedDisplay = displayIdx);
    _frameNotifier.value = null;
    _fpsNotifier.value = 0;
    await ZenvoraWsClient.instance.connectMedia(id, 'screen');
    ZenvoraWsClient.instance.dispatch(id, 'START_SCREEN_STREAM', {
      'quality': 'medium',
      'target_fps': 30,
      'jpeg_quality': 58,
      'max_width': 960,
      'display_index': displayIdx,
    });
    if (mounted) setState(() => _streaming = true);
  }

  void _toggleMic() {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    final ws = ZenvoraWsClient.instance;
    if (ws.listeningDeviceNotifier.value == id) {
      ws.stopListenDeviceMic(id);
    } else {
      if (!isDeviceOnline(widget.devices, id)) {
        showZenvoraOfflinePopup(
          context,
          title: 'Device Offline',
          message: 'Live mic listening is unavailable.',
          icon: Icons.hearing_disabled_rounded,
        );
        return;
      }
      ws.startListenDeviceMic(id);
    }
  }

  Future<void> _toggleSpeaker() async {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    final ws = ZenvoraWsClient.instance;
    if (ws.talkingDeviceNotifier.value == id) {
      await ws.stopTalkToDevice(id);
    } else {
      if (!isDeviceOnline(widget.devices, id)) {
        showZenvoraOfflinePopup(
          context,
          title: 'Device Offline',
          message: 'Connect the device to use Speak to PC.',
          icon: Icons.mic_off_rounded,
        );
        return;
      }
      await ws.startTalkToDevice(id);
    }
  }

  void _toggleRecording() {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Connect the device to start recording.',
        icon: Icons.videocam_off_rounded,
      );
      return;
    }
    final next = !_recording;
    setState(() => _recording = next);
    ZenvoraWsClient.instance.dispatch(
        id, next ? 'START_RECORDING' : 'STOP_RECORDING', {'source': 'screen'});
  }

  Future<void> _hardStop() async {
    final id = widget.selectedDeviceId;
    if (id != null && id.isEmpty == false) {
      if (_recording) {
        ZenvoraWsClient.instance.dispatch(id, 'STOP_RECORDING');
      }
      ZenvoraWsClient.instance.dispatch(id, 'HARD_STOP_SCREEN_STREAM');
    }
    await ZenvoraWsClient.instance.disconnectMedia();
    if (mounted) {
      setState(() {
        _streaming = false;
        _recording = false;
      });
    }
  }

  void _sendMouseAt(Offset localPos, Size boxSize,
      {bool click = false, String button = 'left'}) {
    final id = widget.selectedDeviceId;
    if (!_remoteControl ||
        id == null ||
        id.isEmpty ||
        boxSize.width <= 0 ||
        boxSize.height <= 0) return;
    if (!isDeviceOnline(widget.devices, id)) return;

    final nx = (localPos.dx / boxSize.width).clamp(0.0, 1.0);
    final ny = (localPos.dy / boxSize.height).clamp(0.0, 1.0);
    _cursorX = (nx * 1920).clamp(0, 1920);
    _cursorY = (ny * 1080).clamp(0, 1080);

    if (!click) {
      final now = DateTime.now();
      if (now.difference(_lastMoveSent).inMilliseconds < 12) return;
      _lastMoveSent = now;
      ZenvoraWsClient.instance.dispatch(id, 'REMOTE_MOUSE_MOVE', {
        'x': _cursorX.round(),
        'y': _cursorY.round(),
        'screen_width': 1920,
        'screen_height': 1080,
      });
      return;
    }

    ZenvoraWsClient.instance.dispatch(id, 'REMOTE_MOUSE_MOVE', {
      'x': _cursorX.round(),
      'y': _cursorY.round(),
      'screen_width': 1920,
      'screen_height': 1080,
    });
    ZenvoraWsClient.instance
        .dispatch(id, 'REMOTE_MOUSE_DOWN', {'button': button});
    Future.delayed(const Duration(milliseconds: 40), () {
      ZenvoraWsClient.instance
          .dispatch(id, 'REMOTE_MOUSE_UP', {'button': button});
    });
  }

  void _sendTrackballDelta(Offset delta) {
    final id = widget.selectedDeviceId;
    if (!_remoteControl ||
        id == null ||
        id.isEmpty ||
        !isDeviceOnline(widget.devices, id)) return;
    _cursorX = (_cursorX + delta.dx * 3.8).clamp(0, 1920);
    _cursorY = (_cursorY + delta.dy * 3.8).clamp(0, 1080);
    final now = DateTime.now();
    if (now.difference(_lastMoveSent).inMilliseconds < 12) return;
    _lastMoveSent = now;
    ZenvoraWsClient.instance.dispatch(id, 'REMOTE_MOUSE_MOVE', {
      'x': _cursorX.round(),
      'y': _cursorY.round(),
      'screen_width': 1920,
      'screen_height': 1080,
    });
  }

  void _startHoldScroll(int deltaY) {
    _scrollHoldTimer?.cancel();
    _sendScroll(deltaY);
    _scrollHoldTimer = Timer.periodic(const Duration(milliseconds: 40), (_) {
      _sendScroll(deltaY);
    });
  }

  void _stopHoldScroll() {
    _scrollHoldTimer?.cancel();
    _scrollHoldTimer = null;
  }

  void _sendClick({String button = 'left'}) {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty || !isDeviceOnline(widget.devices, id)) return;
    ZenvoraWsClient.instance
        .dispatch(id, 'REMOTE_MOUSE_DOWN', {'button': button});
    Future.delayed(const Duration(milliseconds: 40), () {
      ZenvoraWsClient.instance
          .dispatch(id, 'REMOTE_MOUSE_UP', {'button': button});
    });
  }

  void _sendKey(String key) {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty || !isDeviceOnline(widget.devices, id)) return;
    ZenvoraWsClient.instance.dispatch(id, 'REMOTE_KEY_DOWN', {'key': key});
    Future.delayed(const Duration(milliseconds: 35), () {
      ZenvoraWsClient.instance.dispatch(id, 'REMOTE_KEY_UP', {'key': key});
    });
  }

  void _sendScroll(int deltaY) {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty || !isDeviceOnline(widget.devices, id)) return;
    ZenvoraWsClient.instance
        .dispatch(id, 'REMOTE_MOUSE_WHEEL', {'deltaY': deltaY});
  }

  Future<void> _openFullscreen({required bool landscape}) async {
    await Navigator.of(context, rootNavigator: true).push(
      MaterialPageRoute<void>(
        builder: (_) => _FullscreenScreenPage(
          frameNotifier: _frameNotifier,
          fpsNotifier: _fpsNotifier,
          devices: widget.devices,
          selectedDeviceId: widget.selectedDeviceId,
          streaming: _streaming,
          remoteControl: _remoteControl,
          landscape: landscape,
          onSendMouseAt: _sendMouseAt,
        ),
      ),
    );
  }

  Future<void> _showKeyboardInput() async {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty) return;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(context,
          title: 'Device Offline', message: 'Device is offline.');
      return;
    }
    final ctrl = TextEditingController();
    String prev = '';
    await showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Remote Keyboard',
            style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
        content: TextField(
          controller: ctrl,
          autofocus: true,
          decoration: const InputDecoration(hintText: 'Type text...'),
          onChanged: (val) {
            if (val.length < prev.length) {
              for (int i = 0; i < prev.length - val.length; i++) {
                _sendKey('Backspace');
              }
            } else if (val.length > prev.length) {
              ZenvoraWsClient.instance.dispatch(
                  id, 'SEND_TEXT_INPUT', {'text': val.substring(prev.length)});
            }
            prev = val;
          },
          onSubmitted: (_) {
            _sendKey('Enter');
            Navigator.pop(ctx);
          },
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('Hide Keyboard')),
        ],
      ),
    );
  }

  void _openControlModal() {
    final id = widget.selectedDeviceId;
    if (id == null || id.isEmpty || !isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Connect the device to use remote control.',
        icon: Icons.mouse_rounded,
      );
      return;
    }
    setState(() => _remoteControl = true);

    showModalBottomSheet(
      context: context,
      backgroundColor: Colors.transparent,
      isScrollControlled: true,
      builder: (ctx) {
        return StatefulBuilder(
          builder: (ctx, setModalState) {
            return Container(
              padding: const EdgeInsets.fromLTRB(20, 12, 20, 26),
              decoration: const BoxDecoration(
                color: Color(0xFFFAFAFA),
                borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    width: 40,
                    height: 4,
                    decoration: BoxDecoration(
                      color: const Color(0xFFE5E7EB),
                      borderRadius: BorderRadius.circular(99),
                    ),
                  ),
                  const SizedBox(height: 14),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      const Text(
                        '360° Trackball Control',
                        style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w800,
                            color: ZenvoraTheme.fg),
                      ),
                      Switch.adaptive(
                        value: _remoteControl,
                        onChanged: (v) {
                          setState(() => _remoteControl = v);
                          setModalState(() {});
                        },
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  _TrackballPad(
                    enabled: _remoteControl,
                    onMove: _sendTrackballDelta,
                    onCenterTap: () {
                      if (_remoteControl) _sendClick(button: 'left');
                    },
                  ),
                  const SizedBox(height: 18),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                    children: [
                      _circleButton(
                        icon: Icons.mouse_rounded,
                        label: 'Right Click',
                        active: false,
                        activeColor: const Color(0xFF0EA5E9),
                        onTap: () => _sendClick(button: 'right'),
                      ),
                      _holdCircleButton(
                        icon: Icons.arrow_upward_rounded,
                        label: 'Scroll Up',
                        activeColor: const Color(0xFF0EA5E9),
                        onHoldStart: () => _startHoldScroll(360),
                        onHoldEnd: _stopHoldScroll,
                      ),
                      _holdCircleButton(
                        icon: Icons.arrow_downward_rounded,
                        label: 'Scroll Down',
                        activeColor: const Color(0xFF0EA5E9),
                        onHoldStart: () => _startHoldScroll(-360),
                        onHoldEnd: _stopHoldScroll,
                      ),
                      _circleButton(
                        icon: Icons.keyboard_rounded,
                        label: 'Keyboard',
                        active: false,
                        activeColor: const Color(0xFF8B5CF6),
                        onTap: () {
                          Navigator.pop(ctx);
                          _showKeyboardInput();
                        },
                      ),
                    ],
                  ),
                  const SizedBox(height: 14),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                    children: [
                      _circleButton(
                        icon: Icons.lock_outline_rounded,
                        label: 'Lock',
                        active: true,
                        activeColor: const Color(0xFFEF4444),
                        onTap: () {
                          ZenvoraWsClient.instance.dispatch(id, 'LOCK_SCREEN');
                          Navigator.pop(ctx);
                        },
                      ),
                      _circleButton(
                        icon: _muted
                            ? Icons.volume_off_rounded
                            : Icons.volume_up_rounded,
                        label: _muted ? 'Unmute' : 'Mute',
                        active: _muted,
                        activeColor: const Color(0xFF0EA5E9),
                        onTap: () {
                          setState(() => _muted = !_muted);
                          setModalState(() {});
                          ZenvoraWsClient.instance.dispatch(
                              id,
                              'SET_SYSTEM_VOLUME',
                              {'degree_value': _muted ? 0 : 80});
                        },
                      ),
                      _circleButton(
                        icon: Icons.fullscreen_rounded,
                        label: 'Fullscreen',
                        active: false,
                        activeColor: const Color(0xFF10B981),
                        onTap: () {
                          Navigator.pop(ctx);
                          _openFullscreen(landscape: true);
                        },
                      ),
                      _circleButton(
                        icon: Icons.close_rounded,
                        label: 'Close',
                        active: false,
                        activeColor: ZenvoraTheme.fg,
                        onTap: () => Navigator.pop(ctx),
                      ),
                    ],
                  ),
                ],
              ),
            );
          },
        );
      },
    );
  }

  Widget _buildScreenViewer() {
    return LayoutBuilder(
      builder: (context, constraints) {
        final size = Size(constraints.maxWidth, constraints.maxHeight);
        return GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapDown: (d) => _sendMouseAt(d.localPosition, size, click: true),
          onLongPressStart: (d) =>
              _sendMouseAt(d.localPosition, size, click: true, button: 'right'),
          onScaleUpdate: (d) {
            if (d.pointerCount >= 2) {
              // Two-finger smooth scroll on remote screen
              final now = DateTime.now();
              if (now.difference(_lastScrollSent).inMilliseconds >= 16) {
                final dy = (d.focalPointDelta.dy * 8.0).round();
                if (dy.abs() >= 4) {
                  _lastScrollSent = now;
                  _sendScroll(dy);
                }
              }
            } else {
              _sendMouseAt(d.localFocalPoint, size, click: false);
            }
          },
          child: ValueListenableBuilder<Uint8List?>(
            valueListenable: _frameNotifier,
            builder: (_, frame, __) {
              if (frame == null) {
                return Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        Icons.desktop_windows_rounded,
                        size: 38,
                        color: Colors.white.withValues(alpha: 0.28),
                      ),
                      const SizedBox(height: 10),
                      Text(
                        _streaming
                            ? 'Waiting for live frames...'
                            : 'Tap Start to stream',
                        style: TextStyle(
                            color: Colors.white.withValues(alpha: 0.55),
                            fontSize: 12.5),
                      ),
                    ],
                  ),
                );
              }
              return InteractiveViewer(
                panEnabled: !_remoteControl,
                minScale: 1.0,
                maxScale: 3.5,
                child: Center(
                  child: Image.memory(
                    frame,
                    gaplessPlayback: true,
                    filterQuality: FilterQuality.medium,
                    fit: BoxFit.contain,
                  ),
                ),
              );
            },
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final activeId = widget.selectedDeviceId ?? '';
    final userName = (_user['name'] ?? 'User').trim();
    final avatarUrl = (_user['avatarUrl'] ?? '').trim();
    final initials = userName
        .split(RegExp(r'\s+'))
        .where((s) => s.isNotEmpty)
        .take(2)
        .map((s) => s[0].toUpperCase())
        .join();
    final displayCount = _displayCount;

    return SafeArea(
      bottom: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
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
                          style: TextStyle(
                              fontSize: 12, color: ZenvoraTheme.muted)),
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
                if (displayCount > 1)
                  DropdownButtonHideUnderline(
                    child: DropdownButton<int>(
                      isDense: true,
                      value: _selectedDisplay.clamp(0, displayCount - 1),
                      items: List.generate(
                        displayCount,
                        (i) => DropdownMenuItem(
                            value: i,
                            child: Text('Display ${i + 1}',
                                style: const TextStyle(fontSize: 12))),
                      ),
                      onChanged: (v) {
                        if (v != null) _startForTarget(activeId, v);
                      },
                    ),
                  ),
                NotificationBell(
                    selectedDeviceId: widget.selectedDeviceId,
                    onPressed: widget.onOpenLogs),
              ],
            ),
            const SizedBox(height: 14),
            Expanded(
              child: Container(
                decoration: BoxDecoration(
                  color: const Color(0xFF09090B),
                  borderRadius: BorderRadius.circular(22),
                  border: Border.all(
                    color: _streaming
                        ? const Color(0xFF0EA5E9).withValues(alpha: 0.45)
                        : ZenvoraTheme.border,
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: Colors.black.withValues(alpha: 0.08),
                      blurRadius: 18,
                      offset: const Offset(0, 6),
                    ),
                  ],
                ),
                clipBehavior: Clip.antiAlias,
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    _buildScreenViewer(),
                    Positioned(
                      top: 12,
                      left: 12,
                      child: ValueListenableBuilder<int>(
                        valueListenable: _fpsNotifier,
                        builder: (_, fps, __) => ZenvoraSingleStatusDot(
                          devices: widget.devices,
                          selectedDeviceId: widget.selectedDeviceId,
                          streaming: _streaming,
                          fps: fps,
                        ),
                      ),
                    ),
                    if (_streaming)
                      Positioned(
                        bottom: 12,
                        left: 12,
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 8, vertical: 3.5),
                          decoration: BoxDecoration(
                            color: Colors.black.withValues(alpha: 0.60),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: ValueListenableBuilder<int>(
                            valueListenable: _fpsNotifier,
                            builder: (_, fps, __) => Text(
                              '$fps FPS',
                              style: const TextStyle(
                                fontSize: 10.5,
                                fontWeight: FontWeight.w700,
                                color: Colors.white,
                                fontFamily: 'monospace',
                              ),
                            ),
                          ),
                        ),
                      ),
                    if (_recording)
                      Positioned(
                        top: 12,
                        right: 12,
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 10, vertical: 5),
                          decoration: BoxDecoration(
                            color:
                                const Color(0xFFEF4444).withValues(alpha: 0.9),
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(Icons.fiber_manual_record_rounded,
                                  size: 11, color: Colors.white),
                              SizedBox(width: 5),
                              Text(
                                'REC',
                                style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w800,
                                    letterSpacing: 0.8,
                                    color: Colors.white),
                              ),
                            ],
                          ),
                        ),
                      ),
                    Positioned(
                      bottom: 10,
                      right: 10,
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          _overlayIconBtn(
                            icon: Icons.screen_rotation_rounded,
                            tooltip: 'Fullscreen Landscape',
                            onTap: () => _openFullscreen(landscape: true),
                          ),
                          const SizedBox(width: 6),
                          _overlayIconBtn(
                            icon: Icons.fullscreen_rounded,
                            tooltip: 'Fullscreen Portrait',
                            onTap: () => _openFullscreen(landscape: false),
                          ),
                          const SizedBox(width: 6),
                          Container(
                            width: 34,
                            height: 34,
                            decoration: BoxDecoration(
                              color: Colors.black.withValues(alpha: 0.55),
                              shape: BoxShape.circle,
                            ),
                            child: PopupMenuButton<String>(
                              color: const Color(0xFF111113)
                                  .withValues(alpha: 0.84),
                              elevation: 4,
                              shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(10)),
                              padding: EdgeInsets.zero,
                              icon: const Icon(Icons.more_vert_rounded,
                                  size: 18, color: Colors.white),
                              onSelected: (val) {
                                if (val == 'record') {
                                  _toggleRecording();
                                } else if (val == 'hard_stop') {
                                  _hardStop();
                                }
                              },
                              itemBuilder: (_) => [
                                PopupMenuItem(
                                  height: 40,
                                  value: 'record',
                                  child: Row(
                                    children: [
                                      Icon(
                                        _recording
                                            ? Icons.stop_circle_outlined
                                            : Icons.fiber_manual_record_rounded,
                                        size: 16,
                                        color: const Color(0xFFEF4444),
                                      ),
                                      const SizedBox(width: 8),
                                      Text(
                                        _recording
                                            ? 'Stop Recording'
                                            : 'Record',
                                        style: const TextStyle(
                                            color: Colors.white, fontSize: 13),
                                      ),
                                    ],
                                  ),
                                ),
                                const PopupMenuItem(
                                  height: 40,
                                  value: 'hard_stop',
                                  child: Row(
                                    children: [
                                      Icon(Icons.power_settings_new_rounded,
                                          size: 16, color: Color(0xFFEF4444)),
                                      SizedBox(width: 8),
                                      Text('Hard Stop',
                                          style: TextStyle(
                                              color: Colors.white,
                                              fontSize: 13)),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 18),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceEvenly,
              children: [
                _circleButton(
                  icon: _streaming
                      ? Icons.stop_rounded
                      : Icons.play_arrow_rounded,
                  label: _streaming ? 'Stop' : 'Start',
                  active: _streaming,
                  activeColor: const Color(0xFFEF4444),
                  onTap: _toggleStream,
                ),
                ValueListenableBuilder<String?>(
                  valueListenable:
                      ZenvoraWsClient.instance.listeningDeviceNotifier,
                  builder: (_, listeningId, __) {
                    final micOn = widget.selectedDeviceId != null &&
                        listeningId == widget.selectedDeviceId;
                    return _circleButton(
                      icon: micOn ? Icons.mic_rounded : Icons.mic_none_rounded,
                      label: 'Microphone',
                      active: micOn,
                      activeColor: const Color(0xFF2563EB),
                      onTap: _toggleMic,
                    );
                  },
                ),
                ValueListenableBuilder<String?>(
                  valueListenable:
                      ZenvoraWsClient.instance.talkingDeviceNotifier,
                  builder: (_, talkingId, __) {
                    final spkOn = widget.selectedDeviceId != null &&
                        talkingId == widget.selectedDeviceId;
                    return _circleButton(
                      icon: spkOn
                          ? Icons.volume_up_rounded
                          : Icons.volume_off_rounded,
                      label: 'Speaker',
                      active: spkOn,
                      activeColor: const Color(0xFF0EA5E9),
                      onTap: _toggleSpeaker,
                    );
                  },
                ),
                _circleButton(
                  icon: Icons.mouse_rounded,
                  label: 'Control',
                  active: _remoteControl,
                  activeColor: const Color(0xFF10B981),
                  onTap: _openControlModal,
                ),
              ],
            ),
            const SizedBox(height: 14),
            ValueListenableBuilder<String?>(
              valueListenable: ZenvoraWsClient.instance.listeningDeviceNotifier,
              builder: (_, listeningId, __) {
                final id = widget.selectedDeviceId ?? '';
                final micOn = id.isNotEmpty && listeningId == id;
                return Center(
                  child: Column(
                    children: [
                      ZenvoraMicEqualizer(
                        deviceId: id,
                        height: 52,
                        width: 220,
                        barWidth: 4.0,
                      ),
                      const SizedBox(height: 8),
                      GestureDetector(
                        onTap: _toggleMic,
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 15, vertical: 7),
                          decoration: BoxDecoration(
                            color: Colors.white,
                            borderRadius: BorderRadius.circular(999),
                            border: Border.all(
                              color: micOn
                                  ? const Color(0xFF0EA5E9)
                                      .withValues(alpha: 0.45)
                                  : ZenvoraTheme.border,
                            ),
                            boxShadow: [
                              BoxShadow(
                                color: Colors.black.withValues(alpha: 0.05),
                                blurRadius: 10,
                                offset: const Offset(0, 3),
                              ),
                            ],
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Container(
                                width: 7.5,
                                height: 7.5,
                                decoration: BoxDecoration(
                                  color: micOn
                                      ? const Color(0xFF2563EB)
                                      : const Color(0xFF94A3B8),
                                  shape: BoxShape.circle,
                                ),
                              ),
                              const SizedBox(width: 7),
                              Text(
                                micOn ? 'Listening...' : 'Mic Off',
                                style: TextStyle(
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w600,
                                  color: micOn
                                      ? const Color(0xFF1D4ED8)
                                      : ZenvoraTheme.muted,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                );
              },
            ),
          ],
        ),
      ),
    );
  }

  Widget _overlayIconBtn({
    required IconData icon,
    required String tooltip,
    required VoidCallback onTap,
  }) {
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        onTap: onTap,
        child: Container(
          width: 34,
          height: 34,
          decoration: BoxDecoration(
            color: Colors.black.withValues(alpha: 0.55),
            shape: BoxShape.circle,
          ),
          child: Icon(icon, size: 18, color: Colors.white),
        ),
      ),
    );
  }

  Widget _holdCircleButton({
    required IconData icon,
    required String label,
    required Color activeColor,
    required VoidCallback onHoldStart,
    required VoidCallback onHoldEnd,
  }) {
    return GestureDetector(
      onTapDown: (_) => onHoldStart(),
      onTapUp: (_) => onHoldEnd(),
      onTapCancel: onHoldEnd,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 54,
            height: 54,
            decoration: BoxDecoration(
              color: Colors.white,
              shape: BoxShape.circle,
              border: Border.all(color: ZenvoraTheme.border),
              boxShadow: [
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.05),
                  blurRadius: 12,
                  offset: const Offset(0, 4),
                ),
              ],
            ),
            child: Icon(icon, size: 23, color: activeColor),
          ),
          const SizedBox(height: 7),
          Text(
            label,
            style: const TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w500,
                color: ZenvoraTheme.fg),
          ),
        ],
      ),
    );
  }

  Widget _circleButton({
    required IconData icon,
    required String label,
    required bool active,
    required Color activeColor,
    required VoidCallback onTap,
  }) {
    return GestureDetector(
      onTap: onTap,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 54,
            height: 54,
            decoration: BoxDecoration(
              color:
                  active ? activeColor.withValues(alpha: 0.12) : Colors.white,
              shape: BoxShape.circle,
              border: Border.all(
                color: active
                    ? activeColor.withValues(alpha: 0.45)
                    : ZenvoraTheme.border,
              ),
              boxShadow: [
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.05),
                  blurRadius: 12,
                  offset: const Offset(0, 4),
                ),
              ],
            ),
            child: Icon(icon,
                size: 23, color: active ? activeColor : ZenvoraTheme.fg),
          ),
          const SizedBox(height: 7),
          Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w500,
              color: active ? activeColor : ZenvoraTheme.fg,
            ),
          ),
        ],
      ),
    );
  }
}

class _FullscreenScreenPage extends StatefulWidget {
  final ValueNotifier<Uint8List?> frameNotifier;
  final ValueNotifier<int> fpsNotifier;
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;
  final bool streaming;
  final bool remoteControl;
  final bool landscape;
  final void Function(Offset localPos, Size boxSize,
      {bool click, String button}) onSendMouseAt;

  const _FullscreenScreenPage({
    required this.frameNotifier,
    required this.fpsNotifier,
    required this.devices,
    required this.selectedDeviceId,
    required this.streaming,
    required this.remoteControl,
    required this.landscape,
    required this.onSendMouseAt,
  });

  @override
  State<_FullscreenScreenPage> createState() => _FullscreenScreenPageState();
}

class _FullscreenScreenPageState extends State<_FullscreenScreenPage> {
  @override
  void initState() {
    super.initState();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
    if (widget.landscape) {
      SystemChrome.setPreferredOrientations([
        DeviceOrientation.landscapeLeft,
        DeviceOrientation.landscapeRight,
      ]);
    } else {
      SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
    }
  }

  @override
  void dispose() {
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      body: SafeArea(
        child: Stack(
          fit: StackFit.expand,
          children: [
            LayoutBuilder(
              builder: (_, constraints) {
                final size = Size(constraints.maxWidth, constraints.maxHeight);
                return GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTapDown: (d) =>
                      widget.onSendMouseAt(d.localPosition, size, click: true),
                  onLongPressStart: (d) => widget.onSendMouseAt(
                      d.localPosition, size,
                      click: true, button: 'right'),
                  onPanUpdate: (d) =>
                      widget.onSendMouseAt(d.localPosition, size, click: false),
                  child: ValueListenableBuilder<Uint8List?>(
                    valueListenable: widget.frameNotifier,
                    builder: (_, frame, __) {
                      if (frame == null) {
                        return const Center(
                          child: Text('Waiting for live frames...',
                              style: TextStyle(color: Colors.white70)),
                        );
                      }
                      return InteractiveViewer(
                        panEnabled: !widget.remoteControl,
                        minScale: 1.0,
                        maxScale: 4.0,
                        child: Center(
                          child: Image.memory(
                            frame,
                            gaplessPlayback: true,
                            filterQuality: FilterQuality.medium,
                            fit: BoxFit.contain,
                          ),
                        ),
                      );
                    },
                  ),
                );
              },
            ),
            Positioned(
              top: 12,
              left: 12,
              child: ValueListenableBuilder<int>(
                valueListenable: widget.fpsNotifier,
                builder: (_, fps, __) => ZenvoraSingleStatusDot(
                  devices: widget.devices,
                  selectedDeviceId: widget.selectedDeviceId,
                  streaming: widget.streaming,
                  fps: fps,
                ),
              ),
            ),
            Positioned(
              bottom: 16,
              right: 16,
              child: GestureDetector(
                onTap: () => Navigator.of(context).pop(),
                child: Container(
                  width: 38,
                  height: 38,
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.6),
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(Icons.fullscreen_exit_rounded,
                      color: Colors.white, size: 20),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _TrackballPad extends StatefulWidget {
  final bool enabled;
  final ValueChanged<Offset> onMove;
  final VoidCallback onCenterTap;

  const _TrackballPad({
    required this.enabled,
    required this.onMove,
    required this.onCenterTap,
  });

  @override
  State<_TrackballPad> createState() => _TrackballPadState();
}

class _TrackballPadState extends State<_TrackballPad> {
  final ValueNotifier<Offset> _knobOffset = ValueNotifier<Offset>(Offset.zero);

  @override
  void dispose() {
    _knobOffset.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final on = widget.enabled;
    return GestureDetector(
      onTap: on ? widget.onCenterTap : null,
      onPanUpdate: on
          ? (d) {
              widget.onMove(d.delta);
              final cur = _knobOffset.value;
              _knobOffset.value = Offset(
                (cur.dx + d.delta.dx * 0.25).clamp(-10.0, 10.0),
                (cur.dy + d.delta.dy * 0.25).clamp(-10.0, 10.0),
              );
            }
          : null,
      onPanEnd: on ? (_) => _knobOffset.value = Offset.zero : null,
      child: Container(
        width: 176,
        height: 176,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          color: const Color(0xFFF3F4F6),
          border: Border.all(
            color: on ? const Color(0xFFDDD6FE) : const Color(0xFFD1D5DB),
            width: 1.5,
          ),
          boxShadow: [
            BoxShadow(
                color: Colors.black.withValues(alpha: 0.08),
                blurRadius: 16,
                offset: const Offset(0, 5)),
          ],
        ),
        child: Center(
          child: ValueListenableBuilder<Offset>(
            valueListenable: _knobOffset,
            builder: (_, offset, child) =>
                Transform.translate(offset: offset, child: child),
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 180),
              width: 170,
              height: 170,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                gradient: RadialGradient(
                  center: const Alignment(-0.25, -0.25),
                  colors: on
                      ? const [
                          Color(0xFFA78BFA),
                          Color(0xFF7C3AED),
                          Color(0xFF5B21B6)
                        ]
                      : const [
                          Color(0xFFCBD5E1),
                          Color(0xFF94A3B8),
                          Color(0xFF64748B)
                        ],
                ),
                boxShadow: [
                  BoxShadow(
                    color:
                        (on ? const Color(0xFF7C3AED) : const Color(0xFF64748B))
                            .withValues(alpha: 0.28),
                    blurRadius: 14,
                    offset: const Offset(0, 4),
                  ),
                ],
              ),
              child: Center(
                child: Icon(
                  on ? Icons.touch_app_rounded : Icons.block_rounded,
                  color: Colors.white,
                  size: 30,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
