import 'dart:convert';
import 'dart:io';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'server_config.dart';

class ApiClient {
  static const _nativeHttp = MethodChannel('com.zenvora.app/http');

  static Future<Map<String, String>> _headers({bool withAuth = true}) async {
    final h = <String, String>{'Content-Type': 'application/json'};
    if (withAuth) {
      final token = await ServerConfig.getToken();
      if (token != null && token.isNotEmpty) {
        h['Authorization'] = 'Bearer $token';
      }
    }
    return h;
  }

  static Future<Map<String, dynamic>> _send(
    String method,
    String path, {
    Map<String, dynamic>? body,
    bool withAuth = true,
  }) async {
    final base = await ServerConfig.getServerUrl();
    final url = '$base$path';
    final headers = await _headers(withAuth: withAuth);
    final encodedBody = body != null ? jsonEncode(body) : null;

    if (Platform.isAndroid) {
      final res = await _nativeHttp.invokeMapMethod<String, dynamic>('request', {
        'method': method,
        'url': url,
        'headers': headers,
        if (encodedBody != null) 'body': encodedBody,
      });
      final code = (res?['statusCode'] as int?) ?? 500;
      final text = (res?['body'] as String?) ?? '';
      return _decodeRaw(code, text);
    }

    final uri = Uri.parse(url);
    late final http.Response res;
    if (method == 'GET') {
      res = await http.get(uri, headers: headers).timeout(const Duration(seconds: 15));
    } else if (method == 'DELETE') {
      res = await http.delete(uri, headers: headers).timeout(const Duration(seconds: 15));
    } else {
      res = await http.post(uri, headers: headers, body: encodedBody).timeout(const Duration(seconds: 15));
    }
    return _decodeRaw(res.statusCode, res.body);
  }

  static Future<Map<String, dynamic>> get(String path) => _send('GET', path);

  static Future<Map<String, dynamic>> post(
    String path,
    Map<String, dynamic> body, {
    bool withAuth = true,
  }) =>
      _send('POST', path, body: body, withAuth: withAuth);

  static Future<Map<String, dynamic>> delete(String path) => _send('DELETE', path);

  static Map<String, dynamic> _decodeRaw(int statusCode, String rawBody) {
    try {
      final parsed = jsonDecode(rawBody);
      if (parsed is Map<String, dynamic>) {
        parsed['_status'] = statusCode;
        return parsed;
      }
      return {'success': statusCode < 400, 'data': parsed, '_status': statusCode};
    } catch (_) {
      return {
        'success': false,
        'message': 'HTTP $statusCode',
        '_status': statusCode,
      };
    }
  }

  static Future<Map<String, dynamic>> health() => get('/api/health');

  static Future<Map<String, dynamic>> login(String email, String password) async {
    final data = await post('/api/auth/login', {
      'email': email.trim(),
      'password': password,
    }, withAuth: false);
    if (data['success'] == true && data['token'] != null) {
      final u = (data['user'] as Map?) ?? {};
      await ServerConfig.saveSession(
        token: data['token'].toString(),
        email: (u['email'] ?? email).toString(),
        name: (u['name'] ?? 'User').toString(),
        role: (u['role'] ?? 'user').toString(),
        id: (u['id'] ?? u['_id'] ?? '').toString(),
        avatarUrl: (u['avatarUrl'] ?? u['avatar'] ?? u['picture'] ?? '').toString(),
      );
    }
    return data;
  }

  static Future<Map<String, dynamic>> register(String name, String email, String password) async {
    final data = await post('/api/auth/register', {
      'name': name.trim(),
      'email': email.trim(),
      'password': password,
    }, withAuth: false);
    if (data['success'] == true && data['token'] != null) {
      final u = (data['user'] as Map?) ?? {};
      await ServerConfig.saveSession(
        token: data['token'].toString(),
        email: (u['email'] ?? email).toString(),
        name: (u['name'] ?? name).toString(),
        role: (u['role'] ?? 'user').toString(),
        id: (u['id'] ?? u['_id'] ?? '').toString(),
        avatarUrl: (u['avatarUrl'] ?? u['avatar'] ?? u['picture'] ?? '').toString(),
      );
    }
    return data;
  }

  static Future<Map<String, dynamic>> forgotPassword(String email) =>
      post('/api/auth/forgot-password', {'email': email.trim()}, withAuth: false);

  static Future<Map<String, dynamic>> verifyOtp(String email, String otp) =>
      post('/api/auth/verify-otp', {'email': email.trim(), 'otp': otp.trim()}, withAuth: false);

  static Future<Map<String, dynamic>> resetPassword(
    String email,
    String otp,
    String newPassword,
  ) =>
      post('/api/auth/reset-password', {
        'email': email.trim(),
        'otp': otp.trim(),
        'newPassword': newPassword,
      }, withAuth: false);

  static Future<Map<String, dynamic>> fetchMe() async {
    final data = await get('/api/auth/me');
    if (data['success'] == true && data['user'] is Map) {
      final u = Map<String, dynamic>.from(data['user'] as Map);
      final token = await ServerConfig.getToken() ?? '';
      if (token.isNotEmpty) {
        await ServerConfig.saveSession(
          token: token,
          email: (u['email'] ?? '').toString(),
          name: (u['name'] ?? 'User').toString(),
          role: (u['role'] ?? 'user').toString(),
          id: (u['id'] ?? u['_id'] ?? '').toString(),
          avatarUrl: (u['avatarUrl'] ?? u['avatar'] ?? u['picture'] ?? '').toString(),
        );
      }
    }
    return data;
  }

