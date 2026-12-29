import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../services/server_config.dart';
import '../services/ws_client.dart';
import '../theme/zenvora_theme.dart';
import '../widgets/notification_bell.dart';
import '../widgets/mic_equalizer.dart';
import '../widgets/offline_status.dart';

class CameraScreen extends StatefulWidget {
  final List<Map<String, dynamic>> devices;
  final String? selectedDeviceId;
  final ValueChanged<String> onSelectDevice;
  final VoidCallback? onOpenLogs;

  const CameraScreen({
    super.key,
    required this.devices,
    required this.selectedDeviceId,
    required this.onSelectDevice,
    this.onOpenLogs,
  });

  @override
  State<CameraScreen> createState() => _CameraScreenState();
}

class _CameraScreenState extends State<CameraScreen>
    with SingleTickerProviderStateMixin {
  final ValueNotifier<Uint8List?> _frameNotifier =
      ValueNotifier<Uint8List?>(null);
  final ValueNotifier<int> _fpsNotifier = ValueNotifier<int>(0);
  bool _streaming = false;
  bool _recording = false;
  int _selectedSlide = 0;
  int _fpsCounter = 0;
  DateTime _fpsWindowStart = DateTime.now();
  Map<String, String> _user = {};
  late final PageController _pageCtrl;
  StreamSubscription<Uint8List>? _sub;
  late final AnimationController _micWaveCtrl;

  List<Map<String, String>> get _cameraSlides {
    final activeId = widget.selectedDeviceId ??
        (widget.devices.isNotEmpty
            ? widget.devices.first['deviceId'].toString()
            : '');
    if (activeId.isEmpty) return [];

    final activeDev = widget.devices.firstWhere(
      (d) => d['deviceId'].toString() == activeId,
      orElse: () => {'deviceId': activeId},
    );
    final isAndroid = (activeDev['platform'] ?? '')
        .toString()
        .toLowerCase()
        .contains('android');

    // Only cameras belonging to the currently selected device (never switches devices)
    return <Map<String, String>>[
      {'deviceId': activeId, 'lens': 'front', 'title': 'Front Camera'},
      if (isAndroid)
        {'deviceId': activeId, 'lens': 'back', 'title': 'Back Camera'},
    ];
  }

  @override
  void initState() {
    super.initState();
    _pageCtrl = PageController();
    _micWaveCtrl = AnimationController(
        vsync: this, duration: const Duration(milliseconds: 1100));
    ServerConfig.getUserMeta().then((u) {
      if (mounted) setState(() => _user = u);
    });
    _sub = ZenvoraWsClient.instance.cameraFrames.listen((bytes) {
      if (!mounted) return;
      _fpsCounter++;
      final now = DateTime.now();
      final ms = now.difference(_fpsWindowStart).inMilliseconds;
      if (ms >= 1000) {
        _fpsNotifier.value = (_fpsCounter * 1000 / ms).round();
        _fpsCounter = 0;
        _fpsWindowStart = now;
      }
      _frameNotifier.value = bytes;
    });
  }

  @override
  void dispose() {
    _sub?.cancel();
    _frameNotifier.dispose();
    _fpsNotifier.dispose();
    _pageCtrl.dispose();
    _micWaveCtrl.dispose();
    if (_streaming && widget.selectedDeviceId != null) {
      ZenvoraWsClient.instance
          .dispatch(widget.selectedDeviceId!, 'STOP_STREAM');
    }
    super.dispose();
  }

  Future<void> _toggleStream() async {
    if (_streaming) {
      final id = widget.selectedDeviceId;
      if (id != null && id.isNotEmpty) {
        ZenvoraWsClient.instance.dispatch(id, 'STOP_STREAM');
      }
      await ZenvoraWsClient.instance.disconnectMedia();
      if (mounted) setState(() => _streaming = false);
      return;
    }

    final slides = _cameraSlides;
    if (slides.isEmpty) return;
    final idx = _selectedSlide.clamp(0, slides.length - 1);
    final id = slides[idx]['deviceId'] ?? '';
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Connect the device to start the camera.',
        icon: Icons.videocam_off_rounded,
      );
      return;
    }
    await _startSlide(slides[idx], idx);
  }

  Future<void> _startSlide(Map<String, String> slide, int idx) async {
    final id = slide['deviceId'] ?? '';
    final lens = slide['lens'] ?? 'front';
    if (id.isEmpty) return;
    if (!isDeviceOnline(widget.devices, id)) {
      showZenvoraOfflinePopup(
        context,
        title: 'Device Offline',
        message: 'Camera stream is unavailable.',
        icon: Icons.videocam_off_rounded,
      );
      return;
    }
    widget.onSelectDevice(id);
    setState(() {
      _selectedSlide = idx;
    });
    _frameNotifier.value = null;
    _fpsNotifier.value = 0;
    if (_pageCtrl.hasClients) {
      _pageCtrl.animateToPage(idx,
          duration: const Duration(milliseconds: 250),
          curve: Curves.easeOutCubic);
    }
    await ZenvoraWsClient.instance.connectMedia(id, 'camera');
    ZenvoraWsClient.instance.dispatch(id, 'START_STREAM', {
      'target_fps': 30,
      'jpeg_quality': 60,
      'width': 640,
      'height': 480,
      'camera': lens,
      'camera_index': lens == 'back' ? 1 : 0,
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
    final next = !_recording;
    setState(() => _recording = next);
    if (id != null && id.isNotEmpty) {
      ZenvoraWsClient.instance
          .dispatch(id, next ? 'START_RECORDING' : 'STOP_RECORDING');
    }
  }

  Future<void> _hardStop() async {
    final id = widget.selectedDeviceId;
    if (id != null && id.isNotEmpty) {
      if (_recording) ZenvoraWsClient.instance.dispatch(id, 'STOP_RECORDING');
      ZenvoraWsClient.instance.dispatch(id, 'STOP_STREAM');
    }
    await ZenvoraWsClient.instance.disconnectMedia();
    if (mounted) {
      setState(() {
        _streaming = false;
        _recording = false;
      });
    }
  }

  Future<void> _openFullscreen({required bool landscape}) async {
    await Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => _FullscreenCameraPage(
          initialFrame: _frameNotifier.value,
          initialLandscape: landscape,
          recording: _recording,
          onToggleRecording: _toggleRecording,
          onHardStop: _hardStop,
        ),
      ),
    );
    await SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
    await SystemChrome.setEnabledSystemUIMode(SystemUiMode.manual,
        overlays: SystemUiOverlay.values);
  }

  @override
  Widget build(BuildContext context) {
    final userName = (_user['name']?.trim().isNotEmpty == true)
        ? _user['name']!.trim()
        : 'Zenvora Operator';
    final onlineCount =
        widget.devices.where((d) => d['status'] == 'online').length;
    final slides = _cameraSlides;

    return SafeArea(
      bottom: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 18, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _buildHeader(userName, onlineCount),
            const SizedBox(height: 14),

            // Top Camera Stream Viewer (with horizontal slider when >1 camera)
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
                    PageView.builder(
                      controller: _pageCtrl,
                      itemCount: math.max(1, slides.length),
                      onPageChanged: (idx) {
                        if (idx < slides.length) {
                          setState(() {
                            _selectedSlide = idx;
                          });
                          _frameNotifier.value = null;
                          if (_streaming) {
                            _startSlide(slides[idx], idx);
                          }
                        }
                      },
                      itemBuilder: (_, idx) {
                        final isCurrent = idx == _selectedSlide;
                        if (!isCurrent) {
                          return Center(
                            child: Icon(Icons.videocam_rounded,
                                size: 38,
                                color: Colors.white.withValues(alpha: 0.28)),
                          );
                        }
                        return ValueListenableBuilder<Uint8List?>(
                          valueListenable: _frameNotifier,
                          builder: (_, frame, __) {
                            if (frame == null) {
                              return Center(
                                child: Column(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    Icon(
                                      Icons.videocam_rounded,
                                      size: 38,
                                      color:
                                          Colors.white.withValues(alpha: 0.28),
                                    ),
                                    const SizedBox(height: 10),
                                    Text(
                                      _streaming
                                          ? 'Waiting for live frames...'
                                          : 'Tap Start to stream',
                                      style: TextStyle(
                                          color: Colors.white
                                              .withValues(alpha: 0.55),
                                          fontSize: 12.5),
                                    ),
                                  ],
                                ),
                              );
                            }
                            return InteractiveViewer(
                              child: Center(
                                child: Image.memory(frame,
                                    gaplessPlayback: true,
                                    filterQuality: FilterQuality.low,
                                    fit: BoxFit.contain),
                              ),
                            );
                          },
                        );
                      },
                    ),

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
                        bottom: slides.length > 1 ? 28 : 12,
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

                    if (slides.length > 1)
                      Positioned(
                        bottom: 14,
                        left: 14,
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: List.generate(slides.length, (i) {
                            final active = _selectedSlide == i;
                            return AnimatedContainer(
                              duration: const Duration(milliseconds: 200),
                              margin: const EdgeInsets.only(right: 4),
                              width: active ? 14 : 5,
                              height: 5,
                              decoration: BoxDecoration(
                                color: active
                                    ? const Color(0xFF0EA5E9)
                                    : Colors.white.withValues(alpha: 0.35),
                                borderRadius: BorderRadius.circular(99),
                              ),
                            );
                          }),
                        ),
                      ),

                    if (_recording)
                      Positioned(
                        top: 12,
                        left: 12,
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
                                  color: Colors.white,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),

                    // Bottom-right Fullscreen (Landscape / Portrait) + Classic 3-dot Menu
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

            // 3 Circular Action Buttons: Start/Stop, Microphone, Speaker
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
        children: [
          AnimatedContainer(
            duration: const Duration(milliseconds: 200),
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: Colors.white,
              shape: BoxShape.circle,
              border: Border.all(
                color: active
                    ? activeColor
                    : ZenvoraTheme.border.withValues(alpha: 0.75),
                width: active ? 1.8 : 1.0,
              ),
              boxShadow: [
                BoxShadow(
                  color: (active ? activeColor : Colors.black)
                      .withValues(alpha: active ? 0.16 : 0.05),
                  blurRadius: 12,
                  offset: const Offset(0, 4),
                ),
              ],
            ),
            child: Icon(icon,
                size: 23, color: active ? activeColor : ZenvoraTheme.fg),
          ),
          const SizedBox(height: 6),
          Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: active ? FontWeight.w600 : FontWeight.w500,
              color: active ? activeColor : ZenvoraTheme.fg,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildHeader(String userName, int onlineCount) {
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
            onPressed: widget.onOpenLogs),
      ],
    );
  }
}

