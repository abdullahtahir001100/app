import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../services/ws_client.dart';

class ZenvoraMicEqualizer extends StatelessWidget {
  final String deviceId;
  final double height;
  final double width;
  final double barWidth;

  const ZenvoraMicEqualizer({
    super.key,
    required this.deviceId,
    this.height = 60,
    this.width = 230,
    this.barWidth = 4.2,
  });

  @override
  Widget build(BuildContext context) {
    final ws = ZenvoraWsClient.instance;
    return AnimatedBuilder(
      animation: Listenable.merge([
        ws.listeningDeviceNotifier,
        ws.rxLevelNotifier,
        ws.rxBandsNotifier,
      ]),
      builder: (_, __) {
        final active = deviceId.isNotEmpty && ws.listeningDeviceNotifier.value == deviceId;
        return SizedBox(
          height: height,
          width: width,
          child: CustomPaint(
            painter: ZenvoraMicEqualizerPainter(
              active: active,
              level: active ? ws.rxLevelNotifier.value : 0.0,
              bands: active ? ws.rxBandsNotifier.value : const [],
              barWidth: barWidth,
            ),
          ),
        );
      },
    );
  }
}

class ZenvoraMicEqualizerPainter extends CustomPainter {
  final bool active;
  final double level;
  final List<double> bands;
  final double barWidth;

  ZenvoraMicEqualizerPainter({
    required this.active,
    this.level = 0.0,
    this.bands = const [],
    this.barWidth = 4.2,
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
          final bandIdx = (norm.abs() * (bands.length - 1)).round().clamp(0, bands.length - 1);
          final bandVal = bands[bandIdx];
          energy = (0.14 + bandVal * 0.86 + level * 0.25).clamp(0.14, 1.0);
        } else {
          energy = (0.14 + level * 0.86).clamp(0.14, 1.0);
        }
      }
      final barH = (size.height * 0.92 * envelope * energy).clamp(4.0, size.height * 0.94);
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
          ..strokeWidth = barWidth
          ..strokeCap = StrokeCap.round,
      );
    }
  }

  @override
  bool shouldRepaint(covariant ZenvoraMicEqualizerPainter old) =>
      old.active != active || old.level != level || !identical(old.bands, bands);
}