  static Future<Map<String, dynamic>> listDevicesRaw() => get('/api/network/devices');

  static Future<List<Map<String, dynamic>>> listDevices() async {
    final res = await get('/api/network/devices');
    final raw = res['devices'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<Map<String, dynamic>> execFile(
    String deviceId,
    String action,
    String path, {
    Map<String, dynamic>? extra,
  }) =>
      post('/api/files/exec', {
        'targetDeviceId': deviceId,
        'action': action,
        'payload': {
          'path': path,
          if (extra != null) ...extra,
        },
      });

  static Future<List<Map<String, dynamic>>> listActivityLogs({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=30'
        : '?limit=30';
    final res = await get('/api/logs/activity$q');
    final raw = res['logs'] ?? res['activities'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<List<Map<String, dynamic>>> listBrowserHistory({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=20'
        : '?limit=20';
    final res = await get('/api/logs/browser-history$q');
    final raw = res['history'] ?? res['logs'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<List<Map<String, dynamic>>> listAppHistory({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=20'
        : '?limit=20';
    final res = await get('/api/logs/app-history$q');
    final raw = res['history'] ?? res['logs'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<List<Map<String, dynamic>>> listNotifications({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=50'
        : '?limit=50';
    final res = await get('/api/notifications$q');
    final raw = res['notifications'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<List<Map<String, dynamic>>> listCallLogs({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=50'
        : '?limit=50';
    final res = await get('/api/logs/call-logs$q');
    final raw = res['calls'] ?? res['callLogs'] ?? res['logs'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<List<Map<String, dynamic>>> listContacts({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=100'
        : '?limit=100';
    final res = await get('/api/logs/contacts$q');
    final raw = res['contacts'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<List<Map<String, dynamic>>> listSmsMessages({String? deviceId}) async {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}&limit=50'
        : '?limit=50';
    final res = await get('/api/logs/sms$q');
    final raw = res['messages'] ?? res['sms'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<Map<String, dynamic>> rotatePairingToken() =>
      post('/api/auth/pairing/rotate', {});

  static Future<Map<String, dynamic>> updatePairingTokens(String pairingToken, String pairingUserId) =>
      _send('PUT', '/api/auth/pairing', body: {
        'pairingToken': pairingToken,
        'pairingUserId': pairingUserId,
      });

  static Future<Map<String, dynamic>> getDbConfig() =>
      get('/api/integrations/db-config');

  static Future<Map<String, dynamic>> saveDbConfig(Map<String, dynamic> body) =>
      post('/api/integrations/db-config', body);

  static Future<Map<String, dynamic>> getCloudinaryConfig() =>
      get('/api/integrations/cloudinary-config');

  static Future<Map<String, dynamic>> saveCloudinaryConfig(Map<String, dynamic> body) =>
      post('/api/integrations/cloudinary-config', body);

  static Future<Map<String, dynamic>> markNotificationRead(dynamic id) =>
      _send('PUT', '/api/notifications/$id/read');

  static Future<Map<String, dynamic>> markAllNotificationsRead({String? deviceId}) =>
      _send('PUT', '/api/notifications/mark-all-read',
          body: deviceId != null ? {'deviceId': deviceId} : {});

  static Future<Map<String, dynamic>> deleteNotification(dynamic id) =>
      _send('DELETE', '/api/notifications/$id');

  static Future<Map<String, dynamic>> clearAllNotifications({String? deviceId}) =>
      post('/api/notifications/clear/all', deviceId != null ? {'deviceId': deviceId} : {});

  static Future<Map<String, dynamic>> getUsage({String? deviceId}) {
    final q = deviceId != null && deviceId.isNotEmpty
        ? '?deviceId=${Uri.encodeComponent(deviceId)}'
        : '';
    return get('/api/logs/usage$q');
  }

  static Future<Map<String, dynamic>> getUsageDetail(String appName, {String? deviceId}) {
    final devQ = deviceId != null && deviceId.isNotEmpty
        ? '&deviceId=${Uri.encodeComponent(deviceId)}'
        : '';
    return get('/api/logs/usage/detail?appName=${Uri.encodeComponent(appName)}$devQ');
  }

  static Future<List<Map<String, dynamic>>> listMcpTokens() async {
    final res = await get('/api/mcp/tokens');
    final raw = res['tokens'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }

  static Future<Map<String, dynamic>> createMcpToken(String name, {int? expiresInDays}) =>
      post('/api/mcp/tokens', {
        'name': name,
        if (expiresInDays != null) 'expiresInDays': expiresInDays,
      });

  static Future<Map<String, dynamic>> bootstrapAgent({
    required String platform,
    required String pairingToken,
    required String pairingUserId,
  }) =>
      post('/api/agent/bootstrap', {
        'platform': platform,
        'pairingToken': pairingToken,
        'pairingUserId': pairingUserId,
      });

  static Future<Map<String, dynamic>> deleteMcpToken(String id) =>
      _send('DELETE', '/api/mcp/tokens/${Uri.encodeComponent(id)}');

  static Future<List<Map<String, dynamic>>> listMcpLogs() async {
    final res = await get('/api/mcp/logs?limit=30');
    final raw = res['logs'];
    if (raw is List) {
      return raw.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    }
    return [];
  }
}
