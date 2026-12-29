import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:web_socket_channel/web_socket_channel.dart';
import 'server_config.dart';

class ZenvoraWsClient {
  static final ZenvoraWsClient instance = ZenvoraWsClient._();
  ZenvoraWsClient._() {
    if (Platform.isAndroid) {
      _nativeEvents.receiveBroadcastStream().listen(_onNativeWsEvent);
      _audioLevelEvents.receiveBroadcastStream().listen((val) {
        if (val is num) {
          final lvl = val.toDouble().clamp(0.0, 1.0);
          _audioLevelController.add(lvl);
          _audioMetricsController.add({'dir': 'rx', 'level': lvl, 'bands': const <double>[]});
        } else if (val is Map) {
          final dir = (val['dir'] ?? 'rx').toString();
          final lvl = ((val['level'] as num?)?.toDouble() ?? 0.0).clamp(0.0, 1.0);
          final rawBands = val['bands'];
          final bands = rawBands is List
              ? rawBands.map((e) => ((e as num?)?.toDouble() ?? 0.0).clamp(0.0, 1.0)).toList()
              : const <double>[];
          if (dir == 'rx') {
            _audioLevelController.add(lvl);
            rxLevelNotifier.value = rxLevelNotifier.value * 0.35 + lvl * 0.65;
            if (bands.isNotEmpty) {
              final prev = rxBandsNotifier.value;
              final next = List<double>.generate(
                bands.length,
                (i) => (i < prev.length ? prev[i] * 0.30 : 0.0) + bands[i] * 0.70,
              );
              rxBandsNotifier.value = next;
            }
          } else if (dir == 'tx') {
            txLevelNotifier.value = txLevelNotifier.value * 0.30 + lvl * 0.70;
            if (bands.isNotEmpty) {
              final prev = txBandsNotifier.value;
              final next = List<double>.generate(
                bands.length,
                (i) => (i < prev.length ? prev[i] * 0.25 : 0.0) + bands[i] * 0.75,
              );
              txBandsNotifier.value = next;
            }
          }
          _audioMetricsController.add({'dir': dir, 'level': lvl, 'bands': bands});
        }
      });
    }
  }

  static const _nativeWs = MethodChannel('com.zenvora.app/ws');
  static const _nativeEvents = EventChannel('com.zenvora.app/ws_events');
  static const _nativeAudio = MethodChannel('com.zenvora.app/audio');
  static const _audioLevelEvents = EventChannel('com.zenvora.app/audio_level');

  WebSocketChannel? _gateway;
  WebSocketChannel? _media;
  final _eventController = StreamController<Map<String, dynamic>>.broadcast();
  final _screenFrameController = StreamController<Uint8List>.broadcast();
  final _cameraFrameController = StreamController<Uint8List>.broadcast();
  final _audioLevelController = StreamController<double>.broadcast();
  final _audioMetricsController = StreamController<Map<String, dynamic>>.broadcast();

  Stream<Map<String, dynamic>> get events => _eventController.stream;
  Stream<Uint8List> get screenFrames => _screenFrameController.stream;
  Stream<Uint8List> get cameraFrames => _cameraFrameController.stream;
  Stream<double> get audioLevels => _audioLevelController.stream;
  Stream<Map<String, dynamic>> get audioMetrics => _audioMetricsController.stream;

  final ValueNotifier<String?> listeningDeviceNotifier = ValueNotifier<String?>(null);
  final ValueNotifier<String?> talkingDeviceNotifier = ValueNotifier<String?>(null);
  final ValueNotifier<double> rxLevelNotifier = ValueNotifier<double>(0.0);
  final ValueNotifier<List<double>> rxBandsNotifier = ValueNotifier<List<double>>(List<double>.filled(11, 0.0));
  final ValueNotifier<double> txLevelNotifier = ValueNotifier<double>(0.0);
  final ValueNotifier<List<double>> txBandsNotifier = ValueNotifier<List<double>>(List<double>.filled(11, 0.0));

  bool _connected = false;
  bool get isConnected => _connected;
  String? _activeMediaChannel;

