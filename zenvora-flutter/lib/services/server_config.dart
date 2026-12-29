import 'dart:convert';
import 'package:shared_preferences/shared_preferences.dart';

class ServerConfig {
  static const String _keyServerUrl = 'zenvora_server_url';
  static const String _keyToken = 'zenvora_auth_token';
  static const String _keyUserEmail = 'zenvora_user_email';
  static const String _keyUserName = 'zenvora_user_name';
  static const String _keyUserRole = 'zenvora_user_role';
  static const String _keyUserId = 'zenvora_user_id';
  static const String _keyUserAvatar = 'zenvora_user_avatar';
  static const String _keyLocalAvatar = 'zenvora_local_avatar_path';
  static const String _keyTransportMode = 'zenvora_transport_mode';
  static const String _keyServerType = 'zenvora_server_type';
  static const String _keyCachedDevices = 'zenvora_cached_devices';

  static List<Map<String, dynamic>>? memoryDevices;

  static String defaultServerUrl = 'http://192.168.100.32:3001';
  static const bool debugMode = bool.fromEnvironment('ZENVORA_DEBUG', defaultValue: false);

  static String formatError(Object error, [String fallback = 'Something went wrong. Please try again.']) {
    if (debugMode) {
      return error.toString();
    }
    final s = error.toString().toLowerCase();
    if (s.contains('socket') || s.contains('connection') || s.contains('timed out') || s.contains('network')) {
      return 'Connection failed. Check your network.';
    }
    if (s.contains('unauthorized') || s.contains('401') || s.contains('forbidden') || s.contains('403')) {
      return 'Session expired. Please sign in again.';
    }
    if (s.contains('offline')) {
      return 'Device is offline.';
    }
    return fallback;
  }

  static String normalizeBaseUrl(String raw) {
    var u = raw.trim();
    if (u.isEmpty) return defaultServerUrl;
    if (!u.startsWith('http://') && !u.startsWith('https://')) {
      u = 'http://$u';
    }
    while (u.endsWith('/')) {
      u = u.substring(0, u.length - 1);
    }
    return u;
  }

  static String wsUrlFor(String baseUrl, String path) {
    final norm = normalizeBaseUrl(baseUrl);
    final wsBase = norm.startsWith('https://')
        ? norm.replaceFirst('https://', 'wss://')
        : norm.replaceFirst('http://', 'ws://');
    return '$wsBase$path';
  }

  static Future<String> getServerUrl() async {
    return defaultServerUrl;
  }

  static Future<void> setServerUrl(String url) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyServerUrl, normalizeBaseUrl(url));
  }

  static Future<String?> getToken() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_keyToken);
  }

  static Future<void> saveSession({
    required String token,
    required String email,
    required String name,
    required String role,
    required String id,
    String avatarUrl = '',
  }) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyToken, token);
    await prefs.setString(_keyUserEmail, email);
    await prefs.setString(_keyUserName, name);
    await prefs.setString(_keyUserRole, role);
    await prefs.setString(_keyUserId, id);
    await prefs.setString(_keyUserAvatar, avatarUrl);
  }

  static Future<Map<String, String>> getUserMeta() async {
    final prefs = await SharedPreferences.getInstance();
    return {
      'email': prefs.getString(_keyUserEmail) ?? '',
      'name': prefs.getString(_keyUserName) ?? '',
      'role': prefs.getString(_keyUserRole) ?? 'user',
      'id': prefs.getString(_keyUserId) ?? '',
      'avatarUrl': prefs.getString(_keyUserAvatar) ?? '',
    };
  }

  static Future<void> saveCachedDevices(List<Map<String, dynamic>> devices) async {
    memoryDevices = devices;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyCachedDevices, jsonEncode(devices));
  }

  static Future<List<Map<String, dynamic>>> getCachedDevices() async {
    if (memoryDevices != null) return memoryDevices!;
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_keyCachedDevices);
    if (raw == null || raw.isEmpty) return [];
    try {
      final list = jsonDecode(raw);
      if (list is List) {
        final parsed = list.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
        memoryDevices = parsed;
        return parsed;
      }
    } catch (_) {}
    return [];
  }

  static Future<String> getLocalAvatarPath() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_keyLocalAvatar) ?? '';
  }

  static Future<void> setLocalAvatarPath(String path) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyLocalAvatar, path);
  }

  static Future<String> getTransportMode() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_keyTransportMode) ?? 'wss';
  }

  static Future<void> setTransportMode(String mode) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyTransportMode, mode);
  }

  static Future<String> getServerType() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getString(_keyServerType) ?? 'rust';
  }

  static Future<void> setServerType(String type) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyServerType, type);
  }

  static Future<void> clearSession() async {
    memoryDevices = null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_keyToken);
    await prefs.remove(_keyUserEmail);
    await prefs.remove(_keyUserName);
    await prefs.remove(_keyUserRole);
    await prefs.remove(_keyUserId);
    await prefs.remove(_keyUserAvatar);
    await prefs.remove(_keyCachedDevices);
  }
}
