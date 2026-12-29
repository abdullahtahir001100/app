import 'dart:async';
import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';
import '../services/api_client.dart';
import '../services/server_config.dart';
import 'login_screen.dart';
import 'main_shell.dart';

class SplashScreen extends StatefulWidget {
  const SplashScreen({super.key});

  @override
  State<SplashScreen> createState() => _SplashScreenState();
}

class _SplashScreenState extends State<SplashScreen> {
  late final VideoPlayerController _controller;
  bool _initialized = false;
  bool _navigated = false;
  bool? _authed;
  Timer? _fallbackTimer;

  @override
  void initState() {
    super.initState();
    _preloadAuth();

    _controller = VideoPlayerController.asset('assets/video/splash.mp4');
    _controller.initialize().then((_) async {
      if (!mounted) return;
      await _controller.setVolume(0.0);
      await _controller.setLooping(false);
      if (!mounted) return;
      setState(() => _initialized = true);
      _controller.play();
      _controller.addListener(_onVideoTick);
    }).catchError((_) {
      _goNext();
    });

    // Safety timeout in case video playback stalls or fails to finish.
    _fallbackTimer = Timer(const Duration(milliseconds: 6500), _goNext);
  }

  void _preloadAuth() {
    ServerConfig.getToken().then((t) async {
      final ok = t != null && t.isNotEmpty;
      _authed = ok;
      if (ok) {
        await ServerConfig.getCachedDevices();
        ApiClient.fetchMe().catchError((_) => <String, dynamic>{});
        ApiClient.listDevices().then((list) {
          if (list.isNotEmpty) ServerConfig.saveCachedDevices(list);
        }).catchError((_) {});
      }
    });
  }

  void _onVideoTick() {
    if (_navigated || !mounted) return;
    final val = _controller.value;
    if (!val.isInitialized) return;
    final dur = val.duration;
    if (dur > Duration.zero &&
        (val.isCompleted || val.position >= dur - const Duration(milliseconds: 60))) {
      _goNext();
    }
  }

  Future<void> _goNext() async {
    if (_navigated || !mounted) return;
    _navigated = true;
    _fallbackTimer?.cancel();
    _controller.removeListener(_onVideoTick);

    if (_authed == null) {
      final t = await ServerConfig.getToken();
      _authed = t != null && t.isNotEmpty;
      if (!mounted) return;
    }

    final next = (_authed ?? false) ? const MainShell() : const LoginScreen();
    Navigator.of(context).pushReplacement(
      PageRouteBuilder(
        pageBuilder: (_, __, ___) => next,
        transitionDuration: const Duration(milliseconds: 350),
        transitionsBuilder: (_, anim, __, child) => FadeTransition(opacity: anim, child: child),
      ),
    );
  }

  @override
  void dispose() {
    _fallbackTimer?.cancel();
    _controller.removeListener(_onVideoTick);
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFE6ECEF),
      body: _initialized
          ? SizedBox.expand(
              child: FittedBox(
                fit: BoxFit.cover,
                child: SizedBox(
                  width: _controller.value.size.width,
                  height: _controller.value.size.height,
                  child: VideoPlayer(_controller),
                ),
              ),
            )
          : const SizedBox.expand(),
    );
  }
}