  void _onNativeWsEvent(dynamic raw) {
    if (raw is! Map) return;
    final channel = raw['channel']?.toString() ?? '';
    final type = raw['type']?.toString() ?? '';
    final data = raw['data'];

    if (channel == 'gateway') {
      if (type == 'closed') {
        _connected = false;
      } else if (type == 'text' && data is String) {
        try {
          final parsed = jsonDecode(data);
          if (parsed is Map<String, dynamic>) {
            _eventController.add(parsed);
          }
        } catch (_) {}
      } else if (type == 'binary' && data is Uint8List) {
        _handleBinaryFrame(data);
      }
    } else if (channel == 'media') {
      if (type == 'binary' && data is Uint8List) {
        _handleBinaryFrame(data);
      } else if (type == 'text' && data is String) {
        _handleMediaText(data);
      }
    }
  }

  Future<void> connectGateway() async {
    final token = await ServerConfig.getToken();
    if (token == null || token.isEmpty) return;
    final base = await ServerConfig.getServerUrl();
    final url = '${ServerConfig.wsUrlFor(base, '/ws/gateway')}?token=${Uri.encodeComponent(token)}&role=dashboard';

    final initMsg = jsonEncode({
      'type': 'register_dashboard',
      'token': token,
      'role': 'dashboard',
    });

    if (Platform.isAndroid) {
      final ok = await _nativeWs.invokeMethod<bool>('connect', {
        'name': 'gateway',
        'url': url,
        'initial': initMsg,
      });
      _connected = ok == true;
      return;
    }

    try {
      await _gateway?.sink.close();
    } catch (_) {}

    _gateway = WebSocketChannel.connect(Uri.parse(url));
    _connected = true;
    _gateway!.sink.add(initMsg);

    _gateway!.stream.listen(
      (msg) {
        if (msg is String) {
          try {
            final parsed = jsonDecode(msg);
            if (parsed is Map<String, dynamic>) {
              _eventController.add(parsed);
            }
          } catch (_) {}
        }
      },
      onDone: () => _connected = false,
      onError: (_) => _connected = false,
    );
  }

  Future<void> connectMedia(String deviceId, String channel) async {
    final token = await ServerConfig.getToken();
    if (token == null || token.isEmpty) return;
    final base = await ServerConfig.getServerUrl();
    final url =
        '${ServerConfig.wsUrlFor(base, '/ws/media')}?token=${Uri.encodeComponent(token)}&deviceId=${Uri.encodeComponent(deviceId)}&channel=$channel&role=dashboard';

    final authMsg = jsonEncode({
      'type': 'register_dashboard',
      'token': token,
      'deviceId': deviceId,
      'channel': channel,
      'role': 'dashboard',
    });

    _activeMediaChannel = channel;

    if (Platform.isAndroid) {
      await _nativeWs.invokeMethod<bool>('connect', {
        'name': 'media',
        'url': url,
        'initial': authMsg,
      });
      return;
    }

    try {
      await _media?.sink.close();
    } catch (_) {}

    _media = WebSocketChannel.connect(Uri.parse(url));
    _media!.sink.add(authMsg);

    _media!.stream.listen((msg) {
      if (msg is Uint8List) {
        _handleBinaryFrame(msg);
      } else if (msg is List<int>) {
        _handleBinaryFrame(Uint8List.fromList(msg));
      } else if (msg is String) {
        _handleMediaText(msg);
      }
    });
  }

  void _handleMediaText(String msg) {
    try {
      final j = jsonDecode(msg);
      if (j is Map && j['frame'] is String) {
        final bytes = base64Decode(j['frame'].toString());
        if (_activeMediaChannel == 'camera') {
          _cameraFrameController.add(bytes);
        } else {
          _screenFrameController.add(bytes);
        }
      }
    } catch (_) {}
  }

  Uint8List _unwrapDeviceEnvelope(Uint8List raw) {
    if (raw.length >= 3 && raw[0] == 0xFE) {
      final idLen = raw[1];
      if (raw.length >= 2 + idLen + 1) {
        return raw.sublist(2 + idLen);
      }
    }
    return raw;
  }