class _CamMicEqualizerPainter extends CustomPainter {
  final double phase;
  final bool active;
  _CamMicEqualizerPainter({required this.phase, required this.active});

  @override
  void paint(Canvas canvas, Size size) {
    const count = 21;
    final step = size.width / count;
    final midY = size.height / 2;

    for (int i = 0; i < count; i++) {
      final norm = (i - (count - 1) / 2.0) / ((count - 1) / 2.0);
      final envelope = math.exp(-norm * norm * 2.2);
      final wave = active
          ? (0.35 + 0.65 * (0.5 + 0.5 * math.sin(phase * 2.0 + i * 0.65)).abs())
          : 0.22;
      final barH =
          (size.height * 0.85 * envelope * wave).clamp(4.0, size.height * 0.9);
      final x = i * step + step * 0.5;
      final alpha = (1.0 - norm.abs() * 0.68).clamp(0.22, 1.0);
      final color = active
          ? const Color(0xFF2563EB).withValues(alpha: alpha)
          : const Color(0xFF94A3B8).withValues(alpha: alpha * 0.7);

      canvas.drawLine(
        Offset(x, midY - barH / 2),
        Offset(x, midY + barH / 2),
        Paint()
          ..color = color
          ..strokeWidth = 4.0
          ..strokeCap = StrokeCap.round,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _CamMicEqualizerPainter old) =>
      old.phase != phase || old.active != active;
}

class _FullscreenCameraPage extends StatefulWidget {
  final Uint8List? initialFrame;
  final bool initialLandscape;
  final bool recording;
  final VoidCallback onToggleRecording;
  final Future<void> Function() onHardStop;

  const _FullscreenCameraPage({
    required this.initialFrame,
    required this.initialLandscape,
    required this.recording,
    required this.onToggleRecording,
    required this.onHardStop,
  });

  @override
  State<_FullscreenCameraPage> createState() => _FullscreenCameraPageState();
}

class _FullscreenCameraPageState extends State<_FullscreenCameraPage> {
  Uint8List? _frame;
  late bool _landscape;
  late bool _rec;
  int _fps = 0;
  int _fpsCounter = 0;
  DateTime _fpsWindowStart = DateTime.now();
  StreamSubscription<Uint8List>? _sub;

  @override
  void initState() {
    super.initState();
    _frame = widget.initialFrame;
    _landscape = widget.initialLandscape;
    _rec = widget.recording;
    _applyOrientation();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
    _sub = ZenvoraWsClient.instance.cameraFrames.listen((bytes) {
      if (!mounted) return;
      _fpsCounter++;
      final now = DateTime.now();
      final ms = now.difference(_fpsWindowStart).inMilliseconds;
      int? nextFps;
      if (ms >= 1000) {
        nextFps = (_fpsCounter * 1000 / ms).round();
        _fpsCounter = 0;
        _fpsWindowStart = now;
      }
      setState(() {
        _frame = bytes;
        if (nextFps != null) _fps = nextFps;
      });
    });
  }

  Future<void> _applyOrientation() async {
    if (_landscape) {
      await SystemChrome.setPreferredOrientations([
        DeviceOrientation.landscapeLeft,
        DeviceOrientation.landscapeRight,
      ]);
    } else {
      await SystemChrome.setPreferredOrientations(
          [DeviceOrientation.portraitUp]);
    }
  }

  @override
  void dispose() {
    _sub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      body: Stack(
        fit: StackFit.expand,
        children: [
          _frame != null
              ? SizedBox.expand(
                  child: InteractiveViewer(
                    child: Center(
                      child: Image.memory(_frame!,
                          gaplessPlayback: true,
                          filterQuality: FilterQuality.low,
                          fit: BoxFit.contain),
                    ),
                  ),
                )
              : const Center(
                  child: Text('Waiting for camera frames...',
                      style: TextStyle(color: Colors.white54)),
                ),
          if (_rec)
            Positioned(
              top: 18,
              left: 18,
              child: Container(
                padding:
                    const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                decoration: BoxDecoration(
                  color: const Color(0xFFEF4444).withValues(alpha: 0.9),
                  borderRadius: BorderRadius.circular(999),
                ),
                child: const Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.fiber_manual_record_rounded,
                        size: 11, color: Colors.white),
                    SizedBox(width: 5),
                    Text('REC',
                        style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w800,
                            color: Colors.white)),
                  ],
                ),
              ),
            ),
          Positioned(
            bottom: 14,
            right: 14,
            child: SafeArea(
              child: Row(
                children: [
                  IconButton(
                    onPressed: () {
                      setState(() => _landscape = !_landscape);
                      _applyOrientation();
                    },
                    style:
                        IconButton.styleFrom(backgroundColor: Colors.black54),
                    icon: const Icon(Icons.screen_rotation_rounded,
                        color: Colors.white),
                  ),
                  const SizedBox(width: 6),
                  PopupMenuButton<String>(
                    color: const Color(0xFF111113).withValues(alpha: 0.84),
                    elevation: 4,
                    shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(10)),
                    icon: const Icon(Icons.more_vert_rounded,
                        color: Colors.white),
                    onSelected: (v) async {
                      if (v == 'record') {
                        widget.onToggleRecording();
                        setState(() => _rec = !_rec);
                      } else if (v == 'hard_stop') {
                        await widget.onHardStop();
                        if (mounted) Navigator.pop(context);
                      }
                    },
                    itemBuilder: (_) => [
                      PopupMenuItem(
                        height: 40,
                        value: 'record',
                        child: Text(
                          _rec ? 'Stop Recording' : 'Record',
                          style: const TextStyle(
                              color: Colors.white, fontSize: 13),
                        ),
                      ),
                      const PopupMenuItem(
                        height: 40,
                        value: 'hard_stop',
                        child: Text('Hard Stop',
                            style:
                                TextStyle(color: Colors.white, fontSize: 13)),
                      ),
                    ],
                  ),
                  const SizedBox(width: 6),
                  IconButton(
                    onPressed: () => Navigator.pop(context),
                    style:
                        IconButton.styleFrom(backgroundColor: Colors.black54),
                    icon: const Icon(Icons.fullscreen_exit_rounded,
                        color: Colors.white),
                  ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