  void _handleBinaryFrame(Uint8List raw) {
    final data = _unwrapDeviceEnvelope(raw);
    if (data.length >= 2 && data[0] == 0xFF && data[1] == 0xD8) {
      if (_activeMediaChannel == 'camera') {
        _cameraFrameController.add(data);
      } else {
        _screenFrameController.add(data);
      }
      return;
    }
    // Single-byte media tag:
    // 0x01/0x02 = camera JPEG/snapshot, 0x04/0x05 = screen JPEG/snapshot
    if (data.length >= 4 &&
        (data[0] == 0x01 || data[0] == 0x02 || data[0] == 0x04 || data[0] == 0x05)) {
      final jpeg = data.sublist(1);
      if (jpeg.length >= 2 && jpeg[0] == 0xFF && jpeg[1] == 0xD8) {
        if (data[0] == 0x04 || data[0] == 0x05) {
          _screenFrameController.add(jpeg);
        } else {
          _cameraFrameController.add(jpeg);
        }
        return;
      }
    }
    if (data.length > 16 && data[0] == 0x5A && data[1] == 0x56 && data[2] == 0x01) {
      final jpeg = data.sublist(16);
      if (jpeg.length >= 2 && jpeg[0] == 0xFF && jpeg[1] == 0xD8) {
        if (_activeMediaChannel == 'camera') {
          _cameraFrameController.add(jpeg);
        } else {
          _screenFrameController.add(jpeg);
        }
      }
    }
  }

  Future<void> dispatch(String deviceId, String action, [Map<String, dynamic>? payload]) async {
    final msg = jsonEncode({
      'type': 'dispatch_control',
      'targetDeviceId': deviceId,
      'action': action,
      'payload': payload ?? {},
    });

    if (Platform.isAndroid) {
      if (!_connected) {
        await connectGateway();
      }
      final ok = await _nativeWs.invokeMethod<bool>('send', {
        'name': 'gateway',
        'text': msg,
      });
      if (ok != true) {
        await connectGateway();
        await _nativeWs.invokeMethod<bool>('send', {
          'name': 'gateway',
          'text': msg,
        });
      }
      return;
    }

    if (_gateway == null || !_connected) {
      await connectGateway();
    }
    _gateway?.sink.add(msg);
  }

  Future<bool> startTalkToDevice(String deviceId) async {
    if (deviceId.isEmpty) return false;
    final prev = talkingDeviceNotifier.value;
    if (prev != null && prev.isNotEmpty && prev != deviceId) {
      await stopTalkToDevice(prev);
    }
    await dispatch(deviceId, 'START_SPEAKER_PLAY', {'sample_rate': 48000});
    if (Platform.isAndroid) {
      final ok = await _nativeAudio.invokeMethod<bool>('startTalk', {'deviceId': deviceId});
      if (ok == true) {
        talkingDeviceNotifier.value = deviceId;
        return true;
      }
      return false;
    }
    talkingDeviceNotifier.value = deviceId;
    return true;
  }

  Future<void> stopTalkToDevice(String deviceId) async {
    if (Platform.isAndroid) {
      await _nativeAudio.invokeMethod('stopTalk');
    }
    if (deviceId.isNotEmpty) {
      await dispatch(deviceId, 'STOP_SPEAKER_PLAY', {});
    }
    if (talkingDeviceNotifier.value == deviceId || deviceId.isEmpty) {
      talkingDeviceNotifier.value = null;
      txLevelNotifier.value = 0.0;
      txBandsNotifier.value = List<double>.filled(11, 0.0);
    }
  }

  Future<void> startListenDeviceMic(String deviceId) async {
    if (deviceId.isEmpty) return;
    final prev = listeningDeviceNotifier.value;
    if (prev != null && prev.isNotEmpty && prev != deviceId) {
      await stopListenDeviceMic(prev);
    }
    listeningDeviceNotifier.value = deviceId;
    rxLevelNotifier.value = 0.0;
    if (Platform.isAndroid) {
      await _nativeAudio.invokeMethod('startListen');
    }
    await dispatch(deviceId, 'START_AUDIO_STREAM', {
      'include_mic': true,
      'include_system': false,
    });
  }

  Future<void> stopListenDeviceMic(String deviceId) async {
    if (deviceId.isNotEmpty) {
      await dispatch(deviceId, 'STOP_AUDIO_STREAM', {});
    }
    if (Platform.isAndroid) {
      await _nativeAudio.invokeMethod('stopListen');
    }
    if (listeningDeviceNotifier.value == deviceId || deviceId.isEmpty) {
      listeningDeviceNotifier.value = null;
      rxLevelNotifier.value = 0.0;
      rxBandsNotifier.value = List<double>.filled(11, 0.0);
    }
  }

  Future<void> disconnectMedia() async {
    if (Platform.isAndroid) {
      await _nativeWs.invokeMethod('close', {'name': 'media'});
      return;
    }
    try {
      await _media?.sink.close();
    } catch (_) {}
    _media = null;
  }
}
